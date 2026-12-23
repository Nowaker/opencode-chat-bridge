import { lstatSync, realpathSync } from "node:fs"
import { join } from "node:path"
import type { BaileysEventMap, GroupMetadata } from "baileys"
import { writePrivateText } from "../otp/private-files"
import { linkedAccount, loadDedicatedAuth, lockDedicatedAuth } from "./dedicated-auth"
import { DedicatedRefusal, parseConfig } from "./dedicated-config"
import type { DedicatedConfig } from "./dedicated-config"
import { disconnect } from "./dedicated-connection"
import { closeCode, dedicatedProvider, newestVersion } from "./dedicated-provider"
import type { OpenWire, Provider } from "./dedicated-provider"
import { bindOwner, familyRosterMatches, otherMember } from "./dedicated-scope"
import type { BoundOwner } from "./dedicated-scope"

const CONNECT_TIMEOUT_MS = 60_000

/** Its message is for the operator: names they typed and member counts, never an id. */
export class SetupRefusal extends Error {
  constructor(message: string, readonly status: 1 | 2 | 3 = 2) {
    super(message)
  }
}

type GroupNames = { readonly aiGroup: string; readonly familyGroup?: string | undefined }

function named(groups: readonly GroupMetadata[], name: string): GroupMetadata {
  const label = (value: string): string => value.normalize("NFC").trim()
  const found = groups.filter(({ subject }) => typeof subject === "string" && label(subject) === label(name))
  const [group] = found
  if (group && found.length === 1) return group
  throw new SetupRefusal(group ? `${found.length} groups are named "${name}". Rename all but the right one.`
    : `This account is in no group named "${name}" (${groups.length} checked).`)
}

function chooseGroups(groups: readonly GroupMetadata[], names: GroupNames, owner: BoundOwner, socketPath: string): {
  readonly config: Pick<DedicatedConfig, "aiGroupJid" | "family">
  readonly summary: string[]
} {
  const ai = named(groups, names.aiGroup)
  const summary = [`AI group "${names.aiGroup}": ${ai.participants.length} member(s).`]
  if (names.familyGroup === undefined) return { config: { aiGroupJid: ai.id }, summary }

  const group = named(groups, names.familyGroup)
  if (group.id === ai.id) throw new SetupRefusal("The AI group and the family group must be two different groups.")
  const memberJid = otherMember(group, owner)
  if (!memberJid || group.participants.length !== 2) {
    throw new SetupRefusal(`"${names.familyGroup}" has ${group.participants.length} member(s). It must hold you and exactly one other person.`)
  }
  const family = { groupJid: group.id, memberJid, socketPath }
  if (!familyRosterMatches(group, family, owner)) throw new SetupRefusal(`"${names.familyGroup}" is not an ordinary two-person group.`)
  return { config: { aiGroupJid: ai.id, family }, summary: [...summary, `Family group "${names.familyGroup}": you and one other person.`] }
}

/** "outdated" when WhatsApp no longer takes the version this connection announced. */
async function readGroups(provider: Provider): Promise<GroupMetadata[] | "outdated"> {
  const online = Promise.withResolvers<boolean>()
  const update = ({ connection, lastDisconnect, qr }: BaileysEventMap["connection.update"]): void => {
    if (connection === "open") return online.resolve(true)
    if (qr !== undefined) return online.reject(new DedicatedRefusal("credentials"))
    if (connection !== "close") return
    const reason = disconnect(lastDisconnect?.error)
    if (reason === "outdated") return online.resolve(false)
    online.reject(reason === "device-removed" ? new SetupRefusal("WhatsApp logged this device out. Link it again.", 3)
      : reason === "transient" ? new SetupRefusal("WhatsApp closed the connection. Try again.", 1)
      : reason === "refused" ? new SetupRefusal(`WhatsApp refused this client (code ${closeCode(lastDisconnect?.error)}).`) : new DedicatedRefusal("credentials"))
  }
  const timeout = setTimeout(() => online.reject(new SetupRefusal("WhatsApp did not answer in time. Try again.", 1)), CONNECT_TIMEOUT_MS)
  provider.ev.on("connection.update", update)
  try {
    return await online.promise ? await provider.groups() : "outdated"
  } finally {
    clearTimeout(timeout)
    provider.ev.off("connection.update", update)
    await provider.close()
  }
}

function privateRoot(path: string): string {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat?.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o700) {
    throw new SetupRefusal("--dir must be your own directory with mode 0700.")
  }
  return realpathSync(path)
}

/**
 * Write the connector's private config for the device linked in `dir`, looking
 * the groups up by name so that nobody has to find or type a WhatsApp id.
 */
export async function configureDedicated(dir: string, names: GroupNames, openWire?: OpenWire, newest = newestVersion): Promise<string[]> {
  const root = privateRoot(dir)
  const authDir = join(root, "whatsapp-linked-auth")
  using _lock = lockDedicatedAuth(authDir)
  const ownerJid = linkedAccount(authDir)
  const auth = await loadDedicatedAuth({ authDir, ownerJid })
  const owner = bindOwner(auth.state.creds.me, ownerJid)
  if (!owner) throw new DedicatedRefusal("identity")
  const connect = dedicatedProvider({ ownerJid }, auth, openWire)
  let groups = await readGroups(connect())
  if (groups === "outdated") {
    const version = await newest()
    if (version) groups = await readGroups(connect(version))
  }
  if (groups === "outdated") throw new SetupRefusal("WhatsApp refused this client as too old (code 405). Baileys needs an update.")
  const { config: chosen, summary } = chooseGroups(groups, names, owner, join(root, "whatsapp-notify", "notify.sock"))
  const config = parseConfig({
    authDir, stateDir: join(root, "whatsapp-state"), relaySocketPath: join(root, "whatsapp-relay", "relay.sock"), ownerJid, ...chosen,
  })
  const path = join(root, "whatsapp-dedicated.json")
  writePrivateText(path, `${JSON.stringify(config, null, 2)}\n`)
  return [...summary, `Saved ${path}. Nothing was sent.`]
}
