import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { proto } from "baileys"
import type { WAMessage } from "baileys"
import { RelayError } from "../../src/relay/client"
import type { InboundRequest, InboundResponse } from "../../src/relay/types"
import type { DedicatedConfig, DeviceGroup } from "../../src/whatsapp/dedicated-config"
import { DedicatedInbound } from "../../src/whatsapp/dedicated-inbound"
import type { Picture } from "../../src/whatsapp/dedicated-pictures"
import { DAY_MS, DeviceStore, WHICH } from "../../src/whatsapp/dedicated-store"
import { anna, ben, cleo, deviceConfig, groupJid, notesJid } from "../support/whatsapp-device"

const start = 1_800_000_000_000
const MINUTE = 60_000
const owner = new Set([anna.jid, anna.lid])
type Content = WAMessage["message"]

let directory: string
let store: DeviceStore
let now: number
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "wa-in-"))
  store = new DeviceStore(directory)
  now = start
})
afterEach(() => {
  store[Symbol.dispose]()
  rmSync(directory, { recursive: true })
})

/** One device's reading side, and a relay that answers as told, "accepted" when nothing is left to say. */
function device(group?: DeviceGroup, notes?: DedicatedConfig["notes"]) {
  const calls: string[] = []
  const requests: InboundRequest[] = []
  const answers: (InboundResponse | RelayError)[] = []
  const acks: (RelayError | undefined)[] = []
  const statuses: string[] = []
  const fetched: [string, unknown][] = []
  const fetch = { outcome: { path: "/made/up.jpg", mimeType: "image/jpeg", bytes: 3, keptUntil: start + 7 * DAY_MS } as Picture | "too-big" | "failed" | "stop", until: Promise.resolve() }
  let stopped = (): void => {}
  let idle = (): void => {}
  const inbound = new DedicatedInbound(deviceConfig(directory, { ...(group && { group }), ...(notes && { notes }) }), {
    store, now: () => now, status: (status) => statuses.push(status),
    async pause(ms) {
      now += ms
      await new Promise((resolve) => setImmediate(resolve))
      if (store.forRelay().length === 0) idle()
    },
    pictures: {
      async fetch(eventId, source) {
        fetched.push([eventId, source])
        await fetch.until
        if (fetch.outcome !== "stop") return fetch.outcome
        stopped()
        return "failed"
      },
    },
    relay: {
      async inbound(request) {
        calls.push(`inbound ${request.eventId}`)
        const answer = answers.shift() ?? { state: "accepted" }
        if (answer instanceof Error) throw answer
        requests.push(request)
        return answer
      },
      async ack(outboxId, messageId) {
        calls.push(`ack ${outboxId} ${messageId}`)
        const failure = acks.shift()
        if (failure) throw failure
      },
    },
  })
  return {
    calls, requests, answers, acks, statuses, inbound, fetched, fetch,
    take(...messages: WAMessage[]): void { inbound.take({ type: "notify", messages }, owner) },
    /** What is waiting for the relay, without handing it over. */
    kept: () => store.forRelay().map(({ request }) => request),
    /** Hands over what there is, and stops. */
    async forward(): Promise<InboundRequest[]> {
      const stop = new AbortController()
      stopped = () => stop.abort()
      const done = Promise.withResolvers<void>()
      idle = done.resolve
      const forwarding = inbound.forward(stop.signal)
      while (!stop.signal.aborted && (store.forRelay().length > 0 || store.untold())) await new Promise((resolve) => setImmediate(resolve))
      stop.abort()
      await forwarding
      return requests
    },
  }
}

let count = 0
type How = { readonly id?: string; readonly at?: number; readonly from?: typeof ben; readonly key?: Partial<WAMessage["key"]> }
const seconds = (at: number): number => Math.floor(at / 1_000)
/** In the private chat, as Baileys hands it over. */
function message(content: Content, { id = `IN${++count}`, at = now, from = ben, key }: How = {}): WAMessage {
  const mine = from === anna
  return { key: { remoteJid: mine ? ben.lid : from.lid, remoteJidAlt: from.jid, fromMe: mine, id, participant: "", ...key }, message: content, messageTimestamp: seconds(at) }
}
function inGroup(content: Content, { from = ben, key, ...how }: How = {}): WAMessage {
  return message(content, { ...how, from, key: { remoteJid: groupJid, remoteJidAlt: undefined, participant: from.lid, participantAlt: from.jid, ...key } })
}
const said = (text: string): Content => ({ conversation: text })
const reply = (id: string, quoted: string, text: string): Content => ({ extendedTextMessage: { text, contextInfo: { stanzaId: id, participant: anna.jid, quotedMessage: { conversation: quoted } } } })
const unreadable = (id: string, how: How = {}): WAMessage => ({ ...message(undefined, { ...how, id }), messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT })

