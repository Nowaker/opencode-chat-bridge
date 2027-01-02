import { expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Boom } from "@hapi/boom"
import { BufferJSON, DisconnectReason, initAuthCreds, makeEventBuffer, proto } from "baileys"
import type { BaileysEventMap, GroupMetadata, GroupParticipant } from "baileys"
import pino from "pino"
import { lockDedicatedAuth } from "../../src/whatsapp/dedicated-auth"
import { loadDedicatedConfig } from "../../src/whatsapp/dedicated-config"
import type { OpenWire } from "../../src/whatsapp/dedicated-provider"
import { checkLogin, configureDevices } from "../../src/whatsapp/dedicated-setup"
import { anna, ben, cleo, noMessages } from "../support/whatsapp-device"

const member = ({ jid, lid }: typeof anna): GroupParticipant => ({ id: lid, phoneNumber: jid })
const group = (id: number, subject: string, participants: GroupParticipant[], extra: Partial<GroupMetadata> = {}): GroupMetadata =>
  ({ id: `1200000000${id}@g.us`, owner: undefined, subject, size: participants.length, participants, ...extra })
const both = group(1, "Notes", [member(anna), member(ben)])
const own = group(2, "Vibeterm AI", [member(anna)])
type Accounts = { readonly anna: typeof anna; readonly ben: typeof ben }

/** `groups`: what each account's device finds. */
function linkedDevices(groups: { readonly anna?: GroupMetadata[]; readonly ben?: GroupMetadata[] } = {}, {
  linked = { anna, ben }, opening = { connection: "open" },
}: { readonly linked?: Partial<Accounts>; readonly opening?: Partial<BaileysEventMap["connection.update"]> } = {}) {
  // Short, because a socket path has to fit under macOS's long temporary directory.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wa-")))
  const number = ({ jid }: typeof anna): string => jid.split("@")[0] ?? ""
  writeFileSync(join(root, "people.json"), JSON.stringify({ anna: number(anna), ben: number(ben) }), { mode: 0o600 })
  for (const name of ["anna", "ben"] as const) {
    mkdirSync(join(root, name), { mode: 0o700 })
    const account = linked[name]
    if (!account) continue
    const authDir = join(root, name, "whatsapp-linked-auth")
    mkdirSync(authDir, { mode: 0o700 })
    const creds = initAuthCreds()
    creds.me = { id: account.jid.replace("@", ":4@"), lid: account.lid }
    creds.registered = true
    creds.account = proto.ADVSignedDeviceIdentity.create({ details: Buffer.alloc(1), accountSignature: Buffer.alloc(64), accountSignatureKey: Buffer.alloc(32), deviceSignature: Buffer.alloc(64) })
    writeFileSync(join(authDir, "creds.json"), JSON.stringify(creds, BufferJSON.replacer), { mode: 0o600 })
    writeFileSync(join(authDir, "dedicated-link.json"), JSON.stringify({ version: 1, pairedAt: 1, ownerJid: account.jid, registrationId: creds.registrationId }), { mode: 0o600 })
  }

  let connections = 0
  let openNow = 0
  let ignores: ((jid: string) => boolean | undefined) | undefined
  const openWire: OpenWire = (options) => {
    connections++
    openNow++
    ignores = options.shouldIgnoreJid
    let closed = false
    const ev = makeEventBuffer(pino({ level: "silent" }))
    const ws = new class extends EventEmitter { get isClosed(): boolean { return closed } }()
    setImmediate(() => ev.emit("connection.update", opening))
    const unexpected = async (): Promise<never> => { throw new Error("setup must only read the group list") }
    const found = options.auth.creds.me?.lid === anna.lid ? groups.anna : groups.ben
    return {
      ev, ws, authState: { creds: options.auth.creds }, waitForMessage: unexpected, sendMessage: unexpected, sendPresenceUpdate: unexpected,
      groupMetadata: unexpected, executeUSyncQuery: unexpected, messageMutex: noMessages, registerSocketEndHandler() {},
      async groupFetchAllParticipating() { return Object.fromEntries((found ?? []).map((item) => [item.id, item])) },
      async end() {
        if (!closed) openNow--
        closed = true
        ws.emit("close")
      },
    }
  }
  const file = (name: string): string => join(root, name, "device.json")
  return {
    root, file, connections: () => connections, ignores: (jid: string) => ignores?.(jid),
    configure: (subject?: string, messagesTo: "private" | "group" = "private", notes?: string) => configureDevices(root, { group: subject, notes, messagesTo, sentLogs: "/srv/sent", openWire, newest: async () => [2, 3000, 1] }),
    /** Nothing written, no connection or lock left behind. */
    untouched(): boolean {
      for (const name of ["anna", "ben"]) lockDedicatedAuth(join(root, name, "whatsapp-linked-auth"))[Symbol.dispose]()
      return openNow === 0 && !existsSync(file("anna")) && !existsSync(file("ben"))
    },
    [Symbol.dispose]: () => rmSync(root, { recursive: true }),
  }
}

