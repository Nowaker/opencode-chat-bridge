import { lstatSync, realpathSync } from "node:fs"
import { join } from "node:path"
import type { BaileysEventMap, GroupMetadata } from "baileys"
import { isRecord } from "../otp/guards"
import { writePrivateText } from "../otp/private-files"
import { linkedAccount, loadDedicatedAuth, lockDedicatedAuth } from "./dedicated-auth"
import { DedicatedRefusal, parseConfig, personName, readPrivateJson } from "./dedicated-config"
import type { AllowedPerson, DedicatedConfig } from "./dedicated-config"
import { disconnect } from "./dedicated-connection"
import { closeCode, dedicatedProvider, newestVersion } from "./dedicated-provider"
import type { OpenWire, Provider } from "./dedicated-provider"
import { bindOwner, contactAliases, familyRosterMatches, otherMember } from "./dedicated-scope"
import type { BoundOwner } from "./dedicated-scope"

const CONNECT_TIMEOUT_MS = 60_000

/** Its message is for the operator: names they typed and member counts, never an id. */
export class SetupRefusal extends Error {
  constructor(message: string, readonly status: 1 | 2 | 3 = 2) {
    super(message)
  }
}

type GroupNames = { readonly aiGroup: string; readonly familyGroup?: string | undefined }
type RequestedPerson = { readonly name: string; readonly phoneJid: string }

function readPeople(root: string): RequestedPerson[] {
  const invalid = () => new SetupRefusal("whatsapp-people.json must be a private 0600 JSON file listing a name and international phone number for each person.")
  let value: unknown
  try {
    value = readPrivateJson(join(root, "whatsapp-people.json"))
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return []
    throw invalid()
  }
  if (!Array.isArray(value)) throw invalid()
  return value.map((entry: unknown) => {
    if (!isRecord(entry) || Object.keys(entry).length !== 2 || !personName(entry.name) ||
        typeof entry.phone !== "string" || !/^\+?[0-9 ().-]+$/.test(entry.phone)) throw invalid()
    const phone = entry.phone.replace(/[^0-9]/g, "")
    if (!/^[1-9]\d{0,14}$/.test(phone)) throw invalid()
    return { name: entry.name, phoneJid: `${phone}@s.whatsapp.net` }
  })
}

function choosePeople(group: GroupMetadata, requested: readonly RequestedPerson[], owner: BoundOwner): AllowedPerson[] {
  if (!requested.length) return []
  const roster = group.participants.map(contactAliases)
  const seen = new Set<string>()
  return requested.map(({ name, phoneJid }) => {
    if (owner.has(phoneJid)) throw new SetupRefusal(`${name} is already the owner.`)
    const matching = roster.filter((aliases) => aliases?.has(phoneJid))
    const [member] = matching
    if (!member) throw new SetupRefusal(`${name} isn't in "${group.subject}". Add them to the group on the phone first.`)
    if ([...member].some((jid) => owner.has(jid))) throw new SetupRefusal(`${name} is already the owner.`)
    const lid = [...member].find((jid) => jid.endsWith("@lid"))
    const jids: AllowedPerson["jids"] = lid === undefined ? [phoneJid] : [phoneJid, lid]
    for (const jid of jids) {
      if (seen.has(jid) || roster.filter((aliases) => aliases?.has(jid)).length !== 1) {
        throw new SetupRefusal(`${name} shares a WhatsApp identity with another member or grant.`)
      }
      seen.add(jid)
    }
    return { name, jids }
  })
}

function named(groups: readonly GroupMetadata[], name: string): GroupMetadata {
  const label = (value: string): string => value.normalize("NFC").trim()
  const found = groups.filter(({ subject }) => typeof subject === "string" && label(subject) === label(name))
  const [group] = found
  if (group && found.length === 1) return group
  throw new SetupRefusal(group ? `${found.length} groups are named "${name}". Rename all but the right one.`
    : `This account is in no group named "${name}" (${groups.length} checked).`)
}

function chooseGroups(groups: readonly GroupMetadata[], names: GroupNames, owner: BoundOwner, options: { readonly socketPath: string; readonly requested: readonly RequestedPerson[] }): {
  readonly config: Pick<DedicatedConfig, "aiGroupJid" | "family" | "people">
  readonly summary: string[]
} {
  const ai = named(groups, names.aiGroup)
  const people = choosePeople(ai, options.requested, owner)
  const config = { aiGroupJid: ai.id, ...(people.length ? { people } : {}) }
  const summary = [
    `AI group "${names.aiGroup}": ${ai.participants.length} member(s).`,
    people.length ? `May prompt there besides you: ${people.map(({ name }) => name).join(", ")}.` : "Nobody besides you may prompt there.",
  ]
  if (names.familyGroup === undefined) return { config, summary }

  const group = named(groups, names.familyGroup)
  if (group.id === ai.id) throw new SetupRefusal("The AI group and the family group must be two different groups.")
  const memberJid = otherMember(group, owner)
  if (!memberJid || group.participants.length !== 2) {
    throw new SetupRefusal(`"${names.familyGroup}" has ${group.participants.length} member(s). It must hold you and exactly one other person.`)
  }
  const family = { groupJid: group.id, memberJid, socketPath: options.socketPath }
  if (!familyRosterMatches(group, family, owner)) throw new SetupRefusal(`"${names.familyGroup}" is not an ordinary two-person group.`)
  return { config: { ...config, family }, summary: [...summary, `Family group "${names.familyGroup}": you and one other person.`] }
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
  const requested = readPeople(root)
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
  const { config: chosen, summary } = chooseGroups(groups, names, owner, { socketPath: join(root, "whatsapp-notify", "notify.sock"), requested })
  const config = parseConfig({
    authDir, stateDir: join(root, "whatsapp-state"), relaySocketPath: join(root, "whatsapp-relay", "relay.sock"), ownerJid, ...chosen,
  })
  const path = join(root, "whatsapp-dedicated.json")
  writePrivateText(path, `${JSON.stringify(config, null, 2)}\n`)
  return [...summary, `Saved ${path}. Nothing was sent.`]
}
