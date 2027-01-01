import { expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Boom } from "@hapi/boom"
import { BufferJSON, DisconnectReason, initAuthCreds, makeEventBuffer, proto } from "baileys"
import type { BaileysEventMap, GroupMetadata, GroupParticipant } from "baileys"
import pino from "pino"
import { lockDedicatedAuth } from "../../src/whatsapp/dedicated-auth"
import { loadDedicatedConfig } from "../../src/whatsapp/dedicated-config"
import type { OpenWire } from "../../src/whatsapp/dedicated-provider"
import { configureDedicated, SetupRefusal } from "../../src/whatsapp/dedicated-setup"

const ownerJid = "15550001111@s.whatsapp.net"
const ownerLid = "19991110000@lid"
const memberJid = "15550001112@s.whatsapp.net"
const owner: GroupParticipant = { id: ownerLid, phoneNumber: ownerJid }
const member: GroupParticipant = { id: "19991110001@lid", phoneNumber: memberJid }
const third: GroupParticipant = { id: "19991110002@lid", phoneNumber: "15550001113@s.whatsapp.net" }
const group = (id: number, subject: string, participants: GroupParticipant[], extra: Partial<GroupMetadata> = {}): GroupMetadata =>
  ({ id: `1200000000${id}@g.us`, owner: undefined, subject, size: participants.length, participants, ...extra })
const ai = group(1, "Vibeterm AI", [owner, member, third])
const family = group(2, "Family notes", [owner, member])
const names = { aiGroup: "Vibeterm AI", familyGroup: "Family notes" }

function linkedDevice(groups: GroupMetadata[], opening: Partial<BaileysEventMap["connection.update"]> = { connection: "open" }) {
  // Short, because a socket path has to fit under macOS's long temporary directory.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "wa-")))
  const authDir = join(dir, "whatsapp-linked-auth")
  mkdirSync(authDir, { mode: 0o700 })
  const creds = initAuthCreds()
  creds.me = { id: "15550001111:4@s.whatsapp.net", lid: ownerLid }
  creds.registered = true
  creds.account = proto.ADVSignedDeviceIdentity.create({ details: Buffer.alloc(1), accountSignature: Buffer.alloc(64), accountSignatureKey: Buffer.alloc(32), deviceSignature: Buffer.alloc(64) })
  writeFileSync(join(authDir, "creds.json"), JSON.stringify(creds, BufferJSON.replacer), { mode: 0o600 })
  writeFileSync(join(authDir, "dedicated-link.json"), JSON.stringify({ version: 1, pairedAt: 1, ownerJid, registrationId: creds.registrationId }), { mode: 0o600 })

  let closed = false
  let options: Parameters<OpenWire>[0] | undefined
  const openWire: OpenWire = (socketOptions) => {
    options = socketOptions
    closed = false
    const ev = makeEventBuffer(pino({ level: "silent" }))
    const ws = new class extends EventEmitter { get isClosed(): boolean { return closed } }()
    setImmediate(() => ev.emit("connection.update", opening))
    const unexpected = async (): Promise<never> => { throw new Error("setup must only read the group list") }
    return {
      ev, ws, authState: { creds: socketOptions.auth.creds }, waitForMessage: unexpected, sendMessage: unexpected, sendPresenceUpdate: unexpected, groupMetadata: unexpected,
      async groupFetchAllParticipating() { return Object.fromEntries(groups.map((item) => [item.id, item])) },
      async end() {
        closed = true
        ws.emit("close")
      },
    }
  }
  return {
    dir, authDir, openWire, path: join(dir, "whatsapp-dedicated.json"),
    closed: () => closed, ignores: (jid: string) => options?.shouldIgnoreJid?.(jid),
    [Symbol.dispose]: () => rmSync(dir, { recursive: true }),
  }
}

