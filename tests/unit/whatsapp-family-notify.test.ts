import { afterEach, beforeEach, expect, test } from "bun:test"
import { chmodSync, lstatSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FamilyNotificationNotSubmitted, startFamilyNotifications } from "../../src/whatsapp/family-notify"

const endpoint = "http://localhost/v1/notify"
const key = "fixture:notice-1"
const note = "Synthetic family note"
let directory: string
let options: Parameters<typeof startFamilyNotifications>[0]
let listener: ReturnType<typeof startFamilyNotifications> | undefined
let submitted: string[]

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "family-notify-"))
  listener = undefined
  submitted = []
  options = {
    socketPath: join(directory, "socket", "notify.sock"),
    stateDir: join(directory, "state"),
    send: async (text) => {
      submitted.push(text)
      return `provider-${submitted.length}`
    },
  }
})

afterEach(() => {
  listener?.stop()
  rmSync(directory, { recursive: true, force: true })
})

function post(input: unknown): Promise<Response> {
  return fetch(endpoint, {
    unix: options.socketPath,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(3000),
  })
}

test("CLI reads stdin, submits one marked note with its HTTPS link, and prints only receipt metadata", async () => {
  listener = startFamilyNotifications(options)
  const result = Bun.spawn([
    process.execPath, "scripts/whatsapp-notify.ts", "--idempotency-key", key,
    "--link", "https://example.org/notice",
  ], {
    stdin: new Blob([`${note}\r\nSecond line\r\n`]),
    stdout: "pipe",
    stderr: "pipe",
    env: { WHATSAPP_NOTIFY_SOCKET: options.socketPath },
  })

  const stdout = await new Response(result.stdout).text()
  expect(await result.exited).toBe(0)
  expect(JSON.parse(stdout)).toEqual({
    status: "submitted", contentHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    claimedAt: expect.any(Number), settledAt: expect.any(Number), providerMessageId: "provider-1",
  })
  expect(submitted).toEqual([`[AI] ${note}\nSecond line\nhttps://example.org/notice`])
})

test("CLI uses the explicit socket over the environment and exits nonzero for an uncertain submission", async () => {
  listener = startFamilyNotifications({
    ...options,
    send: async (text) => {
      submitted.push(text)
      throw new Error(`Synthetic private provider error: ${text}`)
    },
  })
  const result = Bun.spawn([
    process.execPath, "scripts/whatsapp-notify.ts", "--socket", options.socketPath, "--idempotency-key", key,
  ], {
    stdin: new Blob([`[AI] ${note}\n`]),
    stdout: "pipe",
    stderr: "pipe",
    env: { WHATSAPP_NOTIFY_SOCKET: join(directory, "wrong.sock") },
  })

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(result.stdout).text(), new Response(result.stderr).text(), result.exited,
  ])
  expect(exitCode).toBe(1)
  expect(JSON.parse(stdout)).toEqual({
    status: "unknown", contentHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    claimedAt: expect.any(Number), settledAt: expect.any(Number),
  })
  expect(stderr).toBe("")
  expect(submitted).toEqual([`[AI] ${note}`])
})

test("replays the same submitted receipt after restart and rejects a changed link under the same key", async () => {
  const input = { idempotencyKey: key, text: note, link: "https://example.org/first" }
  listener = startFamilyNotifications(options)
  const response = await post(input)
  expect(response.status).toBe(200)
  const receipt: unknown = await response.json()
  listener.stop()
  listener = startFamilyNotifications(options)

  expect(await (await post(input)).json()).toEqual(receipt)
  const conflict = await post({ ...input, link: "https://example.org/second" })
  expect(conflict.status).toBe(409)
  expect(await conflict.json()).toEqual({ status: "conflict" })
  expect(submitted).toEqual([`[AI] ${note}\nhttps://example.org/first`])
})

test("simultaneous retries see an in-flight claim rather than repeating submission", async () => {
  const entered = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<string>()
  listener = startFamilyNotifications({
    ...options,
    send: (text) => {
      submitted.push(text)
      entered.resolve()
      return finish.promise
    },
  })
  const input = { idempotencyKey: key, text: note }
  const first = post(input)
  try {
    await Promise.race([entered.promise, first.then(() => { throw new Error("request did not reach the sender") })])
    const retries = await Promise.all([post(input), post(input)])
    for (const response of retries) {
      expect(response.status).toBe(202)
      expect(await response.json()).toMatchObject({ status: "in_flight", settledAt: null })
    }
  } finally {
    finish.resolve("provider-held")
    const response = await first
    expect(await response.json()).toMatchObject({ status: "submitted", providerMessageId: "provider-held" })
  }
  expect(submitted).toEqual([`[AI] ${note}`])
})