function sent(messageId: string, { asks = true, at = now - MINUTE, chat = ben.jid, outboxId = `obx_${messageId}`, state = "confirmed" }: { asks?: boolean; at?: number; chat?: string; outboxId?: string; state?: "confirmed" | "sending" } = {}): string {
  store.begin({ outboxId, messageId, chat, kind: "message", asks, at })
  store.sendOver()
  if (state === "confirmed") {
    store.learn(messageId, state, now)
    store.toldRelay(outboxId)
  }
  return messageId
}

const person: DeviceGroup = { jid: groupJid, reads: "person" }
const account: DeviceGroup = { jid: groupJid, reads: "account" }
const base = { route: "whatsapp", threadRootId: "", roomId: ben.jid, sender: ben.jid, postedAt: start, implicit: false } as const

describe("what is for the AI", () => {
  test("a command, a Reply, a reaction and the message after a question, each as the relay expects it", () => {
    const f = device()
    f.take(message(said("!oc  what is on today"), { id: "COMMAND" }))
    sent("Q1")
    f.take(message(said("At eight."), { id: "NEXT" }))
    f.take(message(reply("Q1", "[AI] when?", "No, at nine."), { id: "REPLY" }))
    f.take(message({ reactionMessage: { key: { id: "Q1", fromMe: true }, text: "👍" } }, { id: "REACTION" }))
    expect(f.kept()).toEqual([
      { ...base, eventId: "COMMAND", text: "what is on today" },
      { ...base, eventId: "NEXT", text: "At eight.", implicit: true, replyToEventId: "Q1" },
      { ...base, eventId: "REPLY", text: "No, at nine.", replyToEventId: "Q1" },
      { ...base, eventId: "REACTION", text: "👍", replyToEventId: "Q1", reaction: true },
    ])
  })

  const command: [string, Content, string][] = [
    ["capitalised by the keyboard", said("!Oc hello"), "hello"],
    ["on the next line", said("!oc\nhello"), "hello"],
    ["in a chat with disappearing messages", { ephemeralMessage: { message: { extendedTextMessage: { text: "!oc hello" } } } }, "hello"],
    ["with a link preview, as typed", { extendedTextMessage: { text: "!oc hello", title: "Page title", description: "!oc from the page" } }, "hello"],
    ["with the sender's key", { senderKeyDistributionMessage: { groupId: groupJid }, messageContextInfo: {}, conversation: "!oc hello" }, "hello"],
    ["edited before it was read", { editedMessage: { message: { conversation: "!oc hello" } } }, "hello"],
    ["as a Reply to a person", reply("HUMAN", "see you", "!oc hello"), "hello"],
    ["as a Reply to somebody's status", { extendedTextMessage: { text: "!oc hello", contextInfo: { stanzaId: "STATUS", remoteJid: "status@broadcast", quotedMessage: { conversation: "[AI] x" } } } }, "hello"],
    ["below a picture", { imageMessage: { caption: "!oc what is this" } }, "what is this\n(picture; its content isn't passed on)"],
    ["as long as one may be", said(`!oc ${"x".repeat(31_900)}`), "x".repeat(31_900)],
  ]
  test.each(command)("a command %s", (_name, content, text) => {
    const f = device()
    f.take(message(content, { id: "COMMAND" }))
    expect(f.kept()).toEqual([{ ...base, eventId: "COMMAND", text }])
  })

  test.each(["a", "字", "\n\"", "🔑"])("a long message of %j fits into a request to the relay, and says that it was cut", (letter) => {
    const f = device()
    f.take(message(said(`!oc x${letter.repeat(33_000)}y`)))
    const [request] = f.kept()
    expect(Buffer.byteLength(JSON.stringify(request))).toBeLessThan(65_536)
    expect(request?.text.length).toBeGreaterThan(10_000)
    // What the relay takes at most, the note included.
    expect(request?.text.length).toBeLessThanOrEqual(32_000)
    expect(request?.text).toMatch(/\n\(cut here; the whole message has \d+ characters\)$/)
    expect(request?.text.isWellFormed()).toBe(true)
  })

  test("a Reply to what the other device wrote, which only its mark tells, and !oc in a Reply adds nothing", () => {
    const f = device()
    f.take(message(reply("OTHER", "[AI] the other device's", "!oc yes"), { id: "R1" }), message(reply("HUMAN", "AI] no mark", "yes")))
    expect(f.kept()).toEqual([{ ...base, eventId: "R1", text: "yes", replyToEventId: "OTHER" }])
  })

  const types: [Content, string][] = [
    [{ audioMessage: { ptt: true, seconds: 14 } }, "(voice message, 0:14; its content isn't passed on)"],
    [{ audioMessage: { seconds: 125 } }, "(audio, 2:05; its content isn't passed on)"],
    [{ imageMessage: {} }, "(picture; its content isn't passed on)"],
    [{ videoMessage: { seconds: 5, caption: "Look" } }, "Look\n(video, 0:05; its content isn't passed on)"],
    [{ stickerMessage: {} }, "(sticker; its content isn't passed on)"],
    [{ documentWithCaptionMessage: { message: { documentMessage: { caption: "The bill" } } } }, "The bill\n(file; its content isn't passed on)"],
    [{ locationMessage: {} }, "(location; its content isn't passed on)"],
    [{ viewOnceMessageV2: { message: { imageMessage: {} } } }, "(picture; its content isn't passed on)"],
    [{ orderMessage: {} }, "(message of another kind; its content isn't passed on)"],
    [{ extendedTextMessage: { text: "from a friend", contextInfo: { isForwarded: true } } }, "(forwarded) from a friend"],
  ]
  test.each(types)("an answer without text says what came: %j", (content, text) => {
    const f = device()
    sent("Q1")
    f.take(message(content, { id: "NEXT" }))
    expect(f.kept()).toEqual([{ ...base, eventId: "NEXT", text, implicit: true, replyToEventId: "Q1" }])
  })

  test("a long forwarded answer still fits with the word that it was forwarded", () => {
    const f = device()
    sent("Q1")
    f.take(message({ extendedTextMessage: { text: "x".repeat(40_000), contextInfo: { isForwarded: true } } }))
    expect(f.kept()[0]?.text.startsWith("(forwarded) x")).toBe(true)
    expect(f.kept()[0]?.text.length).toBeLessThanOrEqual(32_000)
  })

  test("a voice message as a Reply", () => {
    const f = device()
    f.take(message({ audioMessage: { ptt: true, seconds: 3, contextInfo: { stanzaId: "OTHER", quotedMessage: { conversation: "[AI] when?" } } } }, { id: "VOICE" }))
    expect(f.kept()).toEqual([{ ...base, eventId: "VOICE", text: "(voice message, 0:03; its content isn't passed on)", replyToEventId: "OTHER" }])
  })

  test("the person goes by number or LID, from any of their devices", () => {
    const f = device()
    f.take(message(said("!oc 1"), { key: { remoteJid: ben.jid, remoteJidAlt: ben.lid } }), message(said("!oc 2"), { key: { remoteJid: ben.lid.replace("@", ":7@"), remoteJidAlt: undefined } }))
    expect(f.kept().map(({ text, sender, roomId }) => [text, sender, roomId])).toEqual([["1", ben.jid, ben.jid], ["2", ben.jid, ben.jid]])
  })

  test("up to a day old, in the order it was written, and each message once", () => {
    const f = device()
    f.inbound.take({ type: "append", messages: [
      message(said("!oc too old"), { at: now - DAY_MS }), message(said("!oc one"), { id: "ONE", at: now - DAY_MS + MINUTE }), message(said("!oc two"), { id: "TWO" }),
    ] }, owner)
    f.take(message(said("!oc one"), { id: "ONE" }))
    expect(f.kept().map(({ eventId }) => eventId)).toEqual(["ONE", "TWO"])
  })
})

