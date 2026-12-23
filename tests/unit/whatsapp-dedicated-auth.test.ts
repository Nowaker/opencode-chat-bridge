import { expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BufferJSON, initAuthCreds } from "baileys"
import { loadDedicatedAuth, lockDedicatedAuth } from "../../src/whatsapp/dedicated-auth"
import { DedicatedRefusal, loadDedicatedConfig } from "../../src/whatsapp/dedicated-config"

function runtime() {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "whatsapp-dedicated-auth-"))
  const config = {
    authDir: join(directory, "whatsapp-linked-auth"), stateDir: join(directory, "state"),
    relaySocketPath: join(directory, "relay.sock"), ownerJid: "15550001111@s.whatsapp.net", aiGroupJid: "12000000001@g.us",
  }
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

test("dedicated console suppresses real libsignal session dumps without silencing fixed status writes", () => {
  const root = new URL("../../", import.meta.url).pathname
  const script = `
    const { silenceDedicatedConsole } = await import("./src/whatsapp/dedicated-console.ts")
    if (process.argv.includes("quiet")) silenceDedicatedConsole()
    const { default: SessionRecord } = await import("libsignal/src/session_record.js")
    const session = { indexInfo: { closed: -1 }, syntheticMarker: "fixture-session-do-not-print" }
    const record = new SessionRecord()
    record.closeSession(session)
    record.closeSession(session)
    if (session.indexInfo.closed === -1) process.exit(4)
    const { writeSync } = await import("node:fs")
    writeSync(1, "status\\n")
  `
  const control = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], { cwd: root })
  expect(control.exitCode).toBe(0)
  expect(control.stdout.toString()).toContain("fixture-session-do-not-print")
  expect(control.stderr.toString()).toContain("fixture-session-do-not-print")

  const quiet = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script, "quiet"], { cwd: root })
  expect(quiet.exitCode).toBe(0)
  expect(quiet.stdout.toString()).toBe("status\n")
  expect(quiet.stderr.toString()).toBe("")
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
  creds.account = { details: Buffer.alloc(1), accountSignature: Buffer.alloc(64), accountSignatureKey: Buffer.alloc(32), deviceSignature: Buffer.alloc(64) }
  writeFileSync(join(f.config.authDir, "creds.json"), JSON.stringify(creds, BufferJSON.replacer), { mode: 0o600 })
  const marker = join(f.config.authDir, "dedicated-link.json")
  const record = { version: 1, pairedAt: 1, ownerJid: f.config.ownerJid, registrationId: creds.registrationId }
  writeFileSync(marker, JSON.stringify(record), { mode: 0o600 })
  expect((await loadDedicatedAuth(f.config)).state.creds.registered).toBe(true)
  expect(await loadDedicatedAuth({ ...f.config, ownerJid: "15550001112@s.whatsapp.net" }).catch((error: unknown) => error)).toEqual(new DedicatedRefusal("identity"))
  writeFileSync(marker, JSON.stringify({ ...record, registrationId: creds.registrationId + 1 }))
  expect(await loadDedicatedAuth(f.config).catch((error: unknown) => error)).toEqual(new DedicatedRefusal("credentials"))
})
