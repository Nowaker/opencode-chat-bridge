import { expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { Boom } from "@hapi/boom"
import { addTransactionCapability, DisconnectReason, initAuthCreds, makeEventBuffer, unpadRandomMax16 } from "baileys"
import type { BinaryNode, GroupMetadata, MiscMessageGenerationOptions, proto, SignalDataSet, WAVersion } from "baileys"
import pino from "pino"
import { DedicatedRefusal } from "../../src/whatsapp/dedicated-config"
import type { DeviceGroup } from "../../src/whatsapp/dedicated-config"
import { runDedicatedConnection } from "../../src/whatsapp/dedicated-connection"
import { dedicatedProvider } from "../../src/whatsapp/dedicated-provider"
import type { OpenWire, Outgoing } from "../../src/whatsapp/dedicated-provider"
import { anna, ben, cleo, groupJid, noMessages, notesJid } from "../support/whatsapp-device"

const version: WAVersion = [2, 3000, 1]
const both: GroupMetadata = { id: groupJid, owner: undefined, subject: "Synthetic", size: 2, participants: [
  { id: anna.lid, phoneNumber: anna.jid }, { id: ben.lid, phoneNumber: ben.jid },
] }
const never = new AbortController().signal

/** Baileys as far as a send goes: what it asks first, when it shows the message to the hook, and when a frame leaves. */
function fakeWire(group: DeviceGroup = { jid: groupJid, reads: "person" }) {
  const writes: { jid: string; body: unknown; members: string[] }[] = []
  const quotes: MiscMessageGenerationOptions["quoted"][] = []
  const commits: string[] = []
  const ev = makeEventBuffer(pino({ level: "silent" }))
  const creds = initAuthCreds()
  let socketState: "open" | "closing" | "closed" = "open"
  const ws = new class extends EventEmitter {
    get isClosed(): boolean { return socketState === "closed" }
  }()
  creds.me = { id: anna.jid.replace("@", ":2@"), lid: anna.lid }
  const stored: SignalDataSet[] = []
  let writable = true
  const auth = {
    state: { creds, keys: { get: () => ({}), set: async (data: SignalDataSet) => { if (writable) stored.push(data); else throw new Error("disk full") } } },
    saveCreds: async () => {},
  }
  let metadata = both
  let notes: GroupMetadata = { id: notesJid, owner: undefined, subject: "Synthetic notes", size: 1, participants: [{ id: anna.lid, phoneNumber: anna.jid }] }
  let lid: string | undefined = ben.lid
  let answer = (id: string, to: string): BinaryNode | undefined => ({ tag: "ack", attrs: { id, class: "message", from: to } })
  const hooks = { lookUp: (): void => {}, encrypt: (): void => {}, write: (): void => {}, written: async (_id: string): Promise<void> => {} }
  const answers = new Map<string, (node: BinaryNode | undefined) => void>()
  let socketOptions: Parameters<OpenWire>[0] | undefined
  const openWire: OpenWire = (options) => ({
    ev, ws, authState: auth.state, messageMutex: noMessages, registerSocketEndHandler() {},
    async end(error) {
      if (socketState !== "open") return
      socketState = "closing"
      await Promise.resolve()
      socketState = "closed"
      ws.emit("close")
      ev.emit("connection.update", { connection: "close", lastDisconnect: { error, date: new Date(0) } })
      for (const resolve of answers.values()) resolve(undefined)
      answers.clear()
    },
    async groupFetchAllParticipating() { throw new Error("unexpected group list") },
    async sendPresenceUpdate() { throw new Error("unexpected presence") },
    async groupMetadata(jid) {
      if (jid === notesJid) return notes
      if (jid !== groupJid) throw new Error("unexpected metadata lookup")
      return metadata
    },
    async executeUSyncQuery({ users }) {
      if (users.length !== 1 || users[0]?.id !== ben.jid) throw new Error("unexpected lookup")
      return { list: lid ? [{ id: ben.jid, lid }] : [], sideList: [] }
    },
    waitForMessage(id) { return new Promise((resolve) => answers.set(id, resolve)) },
    async sendMessage(jid, body, sendOptions) {
      const id = sendOptions?.messageId
      if (!id) throw new Error("missing message ID")
      const inGroup = jid.endsWith("@g.us")
      const targets = inGroup ? await options.cachedGroupMetadata?.(jid) : undefined
      const message: proto.IMessage = "text" in body ? { conversation: body.text } : {}
      // A private message is shown to the hook before its devices are looked up, and again for each account it is encrypted for.
      if (!inGroup) await options.patchMessageBeforeSending?.(message, [jid])
      hooks.lookUp()
      const shown = inGroup ? [message] : [{ deviceSentMessage: { destinationJid: jid, message } }, message]
      const [refusal] = (await Promise.allSettled(shown.map(async (copy) => options.patchMessageBeforeSending?.(copy)))).filter(({ status }) => status === "rejected")
      if (refusal) throw new Error("the hook refused")
      hooks.encrypt()
      // The first message to a group is followed by the group key, through the same hook.
      if (inGroup) await options.patchMessageBeforeSending?.({ senderKeyDistributionMessage: { groupId: jid } })
      hooks.write()
      if (socketState !== "open") throw new Error("socket not open")
      writes.push({ jid, body, members: targets?.participants.map(({ id: target }) => target) ?? [] })
      quotes.push(sendOptions.quoted)
      await hooks.written(id)
      answers.get(id)?.(socketState === "open" ? answer(id, jid) : undefined)
      answers.delete(id)
      return { key: { id, remoteJid: jid } }
    },
  })
  const provider = dedicatedProvider({ ownerJid: anna.jid, chats: { personJid: ben.jid, personLid: ben.lid, group, notes: { jid: notesJid } } }, auth, (options) => openWire(socketOptions = options))(version)
  return {
    ev, ws, provider, writes, quotes, commits, stored, hooks, failWrites() { writable = false }, options: () => socketOptions,
    setMembers(value: GroupMetadata) { metadata = value }, addToNotes(...participants: GroupMetadata["participants"]) { notes = { ...notes, size: notes.participants.length + participants.length, participants: [...notes.participants, ...participants] } }, setLid(value: string | undefined) { lid = value },
    answerWith(rule: typeof answer) { answer = rule },
    send(chat: string = ben.jid, more: Partial<Outgoing> = {}, signal = never) {
      return provider.send({ chat, text: "[AI] hello", quoted: undefined, commit: (id) => { commits.push(id) }, ...more }, signal)
    },
  }
}

test("a message goes to the person, without a preview, and its id is known before it leaves", async () => {
  const fake = fakeWire()
  fake.hooks.write = () => expect(fake.commits).toHaveLength(fake.writes.length + 1)
  expect(await fake.send()).toEqual({ kind: "confirmed" })
  expect(await fake.send(groupJid, { quoted: { eventId: "PARENT", participant: ben.lid, typed: "!oc hello" } })).toEqual({ kind: "confirmed" })
  expect(fake.writes).toEqual([
    { jid: ben.jid, body: { text: "[AI] hello", linkPreview: null }, members: [] },
    { jid: groupJid, body: { text: "[AI] hello", linkPreview: null }, members: [anna.lid, ben.lid] },
  ])
  expect(fake.quotes).toEqual([undefined, { key: { remoteJid: groupJid, id: "PARENT", participant: ben.lid, fromMe: false }, message: { conversation: "!oc hello" } }])
  expect(fake.commits).toHaveLength(2)
})

test("no other chat can be a target", async () => {
  const fake = fakeWire()
  for (const chat of [cleo.jid, ben.lid, anna.jid, "12000000009@g.us", "status@broadcast"]) expect(await fake.send(chat)).toEqual({ kind: "not-sent" })
  expect([fake.writes, fake.commits]).toEqual([[], []])
})

test("the person's number is looked up before each message: nothing goes to whoever has it now", async () => {
  const fake = fakeWire()
  fake.setLid(cleo.lid)
  expect(await fake.send()).toMatchObject({ kind: "unavailable" })
  fake.setLid(undefined)
  expect(await fake.send()).toEqual({ kind: "unconfirmed" })
  expect([fake.writes, fake.commits]).toEqual([[], []])
})

test.each([
  ["a third member", { ...both, size: 3, participants: [...both.participants, { id: cleo.lid }] }],
  ["a member the list leaves out", { ...both, size: 3 }],
  ["only one of them", { ...both, size: 1, participants: both.participants.slice(0, 1) }],
  ["another group", { ...both, id: "12000000009@g.us" }],
  ["the numbers swapped", { ...both, participants: [{ id: anna.lid, phoneNumber: ben.jid }, { id: anna.jid }] }],
  ["the same digits as a LID", { ...both, participants: [{ id: anna.lid, phoneNumber: anna.jid }, { id: "15550002222@lid" }] }],
  ["a community", { ...both, isCommunity: true }],
] satisfies [string, GroupMetadata][])("the group is looked up before each message: nothing goes to %s", async (_name, metadata) => {
  const fake = fakeWire()
  fake.setMembers(metadata)
  expect(await fake.send(groupJid)).toMatchObject({ kind: "unavailable" })
  expect([fake.writes, fake.commits]).toEqual([[], []])
})

test("a group its owner is alone in takes nobody else, and one account listed twice is one person", async () => {
  const fake = fakeWire({ jid: groupJid, reads: "account" })
  expect(await fake.send(groupJid)).toMatchObject({ kind: "unavailable" })
  fake.setMembers({ ...both, participants: [{ id: anna.jid }, { id: anna.lid }] })
  expect(await fake.send(groupJid)).toEqual({ kind: "confirmed" })
})

test("an answer goes to the notes group while its owner is alone in it", async () => {
  const fake = fakeWire()
  expect(await fake.send(notesJid)).toEqual({ kind: "confirmed" })
  expect(fake.writes).toMatchObject([{ jid: notesJid, members: [anna.lid] }])
  fake.addToNotes({ id: ben.lid, phoneNumber: ben.jid })
  expect(await fake.send(notesJid)).toMatchObject({ kind: "unavailable" })
  expect(fake.writes).toHaveLength(1)
})

test("an answer under either of the person's ids counts, and so does a phone's receipt", async () => {
  const fake = fakeWire()
  const answers: [BinaryNode | undefined, string][] = [
    [{ tag: "ack", attrs: { class: "message", from: ben.lid } }, "confirmed"],
    [{ tag: "receipt", attrs: { from: ben.lid } }, "confirmed"],
    [{ tag: "ack", attrs: { class: "message", from: cleo.jid } }, "uncertain"],
    [{ tag: "ack", attrs: { class: "receipt", from: ben.jid } }, "uncertain"],
    [undefined, "uncertain"],
  ]
  for (const [node, kind] of answers) {
    fake.answerWith(() => node)
    expect(await fake.send()).toEqual({ kind } as never)
  }
  fake.answerWith((id, from) => ({ tag: "ack", attrs: { id, class: "message", from, error: "463" } }))
  expect(await fake.send()).toEqual({ kind: "refused", code: 463 })
})

test.each([
  { at: "lookUp", chat: ben.jid, kind: "not-sent" },
  { at: "lookUp", chat: groupJid, kind: "not-sent" },
  { at: "encrypt", chat: ben.jid, kind: "uncertain" },
  { at: "write", chat: groupJid, kind: "uncertain" },
] as const)("a failure at $at leaves a message to $chat $kind", async ({ at, chat, kind }) => {
  const fake = fakeWire()
  fake.hooks[at] = () => { throw new Error("line down") }
  expect(await fake.send(chat)).toEqual({ kind })
  expect(fake.commits).toHaveLength(kind === "uncertain" ? 1 : 0)
  expect(fake.writes).toEqual([])
})

test("nothing leaves when its id can't be written down, or once the connector is stopping", async () => {
  const fake = fakeWire()
  let tries = 0
  expect(await fake.send(ben.jid, { commit: () => { tries++; throw new Error("disk full") } })).toEqual({ kind: "not-sent" })
  expect(tries).toBe(1)
  const stop = new AbortController()
  fake.hooks.lookUp = () => stop.abort()
  expect(await fake.send(ben.jid, {}, stop.signal)).toEqual({ kind: "not-sent" })
  expect(await fake.send(ben.jid, {}, stop.signal)).toEqual({ kind: "not-sent" })
  expect([fake.writes, fake.commits]).toEqual([[], []])
})

test("what WhatsApp says too late is passed on, but not what the send itself waits for", async () => {
  const fake = fakeWire()
  const late: [string, number | undefined][] = []
  fake.provider.onLateAnswer((id, code) => late.push([id, code]))
  const ack = (id: string, more = {}): void => { fake.ws.emit("CB:ack,class:message", { tag: "ack", attrs: { id, class: "message", ...more } }) }
  fake.hooks.written = async (id) => ack(id)
  await fake.send()
  expect(late).toEqual([])
  ack("EARLIER")
  ack("REFUSED", { error: "463" })
  expect(late).toEqual([["EARLIER", undefined], ["REFUSED", 463]])
})

test("a stop waits for the answer to a message that is out", async () => {
  const fake = fakeWire()
  const stop = new AbortController()
  let closing: Promise<void> | undefined
  fake.hooks.written = async () => {
    stop.abort()
    closing = fake.provider.close()
    await new Promise((resolve) => setImmediate(resolve))
  }
  expect(await fake.send(ben.jid, {}, stop.signal)).toEqual({ kind: "confirmed" })
  await closing
})

test("one message at a time, and one that failed does not keep the next from going out", async () => {
  const fake = fakeWire()
  fake.setLid(undefined)
  expect(await Promise.all([fake.send(), fake.send(groupJid), fake.send(groupJid)])).toEqual([{ kind: "unconfirmed" }, { kind: "confirmed" }, { kind: "confirmed" }])
})

test("a phone that asks again while Baileys is still busy sending gets the message, and nobody else does", async () => {
  const fake = fakeWire()
  const ask = async (id: string, remoteJid: string, participant: string) => fake.options()?.getMessage?.({ remoteJid, id, participant })
  const found: (proto.IMessage | undefined)[] = []
  fake.hooks.written = async (id) => {
    for (const participant of [ben.lid, ben.jid.replace("@", ":3@"), anna.lid, cleo.lid]) found.push(await ask(id, ben.lid, participant))
    found.push(await ask(id, cleo.lid, ben.lid))
  }
  await fake.send()
  const message = { conversation: "[AI] hello" }
  expect(found).toEqual([message, message, message, undefined, undefined])
  // It goes through the hook again, for the account's own phone wrapped as its own message, and is no new message.
  const content = found[0] ?? {}
  await fake.options()?.patchMessageBeforeSending?.(content, [])
  await fake.options()?.patchMessageBeforeSending?.({ deviceSentMessage: { message: content } }, [])
  expect(async () => fake.options()?.patchMessageBeforeSending?.({ conversation: "anything else" }, [])).toThrow("not sent")
  expect(fake.commits).toHaveLength(1)
})

test("announces the version it was given, and lets only the person's chat and the two groups be decrypted", () => {
  const options = fakeWire().options()
  expect(options?.version).toEqual(version)
  expect([groupJid, notesJid, ben.jid, ben.lid, ben.lid.replace("@", ":3@")].map((jid) => options?.shouldIgnoreJid?.(jid))).toEqual([false, false, false, false, false])
  expect(["12000000003@g.us", cleo.jid, cleo.lid, anna.jid, anna.lid, "status@broadcast"].map((jid) => options?.shouldIgnoreJid?.(jid))).toEqual([true, true, true, true, true, true])
})

test("what somebody else writes in the group is not even decrypted", async () => {
  const options = fakeWire().options()
  const { creds, keys } = options?.auth ?? {}
  const logger = options?.logger
  if (!creds || !keys || !logger || !options.makeSignalRepository) throw new Error("no way to decrypt")
  const transactional = addTransactionCapability(keys, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
  const repository = options.makeSignalRepository({ creds, keys: transactional }, logger)
  const sealed = Buffer.alloc(80, 1)
  for (const jid of [cleo.lid, cleo.jid, "15550002222@lid"]) {
    expect(unpadRandomMax16(await repository.decryptGroupMessage({ group: groupJid, authorJid: jid, msg: sealed }))).toHaveLength(0)
    expect(unpadRandomMax16(await repository.decryptMessage({ jid, type: "pkmsg", ciphertext: sealed }))).toHaveLength(0)
  }
  for (const jid of [ben.lid, ben.jid.replace("@", ":3@"), anna.lid]) {
    await expect(Promise.resolve(repository.decryptGroupMessage({ group: groupJid, authorJid: jid, msg: sealed }))).rejects.toThrow()
    await expect(repository.decryptMessage({ jid, type: "pkmsg", ciphertext: sealed })).rejects.toThrow()
  }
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

/** Each login ends with the next of these codes from WhatsApp, a negative one after a minute online. */
async function logins(codes: number[], newest: WAVersion[] = []) {
  const statuses: string[] = []
  const announced: (WAVersion | undefined)[] = []
  let now = 0
  const exit = await runDedicatedConnection({
    ownerJid: anna.jid, signal: never, now: () => now, ingest() {}, receipts() {}, lateAnswer() {}, newestVersion: async () => newest.shift(),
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
    runLive: async () => {},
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

test("sends only after open and drain but takes messages from the start, backs off on disconnect and stops on removal", async () => {
  const first = fakeWire()
  const second = fakeWire()
  const reopened = Promise.withResolvers<void>()
  const generations: number[] = []
  const ingested: string[] = []
  const statuses: string[] = []
  const opened = Promise.withResolvers<void>()
  let attempts = 0
  let now = 2000
  const running = runDedicatedConnection({
    ownerJid: anna.jid, signal: never, now: () => now, ingest: ({ type }) => { ingested.push(type) }, receipts() {}, lateAnswer() {},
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
    runLive: async () => { generations.push(now) },
  })
  await opened.promise
  first.ev.emit("connection.update", { connection: "open" })
  first.ev.emit("messages.upsert", { type: "append", messages: [] })
  expect([generations, ingested]).toEqual([[], ["append"]])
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