describe("what is not", () => {
  const dropped: [string, WAMessage][] = [
    ["a plain message", message(said("see you"))],
    ["a trigger without a word boundary", message(said("!october"))],
    ["a blank command", message(said("!oc \n "))],
    ["a command somebody else wrote", message({ extendedTextMessage: { text: "!oc hello", contextInfo: { isForwarded: true } } })],
    ["the account's owner", message(said("!oc hello"), { from: anna })],
    ["a stranger", message(said("!oc hello"), { from: cleo })],
    ["a stranger with the person's number as a LID", message(said("!oc hello"), { key: { remoteJid: "15550002222@lid", remoteJidAlt: undefined } })],
    ["the person's LID with somebody else's number", message(said("!oc hello"), { key: { remoteJidAlt: cleo.jid } })],
    ["the other device", message(said("[AI] !oc hello"))],
    ["a group that is not pinned", inGroup(said("!oc hello"), { key: { remoteJid: "12000000009@g.us" } })],
    ["a status", message(said("!oc hello"), { key: { remoteJid: "status@broadcast", participant: ben.lid } })],
    ["a deletion", message({ protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE, key: { id: "X" } } })],
    ["an edit", message({ editedMessage: { message: { protocolMessage: { type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT, editedMessage: { conversation: "!oc hello" } } } } })],
    ["a reaction to a person's message", message({ reactionMessage: { key: { id: "HUMAN" }, text: "👍" } })],
    ["a message without a usable id", message(said("!oc hello"), { id: "no id" })],
    ["a message without a time", { ...message(said("!oc hello")), messageTimestamp: undefined }],
    ["nothing at all", message(undefined)],
  ]
  test.each(dropped)("%s is dropped without a trace", (_name, input) => {
    const f = device()
    f.take(input)
    expect([f.kept(), store.nextUnclear(), store.has(input.key.id ?? ""), f.statuses]).toEqual([[], undefined, false, []])
  })

  test("a message the phone hands over on request", () => {
    const f = device()
    f.inbound.take({ type: "notify", requestId: "ASKED", messages: [message(said("!oc hello"))] }, owner)
    expect(f.kept()).toEqual([])
  })

  test("a reaction taken back", () => {
    const f = device()
    sent("Q1")
    f.take(message({ reactionMessage: { key: { id: "Q1", fromMe: true }, text: "" } }))
    expect(f.kept()).toEqual([])
  })
})

