import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DAY_MS, DeviceStore, SEND_LIMITS } from "../../src/whatsapp/dedicated-store"
import type { InboxItem, SentKind } from "../../src/whatsapp/dedicated-store"
import { SentLog, SentLogError } from "../../src/whatsapp/sent-log"

const chat = "15550002222@s.whatsapp.net"
const group = "12000000001@g.us"
const now = 1_800_000_000_000
const MINUTE = 60_000
const HOUR = 60 * MINUTE

let directory: string
let store: DeviceStore
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "wa-store-"))
  store = new DeviceStore(directory)
})
afterEach(() => {
  store[Symbol.dispose]()
  rmSync(directory, { recursive: true })
})
function restart(): void {
  store[Symbol.dispose]()
  store = new DeviceStore(directory)
}

let count = 0
function send(at: number, { kind = "message", asks = false, room = chat }: { kind?: SentKind; asks?: boolean; room?: string } = {}): string {
  const messageId = `M${++count}`
  store.begin({ outboxId: `obx_${messageId}`, messageId, chat: room, kind, asks, at })
  store.sendOver()
  return messageId
}

describe("what was sent", () => {
  test("a message keeps its id and its state across a restart, and only one without an outcome can be given back", () => {
    const [unknown, arrived] = [send(now), send(now)]
    store.learn(arrived, "confirmed", now)
    restart()
    expect(store.sent(`obx_${unknown}`)).toEqual({ outboxId: `obx_${unknown}`, messageId: unknown, state: "sending", told: 0 })
    expect(store.sentAs(chat, arrived)).toMatchObject({ state: "confirmed" })
    expect(store.sentAs(group, arrived)).toBeNull()
    store.toldRelay(`obx_${arrived}`)
    expect(store.sent(`obx_${arrived}`)?.told).toBe(1)
    store.release(`obx_${unknown}`)
    store.release(`obx_${arrived}`)
    expect([store.sent(`obx_${unknown}`), store.sent(`obx_${arrived}`)?.state]).toEqual([null, "confirmed"])
  })

  test("an answer proves that a message arrived, but takes no refusal back", () => {
    const [unknown, refused] = [send(now), send(now)]
    store.learn(refused, "restricted", now)
    for (const id of [unknown, refused]) store.learn(id, "confirmed", now)
    expect([store.sent(`obx_${unknown}`)?.state, store.sent(`obx_${refused}`)?.state]).toEqual(["confirmed", "restricted"])
  })

  test("the database is private", () => {
    expect(statSync(join(directory, "device.sqlite")).mode & 0o777).toBe(0o600)
  })
})

describe("limits", () => {
  test("messages nobody asked for keep a minute apart, also across a restart, and hold no answer back", () => {
    send(now)
    restart()
    expect(store.held("message", now + 1)).toEqual({ reason: "limit", until: now + MINUTE })
    expect(store.held("message", now + MINUTE)).toBeUndefined()
    expect([store.held("reply", now + 1), store.held("notice", now + 1)]).toEqual([undefined, undefined])
  })

  test.each([["message", SEND_LIMITS.unasked], ["reply", SEND_LIMITS.asked], ["notice", SEND_LIMITS.asked]] as const)("%s: only so many an hour and a day", (kind, { hour, day }) => {
    for (let index = 0; index < hour; index++) send(now + index * MINUTE, { kind })
    const last = now + (hour - 1) * MINUTE
    expect(store.held(kind, last + MINUTE)).toEqual({ reason: "limit", until: now + HOUR })
    expect(store.held(kind, now + HOUR)).toBeUndefined()
    for (let index = hour; index < day; index++) send(now + 2 * HOUR + index * 5 * MINUTE, { kind })
    expect(store.held(kind, now + DAY_MS - 1)).toMatchObject({ until: now + DAY_MS })
    expect(store.held(kind, now + DAY_MS)).toBeUndefined()
    // Each of the 200 writes is flushed to a disk that can be busy.
  }, 60_000)

  test("replies and notices count together", () => {
    for (let index = 0; index < SEND_LIMITS.asked.hour; index++) send(now + index, { kind: index % 2 ? "reply" : "notice" })
    expect(store.held("reply", now + MINUTE)).toMatchObject({ until: now + HOUR })
  })

  test("a restricted account sends nothing unasked for a day, and no answers either once one was refused", () => {
    // WhatsApp took half a minute to say so.
    store.learn(send(now - 30_000), "restricted", now)
    restart()
    expect(store.held("message", now + 2 * HOUR)).toEqual({ reason: "restricted", until: now + DAY_MS })
    expect(store.held("reply", now + 2 * HOUR)).toBeUndefined()
    store.learn(send(now + 3 * HOUR, { kind: "reply" }), "restricted", now)
    for (const kind of ["message", "reply", "notice"] as const) {
      expect(store.held(kind, now + 4 * HOUR)).toEqual({ reason: "restricted", until: now + 3 * HOUR + DAY_MS })
    }
    expect(store.held("message", now + 3 * HOUR + DAY_MS)).toBeUndefined()
  })
})

