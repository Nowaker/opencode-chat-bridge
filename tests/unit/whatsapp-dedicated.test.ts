import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { proto } from "baileys"
import type { WAMessage, WAMessageKey } from "baileys"
import { RelayClient, RelayError } from "../../src/relay/client"
import type { InboundRequest, NackRequest, OutboxItem } from "../../src/relay/types"
import { ReplyAttempts } from "../../src/whatsapp/dedicated-attempts"
import type { ReplyDisposition } from "../../src/whatsapp/dedicated-attempts"
import { AcceptedPosts, DedicatedRelay } from "../../src/whatsapp/dedicated-relay"
import { bindOwner, REPLY_WINDOW_MS } from "../../src/whatsapp/dedicated-scope"

const route = { ownerJid: "15550001111@s.whatsapp.net", aiGroupJid: "12000000001@g.us" }
const lid = "19991110000@lid"
const postedAt = 1_800_000_000_000
const eventId = "INBOUND123"
const message: WAMessage = {
  key: { remoteJid: route.aiGroupJid, participant: `${lid.split("@")[0]}:2@lid`, fromMe: true, id: eventId, participantAlt: route.ownerJid },
  message: { conversation: "!oc show status" },
  messageTimestamp: postedAt / 1000,
}
const reply: OutboxItem = {
  outboxId: "obx_reply", txnId: "ignored", roomId: route.aiGroupJid, replyToEventId: eventId,
  threadRootId: eventId, text: "ready", kind: "reply", replyBy: postedAt + REPLY_WINDOW_MS,
}

function fixture(polling?: Pick<RelayClient, "outbox">, stop = new AbortController()) {
  const directory = mkdtempSync(join(tmpdir(), "whatsapp-dedicated-test-"))
  const inbox = new Map<string, InboundRequest>()
  const sends: string[] = []
  const statuses: string[] = []
  const settlements: { id: string; definite?: boolean; providerId?: string; uncertain?: true; refusalReason?: NackRequest["refusalReason"] }[] = []
  const offers: OutboxItem[][] = []
  let relayDown = 0
  let now = postedAt + 10
  let outcome: ReplyDisposition = { kind: "confirmed", providerId: "PROVIDER123" }
  let failAcknowledgement = false
  let waitForInvalidation: ((signal: AbortSignal) => Promise<ReplyDisposition>) | undefined
  let attempts = new ReplyAttempts(directory)
  let posts = new AcceptedPosts(route.aiGroupJid)
  const owner = bindOwner({ id: route.ownerJid, lid }, route.ownerJid)
  if (!owner) throw new Error("fixture owner did not bind")

  /** The same process on a new connection. */
  const reconnect = (liveSince: number): DedicatedRelay => new DedicatedRelay({
    scope: { route, owner, liveSince }, signal: stop.signal,
    sendReply: async (parent, text, signal) => {
      sends.push(`${parent.groupJid}/${parent.eventId}/${parent.participantJid}:${text}`)
      return waitForInvalidation ? waitForInvalidation(signal) : outcome
    },
  }, {
    posts, attempts, now: () => now, status: (status) => statuses.push(status),
    polling: polling ?? {
      async outbox() {
        const items = offers.shift()
        if (!items) stop.abort()
        return { items: items ?? [], typingRooms: [] }
      },
    },
    relay: {
      async inbound(request) {
        if (relayDown > 0) {
          relayDown--
          throw new RelayError("connection refused")
        }
        if (inbox.has(request.eventId)) return { state: "duplicate" }
        inbox.set(request.eventId, request)
        return { state: "accepted" }
      },
      async ack(id, providerId) {
        if (failAcknowledgement) {
          failAcknowledgement = false
          throw new RelayError("ack response lost")
        }
        settlements.push({ id, providerId })
      },
      async nack(id, _error, definite, _beforeSend, refusalReason) {
        settlements.push(refusalReason === undefined ? { id, definite } : { id, definite, refusalReason })
      },
      async markUncertain(id) { settlements.push({ id, uncertain: true }) },
    },
  })

  return {
    inbox, sends, statuses, settlements, reconnect,
    /** Asks for answers until the relay has handed out these. */
    async poll(transport: DedicatedRelay, ...answers: OutboxItem[][]) {
      offers.push(...answers)
      await transport.poll()
    },
    missNextPosts(count: number) { relayDown = count },
    expire() { now = postedAt + REPLY_WINDOW_MS },
    setOutcome(disposition: ReplyDisposition) { outcome = disposition },
    loseNextAcknowledgement() { failAcknowledgement = true },
    waitForInvalidation(callback: (signal: AbortSignal) => Promise<ReplyDisposition>) { waitForInvalidation = callback },
    invalidate(keys: readonly WAMessageKey[]) { posts.invalidate(keys) },
    /** A new process: only what is on disk is left of the last one. */
    connect(liveSince = postedAt - 1): DedicatedRelay {
      attempts[Symbol.dispose]()
      attempts = new ReplyAttempts(directory)
      posts = new AcceptedPosts(route.aiGroupJid)
      return reconnect(liveSince)
    },
    [Symbol.dispose]() {
      attempts[Symbol.dispose]()
      rmSync(directory, { recursive: true })
    },
  }
}