describe("the message after a question", () => {
  test("is an answer only while nobody has written since, neither the person nor the owner", () => {
    for (const writer of [ben, anna]) {
      const f = device()
      sent(`Q-${writer.jid}`)
      f.take(message(said(writer === ben ? "!oc something else" : "I asked that"), { from: writer, id: `FIRST-${writer.jid}` }), message(said("At eight."), { id: `NEXT-${writer.jid}` }))
      expect(f.kept().filter(({ implicit }) => implicit)).toEqual([])
      now += 13 * 60 * MINUTE
    }
  })

  test("is still one after an AI message, a reaction or a deletion", () => {
    const f = device()
    sent("Q1")
    f.take(
      message(said("[AI] from the other device")), message({ reactionMessage: { key: { id: "HUMAN" }, text: "👍" } }),
      message({ protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE } }), message(said("At eight."), { id: "NEXT" }),
    )
    expect(f.kept()).toMatchObject([{ eventId: "NEXT", implicit: true }])
  })

  test("is none when it is a Reply to a person", () => {
    const f = device()
    sent("Q1")
    f.take(message(reply("HUMAN", "see you", "yes")), message(said("At eight.")))
    expect(f.kept()).toEqual([])
  })

  test("asks back once when it could answer two questions", () => {
    const f = device()
    sent("Q1")
    sent("Q2")
    f.take(message(said("Yes."), { id: "WHICH" }), message(said("Hello?")))
    expect(f.kept()).toEqual([])
    expect(store.nextUnclear()).toMatchObject({ eventId: "WHICH", typed: "Yes." })
    store.settle("WHICH")
    expect(store.nextUnclear()).toBeUndefined()
  })

  test("a Reply to that question asks again, because it says no more", () => {
    const f = device()
    sent("W1", { outboxId: `${WHICH}WHICH`, asks: false })
    f.take(message(reply("W1", "[AI] More than one of my questions", "the first"), { id: "AGAIN" }))
    expect([f.kept(), store.nextUnclear()?.eventId]).toEqual([[], "AGAIN"])
  })

  test("counts from its own place when it had to be asked for a second time", () => {
    const f = device()
    sent("Q1")
    f.take(unreadable("FIRST"), message(said("And bring milk."), { id: "SECOND" }), message(said("At eight."), { id: "FIRST" }))
    expect(f.kept()).toMatchObject([{ eventId: "FIRST", text: "At eight.", implicit: true, replyToEventId: "Q1" }])
  })

  test("an unreadable message that turns out to be the AI's does not end the wait", () => {
    const f = device()
    sent("Q1")
    f.take(unreadable("AI"), message(said("[AI] from the other device"), { id: "AI" }), message(said("At eight."), { id: "NEXT" }))
    expect(f.kept()).toMatchObject([{ eventId: "NEXT", implicit: true }])
  })

  test("nor does it open a question again that somebody has written after", () => {
    const f = device()
    sent("Q1")
    f.take(unreadable("AI"), message(said("private")), message(said("[AI] from the other device"), { id: "AI" }), message(said("also private")))
    expect(f.kept()).toEqual([])
  })
})