describe("what a plain message answers", () => {
  const asks = true
  test("the only open question, once", () => {
    const question = send(now, { asks })
    send(now + 1)
    expect(store.passQuestions(chat, now + MINUTE)).toEqual({ asked: { kind: "one", messageId: question }, passed: [question] })
    restart()
    expect(store.passQuestions(chat, now + 2 * MINUTE)).toEqual({ asked: { kind: "nothing" }, passed: [] })
  })

  test("nothing when no question is open: none asked, too old, asked later, in the other chat, answered or refused", () => {
    expect(store.passQuestions(chat, now).asked).toEqual({ kind: "nothing" })
    send(now - 12 * HOUR, { asks })
    send(now + 2_000, { asks })
    send(now - MINUTE, { asks, room: group })
    store.learn(send(now - MINUTE, { asks }), "refused", now)
    const answered = send(now - MINUTE, { asks })
    store.accepted({ ...item, request: { ...request, replyToEventId: answered } })
    expect(store.passQuestions(chat, now).asked).toEqual({ kind: "nothing" })
  })

  test("nothing within five seconds, when nobody has read the question yet, and nothing after that either", () => {
    const earlier = send(now - MINUTE, { asks })
    const question = send(now + 900, { asks })
    // WhatsApp leaves the milliseconds out, so this one can have been written after the question.
    expect(store.passQuestions(chat, now)).toEqual({ asked: { kind: "nothing" }, passed: [earlier, question] })
    expect(store.passQuestions(chat, now + MINUTE).asked).toEqual({ kind: "nothing" })
    store.reopenQuestions([question])
    store.accepted({ ...item, request: { ...request, replyToEventId: earlier } })
    expect(store.passQuestions(chat, now + 6_000).asked).toEqual({ kind: "one", messageId: question })
  })

  test("never a question that is still being sent, which stays open for its first answer, counted from when WhatsApp took it", () => {
    const earlier = send(now - MINUTE, { asks })
    store.begin({ outboxId: "obx_slow", messageId: "SLOW", chat, kind: "message", asks, at: now })
    // Written before anybody could see the new question, so it is about the earlier one.
    expect(store.passQuestions(chat, now + 10_000)).toEqual({ asked: { kind: "one", messageId: earlier }, passed: [earlier] })
    store.accepted({ ...item, request: { ...request, replyToEventId: earlier } })
    store.learn("SLOW", "confirmed", now + 12_000)
    store.sendOver()
    expect(store.passQuestions(chat, now + 11_000)).toEqual({ asked: { kind: "nothing" }, passed: [] })
    expect(store.passQuestions(chat, now + 20_000).asked).toEqual({ kind: "one", messageId: "SLOW" })
  })

  test("unclear with two open questions, and nothing once somebody wrote after the last of them", () => {
    send(now, { asks })
    send(now + MINUTE, { asks })
    expect(store.passQuestions(chat, now + 2 * MINUTE).asked).toEqual({ kind: "several" })
    expect(store.passQuestions(chat, now + 3 * MINUTE).asked).toEqual({ kind: "nothing" })
  })

  test("an unanswered question from before still makes it unclear", () => {
    send(now, { asks })
    store.passQuestions(chat, now + 1_000)
    send(now + MINUTE, { asks })
    expect(store.passQuestions(chat, now + 2 * MINUTE).asked).toEqual({ kind: "several" })
  })

  test("a question is open again when what came after it was no human message", () => {
    const question = send(now, { asks })
    store.reopenQuestions(store.passQuestions(chat, now + MINUTE).passed)
    expect(store.passQuestions(chat, now + 2 * MINUTE).asked).toEqual({ kind: "one", messageId: question })
  })
})

