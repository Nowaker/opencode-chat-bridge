import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs"
import { basename, isAbsolute, relative, resolve, sep } from "node:path"
import { isRecord } from "../otp/guards"

export class DedicatedRefusal extends Error {
  constructor(readonly code: "config" | "credentials" | "identity" | "auth-locked" | "family-scope") {
    super(code)
  }
}

export type FamilyConfig = {
  readonly groupJid: string
  readonly memberJid: string
  readonly socketPath: string
}

export type AllowedPerson = {
  readonly name: string
  readonly jids: readonly [string, ...string[]]
}

export type DedicatedConfig = {
  readonly authDir: string
  readonly stateDir: string
  readonly relaySocketPath: string
  readonly ownerJid: string
  readonly aiGroupJid: string
  readonly family?: FamilyConfig
  readonly people?: readonly AllowedPerson[]
}

const ACCOUNT_JID = /^([1-9]\d{0,19})(?::\d{1,4})?@(s\.whatsapp\.net|lid)$/
const GROUP_JID = /^[1-9]\d{0,29}(?:-\d{1,20})?@g\.us$/

export function canonicalAccountJid(value: unknown): string | undefined {
  if (typeof value !== "string" || value !== value.trim()) return
  const match = ACCOUNT_JID.exec(value)
  if (match) return `${match[1]}@${match[2]}`
}

function exactAccountJid(value: unknown): string {
  const jid = canonicalAccountJid(value)
  if (!jid || jid !== value) throw new DedicatedRefusal("config")
  return jid
}

export function personName(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && [...value].length <= 40 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
}

function parsePeople(value: unknown, ownerJid: string): readonly AllowedPerson[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new DedicatedRefusal("config")
  const seen = new Set([ownerJid])
  return value.map((entry: unknown) => {
    if (!isRecord(entry) || Object.keys(entry).length !== 2 || !personName(entry.name) || !Array.isArray(entry.jids) || entry.jids.length > 2) {
      throw new DedicatedRefusal("config")
    }
    const [phone, lid] = entry.jids.map(exactAccountJid)
    if (!phone || !/^[1-9]\d{0,14}@s\.whatsapp\.net$/.test(phone) || (lid !== undefined && !lid.endsWith("@lid"))) {
      throw new DedicatedRefusal("config")
    }
    const jids: AllowedPerson["jids"] = lid === undefined ? [phone] : [phone, lid]
    for (const jid of jids) {
      if (seen.has(jid)) throw new DedicatedRefusal("config")
      seen.add(jid)
    }
    return { name: entry.name, jids }
  })
}

function exactGroupJid(value: unknown): string {
  if (typeof value !== "string" || value !== value.trim() || !GROUP_JID.test(value)) throw new DedicatedRefusal("config")
  return value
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
  if (!isRecord(value) || Object.keys(value).some((key) => !["authDir", "stateDir", "relaySocketPath", "ownerJid", "aiGroupJid", "family", "people"].includes(key))) {
    throw new DedicatedRefusal("config")
  }
  const authDir = absolutePath(value.authDir)
  const stateDir = absolutePath(value.stateDir)
  const relaySocketPath = socketPath(value.relaySocketPath)
  const ownerJid = exactAccountJid(value.ownerJid)
  const aiGroupJid = exactGroupJid(value.aiGroupJid)
  if (basename(authDir) !== "whatsapp-linked-auth" || overlaps(authDir, stateDir) || overlaps(authDir, relaySocketPath)) {
    throw new DedicatedRefusal("config")
  }
  const people = parsePeople(value.people, ownerJid)
  const base = { authDir, stateDir, relaySocketPath, ownerJid, aiGroupJid, ...(people.length ? { people } : {}) }
  if (value.family === undefined) return base
  if (!isRecord(value.family) || Object.keys(value.family).some((key) => !["groupJid", "memberJid", "socketPath"].includes(key))) {
    throw new DedicatedRefusal("config")
  }
  const family = {
    groupJid: exactGroupJid(value.family.groupJid),
    memberJid: exactAccountJid(value.family.memberJid),
    socketPath: socketPath(value.family.socketPath),
  }
  if (family.groupJid === aiGroupJid || family.memberJid === ownerJid || family.socketPath === relaySocketPath || overlaps(authDir, family.socketPath)) {
    throw new DedicatedRefusal("config")
  }
  return { ...base, family }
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