describe("in a group", () => {
  test("both are in, the person is read as in the private chat", () => {
    const f = device(person)
    sent("Q1", { chat: groupJid })
    f.take(inGroup(said("!oc mine"), { from: anna }), inGroup(said("!oc hello"), { id: "COMMAND" }), inGroup(said("!oc stranger"), { from: cleo }))
    f.take(inGroup(said("!oc forged"), { key: { fromMe: true } }), inGroup(said("!oc forged"), { key: { participantAlt: cleo.jid } }), inGroup(said("!oc forged"), { key: { participant: undefined } }))
    f.take(inGroup({ reactionMessage: { key: { id: "Q1", fromMe: true }, text: "👍" } }, { id: "REACTION" }))
    expect(f.kept()).toEqual([
      { ...base, roomId: groupJid, eventId: "COMMAND", text: "hello" }, { ...base, roomId: groupJid, eventId: "REACTION", text: "👍", replyToEventId: "Q1", reaction: true },
    ])
  })

  test("a question in one chat is not answered in the other", () => {
    const f = device(person)
    sent("Q1", { chat: groupJid })
    f.take(message(said("At eight.")), message(reply("Q1", "no mark", "At eight.")))
    expect(f.kept()).toEqual([])
  })

  test("its owner is alone in, only their commands and Replies count", () => {
    const f = device(account)
    sent("A1", { chat: groupJid })
    f.take(
      inGroup(said("a note"), { from: anna }), inGroup({ reactionMessage: { key: { id: "A1", fromMe: true }, text: "👍" } }, { from: anna }),
      inGroup(said("!oc hello"), { from: anna, id: "COMMAND" }), inGroup(reply("A1", "[AI] hi", "and?"), { from: anna, id: "REPLY" }),
      inGroup(said("!oc from somebody who should not be there")), message(said("!oc hello"), { id: "PRIVATE" }),
    )
    const own = { ...base, roomId: groupJid, sender: anna.jid }
    expect(f.kept()).toEqual([{ ...own, eventId: "COMMAND", text: "hello" }, { ...own, eventId: "REPLY", text: "and?", replyToEventId: "A1" }, { ...base, eventId: "PRIVATE", text: "hello" }])
  })
})