test("writes a private config the connector accepts, from group names alone, and prints no ids", async () => {
  using f = linkedDevice([group(9, "Something else", [owner, third]), ai, family])
  const output = (await configureDedicated(f.dir, names, f.openWire)).join("\n")
  expect(loadDedicatedConfig(f.path)).toEqual({
    authDir: f.authDir, stateDir: join(f.dir, "whatsapp-state"), relaySocketPath: join(f.dir, "whatsapp-relay/relay.sock"),
    ownerJid, aiGroupJid: ai.id, family: { groupJid: family.id, memberJid, socketPath: join(f.dir, "whatsapp-notify/notify.sock") },
  })
  expect(statSync(f.path).mode & 0o777).toBe(0o600)
  expect(output).toContain('AI group "Vibeterm AI": 3 member(s).')
  // Without the path it saved to: a temporary folder's name can hold as many digits in a row as an id.
  expect(output.replace(f.path, "")).not.toMatch(/\d{5,}|@/)
  expect(f.closed()).toBe(true)
  using _released = lockDedicatedAuth(f.authDir)
})

test("leaves the family group out until it is named, and finds a member WhatsApp gives no phone number for", async () => {
  using f = linkedDevice([ai, group(2, "Family notes", [{ id: ownerJid, lid: ownerLid }, { id: "19991110001@lid" }])])
  await configureDedicated(f.dir, { aiGroup: names.aiGroup }, f.openWire)
  expect(loadDedicatedConfig(f.path).family).toBeUndefined()
  await configureDedicated(f.dir, names, f.openWire)
  expect(loadDedicatedConfig(f.path).family?.memberJid).toBe("19991110001@lid")
})

test.each([
  ["no group of that name", [family], 'in no group named "Vibeterm AI"'],
  ["two groups of that name", [ai, { ...ai, id: "12000000003@g.us" }, family], '2 groups are named "Vibeterm AI"'],
  ["a third member in the family group", [ai, { ...ai, id: family.id, subject: "Family notes" }], "It must hold you and exactly one other person"],
  ["a family group without a second member", [ai, group(2, "Family notes", [owner])], "It must hold you and exactly one other person"],
  ["a family group the owner is not in", [ai, group(2, "Family notes", [member, third])], "It must hold you and exactly one other person"],
  ["a community in place of the family group", [ai, { ...family, isCommunity: true }], "not an ordinary two-person group"],
] as const)("refuses %s and writes nothing", async (_name, groups, reason) => {
  using f = linkedDevice([...groups])
  await expect(configureDedicated(f.dir, names, f.openWire)).rejects.toThrow(reason)
  expect(existsSync(f.path)).toBe(false)
  expect(f.closed()).toBe(true)
})

test("refuses one group for both purposes", async () => {
  using f = linkedDevice([family])
  await expect(configureDedicated(f.dir, { aiGroup: "Family notes", familyGroup: "Family notes" }, f.openWire)).rejects.toThrow("two different groups")
})

test("reports a logged-out device as such and leaves the login store alone", async () => {
  using f = linkedDevice([ai], { connection: "close", lastDisconnect: { error: new Boom("gone", { statusCode: DisconnectReason.loggedOut }), date: new Date() } })
  const refusal = await configureDedicated(f.dir, names, f.openWire).catch((error: unknown) => error)
  expect(refusal).toBeInstanceOf(SetupRefusal)
  expect(refusal).toMatchObject({ status: 3 })
  expect(existsSync(join(f.authDir, "dedicated-link.json"))).toBe(true)
})

test.each([
  [403, "WhatsApp refused this client (code 403)."],
  [405, "WhatsApp refused this client as too old (code 405). Baileys needs an update."],
])("names the code when WhatsApp refuses this client with %i", async (statusCode, message) => {
  using f = linkedDevice([ai], { connection: "close", lastDisconnect: { error: new Boom("refused", { statusCode }), date: new Date() } })
  await expect(configureDedicated(f.dir, names, f.openWire, async () => [2, 3000, 1])).rejects.toMatchObject({ status: 2, message })
})

test("does not refuse group messages while the AI group is unknown, because their sender keys would be lost", async () => {
  using f = linkedDevice([ai, family])
  await configureDedicated(f.dir, names, f.openWire)
  expect([ai.id, "12000000009@g.us", ownerJid].map(f.ignores)).toEqual([false, false, false])
  expect([memberJid, "status@broadcast"].map(f.ignores)).toEqual([true, true])
})

test("does not touch a device the connector is using", async () => {
  using f = linkedDevice([ai, family])
  using _running = lockDedicatedAuth(f.authDir)
  await expect(configureDedicated(f.dir, names, f.openWire)).rejects.toThrow("auth-locked")
})