describe("dedicated WhatsApp transport", () => {
  test("forwards stable IDs for a fresh self command and sends one marked, group-pinned reply for that parent", async () => {
    using f = fixture()
    const transport = f.connect()
    await transport.ingest({ type: "notify", messages: [message, message] })
    await transport.deliver(reply)
    await transport.deliver({ ...reply, outboxId: "obx_second" })
    expect([...f.inbox.values()]).toEqual([{
      route: "whatsapp", eventId, roomId: route.aiGroupJid, sender: route.ownerJid, postedAt, text: "show status",
      threadRootId: "", implicit: false, replyBy: postedAt + REPLY_WINDOW_MS,
    }])
    expect(f.sends).toEqual([`${route.aiGroupJid}/${eventId}/${lid}:[AI] ready`])
    expect(f.settlements).toEqual([{ id: "obx_reply", providerId: "PROVIDER123" }, { id: "obx_second", definite: true, refusalReason: "reply-already-answered" }])
  })

  const accepted: readonly [string, WAMessage["message"]][] = [
    ["the first post after linking, which brings its sender key", {
      senderKeyDistributionMessage: { groupId: route.aiGroupJid }, messageContextInfo: {}, conversation: "!oc show status" }],
    ["a post in a group with disappearing messages", { ephemeralMessage: { message: { extendedTextMessage: { text: "!oc show status" } } } }],
    ["a post with a link preview, as typed", { extendedTextMessage: { text: "!oc show status", title: "Page title", description: "!oc from the page" } }],
  ]
  test.each(accepted)("gives the relay %s", async (_name, content) => {
    using f = fixture()
    await f.connect().ingest({ type: "notify", messages: [{ ...message, message: content }] })
    expect([...f.inbox.values()].map(({ text }) => text)).toEqual(["show status"])
  })

  const key = message.key
  const refused: readonly [string, WAMessage][] = [
    ["a different group", { ...message, key: { ...key, remoteJid: "12000000002@g.us" } }],
    ["a participant not marked fromMe", { ...message, key: { ...key, fromMe: false } }],
    ["a self claim with a same-digits LID impostor", { ...message, key: { ...key, participant: "15550001111@lid" } }],
    ["a self claim without a participant", { ...message, key: { ...key, participant: null } }],
    ["conflicting alternate sender", { ...message, key: { ...key, participantAlt: "15550001112@s.whatsapp.net" } }],
    ["quoted text", { ...message, message: { extendedTextMessage: { text: "!oc quoted", contextInfo: { stanzaId: "OTHER" } } } }],
    ["forwarded text", { ...message, message: { extendedTextMessage: { text: "!oc forwarded", contextInfo: { isForwarded: true } } } }],
    ["a caption", { ...message, message: { imageMessage: { caption: "!oc image" } } }],
    ["an AI echo", { ...message, message: { conversation: "[AI] !oc echo" } }],
    ["a trigger without a word boundary", { ...message, message: { conversation: "!ocstatus" } }],
    ["a blank command", { ...message, message: { conversation: "!oc \n " } }],
  ]
  test.each(refused)("does not give the relay %s", async (_name, input) => {
    using f = fixture()
    await f.connect().ingest({ type: "notify", messages: [input] })
    expect([...f.inbox]).toEqual([])
  })

  test("says that a post of the owner's went unanswered, and why, but not what it was", async () => {
    using f = fixture()
    await f.connect().ingest({ type: "notify", messages: [
      { ...message, message: { conversation: "not for you" } },
      { ...message, key: { ...key, fromMe: false } },
      { ...message, message: undefined, messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT },
    ] })
    expect(f.statuses).toEqual(["post-ignored", "post-unreadable"])
  })

  test("answers a post that could not be read at first", async () => {
    using f = fixture()
    const transport = f.connect()
    await transport.ingest({ type: "notify", messages: [{ ...message, message: undefined, messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT }] })
    await transport.ingest({ type: "notify", messages: [message] })
    await transport.deliver(reply)
    expect(f.sends).toHaveLength(1)
  })

  test("answers a post on the connection that replaced the one it came in on, once", async () => {
    using f = fixture()
    await f.connect().ingest({ type: "notify", messages: [message] })
    const replacement = f.reconnect(postedAt + 5)
    await replacement.ingest({ type: "notify", messages: [message] })
    await replacement.deliver(reply)
    await replacement.deliver({ ...reply, outboxId: "obx_second" })
    expect(f.sends).toEqual([`${route.aiGroupJid}/${eventId}/${lid}:[AI] ready`])
  })

  test("offers a post that came while the relay was restarting until the relay takes it", async () => {
    using f = fixture()
    f.missNextPosts(2)
    const transport = f.connect()
    await transport.ingest({ type: "notify", messages: [message] })
    expect([...f.inbox]).toEqual([])
    await f.poll(transport, [], [reply])
    expect([...f.inbox.keys()]).toEqual([eventId])
    expect(f.sends).toEqual([`${route.aiGroupJid}/${eventId}/${lid}:[AI] ready`])
    expect(f.statuses).toEqual(["inbound-error"])
  })

  test("posts the relay's notice of a failed post in place of the reply", async () => {
    using f = fixture()
    const transport = f.connect()
    await transport.ingest({ type: "notify", messages: [message] })
    await transport.deliver({ ...reply, kind: "notice", text: "could not be answered" })
    await transport.deliver({ ...reply, outboxId: "obx_second" })
    expect(f.sends).toEqual([`${route.aiGroupJid}/${eventId}/${lid}:[AI] could not be answered`])
    expect(f.settlements).toEqual([{ id: "obx_reply", providerId: "PROVIDER123" }, { id: "obx_second", definite: true, refusalReason: "reply-already-answered" }])
  })

  test("rejects history, requested resends and anything from before the new connection fence", async () => {
    using f = fixture()
    const previous = f.connect()
    await previous.ingest({ type: "append", messages: [message] })
    await previous.ingest({ type: "notify", requestId: "REQUESTED", messages: [message] })
    await f.connect(postedAt + 1).ingest({ type: "notify", messages: [message] })
    expect([...f.inbox]).toEqual([])
  })

  test.each([
    [{ roomId: "12000000002@g.us" }, "invalid-item"],
    [{ replyToEventId: "UNSEEN", threadRootId: "UNSEEN" }, "parent-unavailable"],
    [{ threadRootId: "OTHER" }, "invalid-item"],
    [{ kind: "attention" }, "invalid-item"],
    [{ text: "   " }, "invalid-item"],
    [{ replyBy: postedAt + REPLY_WINDOW_MS + 1 }, "parent-unavailable"],
  ] as const)("terminally discards unsafe or unbound outbox offers %o", async (override, refusalReason) => {
    using f = fixture()
    const transport = f.connect()
    await transport.ingest({ type: "notify", messages: [message] })
    await transport.deliver({ ...reply, ...override })
    expect(f.sends).toEqual([])
    expect(f.settlements).toEqual([{ id: "obx_reply", definite: true, refusalReason }])
  })

  test("refuses a reply at the ten-minute deadline", async () => {
    using f = fixture()
    const transport = f.connect()
    await transport.ingest({ type: "notify", messages: [message] })
    f.expire()
    await transport.deliver(reply)
    expect(f.sends).toEqual([])
    expect(f.settlements).toEqual([{ id: "obx_reply", definite: true, refusalReason: "reply-window-expired" }])
  })

  test.each(["!oc different text", "edited to ordinary text"])("invalidates a parent when a conflicting live copy has %s", async (conversation) => {
    using f = fixture()
    const transport = f.connect()
    await transport.ingest({ type: "notify", messages: [message, { ...message, message: { conversation } }] })
    await transport.deliver(reply)
    expect(f.sends).toEqual([])
    expect(f.settlements).toEqual([{ id: "obx_reply", definite: true, refusalReason: "parent-unavailable" }])
  })

  test("never resubmits an ambiguous attempt when the offer returns after restart", async () => {
    using f = fixture()
    const transport = f.connect()
    await transport.ingest({ type: "notify", messages: [message] })
    f.setOutcome({ kind: "uncertain" })
    await transport.deliver(reply)
    const restarted = f.connect()
    await restarted.ingest({ type: "notify", messages: [message] })
    await restarted.deliver(reply)
    await restarted.deliver({ ...reply, text: "different" })
    expect(f.sends).toEqual([`${route.aiGroupJid}/${eventId}/${lid}:[AI] ready`])
    expect(f.settlements).toEqual([{ id: "obx_reply", uncertain: true }, { id: "obx_reply", uncertain: true },
      { id: "obx_reply", definite: true, refusalReason: "reply-already-attempted" }])
  })

  test("a competing reservation without a confirmed send proves only an attempt", async () => {
    using f = fixture()
    const transport = f.connect()
    await transport.ingest({ type: "notify", messages: [message] })
    const submitted = Promise.withResolvers<ReplyDisposition>()
    f.waitForInvalidation(() => submitted.promise)
    const first = transport.deliver(reply)
    const second = transport.deliver({ ...reply, outboxId: "obx_second" })
    try {
      await second
      expect(f.settlements).toEqual([{ id: "obx_second", definite: true, refusalReason: "reply-already-attempted" }])
      expect(f.sends).toHaveLength(1)
    } finally {
      submitted.resolve({ kind: "confirmed", providerId: "PROVIDER123" })
      await first
    }
  })

  test("an answer that could not leave goes out when the relay offers it again", async () => {
    using f = fixture()
    const transport = f.connect()
    await transport.ingest({ type: "notify", messages: [message] })
    f.setOutcome({ kind: "refused" })
    await transport.deliver(reply)
    f.setOutcome({ kind: "confirmed", providerId: "PROVIDER123" })
    await f.reconnect(postedAt + 5).deliver(reply)
    expect(f.sends).toHaveLength(2)
    expect(f.settlements).toEqual([{ id: "obx_reply", definite: false }, { id: "obx_reply", providerId: "PROVIDER123" }])
  })

  test("a second copy of a post with a later time changes nothing", async () => {
    using f = fixture()
    const transport = f.connect(postedAt - 2000)
    await transport.ingest({ type: "notify", messages: [{ ...message, messageTimestamp: postedAt / 1000 - 2 }, message] })
    await transport.deliver({ ...reply, replyBy: postedAt - 2000 + REPLY_WINDOW_MS })
    expect(f.sends).toHaveLength(1)
  })

  test.each(["edit-or-delete", "conflicting-copy"])("an in-flight provider observes invalidation from %s", async (cause) => {
    using f = fixture()
    const transport = f.connect()
    await transport.ingest({ type: "notify", messages: [message] })
    const started = Promise.withResolvers<void>()
    f.waitForInvalidation((signal) => new Promise((resolve) => {
      signal.addEventListener("abort", () => resolve({ kind: "refused" }), { once: true })
      started.resolve()
    }))
    const delivery = transport.deliver(reply)
    await started.promise
    if (cause === "edit-or-delete") f.invalidate([message.key])
    else await transport.ingest({ type: "notify", messages: [{ ...message, message: { conversation: "changed" } }] })
    await delivery
    await transport.deliver(reply)
    expect(f.sends).toHaveLength(1)
    expect(f.settlements).toEqual([{ id: "obx_reply", definite: false }, { id: "obx_reply", definite: true, refusalReason: "parent-unavailable" }])
  })

  test("repeats only the relay ACK after losing it and restarting", async () => {
    using f = fixture()
    const transport = f.connect()
    await transport.ingest({ type: "notify", messages: [message] })
    f.loseNextAcknowledgement()
    await transport.deliver(reply)
    await f.connect().deliver(reply)
    expect(f.sends).toEqual([`${route.aiGroupJid}/${eventId}/${lid}:[AI] ready`])
    expect(f.settlements).toEqual([{ id: "obx_reply", providerId: "PROVIDER123" }])
  })
})

