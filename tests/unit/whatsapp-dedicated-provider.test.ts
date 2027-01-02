import { expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { Boom } from "@hapi/boom"
import { DisconnectReason, initAuthCreds, makeEventBuffer } from "baileys"
import type { BinaryNode, GroupMetadata, proto, SignalDataSet, WAVersion } from "baileys"
import pino from "pino"
import { DedicatedRefusal } from "../../src/whatsapp/dedicated-config"
import { runDedicatedConnection } from "../../src/whatsapp/dedicated-connection"
import { dedicatedProvider, ProviderSendError } from "../../src/whatsapp/dedicated-provider"
import type { OpenWire } from "../../src/whatsapp/dedicated-provider"
import { FamilyNotificationNotSubmitted } from "../../src/whatsapp/family-notify"

const ownerJid = "15550001111@s.whatsapp.net"
const lid = "19991110000@lid"
const memberJid = "15550001112@s.whatsapp.net"
const aiGroupJid = "12000000001@g.us"
const family = { groupJid: "12000000002@g.us", memberJid, socketPath: "/fake/family.sock" }
const version: WAVersion = [2, 3000, 1]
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
  const stored: SignalDataSet[] = []
  let writable = true
  const auth = {
    state: { creds, keys: { get: () => ({}), set: async (data: SignalDataSet) => { if (writable) stored.push(data); else throw new Error("disk full") } } },
    saveCreds: async () => {},
  }
  let metadata = roster
  let acknowledge = true
  let beforeEncrypt = (): void => {}
  let beforeWrite = (): void => {}
  let afterWrite = (_id: string): void => {}
  const acks = new Map<string, (node: BinaryNode | undefined) => void>()
  let reads = 0
  let socketOptions: Parameters<OpenWire>[0] | undefined
  const openWire: OpenWire = (options) => ({
    ev, ws, authState: auth.state,
    async end(error) {
      if (socketState !== "open") return
      socketState = "closing"
      await Promise.resolve()
      socketState = "closed"
      ws.emit("close")
      ev.emit("connection.update", { connection: "close", lastDisconnect: { error, date: new Date(0) } })
      for (const resolve of acks.values()) resolve(undefined)
      acks.clear()
    },
    async groupFetchAllParticipating() { throw new Error("unexpected group list") },
    async sendPresenceUpdate() { throw new Error("unexpected presence") },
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
      // The first message to a group is followed by the group key, through the same hook.
      await options.patchMessageBeforeSending?.({ senderKeyDistributionMessage: { groupId: jid } })
      beforeWrite()
      if (socketState !== "open") throw new Error("socket not open")
      writes.push({ jid, body, recipients: targets?.participants.map(({ id: target }) => target) ?? [] })
      afterWrite(id)
      acks.get(id)?.(acknowledge && socketState === "open" ? { tag: "ack", attrs: { id, class: "message", from: jid } } : undefined)
      acks.delete(id)
      return { key: { id, remoteJid: jid } }
    },
  })
  const provider = dedicatedProvider(config, auth, (options) => openWire(socketOptions = options))(version)
  return { ev, provider, writes, stored, failWrites() { writable = false }, options: () => socketOptions, reads: () => reads, setRoster(value: GroupMetadata) { metadata = value }, loseAck() { acknowledge = false },
    onPrepare(callback: () => void) { beforeEncrypt = callback },
    onBeforeWrite(callback: () => void) { beforeWrite = callback },
    onAfterWrite(callback: (id: string) => void) { afterWrite = callback },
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

const parentPost = () => ({ eventId: "PARENT", groupJid: aiGroupJid, participantJid: lid, postedAt: Date.now(), replyBy: Date.now() + 600_000, quotedText: "!oc test" })

test("a reply waits for the note being sent instead of being refused", async () => {
  const fake = fakeWire()
  const signal = new AbortController().signal
  const [, reply] = await Promise.all([fake.provider.sendFamily("notice", signal), fake.provider.sendReply(parentPost(), "[AI] ready", signal)])
  expect(reply).toMatchObject({ kind: "confirmed" })
  expect(fake.writes.map(({ jid }) => jid)).toEqual([family.groupJid, aiGroupJid])
})

test("a phone that asks again while Baileys is still busy sending gets the message, and nobody else does", async () => {
  const fake = fakeWire()
  const asked: Promise<proto.IMessage | undefined>[] = []
  fake.onAfterWrite((id) => {
    for (const participant of [lid, memberJid]) asked.push(Promise.resolve(fake.options()?.getMessage?.({ remoteJid: aiGroupJid, id, participant })))
  })
  await fake.provider.sendReply(parentPost(), "[AI] ready", new AbortController().signal)
  expect(await Promise.all(asked)).toEqual([{ conversation: "[AI] ready" }, undefined])
})

test("a note that failed does not keep the next reply from going out", async () => {
  const fake = fakeWire()
  fake.setRoster({ ...roster, size: 3 })
  const signal = new AbortController().signal
  const [note, reply] = await Promise.allSettled([fake.provider.sendFamily("notice", signal), fake.provider.sendReply(parentPost(), "[AI] ready", signal)])
  expect(note.status).toBe("rejected")
  expect(reply).toMatchObject({ value: { kind: "confirmed" } })
})

test("announces the version it was given, and reads only the owner's account and the two groups", () => {
  const options = fakeWire().options()
  expect(options?.version).toEqual(version)
  expect([aiGroupJid, family.groupJid, ownerJid, lid].map((jid) => options?.shouldIgnoreJid?.(jid))).toEqual([false, false, false, false])
  expect(["12000000003@g.us", memberJid, "status@broadcast"].map((jid) => options?.shouldIgnoreJid?.(jid))).toEqual([true, true, true])
})

test("keeps no file per message in the login folder", async () => {
  const { options, stored } = fakeWire()
  await options()?.auth?.keys.set({ "message-secret": { "chat_sender_ID": { secret: Buffer.alloc(32) } }, "lid-mapping": { "15550001111": "19991110000" } })
  expect(stored).toEqual([{ "lid-mapping": { "15550001111": "19991110000" } }])
})

test("a login folder that can't be written to ends the connection", async () => {
  const { ev, provider, options, failWrites } = fakeWire()
  const closed = new Promise((resolve) => ev.on("connection.update", ({ lastDisconnect }) => resolve(lastDisconnect?.error)))
  failWrites()
  await Promise.resolve(options()?.auth?.keys.set({ "lid-mapping": { "15550001111": "19991110000" } })).catch(() => {})
  expect(await closed).toEqual(new DedicatedRefusal("credentials"))
  await expect(provider.close()).rejects.toThrow("credentials")
})

const noPosts = { invalidate() {}, clear() {} }

/** Each login ends with the next of these codes from WhatsApp, a negative one after a minute online. */
async function logins(codes: number[], newest: WAVersion[] = []) {
  const statuses: string[] = []
  const announced: (WAVersion | undefined)[] = []
  let now = 0
  const exit = await runDedicatedConnection({
    route: config, signal: new AbortController().signal, now: () => now, posts: noPosts, newestVersion: async () => newest.shift(),
    status: (status) => statuses.push(status),
    openProvider: (current) => {
      announced.push(current)
      const { ev, provider } = fakeWire()
      const code = codes.shift()
      if (code === undefined) throw new Error("one login too many")
      queueMicrotask(() => {
        if (code < 0) ev.emit("connection.update", { connection: "open", receivedPendingNotifications: true })
        if (code < 0) now += 60_000
        ev.emit("connection.update", { connection: "close", lastDisconnect: { error: new Boom("synthetic", { statusCode: Math.abs(code) }), date: new Date(0) } })
      })
      return provider
    },
    runLive: () => ({ ingest: async () => {}, poll: async () => {} }),
  })
  return { exit, statuses, announced }
}

test.each([402, 403, 406, 409, 440])("does not log in again after WhatsApp refused this client with code %i", async (code) => {
  expect(await logins([code], [version])).toEqual({ exit: 2, statuses: [`closed-${code}`, "refused"], announced: [undefined] })
})

test("announces a newer version when WhatsApp says this one is too old, once until a connection has lasted", async () => {
  const later: WAVersion = [2, 3000, 2]
  expect(await logins([405], [])).toEqual({ exit: 2, statuses: ["closed-405", "refused"], announced: [undefined] })
  expect(await logins([405, 405], [version, later])).toEqual({ exit: 2, statuses: ["closed-405", "closed-405", "refused"], announced: [undefined, version] })
  expect(await logins([405, -408, 405, 401], [version, later])).toEqual({
    exit: 3, statuses: ["closed-405", "online", "closed-408", "reconnecting", "closed-405", "closed-401", "device-removed"], announced: [undefined, version, version, later],
  })
})

test("only starts each generation after open and drain, backs off on disconnect and stops on removal", async () => {
  const first = fakeWire()
  const second = fakeWire()
  const reopened = Promise.withResolvers<void>()
  const generations: number[] = []
  const statuses: string[] = []
  const opened = Promise.withResolvers<void>()
  let attempts = 0
  let now = 2000
  const running = runDedicatedConnection({
    route: config, signal: new AbortController().signal, now: () => now, posts: noPosts,
    newestVersion: async () => { throw new Error("only a refused version needs a newer one") },
    status: (status) => statuses.push(status),
    openProvider: () => {
      if (++attempts === 1) {
        opened.resolve()
        return first.provider
      }
      reopened.resolve()
      return second.provider
    },
    runLive: ({ liveSince }) => {
      generations.push(liveSince)
      return { ingest: async () => {}, poll: async () => {} }
    },
  })
  await opened.promise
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
  expect(statuses).toEqual(["online", "closed-408", "reconnecting", "online", "closed-440", "device-removed"])
})
