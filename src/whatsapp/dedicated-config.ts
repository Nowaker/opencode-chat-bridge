import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs"
import { basename, isAbsolute, relative, resolve, sep } from "node:path"
import { isRecord } from "../otp/guards"

export class DedicatedRefusal extends Error {
  constructor(readonly code: "config" | "credentials" | "identity" | "auth-locked") {
    super(code)
  }
}

/**
 * `reads`: whose messages in the group are for the AI. "person": both people are in it, and this device reads the other
 * one, as in the private chat. "account": the account's owner is alone in it and writes to their own device.
 */
export type DeviceGroup = { readonly jid: string; readonly reads: "person" | "account" }

/** The device linked to `account` writes to `person`, the other one, whose phone rings because the message is not their own. */
export type DedicatedConfig = {
  readonly version: 2
  readonly account: string
  readonly ownerJid: string
  readonly person: string
  readonly personJid: string
  readonly personLid: string
  readonly group?: DeviceGroup
  /** Where the relay puts messages nobody asked for. */
  readonly messagesTo: "private" | "group"
  readonly authDir: string
  readonly stateDir: string
  readonly relaySocketPath: string
  readonly sentLog: string
}

const KEYS = new Set(["version", "account", "ownerJid", "person", "personJid", "personLid", "group", "messagesTo", "authDir", "stateDir", "relaySocketPath", "sentLog"])
const ACCOUNT_JID = /^([1-9]\d{0,19})(?::\d{1,4})?@(s\.whatsapp\.net|lid)$/
const GROUP_JID = /^[1-9]\d{0,29}(?:-\d{1,20})?@g\.us$/

export function canonicalAccountJid(value: unknown): string | undefined {
  if (typeof value !== "string" || value !== value.trim()) return
  const match = ACCOUNT_JID.exec(value)
  if (match) return `${match[1]}@${match[2]}`
}

export function isPersonName(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9-]{0,19}$/.test(value)
}

function exactAccountJid(value: unknown, server: "s.whatsapp.net" | "lid"): string {
  const jid = canonicalAccountJid(value)
  if (!jid || jid !== value || !jid.endsWith(`@${server}`)) throw new DedicatedRefusal("config")
  return jid
}

function deviceGroup(value: unknown): DeviceGroup | undefined {
  if (value === undefined) return
  if (!isRecord(value) || Object.keys(value).some((key) => key !== "jid" && key !== "reads") || typeof value.jid !== "string" ||
      !GROUP_JID.test(value.jid) || (value.reads !== "person" && value.reads !== "account")) throw new DedicatedRefusal("config")
  return { jid: value.jid, reads: value.reads }
}

function absolutePath(value: unknown): string {
  if (typeof value !== "string" || !isAbsolute(value) || value === sep || resolve(value) !== value || /[\p{Cc}]/u.test(value)) {
    throw new DedicatedRefusal("config")
  }
  return value
}

function socketPath(value: unknown): string {
  const path = absolutePath(value)
  if (Buffer.byteLength(path) > 107) throw new DedicatedRefusal("config")
  return path
}

function overlaps(first: string, second: string): boolean {
  const inside = (root: string, path: string): boolean => {
    const child = relative(root, path)
    return child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child)
  }
  return inside(first, second) || inside(second, first)
}

export function parseConfig(value: unknown): DedicatedConfig {
  if (!isRecord(value) || Object.keys(value).some((key) => !KEYS.has(key)) || value.version !== 2) throw new DedicatedRefusal("config")
  const { account, person, messagesTo } = value
  const ownerJid = exactAccountJid(value.ownerJid, "s.whatsapp.net")
  const personJid = exactAccountJid(value.personJid, "s.whatsapp.net")
  const personLid = exactAccountJid(value.personLid, "lid")
  const group = deviceGroup(value.group)
  const authDir = absolutePath(value.authDir)
  const stateDir = absolutePath(value.stateDir)
  const relaySocketPath = socketPath(value.relaySocketPath)
  const sentLog = absolutePath(value.sentLog)
  if (!isPersonName(account) || !isPersonName(person) || account === person || ownerJid === personJid ||
      (messagesTo !== "private" && (messagesTo !== "group" || group?.reads !== "person")) ||
      basename(authDir) !== "whatsapp-linked-auth" || [stateDir, relaySocketPath, sentLog].some((path) => overlaps(authDir, path))) {
    throw new DedicatedRefusal("config")
  }
  return { version: 2, account, ownerJid, person, personJid, personLid, ...(group && { group }), messagesTo, authDir, stateDir, relaySocketPath, sentLog }
}

/** Open an owned regular 0600 file without following a symlink or blocking on a FIFO. */
export function openPrivateFile(path: string, flags: number): number {
  const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o600 || stat.nlink !== 1) {
      throw new DedicatedRefusal("config")
    }
    return fd
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

export function readPrivateJson(path: string): unknown {
  const fd = openPrivateFile(path, constants.O_RDONLY)
  try {
    if (fstatSync(fd).size > 1024 * 1024) throw new DedicatedRefusal("config")
    return JSON.parse(readFileSync(fd, "utf8"))
  } finally {
    closeSync(fd)
  }
}

/** Load only the explicit private config. No environment or checkout discovery. */
export function loadDedicatedConfig(path: string): DedicatedConfig {
  try {
    const absolute = absolutePath(path)
    if (realpathSync(absolute) !== absolute) throw new DedicatedRefusal("config")
    const config = parseConfig(readPrivateJson(absolute))
    if (overlaps(config.authDir, absolute)) throw new DedicatedRefusal("config")
    return config
  } catch (error) {
    if (error instanceof Error) throw new DedicatedRefusal("config")
    throw error
  }
}
