import { Database } from "bun:sqlite"
import { closeSync, constants } from "node:fs"
import { join } from "node:path"
import type { InboundRequest } from "../relay/types"
import { openPrivateFile } from "./dedicated-config"
import type { Picture } from "./dedicated-pictures"
import type { PictureSource } from "./dedicated-scope"

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
export const DAY_MS = 24 * HOUR_MS
/** How long the next plain message may be the answer to a question. */
const QUESTION_MS = 12 * HOUR_MS
/** What comes sooner was being typed already, for the other person: nobody has read the question by then. */
const READING_MS = 5_000

/** Baileys is no official client, and these are the two people's own accounts: a lot of messages could get one banned. */
export const SEND_LIMITS = {
  unasked: { hour: 6, day: 20, apartMs: MINUTE_MS },
  asked: { hour: 30, day: 100, apartMs: 0 },
} as const

/** The outbox id of the device's own question which of several questions a message answers. The relay's never hold a colon. */
export const WHICH = "which:"

/** WhatsApp's code for an account it has restricted. */
export const RESTRICTED_CODE = 463

export type SentKind = "reply" | "notice" | "message"
/** "sending" also stands for an unknown outcome: a crash can come after WhatsApp took the message and before it said so. */
export type SentState = "sending" | "confirmed" | "refused" | "restricted"
export type Hold = { readonly reason: "limit" | "restricted"; readonly until: number }
export type SentMessage = {
  readonly outboxId: string
  readonly messageId: string
  readonly chat: string
  readonly kind: SentKind
  readonly asks: boolean
  readonly at: number
}
/** `told`: the relay has taken the message's id. */
export type SentRow = { readonly outboxId: string; readonly messageId: string; readonly state: SentState; readonly told: number }

/** What a plain message may be answering. */
export type Asked = { readonly kind: "nothing" } | { readonly kind: "one"; readonly messageId: string } | { readonly kind: "several" }
type QuestionRow = { readonly messageId: string; readonly passed: number; readonly at: number }

/** A message for the AI. Without a `request` it is one that could answer several questions: the person is asked which. */
export type InboxItem = {
  readonly eventId: string
  readonly chat: string
  /** The id its writer had on the wire, and what they typed, to quote it. */
  readonly participant: string
  readonly typed: string
  readonly postedAt: number
  readonly request: InboundRequest | undefined
}
type InboxRow = Omit<InboxItem, "request"> & { readonly request: string | null }
/** A picture of a message for the AI that is still to be fetched, and the message's text once it is or turns out too big. Until then the text says that it couldn't be. */
export type AwaitedPicture = { readonly source: PictureSource; readonly fetched: string; readonly tooBig: string }
export type Quoted = Pick<InboxItem, "eventId" | "participant" | "typed">

const SENT_COLUMNS = "outbox_id AS outboxId, message_id AS messageId, state, told"
const INBOX_COLUMNS = "event_id AS eventId, chat, participant, typed, posted_at AS postedAt, request"

/** What a device has sent, and what it was sent for the AI. It outlives the process, so a restart repeats and loses nothing. */
export class DeviceStore {
  private readonly database: Database
  /** The message that is being sent right now: nobody can have read it yet. */
  private underWay: string | undefined

  constructor(directory: string) {
    const path = join(directory, "device.sqlite")
    closeSync(openPrivateFile(path, constants.O_CREAT | constants.O_RDWR))
    this.database = new Database(path, { strict: true })
    try {
      this.database.run("PRAGMA journal_mode = DELETE")
      this.database.run("PRAGMA synchronous = EXTRA")
      this.database.run(`CREATE TABLE IF NOT EXISTS sent (
        outbox_id TEXT PRIMARY KEY NOT NULL,
        message_id TEXT NOT NULL UNIQUE,
        chat TEXT NOT NULL,
        kind TEXT NOT NULL,
        asks INTEGER NOT NULL,
        at INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'sending',
        told INTEGER NOT NULL DEFAULT 0,
        answered INTEGER NOT NULL DEFAULT 0,
        passed INTEGER NOT NULL DEFAULT 0
      )`)
      this.database.run("CREATE INDEX IF NOT EXISTS sent_at ON sent (at)")
      this.database.run(`CREATE TABLE IF NOT EXISTS inbox (
        place INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        chat TEXT NOT NULL,
        participant TEXT NOT NULL,
        typed TEXT NOT NULL,
        posted_at INTEGER NOT NULL,
        request TEXT,
        done INTEGER NOT NULL DEFAULT 0
      )`)
      this.database.run("CREATE TABLE IF NOT EXISTS pictures (event_id TEXT PRIMARY KEY NOT NULL, awaited TEXT NOT NULL)")
    } catch (error) {
      this.database.close()
      throw error
    }
  }