test("each device learns the other person from the other login, without a connection", async () => {
  using f = linkedDevices()
  const output = (await f.configure()).join("\n")
  const device = (name: string, own: typeof anna, person: string, other: typeof anna) => ({
    version: 2, account: name, ownerJid: own.jid, person, personJid: other.jid, personLid: other.lid, messagesTo: "private",
    authDir: join(f.root, name, "whatsapp-linked-auth"), stateDir: join(f.root, name, "state"),
    relaySocketPath: join(f.root, name, "relay/relay.sock"), sentLog: `/srv/sent/${name}.jsonl`,
  })
  expect(loadDedicatedConfig(f.file("anna"))).toEqual(device("anna", anna, "ben", ben) as never)
  expect(loadDedicatedConfig(f.file("ben"))).toEqual(device("ben", ben, "anna", anna) as never)
  expect(statSync(f.file("anna")).mode & 0o777).toBe(0o600)
  expect(f.connections()).toBe(0)
  // Without the path it saved to: a temporary folder's name can hold as many digits in a row as an id.
  expect(output.replaceAll(f.root, "")).not.toMatch(/\d{5,}|@/)
})

test("a group both are in goes to both devices, and one that one person is alone in only to theirs", async () => {
  using f = linkedDevices({ anna: [group(9, "Something else", [member(anna), member(cleo)]), both, own], ben: [both] })
  const output = await f.configure("Notes")
  expect(output[0]).toBe('Group "Notes": anna and ben.')
  for (const name of ["anna", "ben"]) expect(loadDedicatedConfig(f.file(name)).group).toEqual({ jid: both.id, reads: "person" })
  expect((await f.configure("Vibeterm AI"))[0]).toBe('Group "Vibeterm AI": anna alone.')
  expect([loadDedicatedConfig(f.file("anna")).group, loadDedicatedConfig(f.file("ben")).group]).toEqual([{ jid: own.id, reads: "account" }, undefined])
})

test("messages nobody asked for can go to a group, if both people are in it", async () => {
  using f = linkedDevices({ anna: [both, own], ben: [both] })
  await expect(f.configure(undefined, "group")).rejects.toThrow("a group that holds both people")
  await expect(f.configure("Vibeterm AI", "group")).rejects.toThrow("a group that holds both people")
  expect(f.untouched()).toBe(true)
  await f.configure("Notes", "group")
  for (const name of ["anna", "ben"]) expect(loadDedicatedConfig(f.file(name)).messagesTo).toBe("group")
})

test("a notes group goes to the device of the one person in it, beside the other group, after one look at each account", async () => {
  using f = linkedDevices({ anna: [both, own], ben: [both] })
  expect((await f.configure("Notes", "group", "Vibeterm AI")).slice(0, 2)).toEqual(['Group "Notes": anna and ben.', 'Notes group "Vibeterm AI": anna alone. All that anna writes there goes to the AI.'])
  expect(f.connections()).toBe(2)
  const [annas, bens] = [loadDedicatedConfig(f.file("anna")), loadDedicatedConfig(f.file("ben"))]
  expect(annas).toMatchObject({ group: { jid: both.id, reads: "person" }, notes: { jid: own.id } })
  expect(bens).toMatchObject({ group: { jid: both.id, reads: "person" } })
  expect(bens.notes).toBeUndefined()
  await f.configure("Notes")
  expect(loadDedicatedConfig(f.file("anna")).notes).toBeUndefined()
})

test.each([
  ["both people are in", { anna: [both], ben: [both] }, undefined, '"Notes" holds both "anna" and "ben". The notes group must hold one of them alone.'],
  ["a stranger is in", { anna: [group(1, "Notes", [member(anna), member(cleo)])] }, undefined, '"Notes" holds somebody else (2 members). The notes group must hold one of the two people alone.'],
  ["is a community", { anna: [{ ...own, subject: "Notes", isCommunity: true }] }, undefined, "The notes group must hold one of the two people alone."],
  ["is not there", {}, undefined, 'Neither "anna" nor "ben" is in a group named "Notes".'],
  ["each of them has", { anna: [group(3, "Notes", [member(anna)])], ben: [group(4, "Notes", [member(ben)])] }, undefined, "each in a group of their own"],
  ["is the other group too", { anna: [group(3, "Notes", [member(anna)])] }, "Notes", '"Notes" can be the group or the notes group, not both.'],
] as const)("refuses a notes group that %s and writes nothing", async (_name, groups, subject, reason) => {
  using f = linkedDevices(groups as Parameters<typeof linkedDevices>[0])
  await expect(f.configure(subject, "private", "Notes")).rejects.toThrow(reason)
  expect(f.untouched()).toBe(true)
})