describe("in the notes group", () => {
  const notes = { jid: notesJid }
  const mediaKey = Buffer.alloc(32, 7)
  const picture = { mimetype: "image/jpeg", mediaKey, url: "https://mmg.whatsapp.net/x", directPath: "/x", fileLength: 10 * 1024 * 1024 }
  const source = { mimeType: "image/jpeg", mediaKey: mediaKey.toString("base64"), url: picture.url, directPath: "/x" }
  const note = (content: Content, { key, ...how }: How = {}): WAMessage => inGroup(content, { from: anna, ...how, key: { remoteJid: notesJid, ...key } })
  const own = { ...base, roomId: notesJid, sender: anna.jid }

  const written: [string, Content, string][] = [
    ["a plain text", said("fix the clock\n\n1. first\n2. second"), "fix the clock\n\n1. first\n2. second"],
    ["a text with the trigger", said("!oc fix the clock"), "fix the clock"],
    ["nothing but the trigger", said("!oc"), "!oc"],
    ["a picture without its key", { imageMessage: {} }, "(picture; it couldn't be fetched)"],
    ["a picture over 10 MB", { imageMessage: { ...picture, caption: "this one", fileLength: 10 * 1024 * 1024 + 1 } }, "this one\n(picture; it is larger than 10 MB, so it isn't passed on)"],
    ["a picture of a kind nobody knows", { imageMessage: { ...picture, mimetype: "image/svg+xml" } }, "(file; its content isn't passed on)"],
    ["a voice message", { audioMessage: { ptt: true, seconds: 14 } }, "(voice message, 0:14; its content isn't passed on)"],
    ["a file", { documentMessage: {} }, "(file; its content isn't passed on)"],
    ["a text from somebody else", { extendedTextMessage: { text: "fix it", contextInfo: { isForwarded: true } } }, "(forwarded) fix it"],
    ["a command from somebody else", { extendedTextMessage: { text: "!oc fix it", contextInfo: { isForwarded: true } } }, "(forwarded) fix it"],
    ["an AI message passed on by hand", { extendedTextMessage: { text: "[AI] the clock is slow", contextInfo: { isForwarded: true } } }, "(forwarded) [AI] the clock is slow"],
    ["a Reply to an earlier note", reply("NOTE", "fix  the\nclock", "this one first"), '(in reply to "fix the clock") this one first'],
    ["a Reply to an earlier picture", { extendedTextMessage: { text: "like here", contextInfo: { stanzaId: "NOTE", quotedMessage: { imageMessage: {} } } } }, "(in reply to \"(picture; its content isn't passed on)\") like here"],
    ["a Reply to a long note", reply("NOTE", "x".repeat(400), "this one"), `(in reply to "${"x".repeat(200)}…") this one`],
  ]
  test.each(written)("%s is for the AI", (_name, content, text) => {
    const f = device(undefined, notes)
    f.take(note(content, { id: "NOTE-1" }))
    expect(f.kept()).toEqual([{ ...own, eventId: "NOTE-1", text }])
  })

  test("a picture is fetched before its note goes on, and the notes keep their order", async () => {
    const f = device(undefined, notes)
    f.take(note({ imageMessage: picture }, { id: "P1" }), note({ imageMessage: { ...picture, caption: "!oc like this", contextInfo: { isForwarded: true } } }, { id: "P2" }), note(said("same thought"), { id: "T" }))
    await f.forward()
    const file = { path: "/made/up.jpg", mimeType: "image/jpeg", bytes: 3, keptUntil: start + 7 * DAY_MS }
    expect(f.requests).toEqual([
      { ...own, eventId: "P1", text: "(picture)", picture: file }, { ...own, eventId: "P2", text: "(forwarded) like this", picture: file }, { ...own, eventId: "T", text: "same thought" },
    ])
    expect(f.fetched).toEqual([["P1", source], ["P2", source]])
  })

  test.each([
    ["failed", "this one\n(picture; it couldn't be fetched)"], ["too-big", "this one\n(picture; it is larger than 10 MB, so it isn't passed on)"],
  ] as const)("a picture that is %s goes on in words", async (outcome, text) => {
    const f = device(undefined, notes)
    f.fetch.outcome = outcome
    f.take(note({ imageMessage: { ...picture, caption: "this one" } }, { id: "P" }))
    await f.forward()
    expect(f.requests).toEqual([{ ...own, eventId: "P", text }])
  })

  test("only its own chat waits for a picture", async () => {
    const f = device(undefined, notes)
    const arrives = Promise.withResolvers<void>()
    f.fetch.until = arrives.promise
    f.take(note({ imageMessage: picture }, { id: "P" }), note(said("same thought"), { id: "T" }), message(said("!oc hello"), { id: "PRIVATE" }))
    const forwarded = f.forward()
    while (f.requests.length === 0) await new Promise((resolve) => setImmediate(resolve))
    expect(f.requests.map(({ eventId }) => eventId)).toEqual(["PRIVATE"])
    arrives.resolve()
    await forwarded
    expect(f.requests.map(({ eventId }) => eventId)).toEqual(["PRIVATE", "P", "T"])
  })

  test("a stop while a picture is being fetched loses nothing: the next run fetches it", async () => {
    const before = device(undefined, notes)
    before.fetch.outcome = "stop"
    before.take(note({ imageMessage: picture }, { id: "P" }))
    await before.forward()
    expect(before.requests).toEqual([])
    store[Symbol.dispose]()
    store = new DeviceStore(directory)
    const after = device(undefined, notes)
    await after.forward()
    expect(after.requests).toMatchObject([{ eventId: "P", text: "(picture)", picture: { path: "/made/up.jpg" } }])
  })

  test("nowhere else is a picture fetched", async () => {
    const f = device({ jid: groupJid, reads: "person" }, notes)
    f.take(message({ imageMessage: { ...picture, caption: "!oc private" } }, { id: "A" }), inGroup({ imageMessage: { ...picture, caption: "!oc group" } }, { id: "B" }))
    await f.forward()
    expect(f.fetched).toEqual([])
    expect(f.requests.map(({ text, picture }) => [text, picture])).toEqual([["private\n(picture; its content isn't passed on)", undefined], ["group\n(picture; its content isn't passed on)", undefined]])
  })

  test("a long one still fits, a Reply without the start of the earlier note and a forwarded one still marked", () => {
    const f = device(undefined, notes)
    f.take(note(reply("NOTE", "x".repeat(400), "y".repeat(40_000)), { id: "REPLY" }), note({ extendedTextMessage: { text: "z".repeat(40_000), contextInfo: { isForwarded: true } } }, { id: "FORWARDED" }))
    expect(f.kept().map(({ text }) => text.slice(0, 15))).toEqual(["y".repeat(15), "(forwarded) zzz"])
    for (const { text } of f.kept()) expect(text.length).toBeLessThanOrEqual(32_000)
  })

  test("a Reply to an AI message goes on with it, by its id or by its mark", () => {
    const f = device(undefined, notes)
    sent("A1", { chat: notesJid, asks: false })
    f.take(note(reply("A1", "no mark", "and the other one"), { id: "R1" }), note(reply("LOST", "[AI] the clock has it", "!oc thanks"), { id: "R2" }), note(reply("A1", "no mark", "!oc"), { id: "R3" }))
    expect(f.kept()).toEqual([
      { ...own, eventId: "R1", text: "and the other one", replyToEventId: "A1" }, { ...own, eventId: "R2", text: "thanks", replyToEventId: "LOST" },
      { ...own, eventId: "R3", text: "!oc", replyToEventId: "A1" },
    ])
  })

  test("the AI's own messages are never notes: by their id, and by their mark once the id is forgotten", () => {
    const f = device(undefined, notes)
    sent("A1", { chat: notesJid, asks: false })
    f.take(note(said("without the mark"), { id: "A1" }), note(said("[AI] from a lost state file")))
    expect(f.kept()).toEqual([])
  })

  const dropped: [string, WAMessage][] = [
    ["a reaction", note({ reactionMessage: { key: { id: "NOTE" }, text: "👍" } })],
    ["a deletion", note({ protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE, key: { id: "X" } } })],
    ["a vote", note({ pollUpdateMessage: {} })],
    ["an album, whose pictures come one by one", note({ albumMessage: { expectedImageCount: 2 } })],
    ["the other person, should they be in it", note(said("!oc hello"), { from: ben })],
    ["a stranger", note(said("!oc hello"), { from: cleo })],
    ["a note of a day ago", note(said("old"), { at: start - DAY_MS })],
  ]
  test.each(dropped)("%s is none", (_name, input) => {
    const f = device(undefined, notes)
    f.take(input)
    expect([f.kept(), f.statuses]).toEqual([[], []])
  })

  test("stands beside the other group and changes nothing there", () => {
    const f = device(account, notes)
    f.take(inGroup(said("a note"), { from: anna }), inGroup(said("!oc hello"), { from: anna, id: "COMMAND" }), note(said("a note"), { id: "NOTE-1" }), message(said("private")))
    expect(f.kept()).toEqual([{ ...own, roomId: groupJid, eventId: "COMMAND", text: "hello" }, { ...own, eventId: "NOTE-1", text: "a note" }])
  })

  test("a device without one reads nothing there", () => {
    const f = device(account)
    f.take(note(said("!oc hello")))
    expect(f.kept()).toEqual([])
  })
})