  /** All of it or nothing. */
  atomically<T>(work: () => T): T {
    return this.database.transaction(work).immediate()
  }

  sent(outboxId: string): SentRow | null {
    return this.database.query<SentRow, [string]>(`SELECT ${SENT_COLUMNS} FROM sent WHERE outbox_id = ?`).get(outboxId)
  }

  /** The message of this device's own with this id. */
  sentAs(chat: string, messageId: string): SentRow | null {
    return this.database.query<SentRow, [string, string]>(`SELECT ${SENT_COLUMNS} FROM sent WHERE chat = ? AND message_id = ?`).get(chat, messageId)
  }

  /**
   * What keeps a message of this kind back for now. Once WhatsApp has restricted the account, every message nobody asked
   * for makes that worse. An answer may still go through, because there the person wrote first, unless one was refused too.
   */
  held(kind: SentKind, now: number): Hold | undefined {
    const unasked = kind === "message"
    const today = this.database.query<{ readonly at: number; readonly kind: SentKind; readonly state: SentState }, [number]>(
      "SELECT at, kind, state FROM sent WHERE at > ? ORDER BY at DESC").all(now - DAY_MS)
    const restricted = today.find((sent) => sent.state === "restricted" && (unasked || sent.kind !== "message"))
    if (restricted) return { reason: "restricted", until: restricted.at + DAY_MS }
    const { hour, day, apartMs } = unasked ? SEND_LIMITS.unasked : SEND_LIMITS.asked
    const times = today.filter((sent) => (sent.kind === "message") === unasked).map(({ at }) => at)
    const after = (count: number, ms: number): number => (times[count - 1] ?? -Infinity) + ms
    const until = Math.max(after(1, apartMs), after(hour, HOUR_MS), after(day, DAY_MS))
    if (until > now) return { reason: "limit", until }
  }

  /** Until when no message goes out because WhatsApp has restricted the account. */
  restrictedUntil(now: number): number | undefined {
    const hold = this.held("message", now)
    return hold?.reason === "restricted" ? hold.until : undefined
  }

  begin({ outboxId, messageId, chat, kind, asks, at }: SentMessage): void {
    this.database.run("INSERT INTO sent (outbox_id, message_id, chat, kind, asks, at) VALUES (?, ?, ?, ?, ?, ?)", [outboxId, messageId, chat, kind, asks ? 1 : 0, at])
    this.underWay = messageId
  }

  /**
   * What became of a message. WhatsApp says so right away, or a phone does later, or somebody answers it. The first word
   * counts. A restriction lasts from the moment it is heard of, and a message was out at the latest when WhatsApp took it.
   */
  learn(messageId: string, state: Exclude<SentState, "sending">, now: number): void {
    const since = state === "restricted" || messageId === this.underWay ? now : 0
    if (messageId === this.underWay) this.underWay = undefined
    this.database.run("UPDATE sent SET state = ?, at = max(at, ?) WHERE message_id = ? AND state = 'sending'", [state, since, messageId])
  }

  /** The send is over, whatever came of it. */
  sendOver(): void {
    this.underWay = undefined
  }

  /** The oldest message that arrived without the relay knowing it. */
  untold(): SentRow | null {
    return this.database.query<SentRow, [string]>(
      `SELECT ${SENT_COLUMNS} FROM sent WHERE state = 'confirmed' AND told = 0 AND outbox_id NOT LIKE ? ORDER BY at, rowid LIMIT 1`).get(`${WHICH}%`)
  }

  toldRelay(outboxId: string): void {
    this.database.run("UPDATE sent SET told = 1 WHERE outbox_id = ?", [outboxId])
  }

  /** Only for a message that is known not to have left. */
  release(outboxId: string): void {
    this.database.run("DELETE FROM sent WHERE outbox_id = ? AND state = 'sending'", [outboxId])
  }

