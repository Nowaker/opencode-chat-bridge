import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { RelayClient, RelayError } from "../../src/relay/client"
import type { OutboxItem } from "../../src/relay/types"
import type { DedicatedConfig } from "../../src/whatsapp/dedicated-config"
import { DedicatedOutbound, SendPause } from "../../src/whatsapp/dedicated-outbound"
import type { Outgoing, SendOutcome } from "../../src/whatsapp/dedicated-provider"
import { DAY_MS, DeviceStore } from "../../src/whatsapp/dedicated-store"
import { SentLogError } from "../../src/whatsapp/sent-log"
import type { SentLine } from "../../src/whatsapp/sent-log"
import { anna, ben, cleo, deviceConfig, groupJid, notesJid } from "../support/whatsapp-device"

const start = 1_800_000_000_000
const MINUTE = 60_000
const item = { outboxId: "obx_1", txnId: "", roomId: ben.jid, threadRootId: "", replyToEventId: "", text: "bring the keys", kind: "message", session: "ses_made_up" } satisfies OutboxItem

let directory: string
let store: DeviceStore
let now: number
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "wa-out-"))
  store = new DeviceStore(directory)
  now = start
})
afterEach(() => {
  store[Symbol.dispose]()
  rmSync(directory, { recursive: true })
})

/** One connection's sending side. `outcome`: what becomes of a message once it may leave; without one the process dies there. */
function device({ group, notes, polling, stop = new AbortController(), pause = new SendPause() }: {
  group?: DedicatedConfig["group"]; notes?: DedicatedConfig["notes"]; polling?: Pick<RelayClient, "outbox">; stop?: AbortController; pause?: SendPause
} = {}) {
  const waits: number[] = []
  let lookUps = 0
  const sends: Omit<Outgoing, "commit">[] = []
  const lines: SentLine[] = []
  const settled: unknown[] = []
  const statuses: string[] = []
  const offers: unknown[][] = []
  const fake = { outcome: { kind: "confirmed" } as SendOutcome | "crash", logFails: false, relayFails: false, beforeAnswer: (): void => {} }
  const settle = (...call: unknown[]): void => {
    if (fake.relayFails) throw new RelayError("nobody there")
    settled.push(call)
  }
  const outbound = new DedicatedOutbound(deviceConfig(directory, { ...(group && { group }), ...(notes && { notes }) }), {
    signal: stop.signal,
    provider: {
      async send({ commit, ...message }) {
        lookUps++
        const { outcome } = fake
        if (outcome !== "crash" && (outcome.kind === "not-sent" || outcome.kind === "unconfirmed" || outcome.kind === "unavailable")) return outcome
        try {
          commit(`M${sends.length + 1}`)
        } catch {
          return { kind: "not-sent" }
        }
        sends.push(message)
        if (outcome === "crash") throw new Error("the process is gone")
        fake.beforeAnswer()
        return outcome
      },
    },
  }, {
    store, now: () => now, pause, status: (status) => statuses.push(status),
    async wait(ms) {
      if (ms <= 0) return
      waits.push(ms)
      now += ms
    },
    log: { append(line) { if (fake.logFails) throw new SentLogError(); lines.push(line) } },
    relay: {
      async ack(...call) { settle("ack", ...call) },
      async nack(...call) { settle("nack", ...call) },
      async markUncertain(...call) { settle("uncertain", ...call) },
    },
    polling: polling ?? { async outbox() {
      const items = offers.shift()
      if (!items) stop.abort()
      return { items: (items ?? []) as OutboxItem[], typingRooms: [] }
    } },
  })
  return { lookUps: () => lookUps, waits, sends, lines, settled, statuses, offers, fake, outbound, deliver: (value: unknown) => outbound.deliver(value) }
}
function restart(): void {
  store[Symbol.dispose]()
  store = new DeviceStore(directory)
}
const notSent = (error: string, definite: boolean, more: { refusalReason?: string; retryAt?: number } = {}): unknown[] =>
  ["nack", "obx_1", error, definite, undefined, { refusalReason: undefined, retryAt: undefined, ...more }]