test("the dedicated poll advertises room for the AI prefix so a fitted link reaches WhatsApp intact", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-budget-wire-"))
  const path = join(dir, "relay.sock")
  const stop = new AbortController()
  const link = "https://example.org/session/example"
  const fitted = `${"x".repeat(4000 - "[AI] ".length - link.length - 1)} ${link}`
  const polls: string[] = []
  const server = Bun.serve({ unix: path, development: false, fetch(request) {
    const url = new URL(request.url)
    polls.push(`${request.method} ${url.pathname}`)
    if (polls.length > 1) {
      stop.abort()
      return Response.json({ items: [], typingRooms: [] })
    }
    const budget = Number(url.searchParams.get("maxPresentationChars")) || 4096
    const text = `${"x".repeat(budget - link.length - 1)} ${link}`
    return Response.json({ items: [{ ...reply, text }], typingRooms: [] })
  } })
  try {
    using f = fixture(new RelayClient(path), stop)
    const transport = f.connect()
    await transport.ingest({ type: "notify", messages: [message] })
    await transport.poll()
    expect(polls).toEqual(["GET /v1/outbox", "GET /v1/outbox"])
    expect(f.sends).toEqual([`${route.aiGroupJid}/${eventId}/${lid}:[AI] ${fitted}`])
    expect(f.settlements).toEqual([{ id: "obx_reply", providerId: "PROVIDER123" }])
  } finally {
    await server.stop(true)
    rmSync(dir, { recursive: true })
  }
})

test("the relay client reports an unknown send over the dedicated Unix socket with the fixed wire reason", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-relay-wire-"))
  const path = join(dir, "relay.sock")
  const observed: unknown[] = []
  const server = Bun.serve({ unix: path, development: false, async fetch(request) {
    const pathname = new URL(request.url).pathname
    if (request.method !== "POST" || pathname !== "/v1/outbox/uncertain") return new Response(null, { status: 404 })
    observed.push(await request.json())
    return Response.json({ ok: true })
  } })
  try {
    await new RelayClient(path).markUncertain("obx_reply")
    expect(observed).toEqual([{ outboxId: "obx_reply", reason: "provider submission unconfirmed" }])
  } finally {
    await server.stop(true)
    rmSync(dir, { recursive: true })
  }
})
