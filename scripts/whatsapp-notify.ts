import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { FAMILY_NOTIFY_PATH, MAX_FAMILY_NOTE_BYTES, parseFamilyNotificationReply } from "../src/whatsapp/family-notify"

const USAGE = "Usage: bun scripts/whatsapp-notify.ts [--socket PATH] --idempotency-key STABLE_KEY [--link HTTPS_URL] < note.txt"

async function readBounded(stream: ReadableStream<Uint8Array>, limit: number): Promise<string | undefined> {
  const reader = stream.getReader()
  const bytes = new Uint8Array(limit)
  let offset = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset))
      if (value.length > limit - offset) {
        await reader.cancel()
        return
      }
      bytes.set(value, offset)
      offset += value.length
    }
  } finally {
    reader.releaseLock()
  }
}

async function main(): Promise<number> {
  const args = Bun.argv.slice(2)
  if (args.length === 1 && args[0] === "--help") {
    console.log(USAGE)
    console.log("Exit 0: submitted, WhatsApp took the message (no proof that a phone has it); 1: no confirmed submission; 2: invalid or conflicting request.")
    console.log("Repeat the same key and content to check the result or retry a definite refusal (unavailable). Do not retry with a new key.")
    return 0
  }

  const flags = Promise.try(() => parseArgs({
    args,
    options: {
      socket: { type: "string" },
      "idempotency-key": { type: "string" },
      link: { type: "string" },
    },
  })).catch(() => undefined)
  const values = (await flags)?.values
  const idempotencyKey = values?.["idempotency-key"]
  const text = idempotencyKey && !process.stdin.isTTY
    ? await readBounded(Bun.stdin.stream(), MAX_FAMILY_NOTE_BYTES).catch(() => undefined)
    : undefined
  if (!values || !idempotencyKey || text === undefined) {
    console.log(JSON.stringify({ status: "invalid" }))
    console.error(USAGE)
    return 2
  }

  const home = process.env.HOME
  const socket = values.socket ?? process.env.WHATSAPP_NOTIFY_SOCKET
    ?? (home && join(home, "projects/webapps/ai-bridge-runtime/bridge/whatsapp-notify/notify.sock"))
  const { link } = values
  const reply = socket && !socket.includes("\0")
    ? await sendRequest(resolve(socket), { idempotencyKey, text, link }).catch(() => undefined)
    : undefined
  console.log(JSON.stringify(reply ?? { status: "indeterminate" }))
  if (reply?.status === "submitted") return 0
  if (reply?.status === "invalid" || reply?.status === "conflict") return 2
  return 1
}

async function sendRequest(socket: string, body: { readonly idempotencyKey: string; readonly text: string; readonly link: string | undefined }) {
  const response = await fetch(`http://localhost${FAMILY_NOTIFY_PATH}`, {
    unix: socket,
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  })
  if (response.status === 413) return { status: "invalid" } as const
  if (!response.body) return
  const raw = await readBounded(response.body, 1024)
  if (raw === undefined) return
  const payload: unknown = JSON.parse(raw)
  const reply = parseFamilyNotificationReply(payload)
  if (reply?.status === "submitted" && !response.ok) return
  return reply
}

process.exitCode = await main()