describe("an item the relay offers", () => {
  test("goes out once, marked, and into the log without its text", async () => {
    const f = device()
    await f.deliver(item)
    await f.deliver(item)
    expect(f.sends).toEqual([{ chat: ben.jid, text: "[AI] bring the keys", quoted: undefined }])
    expect(f.lines).toEqual([{ chat: ben.jid, id: "M1", at: start, kind: "message", session: "ses_made_up" }])
    expect(f.settled).toEqual([["ack", "obx_1", "M1"], ["ack", "obx_1", "M1"]])
    expect(store.sent("obx_1")?.told).toBe(1)
  })

  test("quotes the message it answers while that is still known", async () => {
    const f = device()
    store.keep({ eventId: "ASK", chat: ben.jid, participant: ben.lid, typed: "!oc when", postedAt: start, request: undefined })
    await f.deliver({ ...item, kind: "reply", replyToEventId: "ASK" })
    await f.deliver({ ...item, kind: "reply", replyToEventId: "LONG-AGO", outboxId: "obx_2" })
    expect(f.sends.map(({ quoted }) => quoted)).toEqual([{ eventId: "ASK", participant: ben.lid, typed: "!oc when" }, undefined])
  })

  test.each([
    ["another chat", { roomId: cleo.jid }], ["the person's other id", { roomId: ben.lid }], ["a group that is not pinned", { roomId: groupJid }], ["a thread", { threadRootId: "X" }],
    ["another kind", { kind: "attention" }], ["no text", { text: " " }], ["only the mark", { text: "[AI] " }], ["an id that is none", { replyToEventId: "no id" }],
    ["no session", { session: undefined }], ["an odd question", { asks: "yes" }],
  ])("with %s is refused for good", async (_name, change) => {
    const f = device()
    await f.deliver({ ...item, ...change })
    expect([f.sends, f.settled]).toEqual([[], [notSent("invalid item", true, { refusalReason: "invalid-item" })]])
  })

  test("nobody asked for stays out of a group its owner is alone in", async () => {
    const f = device({ group: { jid: groupJid, reads: "account" } })
    await f.deliver({ ...item, roomId: groupJid })
    await f.deliver({ ...item, roomId: groupJid, outboxId: "obx_2", kind: "reply" })
    expect(f.settled).toEqual([notSent("invalid item", true, { refusalReason: "invalid-item" }), ["ack", "obx_2", "M1"]])
  })

  test("answers go to the notes group and quote the note, and nothing nobody asked for does", async () => {
    const f = device({ group: { jid: groupJid, reads: "person" }, notes: { jid: notesJid } })
    store.keep({ eventId: "NOTE", chat: notesJid, participant: anna.lid, typed: "fix the clock", postedAt: start, request: undefined })
    await f.deliver({ ...item, roomId: notesJid })
    await f.deliver({ ...item, roomId: notesJid, outboxId: "obx_2", kind: "reply", replyToEventId: "NOTE" })
    await f.deliver({ ...item, roomId: notesJid, outboxId: "obx_3", kind: "notice" })
    expect(f.settled).toEqual([notSent("invalid item", true, { refusalReason: "invalid-item" }), ["ack", "obx_2", "M1"], ["ack", "obx_3", "M2"]])
    expect(f.sends[0]).toEqual({ chat: notesJid, text: "[AI] bring the keys", quoted: { eventId: "NOTE", participant: anna.lid, typed: "fix the clock" } })
  })

  test("without an id of its own cannot even be refused", async () => {
    const f = device()
    for (const value of [null, {}, { ...item, outboxId: "which:X" }]) await f.deliver(value)
    expect([f.sends, f.settled]).toEqual([[], []])
  })
})