const request = { route: "whatsapp", eventId: "IN1", roomId: chat, threadRootId: "", sender: chat, postedAt: now, text: "yes", implicit: false } as const
const item = { eventId: "IN1", chat, participant: "19990002222@lid", typed: "!oc yes", postedAt: now, request } satisfies InboxItem

describe("what came for the AI", () => {
  test("waits for the relay in order, across a restart, and is kept once", () => {
    expect([store.keep(item), store.keep(item)]).toEqual([true, false])
    store.keep({ ...item, eventId: "UNCLEAR", request: undefined })
    store.keep({ ...item, eventId: "IN2", request: { ...request, eventId: "IN2" } })
    restart()
    expect(store.forRelay()[0]).toEqual(item)
    expect(store.nextUnclear()?.eventId).toBe("UNCLEAR")
    store.settle("IN1")
    store.settle("UNCLEAR")
    expect([store.forRelay().map(({ eventId }) => eventId), store.nextUnclear(), store.has("IN1")]).toEqual([["IN2"], undefined, true])
  })

  test("can be quoted for two days, and one still waiting is never forgotten", () => {
    store.keep(item)
    store.keep({ ...item, eventId: "WAITING" })
    store.settle("IN1")
    store.forget(now + 2 * DAY_MS)
    expect(store.quoted(chat, "IN1")).toEqual({ eventId: "IN1", participant: item.participant, typed: "!oc yes" })
    expect(store.quoted(group, "IN1")).toBeUndefined()
    store.forget(now + 2 * DAY_MS + 1)
    expect([store.quoted(chat, "IN1"), store.has("WAITING")]).toEqual([undefined, true])
  })
})

describe("the log of sent messages", () => {
  const line = { chat, id: "M1", at: now, kind: "message", session: "ses_made_up" } as const
  const written = { v: 1, account: "anna", chat, id: "M1", at: "2027-01-15T08:00:00.000Z", kind: "message", session: "ses_made_up" }
  const path = (): string => join(directory, "anna.jsonl")

  test("gets one line per message, readable for its group in spite of the umask", () => {
    const umask = process.umask(0o077)
    try {
      const log = new SentLog(path(), "anna")
      log.append(line)
      log.append({ ...line, id: "M2", kind: "notice", session: "" })
    } finally {
      process.umask(umask)
    }
    expect(readFileSync(path(), "utf8").split("\n")).toEqual([JSON.stringify(written), JSON.stringify({ ...written, id: "M2", kind: "notice", session: "" }), ""])
    expect(statSync(path()).mode & 0o7777).toBe(0o640)
  })

  test("starts a new line after one that was cut short", () => {
    writeFileSync(path(), `{"v":1,"acc`)
    new SentLog(path(), "anna").append(line)
    expect(readFileSync(path(), "utf8")).toBe(`{"v":1,"acc\n${JSON.stringify(written)}\n`)
  })

  test("refuses a symlink, a second name for another file and a folder that is not there", () => {
    const other = join(directory, "other")
    writeFileSync(other, "")
    chmodSync(other, 0o600)
    symlinkSync(other, path())
    expect(() => new SentLog(path(), "anna").append(line)).toThrow(SentLogError)
    linkSync(other, join(directory, "linked.jsonl"))
    expect(() => new SentLog(join(directory, "linked.jsonl"), "anna").append(line)).toThrow(SentLogError)
    expect(() => new SentLog(join(directory, "missing", "anna.jsonl"), "anna").append(line)).toThrow(SentLogError)
    expect([readFileSync(other, "utf8"), existsSync(join(directory, "missing"))]).toEqual(["", false])
  })
})
