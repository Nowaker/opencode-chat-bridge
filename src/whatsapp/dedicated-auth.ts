import { closeSync, constants, lstatSync, readdirSync, realpathSync } from "node:fs"
import { dirname, join } from "node:path"
import { BufferJSON, proto, useMultiFileAuthState } from "baileys"
import type { AuthenticationCreds } from "baileys"
import { isRecord, isSafeInt } from "../otp/guards"
import { writePrivateText } from "../otp/private-files"
import { canonicalAccountJid, DedicatedRefusal, openPrivateFile, readPrivateJson } from "./dedicated-config"
import type { DedicatedConfig } from "./dedicated-config"
import { tryExclusiveLock } from "./dedicated-lock"

/** Hold the same lock file as the pairing CLI, so linking and running never overlap. */
export function lockDedicatedAuth(authDir: string): Disposable {
  const parent = dirname(authDir)
  const stat = lstatSync(parent, { throwIfNoEntry: false })
  if (!stat?.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o700 || realpathSync(parent) !== parent) {
    throw new DedicatedRefusal("credentials")
  }
  const fd = openPrivateFile(`${authDir}.lock`, constants.O_CREAT | constants.O_RDWR)
  try {
    const lock = tryExclusiveLock(fd)
    if (lock === "held") throw new DedicatedRefusal("auth-locked")
    if (lock === "failed") throw new DedicatedRefusal("credentials")
    return { [Symbol.dispose]: () => closeSync(fd) }
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

function bytes(value: unknown, length?: number): boolean {
  return value instanceof Uint8Array && (length === undefined ? value.length > 0 : value.length === length)
}

function keyPair(value: unknown): boolean {
  return isRecord(value) && bytes(value.public, 32) && bytes(value.private, 32)
}

function validateCreds(creds: AuthenticationCreds, marker: unknown, ownerJid: string): void {
  const { signedPreKey } = creds
  // A saved account holds its bytes as base64 text, which Baileys reads the same way.
  const account = proto.ADVSignedDeviceIdentity.fromObject(creds.account ?? {})
  const pn = canonicalAccountJid(creds.me?.id)
  const lid = canonicalAccountJid(creds.me?.lid)
  if (!isRecord(marker) || marker.version !== 1 || !isSafeInt(marker.pairedAt) || marker.pairedAt <= 0 || marker.pairedAt > Date.now() ||
      !isSafeInt(marker.registrationId) || marker.registrationId < 0 || marker.registrationId !== creds.registrationId ||
      !pn?.endsWith("@s.whatsapp.net") || marker.ownerJid !== pn || creds.registered !== true ||
      !keyPair(creds.noiseKey) || !keyPair(creds.signedIdentityKey) || !keyPair(signedPreKey?.keyPair) || !bytes(signedPreKey?.signature, 64) ||
      !bytes(account.details) || !bytes(account.accountSignature, 64) || !bytes(account.accountSignatureKey, 32) || !bytes(account.deviceSignature, 64) ||
      typeof creds.advSecretKey !== "string" || !creds.advSecretKey) {
    throw new DedicatedRefusal("credentials")
  }
  if (ownerJid !== pn && (ownerJid !== lid || !lid.endsWith("@lid"))) throw new DedicatedRefusal("identity")
}

/** The account the pairing command linked this store to. */
export function linkedAccount(authDir: string): string {
  try {
    const marker = readPrivateJson(join(authDir, "dedicated-link.json"))
    const owner = isRecord(marker) ? canonicalAccountJid(marker.ownerJid) : undefined
    if (owner) return owner
  } catch (error) {
    if (!(error instanceof Error)) throw error
  }
  throw new DedicatedRefusal("credentials")
}

/** Call only under the pairing-compatible lock. Do not initialize, import, or pair here. */
export async function loadDedicatedAuth(config: Pick<DedicatedConfig, "authDir" | "ownerJid">): Promise<Awaited<ReturnType<typeof useMultiFileAuthState>>> {
  const { authDir, ownerJid } = config
  try {
    const stat = lstatSync(authDir)
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o700) throw new DedicatedRefusal("credentials")
    const marker = readPrivateJson(join(authDir, "dedicated-link.json"))
    const credsPath = join(authDir, "creds.json")
    closeSync(openPrivateFile(credsPath, constants.O_RDONLY))
    for (const item of readdirSync(authDir)) closeSync(openPrivateFile(join(authDir, item), constants.O_RDONLY))
    const { state } = await useMultiFileAuthState(authDir)
    validateCreds(state.creds, marker, ownerJid)
    return {
      state,
      async saveCreds() {
        writePrivateText(credsPath, JSON.stringify(state.creds, BufferJSON.replacer))
      },
    }
  } catch (error) {
    if (error instanceof DedicatedRefusal && error.code === "identity") throw error
    if (error instanceof Error) throw new DedicatedRefusal("credentials")
    throw error
  }
}