describe("nothing is sent twice", () => {
  test("after a crash once the message could leave: it stays uncertain, with the id it would have", async () => {
    const before = device()
    before.fake.outcome = "crash"
    await before.deliver(item).catch(() => {})
    expect(before.settled).toEqual([])
    restart()
    const after = device()
    await after.deliver(item)
    await after.deliver(item)
    expect([after.sends, after.settled]).toEqual([[], [["uncertain", "obx_1", "M1"], ["uncertain", "obx_1", "M1"]]])
  })

  test("without an answer from WhatsApp", async () => {
    const f = device()
    f.fake.outcome = { kind: "uncertain" }
    await f.deliver(item)
    f.fake.outcome = { kind: "confirmed" }
    await f.deliver(item)
    expect([f.sends.length, f.settled, f.statuses]).toEqual([1, [["uncertain", "obx_1", "M1"], ["uncertain", "obx_1", "M1"]], ["send-uncertain"]])
  })

  test("and it did arrive when a phone said so before WhatsApp did", async () => {
    const f = device()
    f.fake.outcome = { kind: "uncertain" }
    f.fake.beforeAnswer = () => store.learn("M1", "confirmed", now)
    await f.deliver(item)
    expect([f.settled, f.statuses]).toEqual([[["ack", "obx_1", "M1"]], []])
  })

  test("when the relay did not hear that it was: it hears it again after a restart", async () => {
    const before = device()
    before.fake.relayFails = true
    await before.deliver(item)
    expect([before.statuses, store.sent("obx_1")?.told]).toEqual([["relay-settlement-error"], 0])
    restart()
    const after = device()
    await after.deliver(item)
    expect([after.sends, after.settled]).toEqual([[], [["ack", "obx_1", "M1"]]])
  })

  test("after WhatsApp refused it", async () => {
    const f = device()
    f.fake.outcome = { kind: "refused", code: 479 }
    await f.deliver(item)
    f.fake.outcome = { kind: "confirmed" }
    await f.deliver(item)
    expect([f.sends.length, f.settled]).toEqual([1, [notSent("WhatsApp refused the message (code 479)", true), notSent("WhatsApp refused the message", true)]])
  })
})

describe("what surely did not leave can go out later", () => {
  test("the line was down, or WhatsApp did not say who is there", async () => {
    const f = device()
    f.fake.outcome = { kind: "not-sent" }
    await f.deliver(item)
    f.fake.outcome = { kind: "unconfirmed" }
    now += MINUTE
    await f.deliver(item)
    f.fake.outcome = { kind: "confirmed" }
    now += MINUTE
    await f.deliver(item)
    expect(f.settled).toEqual([notSent("not sent", false), notSent("WhatsApp did not say who the chat leads to", false), ["ack", "obx_1", "M1"]])
    expect(f.statuses).toEqual(["not-sent", "recipient-unconfirmed"])
  })

  test("the log could not be written", async () => {
    const f = device()
    f.fake.logFails = true
    await f.deliver(item)
    expect([f.sends, f.statuses, store.sent("obx_1")]).toEqual([[], ["sent-log-error"], null])
    f.fake.logFails = false
    now += MINUTE
    await f.deliver(item)
    expect(f.settled).toEqual([notSent("the log of sent messages cannot be written", false), ["ack", "obx_1", "M1"]])
  })

  test("the chat leads to somebody else", async () => {
    const f = device()
    f.fake.outcome = { kind: "unavailable", reason: "somebody else" }
    await f.deliver(item)
    expect([f.settled, f.statuses, store.sent("obx_1")]).toEqual([[notSent("somebody else", true, { refusalReason: "chat-unavailable" })], ["chat-unavailable"], null])
  })
})

describe("limits", () => {
  test("hold a second message back, also after a restart, and name the time", async () => {
    store.begin({ outboxId: "obx_0", messageId: "M0", chat: ben.jid, kind: "message", asks: false, at: now })
    restart()
    now += 1_000
    const f = device()
    await f.deliver(item)
    expect([f.sends, f.settled, f.statuses]).toEqual([[], [notSent("send limit reached", false, { refusalReason: "send-limit", retryAt: start + MINUTE })], ["send-limit"]])
    now = start + MINUTE
    await f.deliver(item)
    expect(f.sends).toHaveLength(1)
  })

  test("after WhatsApp restricted the account only answers are still tried", async () => {
    const f = device()
    f.fake.outcome = { kind: "refused", code: 463 }
    await f.deliver({ ...item, outboxId: "obx_0" })
    const refused = ["nack", "obx_0", "WhatsApp refused the message (code 463)", true, undefined, { refusalReason: "account-restricted", retryAt: start + DAY_MS }]
    expect(f.settled).toEqual([refused])
    now += 60 * MINUTE
    await f.deliver(item)
    expect(f.settled.at(-1)).toEqual(notSent("WhatsApp restricted this account (code 463)", false, { refusalReason: "account-restricted", retryAt: start + DAY_MS }))
    await f.deliver({ ...item, outboxId: "obx_2", kind: "reply" })
    await f.deliver({ ...item, outboxId: "obx_3", kind: "reply" })
    expect(f.sends).toHaveLength(2)
    expect(f.statuses).toEqual(["send-refused", "account-restricted", "send-refused", "account-restricted"])
    // The refused one is told the same again, and after a day without a time.
    now = start + 2 * DAY_MS
    await f.deliver({ ...item, outboxId: "obx_0" })
    expect(f.settled.at(-1)).toEqual([...refused.slice(0, 5), { refusalReason: "account-restricted", retryAt: undefined }])
  })
})

