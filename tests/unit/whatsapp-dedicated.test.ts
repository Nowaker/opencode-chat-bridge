import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { WAMessage } from "baileys"
import { RelayClient, RelayError } from "../../src/relay/client"
import type { InboundRequest, OutboxItem } from "../../src/relay/types"
import { ReplyAttempts } from "../../src/whatsapp/dedicated-attempts"
import type { ReplyDisposition } from "../../src/whatsapp/dedicated-attempts"
import { DedicatedRelay } from "../../src/whatsapp/dedicated-relay"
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

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "whatsapp-dedicated-test-"))
  const inbox = new Map<string, InboundRequest>()
  const sends: string[] = []
  const settlements: { id: string; definite?: boolean; providerId?: string; uncertain?: true }[] = []
  let now = postedAt + 10
  let outcome: ReplyDisposition = { kind: "confirmed", providerId: "PROVIDER123" }
  let failAcknowledgement = false
  let waitForInvalidation: ((signal: AbortSignal) => Promise<ReplyDisposition>) | undefined
  let attempts: ReplyAttempts | undefined
  const owner = bindOwner({ id: route.ownerJid, lid }, route.ownerJid)
  if (!owner) throw new Error("fixture owner did not bind")

  return {
    inbox, sends, settlements,
    expire() { now = postedAt + REPLY_WINDOW_MS },
    setOutcome(disposition: ReplyDisposition) { outcome = disposition },
    loseNextAcknowledgement() { failAcknowledgement = true },
    waitForInvalidation(callback: (signal: AbortSignal) => Promise<ReplyDisposition>) { waitForInvalidation = callback },
    connect(liveSince = postedAt - 1): DedicatedRelay {
      attempts?.[Symbol.dispose]()
      attempts = new ReplyAttempts(directory)
      return new DedicatedRelay({
        scope: { route, owner, liveSince }, signal: new AbortController().signal,
        sendReply: async (parent, text, signal) => {
          sends.push(`${parent.groupJid}/${parent.eventId}/${parent.participantJid}:${text}`)
          return waitForInvalidation ? waitForInvalidation(signal) : outcome
        },
      }, {
        attempts, now: () => now, status: () => {}, relay: {
          async inbound(request) {
            if (inbox.has(request.eventId)) return { state: "duplicate" }
            inbox.set(request.eventId, request)
            return { state: "accepted" }
          },
          async outbox() { return { items: [], typingRooms: [] } },
        }, settlements: {
          async ack(id, providerId) {
            if (failAcknowledgement) {
              failAcknowledgement = false
              throw new RelayError("ack response lost")
            }
            settlements.push({ id, providerId })
          },
          async nack(id, _error, definite) { settlements.push({ id, definite }) },
          async markUncertain(id) { settlements.push({ id, uncertain: true }) },
        },
      })
    },
    [Symbol.dispose]() {
      attempts?.[Symbol.dispose]()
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
    expect(f.settlements).toEqual([{ id: "obx_reply", providerId: "PROVIDER123" }, { id: "obx_second", definite: true }])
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

  test("rejects history, requested resends and anything from before the new connection fence", async () => {
    using f = fixture()
    const previous = f.connect()
    await previous.ingest({ type: "append", messages: [message] })
    await previous.ingest({ type: "notify", requestId: "REQUESTED", messages: [message] })
    await f.connect(postedAt + 1).ingest({ type: "notify", messages: [message] })
    expect([...f.inbox]).toEqual([])
  })

  test.each([
    { roomId: "12000000002@g.us" }, { replyToEventId: "UNSEEN", threadRootId: "UNSEEN" }, { threadRootId: "OTHER" },
    { kind: "notice" }, { replyBy: postedAt + REPLY_WINDOW_MS + 1 },
  ])("terminally discards unsafe or unbound outbox offers %o", async (override) => {
    using f = fixture()
    const transport = f.connect()
    await transport.ingest({ type: "notify", messages: [message] })
    await transport.deliver({ ...reply, ...override })
    expect(f.sends).toEqual([])
    expect(f.settlements).toEqual([{ id: "obx_reply", definite: true }])
  })

  test("refuses a reply at the ten-minute deadline", async () => {
    using f = fixture()
    const transport = f.connect()
    await transport.ingest({ type: "notify", messages: [message] })
    f.expire()
    await transport.deliver(reply)
    expect(f.sends).toEqual([])
  })

  test.each(["!oc different text", "edited to ordinary text"])("invalidates a parent when a conflicting live copy has %s", async (conversation) => {
    using f = fixture()
    const transport = f.connect()
    await transport.ingest({ type: "notify", messages: [message, { ...message, message: { conversation } }] })
    await transport.deliver(reply)
    expect(f.sends).toEqual([])
    expect(f.settlements).toEqual([{ id: "obx_reply", definite: true }])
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
    expect(f.sends).toEqual([`${route.aiGroupJid}/${eventId}/${lid}:[AI] ready`])
    expect(f.settlements).toEqual([{ id: "obx_reply", uncertain: true }, { id: "obx_reply", uncertain: true }])
  })

  test("re-offers preserve proven pre-submit refusal rather than marking it uncertain", async () => {
    using f = fixture()
    const transport = f.connect()
    await transport.ingest({ type: "notify", messages: [message] })
    f.setOutcome({ kind: "refused" })
    await transport.deliver(reply)
    await f.connect().deliver(reply)
    expect(f.settlements).toEqual([{ id: "obx_reply", definite: true }, { id: "obx_reply", definite: true }])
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
    if (cause === "edit-or-delete") transport.invalidate([message.key])
    else await transport.ingest({ type: "notify", messages: [{ ...message, message: { conversation: "changed" } }] })
    await delivery
    expect(f.settlements).toEqual([{ id: "obx_reply", definite: true }])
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