test("a member listed by number and by LID is one person", async () => {
  using f = linkedDevices({ anna: [group(2, "Vibeterm AI", [{ id: anna.jid }, { id: anna.lid }])] })
  await f.configure("Vibeterm AI")
  expect(loadDedicatedConfig(f.file("anna")).group?.reads).toBe("account")
})

test.each([
  ["no group of that name", {}, 'Neither "anna" nor "ben" is in a group named "Notes".'],
  ["two groups of that name", { anna: [both, { ...both, id: "12000000003@g.us" }], ben: [both] }, '"anna" is in 2 groups named "Notes"'],
  ["a group each of them has", { anna: [group(3, "Notes", [member(anna)])], ben: [group(4, "Notes", [member(ben)])] }, "each in a group of their own"],
  ["a third member", { anna: [group(1, "Notes", [member(anna), member(ben), member(cleo)])], ben: [both] }, "holds somebody else (3 members)"],
  ["a group with a stranger", { ben: [group(1, "Notes", [member(ben), member(cleo)])] }, "holds 2 members, but not both"],
  ["a list that is cut short", { anna: [{ ...both, size: 3 }], ben: [both] }, "holds somebody else"],
  ["a community", { anna: [{ ...both, isCommunity: true }], ben: [both] }, "is a community"],
] as const)("refuses %s and writes nothing", async (_name, groups, reason) => {
  using f = linkedDevices(groups as Parameters<typeof linkedDevices>[0])
  await expect(f.configure("Notes")).rejects.toThrow(reason)
  expect(f.untouched()).toBe(true)
})

test("a phone linked into the wrong folder is refused by name before anything is written", async () => {
  using f = linkedDevices({}, { linked: { anna: ben, ben } })
  const reason = `The phone linked as "anna" is not anna's number in people.json.`
  await expect(f.configure()).rejects.toThrow(reason)
  await expect(checkLogin(f.root, "anna")).rejects.toThrow(reason)
  expect(await checkLogin(f.root, "ben")).toBe('The phone linked as "ben" is the right one.')
  expect(f.untouched()).toBe(true)
})

test("says whose phone is still missing, and what is wrong with the list of people", async () => {
  using f = linkedDevices({}, { linked: { anna } })
  await expect(f.configure()).rejects.toThrow('"ben" has no usable linked device.')
  await expect(checkLogin(f.root, "cleo")).rejects.toThrow('people.json does not name "cleo".')
  const people = join(f.root, "people.json")
  for (const content of ["{}", `{"anna": "15550001111"}`, `{"anna": "15550001111", "ben": "15550001111"}`, `{"anna": "+1 555", "ben": "15550002222"}`, "nothing"]) {
    writeFileSync(people, content)
    await expect(f.configure()).rejects.toThrow("people.json must be your own file with mode 0600")
  }
  writeFileSync(people, `{"anna": "15550001111", "ben": "15550002222"}`)
  chmodSync(people, 0o644)
  await expect(f.configure()).rejects.toThrow("people.json must be your own file with mode 0600")
})

test("does not touch a device the connector is using", async () => {
  using f = linkedDevices()
  using _running = lockDedicatedAuth(join(f.root, "ben", "whatsapp-linked-auth"))
  await expect(f.configure()).rejects.toThrow('The login of "ben" is in use.')
})

test.each([
  [DisconnectReason.loggedOut, 3, 'WhatsApp logged the device of "anna" out. Link it again.'],
  [DisconnectReason.connectionLost, 1, "WhatsApp closed the connection. Try again."],
  [403, 2, "WhatsApp refused this client (code 403)."],
  [405, 2, "WhatsApp refused this client as too old (code 405). Baileys needs an update."],
])("says what a connection closed with %i means, and leaves the login alone", async (statusCode, status, message) => {
  using f = linkedDevices({}, { opening: { connection: "close", lastDisconnect: { error: new Boom("closed", { statusCode }), date: new Date() } } })
  await expect(f.configure("Notes")).rejects.toMatchObject({ status, message })
  expect(f.untouched()).toBe(true)
  expect(existsSync(join(f.root, "anna", "whatsapp-linked-auth", "dedicated-link.json"))).toBe(true)
})

test("looking a group up reads no message from anybody", async () => {
  using f = linkedDevices({ anna: [both], ben: [both] })
  await f.configure("Notes")
  expect([both.id, anna.jid, ben.jid, cleo.lid, "status@broadcast"].map(f.ignores)).toEqual([true, true, true, true, true])
})