test("records even a provider rejection as unknown and does not expose the rejection or retry it", async () => {
  listener = startFamilyNotifications({
    ...options,
    send: async (text) => {
      submitted.push(text)
      throw new Error(`Synthetic private provider error: ${text}`)
    },
  })
  const input = { idempotencyKey: key, text: note }
  const failed = await post(input)
  expect(failed.status).toBe(200)
  const receipt: unknown = await failed.json()
  expect(receipt).toEqual({
    status: "unknown", contentHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    claimedAt: expect.any(Number), settledAt: expect.any(Number),
  })
  listener.stop()
  listener = startFamilyNotifications(options)

  expect(await (await post(input)).json()).toEqual(receipt)
  expect(submitted).toEqual([`[AI] ${note}`])
})

test("a definitive pre-submit refusal allows the original key and content to retry after restart", async () => {
  listener = startFamilyNotifications({
    ...options,
    send: async () => { throw new FamilyNotificationNotSubmitted() },
  })
  const input = { idempotencyKey: key, text: note }
  const refused = await post(input)
  expect(refused.status).toBe(503)
  expect(await refused.json()).toEqual({ status: "unavailable" })
  listener.stop()
  listener = startFamilyNotifications(options)

  const conflict = await post({ ...input, text: "Different note" })
  expect(conflict.status).toBe(409)
  const retry = await post(input)
  expect(await retry.json()).toMatchObject({ status: "submitted", providerMessageId: "provider-1" })
  expect(submitted).toEqual([`[AI] ${note}`])
})

test("recovers a stale socket and refuses to resend a claim after SIGKILL inside the sender", async () => {
  const child = Bun.spawn([process.execPath, "-e", `
    import { startFamilyNotifications } from "./src/whatsapp/family-notify"
    const [socketPath, stateDir] = Bun.argv.slice(-2)
    startFamilyNotifications({ socketPath, stateDir, send: () => {
      process.kill(process.pid, "SIGKILL")
      return new Promise(() => {})
    } })
    console.log("ready")
  `, options.socketPath, options.stateDir], { stdout: "pipe", stderr: "inherit" })
  const ready = child.stdout.getReader()
  const input = { idempotencyKey: key, text: note }
  try {
    expect(new TextDecoder().decode((await ready.read()).value)).toBe("ready\n")
    const outcome = await post(input).then(() => "answered", () => "disconnected")
    expect(await child.exited).toBe(137)
    expect(outcome).toBe("disconnected")
  } finally {
    ready.releaseLock()
    child.kill("SIGKILL")
    await child.exited
  }

  listener = startFamilyNotifications(options)
  expect(await (await post(input)).json()).toMatchObject({ status: "unknown", settledAt: null })
  expect(submitted).toHaveLength(0)
})

test("requires private directories and prevents a second receiver from taking over a live socket", async () => {
  chmodSync(directory, 0o755)
  expect(() => startFamilyNotifications({ ...options, socketPath: join(directory, "notify.sock") })).toThrow()
  listener = startFamilyNotifications(options)
  expect(lstatSync(join(directory, "socket")).mode & 0o777).toBe(0o700)
  expect(lstatSync(options.socketPath).mode & 0o777).toBe(0o600)

  expect(() => startFamilyNotifications({ ...options, stateDir: join(directory, "second-state") })).toThrow()
  expect(await (await post({ idempotencyKey: key, text: note })).json()).toMatchObject({ status: "submitted" })
})

test.each([
  ["destination override", { to: "different-group" }],
  ["embedded link newline", { link: "https://example.org/first\nhttps://example.org/second" }],
  ["non-HTTPS link", { link: "http://example.org" }],
  ["URL userinfo", { link: "https://fixture-user:fixture-secret@example.org" }],
  ["secret-shaped multiline paste", { text: "Fixture\n-----BEGIN PRIVATE KEY-----\nfake\n-----END PRIVATE KEY-----" }],
  ["oversized message", { text: "🌱".repeat(1001) }],
  ["blank note", { text: "\n \r\n" }],
])("rejects %s before calling the sender", async (_case, override) => {
  listener = startFamilyNotifications(options)

  const response = await post({ idempotencyKey: key, text: note, ...override })
  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({ status: "invalid" })
  expect(submitted).toHaveLength(0)
})

test("rejects a request beyond the wire body limit", async () => {
  listener = startFamilyNotifications(options)

  const response = await post({ idempotencyKey: key, text: "x".repeat(64 * 1024) })
  expect(response.status).toBe(413)
  expect(submitted).toHaveLength(0)
})

test("bounds chunked request bodies without trusting Content-Length", async () => {
  listener = startFamilyNotifications(options)
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const chunk = new Uint8Array(16 * 1024).fill(120)
      for (let index = 0; index < 4; index++) controller.enqueue(chunk)
      controller.close()
    },
  })

  const response = await fetch(endpoint, {
    unix: options.socketPath,
    method: "POST",
    body,
    signal: AbortSignal.timeout(3000),
  })
  expect(response.status).toBe(413)
  expect(submitted).toHaveLength(0)
})
