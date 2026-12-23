import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { chmodSync, closeSync, lstatSync, openSync, unlinkSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { isRecord, isSafeInt } from "../otp/guards"
import { ensurePrivateDir } from "../otp/private-files"
import { redactSecrets } from "../safe-output"
import { DEFAULT_AI_PREFIX, WHATSAPP_MAX_MESSAGE_LENGTH } from "../whatsapp-format"

export const FAMILY_NOTIFY_PATH = "/v1/notify"
export const MAX_FAMILY_NOTE_BYTES = WHATSAPP_MAX_MESSAGE_LENGTH
const MAX_BODY_BYTES = 32 * 1024
const KEY = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const HASH = /^[0-9a-f]{64}$/
const PROVIDER_ID = /^[A-Za-z0-9_-]{1,128}$/

type ReceiptFields = { readonly contentHash: string; readonly claimedAt: number }
type Receipt =
  | (ReceiptFields & { readonly status: "submitted"; readonly settledAt: number; readonly providerMessageId: string })
  | (ReceiptFields & { readonly status: "unknown"; readonly settledAt: number | null })
  | (ReceiptFields & { readonly status: "in_flight"; readonly settledAt: null })

const REJECTION_STATUS = { invalid: 400, conflict: 409, unavailable: 503, indeterminate: 500 } as const
type Rejection = keyof typeof REJECTION_STATUS
type Reply = Receipt | { readonly status: Rejection }
type ClaimRow = ReceiptFields & { readonly settledAt: number | null; readonly providerMessageId: string | null }
type Notification = { readonly keyHash: string; readonly message: string }

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

function providerId(value: unknown): value is string {
  return typeof value === "string" && PROVIDER_ID.test(value)
}

function parseNotification(value: unknown): Notification | undefined {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== "idempotencyKey" && key !== "text" && key !== "link")) return
  const { idempotencyKey, text, link } = value
  if (typeof idempotencyKey !== "string" || !KEY.test(idempotencyKey) || typeof text !== "string") return

  const normalized = text.replaceAll("\r\n", "\n").trim()
  const body = normalized.startsWith(DEFAULT_AI_PREFIX) ? normalized.slice(DEFAULT_AI_PREFIX.length) : normalized
  if (!body.trim() || body === DEFAULT_AI_PREFIX.trim() || /[\p{Cc}\p{Cs}]/u.test(body.replaceAll("\n", "").replaceAll("\t", ""))) return

  let suffix = ""
  if (link !== undefined) {
    if (typeof link !== "string" || link.length > 2048 || !/^https:\/\/[^/]/i.test(link) || /[\s\\\p{Cc}\p{Cs}]/u.test(link)) return
    const url = URL.parse(link)
    if (!url || url.protocol !== "https:" || url.username || url.password) return
    suffix = `\n${url.href}`
  }
  const message = `${DEFAULT_AI_PREFIX}${body}${suffix}`
  if (Buffer.byteLength(message) > MAX_FAMILY_NOTE_BYTES || redactSecrets(message) !== message) return
  return { keyHash: hash(idempotencyKey), message }
}

export function parseFamilyNotificationReply(value: unknown): Reply | undefined {
  if (!isRecord(value)) return
  const { status, contentHash, claimedAt, settledAt, providerMessageId } = value
  if (status === "invalid" || status === "conflict" || status === "unavailable" || status === "indeterminate") return { status }
  if (typeof contentHash !== "string" || !HASH.test(contentHash) || !isSafeInt(claimedAt)) return
  if (status === "submitted" && isSafeInt(settledAt) && providerId(providerMessageId)) {
    return { status, contentHash, claimedAt, settledAt, providerMessageId }
  }
  if (status === "unknown" && (settledAt === null || isSafeInt(settledAt))) return { status, contentHash, claimedAt, settledAt }
  if (status === "in_flight" && settledAt === null) return { status, contentHash, claimedAt, settledAt }
}

class NotificationStartupError extends Error {
  readonly name = "NotificationStartupError"
}

/** Throw only before the transport could have submitted anything; this permits a retry. */
export class FamilyNotificationNotSubmitted extends Error {
  readonly name = "FamilyNotificationNotSubmitted"

  constructor() {
    super("Family notification refused before submission")
  }
}

function openPrivateDatabase(path: string): Database {
  if (!lstatSync(path, { throwIfNoEntry: false })) closeSync(openSync(path, "wx", 0o600))
  const stat = lstatSync(path)
  if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid?.()) {
    throw new NotificationStartupError("Family notification database must be a private regular file")
  }
  return new Database(path, { strict: true })
}

function receipt(row: ClaimRow, inFlight: boolean): Receipt {
  const { contentHash, claimedAt, settledAt, providerMessageId } = row
  if (settledAt !== null && providerMessageId !== null) return { status: "submitted", contentHash, claimedAt, settledAt, providerMessageId }
  if (inFlight) return { status: "in_flight", contentHash, claimedAt, settledAt: null }
  return { status: "unknown", contentHash, claimedAt, settledAt }
}

type Options = {
  readonly socketPath: string
  readonly stateDir: string
  readonly send: (text: string) => Promise<string>
}