describe("handing over to the relay", () => {
  const accepted: InboundResponse = { state: "accepted" }
  const unknown: InboundResponse = { state: "rejected", reason: "unknown-message" }

  test("waits for a relay that is away, in order, and says so once", async () => {
    const f = device()
    f.take(message(said("!oc one"), { id: "ONE" }), message(said("!oc two"), { id: "TWO" }))
    f.answers.push(new RelayError("nobody there"), new RelayError("busy", 503), accepted)
    await f.forward()
    expect(f.calls).toEqual(["inbound ONE", "inbound ONE", "inbound ONE", "inbound TWO"])
    expect(f.statuses).toEqual(["relay-unreachable"])
  })

  test("gives up on a message only when it is a day old", async () => {
    const f = device()
    f.take(message(said("!oc one"), { id: "ONE", at: now - DAY_MS + 2_000 }))
    f.answers.push(new RelayError("nobody there"), new RelayError("nobody there"))
    await f.forward()
    expect([f.calls.length, f.statuses]).toEqual([2, ["relay-unreachable", "inbound-expired"]])
  })

  test("a refusal is final, and only an accepted answer closes the question", async () => {
    const f = device()
    sent("Q1")
    f.take(message(said("At eight."), { id: "FIRST" }))
    f.answers.push({ state: "rejected", reason: "not now" })
    await f.forward()
    expect(f.statuses).toEqual(["inbound-not-taken"])
    sent("Q2")
    f.take(message(said("At nine."), { id: "SECOND" }))
    expect(store.nextUnclear()?.eventId).toBe("SECOND")
  })

  test("an accepted answer closes it", async () => {
    const f = device()
    sent("Q1")
    f.take(message(said("At eight.")))
    await f.forward()
    sent("Q2")
    f.take(message(said("At nine."), { id: "SECOND" }))
    expect(f.kept()).toMatchObject([{ eventId: "SECOND", replyToEventId: "Q2" }])
  })

  test("a Reply proves that a message arrived, and the relay hears that first", async () => {
    const f = device()
    sent("Q1", { state: "sending" })
    f.take(message(reply("Q1", "[AI] when?", "At eight."), { id: "R1" }))
    f.acks.push(new RelayError("nobody there"))
    await f.forward()
    expect(f.calls).toEqual(["ack obx_Q1 Q1", "ack obx_Q1 Q1", "inbound R1"])
    expect(store.sent("obx_Q1")).toMatchObject({ state: "confirmed", told: 1 })
    f.take(message({ reactionMessage: { key: { id: "Q1", fromMe: true }, text: "👍" } }, { id: "R2" }))
    await f.forward()
    expect(f.calls.slice(3)).toEqual(["inbound R2"])
  })

  test("so does a phone's receipt that comes late, and a late refusal by WhatsApp counts as one", async () => {
    const f = device()
    for (const id of ["LATE", "TAKEN", "REFUSED", "RESTRICTED"]) sent(id, { state: "sending" })
    sent("W1", { state: "sending", outboxId: `${WHICH}X` })
    const key = (id: string) => ({ remoteJid: ben.lid, fromMe: true, id })
    f.inbound.receipts([{ key: key("LATE"), receipt: {} }, { key: key("W1"), receipt: {} }, { key: key("NOT-OURS"), receipt: {} }])
    f.inbound.lateAnswer("TAKEN", undefined)
    f.inbound.lateAnswer("REFUSED", 479)
    f.inbound.lateAnswer("RESTRICTED", 463)
    f.inbound.lateAnswer("LATE", 479)
    f.acks.push(new RelayError("nobody there"))
    await f.forward()
    expect(f.calls).toEqual(["ack obx_LATE LATE", "ack obx_LATE LATE", "ack obx_TAKEN TAKEN"])
    expect(["obx_LATE", "obx_REFUSED", "obx_RESTRICTED"].map((id) => store.sent(id)?.state)).toEqual(["confirmed", "refused", "restricted"])
    expect(store.held("message", now)?.reason).toBe("restricted")
  })

  test("a plain message proves nothing about a question that may not have arrived", async () => {
    const f = device()
    sent("Q1", { state: "sending" })
    f.take(message(said("At eight."), { id: "NEXT" }))
    await f.forward()
    expect([f.calls, store.sent("obx_Q1")?.state]).toEqual([["inbound NEXT"], "sending"])
  })

  test("an answer to a message the relay does not know yet is offered for ten minutes and holds nothing back", async () => {
    const f = device()
    f.take(message(reply("OTHER", "[AI] when?", "At eight."), { id: "EARLY" }), message(said("!oc hello"), { id: "COMMAND" }))
    f.answers.push(unknown, accepted, unknown, accepted)
    await f.forward()
    expect(f.calls).toEqual(["inbound EARLY", "inbound COMMAND", "inbound EARLY", "inbound EARLY"])
    expect(f.statuses).toEqual([])

    const began = now
    f.take(message(reply("NOWHERE", "[AI] when?", "At eight.")))
    f.answers.push(...Array.from({ length: 200 }, () => unknown))
    await f.forward()
    expect(now - began).toBe(600_000)
    expect(f.statuses).toEqual(["inbound-not-taken"])
  })

  test("what was not handed over when the process ended is offered by the next one", async () => {
    device().take(message(said("!oc hello"), { id: "COMMAND" }))
    store[Symbol.dispose]()
    store = new DeviceStore(directory)
    expect((await device().forward()).map(({ eventId }) => eventId)).toEqual(["COMMAND"])
  })
})