  /**
   * A human wrote in this chat at `at`. Says what that may be the answer to; nothing written later can be it, because
   * only the first message after a question counts.
   */
  passQuestions(chat: string, at: number): { readonly asked: Asked; readonly passed: readonly string[] } {
    // WhatsApp dates a message to the second.
    const second = Math.floor(at / 1_000) * 1_000
    const open = this.database.query<QuestionRow, [string, string, number, number]>(`SELECT message_id AS messageId, passed, at FROM sent
      WHERE chat = ? AND message_id <> ? AND asks = 1 AND answered = 0 AND state IN ('sending', 'confirmed') AND at < ? AND at > ? ORDER BY at, rowid`)
      .all(chat, this.underWay ?? "", second + 1_000, at - QUESTION_MS)
    const passed = open.filter((question) => question.passed === 0).map(({ messageId }) => messageId)
    for (const messageId of passed) this.database.run("UPDATE sent SET passed = 1 WHERE message_id = ?", [messageId])
    const last = open.at(-1)
    if (!last || last.passed === 1 || at - last.at < READING_MS) return { asked: { kind: "nothing" }, passed }
    return { asked: open.length === 1 ? { kind: "one", messageId: last.messageId } : { kind: "several" }, passed }
  }

  /** What `passQuestions` took for a human message was none. */
  reopenQuestions(messageIds: readonly string[]): void {
    for (const messageId of messageIds) this.database.run("UPDATE sent SET passed = 0 WHERE message_id = ?", [messageId])
  }

  /** False when it is there already. */
  keep({ eventId, chat, participant, typed, postedAt, request }: InboxItem): boolean {
    return this.database.run("INSERT OR IGNORE INTO inbox (event_id, chat, participant, typed, posted_at, request) VALUES (?, ?, ?, ?, ?, ?)",
      [eventId, chat, participant, typed, postedAt, request ? JSON.stringify(request) : null]).changes === 1
  }

  awaitPicture(eventId: string, picture: AwaitedPicture): void {
    this.database.run("INSERT OR IGNORE INTO pictures (event_id, awaited) VALUES (?, ?)", [eventId, JSON.stringify(picture)])
  }

  awaitedPicture(eventId: string): AwaitedPicture | undefined {
    const row = this.database.query<{ readonly awaited: string }, [string]>("SELECT awaited FROM pictures WHERE event_id = ?").get(eventId)
    if (row) return JSON.parse(row.awaited)
  }

  /** What became of a message's picture. From here on the message can go to the relay. */
  pictureOver({ eventId, request }: InboxItem, { fetched, tooBig }: AwaitedPicture, outcome: Picture | "too-big" | "failed"): void {
    const changes = outcome === "failed" ? {} : outcome === "too-big" ? { text: tooBig } : { text: fetched, picture: outcome }
    this.atomically(() => {
      this.database.run("UPDATE inbox SET request = ? WHERE event_id = ?", [JSON.stringify({ ...request, ...changes }), eventId])
      this.database.run("DELETE FROM pictures WHERE event_id = ?", [eventId])
    })
  }

  has(eventId: string): boolean {
    return this.database.query("SELECT 1 FROM inbox WHERE event_id = ?").get(eventId) !== null
  }

  /** What the relay has not taken yet, oldest first. */
  forRelay(): (InboxItem & { readonly request: InboundRequest })[] {
    return this.database.query<InboxRow & { readonly request: string }, []>(
      `SELECT ${INBOX_COLUMNS} FROM inbox WHERE done = 0 AND request IS NOT NULL ORDER BY place`).all().map((row) => ({ ...row, request: JSON.parse(row.request) }))
  }

  nextUnclear(): InboxItem | undefined {
    const row = this.database.query<InboxRow, []>(`SELECT ${INBOX_COLUMNS} FROM inbox WHERE done = 0 AND request IS NULL ORDER BY place LIMIT 1`).get()
    if (row) return { ...row, request: undefined }
  }

  settle(eventId: string): void {
    this.database.run("UPDATE inbox SET done = 1 WHERE event_id = ?", [eventId])
  }

  /** The relay took it. What it answers needs no other answer. */
  accepted({ eventId, chat, request }: InboxItem): void {
    this.atomically(() => {
      this.settle(eventId)
      if (request?.replyToEventId) this.database.run("UPDATE sent SET answered = 1 WHERE chat = ? AND message_id = ?", [chat, request.replyToEventId])
    })
  }

  quoted(chat: string, eventId: string): Quoted | undefined {
    return this.database.query<Quoted, [string, string]>("SELECT event_id AS eventId, participant, typed FROM inbox WHERE chat = ? AND event_id = ?").get(chat, eventId) ?? undefined
  }

  /** An answer can come up to a day later and quotes the message then. After that, nothing needs its text. */
  forget(now: number): void {
    this.database.run("DELETE FROM pictures WHERE event_id IN (SELECT event_id FROM inbox WHERE done = 1)")
    this.database.run("DELETE FROM inbox WHERE done = 1 AND posted_at < ?", [now - 2 * DAY_MS])
  }

  [Symbol.dispose](): void {
    this.database.close()
  }
}
