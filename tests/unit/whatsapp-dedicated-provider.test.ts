import { expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { Boom } from "@hapi/boom"
import { DisconnectReason, initAuthCreds, makeEventBuffer } from "baileys"
import type { BinaryNode, GroupMetadata, proto } from "baileys"
import pino from "pino"
import { runDedicatedConnection } from "../../src/whatsapp/dedicated-connection"
import { dedicatedProvider, ProviderSendError } from "../../src/whatsapp/dedicated-provider"
import { FamilyNotificationNotSubmitted } from "../../src/whatsapp/family-notify"

const ownerJid = "15550001111@s.whatsapp.net"
const lid = "19991110000@lid"
const memberJid = "15550001112@s.whatsapp.net"
const aiGroupJid = "12000000001@g.us"
const family = { groupJid: "12000000002@g.us", memberJid, socketPath: "/fake/family.sock" }
const config = { ownerJid, aiGroupJid, family, authDir: "/fake/whatsapp-linked-auth", stateDir: "/fake/state", relaySocketPath: "/fake/relay.sock" }
const roster: GroupMetadata = { id: family.groupJid, owner: undefined, subject: "Synthetic", size: 2, participants: [
  { id: lid, phoneNumber: ownerJid }, { id: "19991110001@lid", phoneNumber: memberJid },
] }

function fakeWire() {
  const writes: { jid: string; body: unknown; recipients: string[] }[] = []
  const ev = makeEventBuffer(pino({ level: "silent" }))
  const creds = initAuthCreds()
  let socketState: "open" | "closing" | "closed" = "open"
  const ws = new class extends EventEmitter {
    get isClosed(): boolean { return socketState === "closed" }
  }()
  creds.me = { id: "15550001111:2@s.whatsapp.net", lid }
  const auth = {
    state: { creds, keys: { get: () => ({}), set: () => {} } },
    saveCreds: async () => {},
  }
  let metadata = roster
  let acknowledge = true
  let beforeEncrypt = (): void => {}
  let beforeWrite = (): void => {}
  let afterWrite = (): void => {}
  const acks = new Map<string, (node: BinaryNode | undefined) => void>()
  let reads = 0
  const provider = dedicatedProvider(config, auth, (options) => ({
    ev, ws, authState: auth.state,
    async end() {
      if (socketState !== "open") return
      socketState = "closing"
      await Promise.resolve()
      socketState = "closed"
      ws.emit("close")
      for (const resolve of acks.values()) resolve(undefined)
      acks.clear()
    },
    async groupFetchAllParticipating() { throw new Error("unexpected group list") },
    async groupMetadata(jid) {
      if (jid !== family.groupJid) throw new Error("unexpected metadata lookup")
      ++reads
      return metadata
    },
    waitForMessage(id) { return new Promise((resolve) => acks.set(id, resolve)) },
    async sendMessage(jid, body, sendOptions) {
      const id = sendOptions?.messageId
      if (!id) throw new Error("missing message ID")
      const targets = await options.cachedGroupMetadata?.(jid)
      beforeEncrypt()
      const envelope: proto.IMessage = "text" in body ? { conversation: body.text } : {}
      await options.patchMessageBeforeSending?.(envelope)
      beforeWrite()
      if (socketState !== "open") throw new Error("socket not open")
      writes.push({ jid, body, recipients: targets?.participants.map(({ id: target }) => target) ?? [] })
      afterWrite()
      acks.get(id)?.(acknowledge && socketState === "open" ? { tag: "ack", attrs: { id, class: "message", from: jid } } : undefined)
      acks.delete(id)
      return { key: { id, remoteJid: jid } }
    },
  }))()
  return { ev, provider, writes, reads: () => reads, setRoster(value: GroupMetadata) { metadata = value }, loseAck() { acknowledge = false },
    onPrepare(callback: () => void) { beforeEncrypt = callback },
    onBeforeWrite(callback: () => void) { beforeWrite = callback },
    onAfterWrite(callback: () => void) { afterWrite = callback },
  }
}

test("family encrypts a marked message only to the exact freshly validated roster", async () => {
  const fake = fakeWire()
  const signal = new AbortController().signal
  const id = await fake.provider.sendFamily("notice", signal)
  expect(id).toMatch(/^[A-Za-z0-9_-]+$/)
  expect(fake.writes).toEqual([{ jid: family.groupJid, body: { text: "[AI] notice", linkPreview: null }, recipients: [lid, "19991110001@lid"] }])
  fake.setRoster({ ...roster, size: 3, participants: [...roster.participants, { id: "19991110002@lid" }] })
  const refusal: unknown = await fake.provider.sendFamily("second", signal).catch((error: unknown) => error)
  expect(refusal).toBeInstanceOf(FamilyNotificationNotSubmitted)
  expect(fake.reads()).toBe(2)
  expect(fake.writes).toHaveLength(1)
})

const invalidRosters: GroupMetadata[] = [
  { ...roster, id: aiGroupJid },
  { ...roster, participants: [{ id: lid, phoneNumber: memberJid }, { id: ownerJid }] },
  { ...roster, participants: [{ id: lid, phoneNumber: ownerJid }, { id: "15550001112@lid" }] },
]
test.each(invalidRosters)("refuses family group or identity substitution", async (metadata) => {
  const fake = fakeWire()
  fake.setRoster(metadata)
  const refusal: unknown = await fake.provider.sendFamily("notice", new AbortController().signal).catch((error: unknown) => error)
  expect(refusal).toBeInstanceOf(FamilyNotificationNotSubmitted)
  expect(fake.writes).toEqual([])
})

test("a socket write without a server acknowledgement is uncertain and is not retried", async () => {
  const fake = fakeWire()
  fake.loseAck()
  const failure: unknown = await fake.provider.sendFamily("notice", new AbortController().signal).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(ProviderSendError)
  expect(fake.writes).toHaveLength(1)
})

test.each([
  { at: "onPrepare", result: "refused", writes: 0 },
  { at: "onBeforeWrite", result: "uncertain", writes: 0 },
  { at: "onAfterWrite", result: "uncertain", writes: 1 },
] as const)("fences parent cancellation at $at without claiming to retract a frame", async ({ at, result, writes }) => {
  const fake = fakeWire()
  const validity = new AbortController()
  fake[at](() => validity.abort())
  const now = Date.now()
  const disposition = await fake.provider.sendReply({ eventId: "PARENT", groupJid: aiGroupJid, participantJid: lid, postedAt: now,
    replyBy: now + 600_000, quotedText: "!oc test" }, "[AI] no", validity.signal)
  expect(disposition).toEqual({ kind: result })
  expect(fake.writes).toHaveLength(writes)
})

test("only starts each generation after open and drain, backs off on disconnect and stops on removal", async () => {
  const first = fakeWire()
  const second = fakeWire()
  const reopened = Promise.withResolvers<void>()
  const generations: number[] = []
  const statuses: string[] = []
  let attempts = 0
  let now = 2000
  const running = runDedicatedConnection({
    route: config, signal: new AbortController().signal, now: () => now,
    status: (status) => statuses.push(status),
    openProvider: () => {
      if (++attempts === 1) return first.provider
      reopened.resolve()
      return second.provider
    },
    runLive: ({ liveSince }) => {
      generations.push(liveSince)
      return { ingest: async () => {}, invalidate() {}, clearParents() {}, poll: async () => {} }
    },
  })
  first.ev.emit("connection.update", { connection: "open" })
  expect(generations).toEqual([])
  first.ev.emit("connection.update", { receivedPendingNotifications: true })
  first.ev.emit("connection.update", { connection: "close", lastDisconnect: { error: new Boom("synthetic", { statusCode: DisconnectReason.connectionLost }), date: new Date(0) } })
  now = 4000
  await reopened.promise
  expect(generations).toEqual([2000])
  second.ev.emit("connection.update", { receivedPendingNotifications: true })
  second.ev.emit("connection.update", { connection: "open" })
  second.ev.emit("connection.update", { connection: "close", lastDisconnect: { error: new Boom("synthetic", { statusCode: DisconnectReason.connectionReplaced, data: { attrs: { type: "device_removed" } } }), date: new Date(0) } })
  expect(await running).toBe(3)
  expect(generations).toEqual([2000, 4000])
  expect(statuses).toEqual(["online", "reconnecting", "online", "device-removed"])
})