describe("asking back", () => {
  const unclear = { eventId: "WHICH", chat: ben.jid, participant: ben.lid, typed: "Yes.", postedAt: start, request: undefined }

  test("once, as an answer to the message that was unclear, and the relay hears nothing of it", async () => {
    const f = device()
    store.keep(unclear)
    f.offers.push([], [])
    await f.outbound.poll()
    expect(f.sends).toEqual([{ chat: ben.jid, text: "[AI] More than one of my questions is open. Please press Reply on the one you mean and answer there.", quoted: { eventId: "WHICH", participant: ben.lid, typed: "Yes." } }])
    expect(f.lines).toMatchObject([{ kind: "notice", session: "" }])
    expect([f.settled, store.nextUnclear()]).toEqual([[], undefined])
  })

  test("not a second time after a crash, and again when it did not get out", async () => {
    store.keep(unclear)
    const before = device()
    before.fake.outcome = { kind: "not-sent" }
    before.offers.push([], [])
    await before.outbound.poll()
    expect(store.nextUnclear()?.eventId).toBe("WHICH")
    const crashing = device()
    crashing.fake.outcome = "crash"
    await crashing.outbound.poll().catch(() => {})
    expect(crashing.sends).toHaveLength(1)
    restart()
    const after = device()
    await after.outbound.poll()
    expect([after.sends, store.nextUnclear()]).toEqual([[], undefined])
  })
})

describe("after a try that came to nothing", () => {
  test("the device waits before it asks for work again, longer each time, and starts over after a success", async () => {
    const pause = new SendPause()
    const f = device({ pause })
    f.fake.outcome = { kind: "unconfirmed" }
    f.offers.push(...Array.from({ length: 9 }, () => [item, { ...item, outboxId: "obx_2" }]))
    await f.outbound.poll()
    expect(f.waits).toEqual([5, 10, 20, 40, 80, 160, 320, 600, 600].map((seconds) => seconds * 1_000))
    // Only the first item of each offer asks WhatsApp anything; the other is given back.
    expect([f.lookUps(), f.settled.length]).toEqual([9, 18])

    // The next connection keeps the pause.
    pause.extend(now)
    const next = device({ pause })
    next.offers.push([item])
    await next.outbound.poll()
    expect([next.waits, next.settled]).toEqual([[600_000], [["ack", "obx_1", "M1"]]])
    pause.extend(now)
    expect(pause.until).toBe(now + 5_000)
  })

  test("a chat that leads elsewhere is no reason to wait", async () => {
    const f = device()
    f.fake.outcome = { kind: "unavailable", reason: "somebody else" }
    f.offers.push([item], [item])
    await f.outbound.poll()
    expect(f.waits).toEqual([])
  })
})

test("a relay that is away is mentioned once", async () => {
  const stop = new AbortController()
  let polls = 0
  const f = device({ stop, polling: { async outbox() {
    if (++polls === 3) stop.abort()
    if (polls < 3) throw new RelayError("nobody there")
    return { items: [], typingRooms: [] }
  } } })
  await f.outbound.poll()
  expect(f.statuses).toEqual(["outbox-error"])
})

test("the poll leaves room for the mark, so that a link that just fits reaches WhatsApp whole", async () => {
  const path = join(directory, "relay.sock")
  const stop = new AbortController()
  const link = "https://example.org/session/example"
  let polls = 0
  const server = Bun.serve({ unix: path, development: false, fetch(request) {
    if (++polls > 1) {
      stop.abort()
      return Response.json({ items: [], typingRooms: [] })
    }
    const budget = Number(new URL(request.url).searchParams.get("maxPresentationChars"))
    return Response.json({ items: [{ ...item, text: `${"x".repeat(budget - link.length - 1)} ${link}` }], typingRooms: [] })
  } })
  try {
    const f = device({ polling: new RelayClient(path), stop })
    await f.outbound.poll()
    expect(f.sends[0]?.text).toBe(`[AI] ${"x".repeat(4000 - "[AI] ".length - link.length - 1)} ${link}`)
  } finally {
    await server.stop(true)
  }
})
