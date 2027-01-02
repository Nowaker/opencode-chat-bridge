import { expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BufferJSON, initAuthCreds, proto } from "baileys"
import { loadDedicatedAuth, lockDedicatedAuth } from "../../src/whatsapp/dedicated-auth"
import { DedicatedRefusal, loadDedicatedConfig, parseConfig } from "../../src/whatsapp/dedicated-config"
import { anna, ben, deviceConfig, groupJid, notesJid } from "../support/whatsapp-device"

function runtime() {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "whatsapp-dedicated-auth-"))
  const config = deviceConfig(directory, { group: { jid: groupJid, reads: "person" } })
  const path = join(directory, "config.json")
  writeFileSync(path, JSON.stringify(config), { mode: 0o600 })
  return { config, path, [Symbol.dispose]: () => rmSync(directory, { recursive: true }) }
}

test("only owned 0600 config files are accepted, and a symlink cannot redirect config", () => {
  using f = runtime()
  expect(loadDedicatedConfig(f.path)).toEqual(f.config)
  const link = `${f.path}.link`
  symlinkSync(f.path, link)
  expect(() => loadDedicatedConfig(link)).toThrow("config")
  chmodSync(f.path, 0o644)
  expect(() => loadDedicatedConfig(f.path)).toThrow("config")
})

const device = deviceConfig("/private/anna")
test.each([
  ["another version", { version: 1 }],
  ["a field nobody knows", { familyGroup: groupJid }],
  ["the account as its own person", { person: "anna" }],
  ["the owner's number as the person's", { personJid: anna.jid }],
  ["a name that could be a path", { account: "../ben" }],
  ["a number in place of the LID", { personLid: ben.jid }],
  ["a LID in place of the number", { ownerJid: anna.lid }],
  ["a device's own id", { personJid: "15550002222:3@s.whatsapp.net" }],
  ["a person as the group", { group: { jid: ben.jid, reads: "person" } }],
  ["a group without a reader", { group: { jid: groupJid } }],
  ["a person as the notes group", { notes: { jid: ben.jid } }],
  ["a notes group somebody else is to read", { notes: { jid: notesJid, reads: "person" } }],
  ["one group for both", { group: { jid: groupJid, reads: "account" }, notes: { jid: groupJid } }],
  ["messages to the notes group", { messagesTo: "group", notes: { jid: notesJid } }],
  ["messages to a group there is none of", { messagesTo: "group" }],
  ["messages to a group its owner is alone in", { messagesTo: "group", group: { jid: groupJid, reads: "account" } }],
  ["the log inside the login", { sentLog: "/private/anna/whatsapp-linked-auth/anna.jsonl" }],
  ["a login folder of another name", { authDir: "/private/anna/auth" }],
  ["a relative path", { stateDir: "state" }],
  ["a socket path too long to open", { relaySocketPath: `/${"x".repeat(107)}` }],
])("the device file refuses %s", (_name, change) => {
  expect(() => parseConfig({ ...device, ...change })).toThrow("config")
})

test("the device file takes both kinds of group, and a notes group with or without one", () => {
  const notes = { jid: notesJid }
  for (const more of [{ messagesTo: "group", group: { jid: groupJid, reads: "person" } }, { group: { jid: groupJid, reads: "account" } }, { notes }, { messagesTo: "group", group: { jid: groupJid, reads: "person" }, notes }] as const) {
    expect(parseConfig({ ...device, ...more })).toEqual({ ...device, ...more })
  }
})

test("nothing a library logs to the console gets out, but the fixed status lines do", () => {
  const script = `
    const { silenceDedicatedConsole } = await import("./src/whatsapp/dedicated-console.ts")
    silenceDedicatedConsole()
    for (const method of ["log", "info", "warn", "error", "debug", "dir", "table", "trace"]) console[method]("private")
    const { writeSync } = await import("node:fs")
    writeSync(1, "status\\n")
  `
  const { exitCode, stdout, stderr } = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], { cwd: new URL("../../", import.meta.url).pathname })
  expect({ exitCode, stdout: stdout.toString(), stderr: stderr.toString() }).toEqual({ exitCode: 0, stdout: "status\n", stderr: "" })
})

test("pairing and production cannot hold the lock on the same inode at once, and release does not replace the lock", () => {
  using f = runtime()
  const lock = `${f.config.authDir}.lock`
  let inode: number
  {
    using _first = lockDedicatedAuth(f.config.authDir)
    inode = statSync(lock).ino
    expect(() => lockDedicatedAuth(f.config.authDir)).toThrow("auth-locked")
  }
  using _next = lockDedicatedAuth(f.config.authDir)
  expect(statSync(lock).ino).toBe(inode)
})

test("absent credentials never initialize a new store", async () => {
  using f = runtime()
  using _lock = lockDedicatedAuth(f.config.authDir)
  mkdirSync(f.config.authDir, { mode: 0o700 })
  expect(await loadDedicatedAuth(f.config).catch((error: unknown) => error)).toEqual(new DedicatedRefusal("credentials"))
  expect(readdirSync(f.config.authDir)).toEqual([])
})

test("registered credentials with the matching pairing marker reopen without linking, and another account is refused", async () => {
  using f = runtime()
  using _lock = lockDedicatedAuth(f.config.authDir)
  mkdirSync(f.config.authDir, { mode: 0o700 })
  const creds = initAuthCreds()
  creds.me = { id: "15550001111:4@s.whatsapp.net" }
  creds.registered = true
  creds.account = proto.ADVSignedDeviceIdentity.create({ details: Buffer.alloc(1), accountSignature: Buffer.alloc(64), accountSignatureKey: Buffer.alloc(32), deviceSignature: Buffer.alloc(64) })
  writeFileSync(join(f.config.authDir, "creds.json"), JSON.stringify(creds, BufferJSON.replacer), { mode: 0o600 })
  const marker = join(f.config.authDir, "dedicated-link.json")
  const record = { version: 1, pairedAt: 1, ownerJid: f.config.ownerJid, registrationId: creds.registrationId }
  writeFileSync(marker, JSON.stringify(record), { mode: 0o600 })
  expect((await loadDedicatedAuth(f.config)).state.creds.registered).toBe(true)
  expect(await loadDedicatedAuth({ ...f.config, ownerJid: "15550001112@s.whatsapp.net" }).catch((error: unknown) => error)).toEqual(new DedicatedRefusal("identity"))
  writeFileSync(marker, JSON.stringify({ ...record, registrationId: creds.registrationId + 1 }))
  expect(await loadDedicatedAuth(f.config).catch((error: unknown) => error)).toEqual(new DedicatedRefusal("credentials"))
})