export function startFamilyNotifications(options: Options): { stop(): void } {
  if (!options.socketPath || options.socketPath.includes("\0") || !options.stateDir) {
    throw new NotificationStartupError("Family notification socket and state paths must be filesystem paths")
  }
  const socketPath = resolve(options.socketPath)
  const socketDir = dirname(socketPath)
  ensurePrivateDir(socketDir)
  ensurePrivateDir(options.stateDir)

  // The lease belongs to the socket path, even if a competing instance supplies another stateDir.
  const lease = openPrivateDatabase(`${socketPath}.lock.sqlite`)
  try {
    lease.run("BEGIN EXCLUSIVE")
    const db = openPrivateDatabase(join(options.stateDir, "family-notifications.sqlite"))
    try {
      return listen(socketPath, { db, lease }, options.send)
    } catch (error) {
      db.close()
      throw error
    }
  } catch (error) {
    lease.close()
    throw error
  }
}

function listen(socketPath: string, { db, lease }: { readonly db: Database; readonly lease: Database }, send: Options["send"]): { stop(): void } {
  db.run("PRAGMA journal_mode = DELETE")
  db.run("PRAGMA synchronous = EXTRA")
  db.run("PRAGMA locking_mode = EXCLUSIVE")
  db.transaction(() => db.run(`CREATE TABLE IF NOT EXISTS claims (
    key_hash TEXT PRIMARY KEY NOT NULL,
    content_hash TEXT NOT NULL,
    claimed_at INTEGER NOT NULL,
    settled_at INTEGER,
    provider_message_id TEXT,
    retryable INTEGER NOT NULL DEFAULT 0 CHECK (retryable IN (0, 1))
  )`)).exclusive()
  const claim = db.query<never, [string, string, number]>(`
    INSERT INTO claims (key_hash, content_hash, claimed_at) VALUES (?, ?, ?)
    ON CONFLICT(key_hash) DO UPDATE SET claimed_at = excluded.claimed_at, retryable = 0
    WHERE claims.retryable = 1 AND claims.content_hash = excluded.content_hash
  `)
  const lookup = db.query<ClaimRow, [string]>(`
    SELECT content_hash AS contentHash, claimed_at AS claimedAt, settled_at AS settledAt,
      provider_message_id AS providerMessageId FROM claims WHERE key_hash = ?
  `)
  const settle = db.query<never, [number, string | null, string]>(`
    UPDATE claims SET settled_at = ?, provider_message_id = ? WHERE key_hash = ?
  `)
  const release = db.query<never, [string]>("UPDATE claims SET retryable = 1 WHERE key_hash = ?")
  const pending = new Set<string>()
  let stopped = false

  async function submit({ keyHash, message }: Notification): Promise<Reply> {
    if (stopped) return { status: "indeterminate" }
    const contentHash = hash(message)
    const claimedAt = Date.now()
    if (claim.run(keyHash, contentHash, claimedAt).changes === 0) {
      const row = lookup.get(keyHash)
      if (!row) return { status: "indeterminate" }
      return row.contentHash === contentHash ? receipt(row, pending.has(keyHash)) : { status: "conflict" }
    }

    // The durable default is unknown before send, including a crash between claim and submission.
    pending.add(keyHash)
    try {
      let result: string | null
      try {
        result = await send(message)
      } catch (error) {
        if (error instanceof FamilyNotificationNotSubmitted) {
          if (stopped) return { status: "indeterminate" }
          release.run(keyHash)
          return { status: "unavailable" }
        }
        result = null
      }
      const providerMessageId = providerId(result) ? result : null
      const settledAt = Date.now()
      if (stopped) return receipt({ contentHash, claimedAt, settledAt: null, providerMessageId: null }, false)
      settle.run(settledAt, providerMessageId, keyHash)
      return receipt({ contentHash, claimedAt, settledAt, providerMessageId }, false)
    } finally {
      pending.delete(keyHash)
    }
  }

  async function fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (request.method !== "POST" || url.pathname !== FAMILY_NOTIFY_PATH || url.search) {
      return Response.json({ status: "invalid" }, { status: 404 })
    }
    const body: unknown = await request.json().catch(() => undefined)
    const notification = parseNotification(body)
    if (!notification) return Response.json({ status: "invalid" }, { status: 400 })
    const reply = await submit(notification)
    const status = "claimedAt" in reply ? (reply.status === "in_flight" ? 202 : 200) : REJECTION_STATUS[reply.status]
    return Response.json(reply, { status })
  }

  const previous = lstatSync(socketPath, { throwIfNoEntry: false })
  if (previous) {
    if (!previous.isSocket() || previous.uid !== process.getuid?.()) {
      throw new NotificationStartupError("Refusing to replace an unowned family notification socket path")
    }
    unlinkSync(socketPath)
  }
  const server = Bun.serve({
    unix: socketPath,
    development: false,
    maxRequestBodySize: MAX_BODY_BYTES,
    fetch,
    error: () => Response.json({ status: "indeterminate" }, { status: REJECTION_STATUS.indeterminate }),
  })
  try {
    chmodSync(socketPath, 0o600)
  } catch (error) {
    void server.stop(true)
    throw error
  }
  return {
    stop() {
      if (stopped) return
      stopped = true
      void server.stop(true)
      try {
        db.close()
      } finally {
        lease.close()
      }
    },
  }
}
