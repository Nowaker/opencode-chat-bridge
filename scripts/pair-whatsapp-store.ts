import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync,
  openSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs"
import { basename, dirname, isAbsolute, join, normalize } from "node:path"
import { BufferJSON } from "baileys"
import type { AuthenticationCreds } from "baileys"
import { canonicalAccountJid } from "../src/whatsapp/dedicated-config"
import { tryExclusiveLock } from "../src/whatsapp/dedicated-lock"

export class PairingError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

const privateFileFlags = constants.O_NOFOLLOW | constants.O_NONBLOCK

function checkLocation(path: string): void {
  if (!isAbsolute(path) || normalize(path) !== path || basename(path) !== "whatsapp-linked-auth") {
    throw new PairingError(2, "Use an absolute, canonical --auth-dir ending in whatsapp-linked-auth.")
  }
  const parent = dirname(path)
  if (realpathSync(parent) !== parent) {
    throw new PairingError(3, "The auth parent path must not contain symbolic links.")
  }
  const info = lstatSync(parent)
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0) {
    throw new PairingError(3, "The auth parent must be owned by this user and not writable by others.")
  }
}

function checkFresh(path: string, create: boolean): void {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (info) {
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) {
      throw new PairingError(3, "The auth directory must be an owned, non-symlink directory with mode 0700.")
    }
    const files = readdirSync(path)
    if (files.includes("creds.json")) {
      throw new PairingError(3, "The auth directory already holds a login. This command never opens or replaces one.")
    }
    if (files.length === 0 || !create) return
    // The keys of an attempt that failed after the phone had accepted it. Its login was never saved, so they are of no use.
    renameSync(path, `${path}.failed-${Date.now()}`)
  }
  if (create) mkdirSync(path, { mode: 0o700 })
}

function verifyPrivateFile(fd: number): void {
  const info = fstatSync(fd)
  if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 || (info.mode & 0o777) !== 0o600) {
    throw new PairingError(3, "The lock and auth files must be owned, regular files with mode 0600 and no extra links.")
  }
}

function acquireLock(path: string, create: boolean): number | undefined {
  const lockPath = `${path}.lock`
  if (!create && !lstatSync(lockPath, { throwIfNoEntry: false })) return undefined
  const fd = openSync(lockPath, constants.O_RDWR | privateFileFlags | (create ? constants.O_CREAT : 0), 0o600)
  try {
    verifyPrivateFile(fd)
    const lock = tryExclusiveLock(fd)
    if (lock === "held") throw new PairingError(3, "The dedicated auth store is already locked.")
    if (lock === "failed") throw new PairingError(3, "Could not acquire the dedicated auth lock.")
    return fd
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

export function checkFreshStore(path: string): void {
  checkLocation(path)
  const fd = acquireLock(path, false)
  try {
    checkFresh(path, false)
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function lockFreshStore(path: string): Disposable {
  checkLocation(path)
  const fd = acquireLock(path, true)
  if (fd === undefined) throw new PairingError(3, "Could not open the dedicated auth lock.")
  try {
    checkFresh(path, true)
    return { [Symbol.dispose]: () => closeSync(fd) }
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

export function linkedOwner(creds: AuthenticationCreds): string | undefined {
  if (!creds.account?.accountSignatureKey?.length || !creds.account.deviceSignature?.length) return undefined
  const owner = canonicalAccountJid(creds.me?.id)
  return owner?.endsWith("@s.whatsapp.net") ? owner : undefined
}

function publishFile(path: string, body: string): void {
  const temporary = `${path}.new`
  const fd = openSync(temporary, "wx+", 0o600)
  try {
    writeFileSync(fd, body, "utf8")
    fsyncSync(fd)
    verifyPrivateFile(fd)
    if (readFileSync(temporary, "utf8") !== body) throw new PairingError(5, "Auth file verification failed.")
    linkSync(temporary, path)
  } finally {
    closeSync(fd)
    unlinkSync(temporary)
  }
}

export function publishLinkedStore(path: string, creds: AuthenticationCreds, signal: AbortSignal): void {
  const ownerJid = linkedOwner(creds)
  if (!ownerJid) throw new PairingError(4, "WhatsApp did not authenticate a signed linked-device phone-number identity.")
  const directory = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | privateFileFlags)
  try {
    for (const item of readdirSync(path)) {
      const fd = openSync(join(path, item), constants.O_RDONLY | privateFileFlags)
      try {
        verifyPrivateFile(fd)
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
    }
    const registered = { ...creds, registered: true, pairingCode: undefined }
    publishFile(join(path, "creds.json"), JSON.stringify(registered, BufferJSON.replacer))
    fsyncSync(directory)
    signal.throwIfAborted()
    publishFile(join(path, "dedicated-link.json"), JSON.stringify({
      version: 1, pairedAt: Date.now(), ownerJid, registrationId: creds.registrationId,
    }))
    try {
      fsyncSync(directory)
    } catch (error) {
      unlinkSync(join(path, "dedicated-link.json"))
      throw error
    }
  } finally {
    closeSync(directory)
  }
}
