import { afterEach, beforeEach, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { Boom } from "@hapi/boom"
import { DisconnectReason, initAuthCreds, useMultiFileAuthState } from "baileys"
import type { AuthenticationCreds } from "baileys"
import { renderQr } from "../../scripts/pair-whatsapp-qr"
import { enroll, trackKeyWrites } from "../../scripts/pair-whatsapp-session"
import type { PairingDisplay, PairingSocket } from "../../scripts/pair-whatsapp-session"
import { lockFreshStore, PairingError, publishLinkedStore } from "../../scripts/pair-whatsapp-store"
import { lockDedicatedAuth } from "../../src/whatsapp/dedicated-auth"

let path: string
beforeEach(() => {
  path = join(mkdtempSync(resolve("node_modules/.pairing-test-")), "whatsapp-linked-auth")
})
afterEach(() => rmSync(dirname(path), { recursive: true, force: true }))

const cli = (...args: readonly string[]) => Bun.spawnSync({
  cmd: [process.execPath, "--no-env-file", "scripts/pair-whatsapp.ts", "--auth-dir", path, ...args],
  stdin: "ignore", stdout: "pipe", stderr: "pipe",
})

test("offline readiness does not create store or lock and live mode rejects a pipe", () => {
  expect(cli("--check").exitCode).toBe(0)
  expect(cli().exitCode).toBe(2)
  expect([existsSync(path), existsSync(`${path}.lock`)]).toEqual([false, false])
})

test("another invocation cannot acquire the daemon's lock while pairing holds its fd", () => {
  {
    using _lock = lockFreshStore(path)
    expect(() => lockDedicatedAuth(path)).toThrow("auth-locked")
    expect(cli("--check").exitCode).toBe(3)
  }
  expect(cli("--check").exitCode).toBe(0)
  expect(statSync(`${path}.lock`).mode & 0o777).toBe(0o600)
})

test("readiness refuses registered or redirected auth without reading or changing it", () => {
  const outside = join(dirname(path), "untouched")
  mkdirSync(outside, { mode: 0o700 })
  const contents = '{"registered":true,"syntheticCanary":"must-not-escape"}'
  writeFileSync(join(outside, "creds.json"), contents, { mode: 0o600 })
  symlinkSync(outside, path)
  expect(cli("--check").exitCode).toBe(3)
  rmSync(path)
  mkdirSync(path, { mode: 0o700 })
  writeFileSync(join(path, "creds.json"), contents, { mode: 0o600 })
  const result = cli("--check")
  expect(result.exitCode).toBe(3)
  expect(`${result.stdout}${result.stderr}`).not.toContain("must-not-escape")
  expect(() => lockFreshStore(path)).toThrow("already holds a login")
  expect(readFileSync(join(path, "creds.json"), "utf8")).toBe(contents)
})

test("a new attempt sets aside the keys a failed one left behind", () => {
  mkdirSync(path, { mode: 0o700 })
  writeFileSync(join(path, "pre-key-1.json"), "{}", { mode: 0o600 })
  expect(cli("--check").exitCode).toBe(0)
  expect(readdirSync(path)).toEqual(["pre-key-1.json"])

  using _lock = lockFreshStore(path)
  expect(readdirSync(path)).toEqual([])
  const aside = readdirSync(dirname(path)).find((name) => name.startsWith("whatsapp-linked-auth.failed-"))
  expect(readdirSync(join(dirname(path), aside ?? "nothing set aside"))).toEqual(["pre-key-1.json"])
})

test("the QR code is painted with backgrounds, dark on light, module for module as the library computed it", () => {
  let computed = ""
  createRequire(import.meta.url)("qrcode-terminal").generate("a linking code", (picture: string) => { computed = picture })
  const expected = computed.trimEnd().split("\n").slice(1, -1).map((row) => Array.from(row.matchAll(/\x1b\[4([07])m/g), ([, colour]) => colour === "7"))

  const painted = renderQr("a linking code").split("\n").flatMap((line) => {
    const pairs = [...line.matchAll(/\x1b\[48;5;(\d+)(?:;38;5;(\d+))?m([ ▄]+)/g)].flatMap(([, back, front, run]) =>
      Array.from(run ?? "", (character) => [back === "231", (character === "▄" ? front : back) === "231"]))
    return [pairs.map(([upper]) => upper), pairs.map(([, lower]) => lower)]
  })
  expect(painted.slice(2, 2 + expected.length).map((row) => row.slice(3, -3))).toEqual(expected)
  const margin = [...painted.slice(0, 2), ...painted.slice(-2), ...painted.map((row) => [...row.slice(0, 3), ...row.slice(-3)])]
  expect(margin.flat()).not.toContain(false)
})

function authenticate(creds: AuthenticationCreds): void {
  creds.me = { id: "15550100420:9@s.whatsapp.net", lid: "123456789:9@lid" }
  creds.account = { accountSignatureKey: Buffer.alloc(32, 1), deviceSignature: Buffer.alloc(64, 2) }
}

test("successful QR-compatible publication is readable by Baileys with no pairing code on disk", async () => {
  using _lock = lockFreshStore(path)
  const { state } = await useMultiFileAuthState(path)
  authenticate(state.creds)
  state.creds.pairingCode = "ZZZZZZZZ"
  publishLinkedStore(path, state.creds, new AbortController().signal)

  const { state: loaded } = await useMultiFileAuthState(path)
  expect(loaded.creds.registered).toBe(true)
  expect(loaded.creds.pairingCode).toBeUndefined()
  expect(loaded.creds.me?.id).toBe("15550100420:9@s.whatsapp.net")
  expect(loaded.creds.me?.lid).toBe("123456789:9@lid")
  expect(JSON.parse(readFileSync(join(path, "dedicated-link.json"), "utf8"))).toMatchObject({
    version: 1, ownerJid: "15550100420@s.whatsapp.net", registrationId: state.creds.registrationId,
  })
  expect(statSync(path).mode & 0o777).toBe(0o700)
  expect(["creds.json", "dedicated-link.json"].map((file) => statSync(join(path, file)).mode & 0o777)).toEqual([0o600, 0o600])
})

test("a LID-only enrollment cannot publish credentials or a dedicated link marker", () => {
  using _lock = lockFreshStore(path)
  const creds = initAuthCreds()
  authenticate(creds)
  creds.me = { id: "123456789:9@lid", lid: "123456789:9@lid" }

  expect(() => publishLinkedStore(path, creds, new AbortController().signal)).toThrow(PairingError)
  expect(["creds.json", "dedicated-link.json"].map((file) => existsSync(join(path, file)))).toEqual([false, false])
})

test("failed credential write does not overwrite bytes or publish a release marker", () => {
  using _lock = lockFreshStore(path)
  const creds = initAuthCreds()
  authenticate(creds)
  const occupied = join(path, "creds.json")
  writeFileSync(occupied, "occupied", { mode: 0o600 })

  expect(() => publishLinkedStore(path, creds, new AbortController().signal)).toThrow()
  expect(existsSync(join(path, "dedicated-link.json"))).toBe(false)
  expect(readFileSync(occupied, "utf8")).toBe("occupied")
})

test("an SDK key-store write rejection marks enrollment failed even if the SDK catches it", async () => {
  using _lock = lockFreshStore(path)
  const { state } = await useMultiFileAuthState(path)
  const controller = new AbortController()
  const { keys, seal } = trackKeyWrites(state.keys, controller)

  chmodSync(path, 0o500)
  try {
    await expect(Promise.resolve(keys.set({ "lid-mapping": { fixture: "12345" } }))).rejects.toMatchObject({ status: 5 })
  } finally {
    chmodSync(path, 0o700)
  }
  await seal()
  expect(controller.signal.reason).toMatchObject({ status: 5 })
})

const newestVersion = async (): Promise<never> => { throw new Error("only a refused version needs a newer one") }

test("a refused phone-code request says what WhatsApp answered", async () => {
  using _lock = lockFreshStore(path)
  const { state } = await useMultiFileAuthState(path)
  const ev = new EventEmitter()
  queueMicrotask(() => ev.emit("connection.update", { qr: "fixture" }))
  await expect(enroll({
    auth: state, method: { kind: "phone", number: "15550100420" }, newestVersion, show() {}, signal: AbortSignal.timeout(1000),
    connect: () => ({ ev, async requestPairingCode() { throw new Boom("rate-overlimit", { data: 429 }) }, async end() {} }),
  })).rejects.toMatchObject({ status: 4, message: expect.stringContaining("(code 429)") })
})

test("phone mode displays a single code, then requires authenticated open after restartRequired", async () => {
  using _lock = lockFreshStore(path)
  const { state } = await useMultiFileAuthState(path)
  const displayed: PairingDisplay[] = []
  const trace: string[] = []
  let events: EventEmitter | undefined
  const connect = (): PairingSocket => {
    const ev = new EventEmitter()
    events = ev
    const first = trace.length === 0
    trace.push(first ? "connect" : "reconnect")
    queueMicrotask(() => {
      if (first) {
        ev.emit("connection.update", { qr: "fixture-first" })
        ev.emit("connection.update", { qr: "fixture-refresh" })
      } else {
        ev.emit("connection.update", { connection: "open" })
      }
    })
    return {
      ev,
      async requestPairingCode() {
        trace.push("request")
        return "TEST0000"
      },
      async end() { trace.push("close") },
    }
  }

  await enroll({
    auth: state, method: { kind: "phone", number: "15550100420" }, connect, newestVersion,
    signal: AbortSignal.timeout(1000),
    show(display) {
      displayed.push(display)
      if (display.kind === "code") {
        authenticate(state.creds)
        events?.emit("connection.update", { isNewLogin: true })
        events?.emit("connection.update", {
          connection: "close", lastDisconnect: { error: Object.assign(new Error("synthetic"), { output: { statusCode: DisconnectReason.restartRequired } }) },
        })
      }
    },
  })

  expect(trace).toEqual(["connect", "request", "close", "reconnect", "close"])
  expect(displayed.filter((display) => display.kind === "code" || display.kind === "qr")).toEqual([{ kind: "code", value: "TEST0000" }])
})

test("deadline aborts a quiet socket and closes it without claiming success", async () => {
  using _lock = lockFreshStore(path)
  const { state } = await useMultiFileAuthState(path)
  const controller = new AbortController()
  let closed = false

  const attempt = enroll({
    auth: state, method: { kind: "qr" }, newestVersion, signal: controller.signal, show: () => undefined,
    connect: () => ({
      ev: new EventEmitter(),
      async requestPairingCode() { throw new Error("QR cannot request a phone code") },
      async end() { closed = true },
    }),
  })
  controller.abort(new PairingError(124, "fixture deadline"))
  await expect(attempt).rejects.toMatchObject({ status: 124 })
  expect(closed).toBe(true)
})
