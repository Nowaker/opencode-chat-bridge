import { lstatSync, realpathSync } from "node:fs"
import { join } from "node:path"
import type { BaileysEventMap, GroupMetadata } from "baileys"
import { isRecord } from "../otp/guards"
import { writePrivateText } from "../otp/private-files"
import { linkedAccount, loadDedicatedAuth, lockDedicatedAuth } from "./dedicated-auth"
import { canonicalAccountJid, DedicatedRefusal, isPersonName, parseConfig, readPrivateJson } from "./dedicated-config"
import type { DedicatedConfig, DeviceGroup } from "./dedicated-config"
import { disconnect } from "./dedicated-connection"
import { closeCode, dedicatedProvider, newestVersion } from "./dedicated-provider"
import type { OpenWire, Provider } from "./dedicated-provider"
import { bindOwner, holdsExactly } from "./dedicated-scope"
import type { Aliases } from "./dedicated-scope"

const CONNECT_TIMEOUT_MS = 60_000

/** Its message is for the operator: names they chose and member counts, never a number or an id. */
export class SetupRefusal extends Error {
  constructor(message: string, readonly status: 1 | 2 | 3 = 2) {
    super(message)
  }
}

type Login = Disposable & {
  readonly name: string
  readonly directory: string
  readonly authDir: string
  readonly ownerJid: string
  readonly lid: string
  readonly aliases: Aliases
  readonly auth: Awaited<ReturnType<typeof loadDedicatedAuth>>
}

function privateDirectory(path: string, what: string): string {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat?.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o700) {
    throw new SetupRefusal(`${what} must be your own directory with mode 0700.`)
  }
  return realpathSync(path)
}

/** Which number belongs to which name. */
function readPeople(root: string): readonly [string, string][] {
  const wanted = 'people.json must be your own file with mode 0600 and name two people with their numbers: {"anna": "49...", "ben": "49..."}.'
  let people: unknown
  try {
    people = readPrivateJson(join(root, "people.json"))
  } catch (error) {
    if (error instanceof Error) throw new SetupRefusal(wanted)
    throw error
  }
  const entries = isRecord(people) ? Object.entries(people) : []
  const numbers = entries.flatMap(([name, number]): [string, string][] =>
    isPersonName(name) && typeof number === "string" && /^[1-9]\d{6,14}$/.test(number) ? [[name, number]] : [])
  if (entries.length !== 2 || numbers.length !== 2 || numbers[0]?.[1] === numbers[1]?.[1]) throw new SetupRefusal(wanted)
  return numbers
}

const LOGIN_REFUSALS: Readonly<Record<DedicatedRefusal["code"], (name: string) => string>> = {
  config: (name) => `The login of "${name}" could not be read.`,
  credentials: (name) => `"${name}" has no usable linked device. Link that phone with pair-whatsapp.ts first.`,
  identity: (name) => `The login of "${name}" does not belong to the account it was linked with.`,
  "auth-locked": (name) => `The login of "${name}" is in use. Stop whatsapp-dedicated.ts or pair-whatsapp.ts first.`,
}

/** Opens a login and keeps it locked, if it is this person's. */
async function openLogin(root: string, name: string, number: string): Promise<Login> {
  const directory = privateDirectory(join(root, name), `The folder "${name}"`)
  const authDir = join(directory, "whatsapp-linked-auth")
  try {
    const lock = lockDedicatedAuth(authDir)
    try {
      const ownerJid = linkedAccount(authDir)
      if (ownerJid !== `${number}@s.whatsapp.net`) throw new SetupRefusal(`The phone linked as "${name}" is not ${name}'s number in people.json.`)
      const auth = await loadDedicatedAuth({ authDir, ownerJid })
      const aliases = bindOwner(auth.state.creds.me, ownerJid)
      const lid = canonicalAccountJid(auth.state.creds.me?.lid)
      if (!aliases || !lid) throw new DedicatedRefusal("identity")
      return { name, directory, authDir, ownerJid, lid, aliases, auth, [Symbol.dispose]: () => lock[Symbol.dispose]() }
    } catch (error) {
      lock[Symbol.dispose]()
      throw error
    }
  } catch (error) {
    if (error instanceof DedicatedRefusal) throw new SetupRefusal(LOGIN_REFUSALS[error.code](name))
    throw error
  }
}

/** "outdated" when WhatsApp no longer takes the version this connection announced. */
async function readGroups(provider: Provider, name: string): Promise<GroupMetadata[] | "outdated"> {
  const online = Promise.withResolvers<boolean>()
  const update = ({ connection, lastDisconnect, qr }: BaileysEventMap["connection.update"]): void => {
    if (connection === "open") return online.resolve(true)
    if (qr !== undefined) return online.reject(new SetupRefusal(LOGIN_REFUSALS.credentials(name)))
    if (connection !== "close") return
    const reason = disconnect(lastDisconnect?.error)
    if (reason === "outdated") return online.resolve(false)
    online.reject(reason === "device-removed" ? new SetupRefusal(`WhatsApp logged the device of "${name}" out. Link it again.`, 3)
      : reason === "transient" ? new SetupRefusal("WhatsApp closed the connection. Try again.", 1)
      : reason === "refused" ? new SetupRefusal(`WhatsApp refused this client (code ${closeCode(lastDisconnect?.error)}).`)
      : new SetupRefusal(LOGIN_REFUSALS.credentials(name)))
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

async function groupsOf({ name, ownerJid, auth }: Login, openWire: OpenWire | undefined, newest: typeof newestVersion): Promise<GroupMetadata[]> {
  const connect = dedicatedProvider({ ownerJid }, auth, openWire)
  let groups = await readGroups(connect(), name)
  if (groups === "outdated") {
    const version = await newest()
    if (version) groups = await readGroups(connect(version), name)
  }
  if (groups === "outdated") throw new SetupRefusal("WhatsApp refused this client as too old (code 405). Baileys needs an update.")
  return groups
}

/** What the two devices found, each in its own account. */
type Found = readonly [login: Login, groups: readonly GroupMetadata[]]

function groupNamed(subject: string, [{ name }, groups]: Found): GroupMetadata | undefined {
  const label = (value: string): string => value.normalize("NFC").trim()
  const found = groups.filter((group) => typeof group.subject === "string" && label(group.subject) === label(subject))
  if (found.length > 1) throw new SetupRefusal(`"${name}" is in ${found.length} groups named "${subject}". Rename all but the right one.`)
  return found[0]
}

/** The group of this name, as each of the two devices sees it. */
function inEither(subject: string, found: readonly [Found, Found]): readonly [GroupMetadata | undefined, GroupMetadata | undefined] {
  const [[first], [second]] = found
  const [mine, theirs] = [groupNamed(subject, found[0]), groupNamed(subject, found[1])]
  if (!mine && !theirs) throw new SetupRefusal(`Neither "${first.name}" nor "${second.name}" is in a group named "${subject}".`)
  if (mine && theirs && mine.id !== theirs.id) {
    throw new SetupRefusal(`"${first.name}" and "${second.name}" are each in a group of their own named "${subject}". Rename one of them.`)
  }
  return [mine, theirs]
}

/** What each of the two devices does with the group of this name. */
function chooseGroup(subject: string, found: readonly [Found, Found]): {
  readonly groups: readonly [DeviceGroup | undefined, DeviceGroup | undefined]
  readonly summary: string
} {
  const [[first], [second]] = found
  const [mine, theirs] = inEither(subject, found)
  const wanted = "It must hold exactly these two people, or one of them alone."
  if (mine && theirs) {
    if (![mine, theirs].every((group) => holdsExactly(group, [first.aliases, second.aliases]))) {
      throw new SetupRefusal(`"${subject}" is a community or holds somebody else (${mine.participants.length} members). ${wanted}`)
    }
    const group = { jid: mine.id, reads: "person" } as const
    return { groups: [group, group], summary: `Group "${subject}": ${first.name} and ${second.name}.` }
  }
  const [group, member] = mine ? [mine, first] as const : [theirs, second] as const
  if (!group || !holdsExactly(group, [member.aliases])) {
    throw new SetupRefusal(`"${subject}" holds ${group?.participants.length} members, but not both "${first.name}" and "${second.name}". ${wanted}`)
  }
  const alone = { jid: group.id, reads: "account" } as const
  return { groups: mine ? [alone, undefined] : [undefined, alone], summary: `Group "${subject}": ${member.name} alone.` }
}

/** Whose notes group this is. Only the device of the person in it gets it. */
function chooseNotes(subject: string, found: readonly [Found, Found], group: string | undefined): {
  readonly notes: readonly [DedicatedConfig["notes"], DedicatedConfig["notes"]]
  readonly summary: string
} {
  const [[first], [second]] = found
  const [mine, theirs] = inEither(subject, found)
  if (mine && theirs) throw new SetupRefusal(`"${subject}" holds both "${first.name}" and "${second.name}". The notes group must hold one of them alone.`)
  const [notes, member] = mine ? [mine, first] as const : [theirs, second] as const
  if (!notes || !holdsExactly(notes, [member.aliases])) {
    const why = notes && notes.participants.length > 1 ? `holds somebody else (${notes.participants.length} members)` : "is a community or doesn't show all its members"
    throw new SetupRefusal(`"${subject}" ${why}. The notes group must hold one of the two people alone.`)
  }
  if (notes.id === group) throw new SetupRefusal(`"${subject}" can be the group or the notes group, not both.`)
  const { id: jid } = notes
  return { notes: mine ? [{ jid }, undefined] : [undefined, { jid }], summary: `Notes group "${subject}": ${member.name} alone. All that ${member.name} writes there goes to the AI.` }
}

/** Says whether the phone linked as `name` is that person's, without connecting to WhatsApp. */
export async function checkLogin(rootPath: string, name: string): Promise<string> {
  const root = privateDirectory(rootPath, "--root")
  const number = readPeople(root).find(([known]) => known === name)?.[1]
  if (number === undefined) throw new SetupRefusal(`people.json does not name "${name}".`)
  using _login = await openLogin(root, name, number)
  return `The phone linked as "${name}" is the right one.`
}

/**
 * Write the config of both devices. Each one learns the other person's ids from the other login, so that nobody has to
 * find or type a WhatsApp id.
 */
export async function configureDevices(rootPath: string, options: {
  readonly group?: string | undefined
  readonly notes?: string | undefined
  /** Where messages nobody asked for go. */
  readonly messagesTo: DedicatedConfig["messagesTo"]
  readonly sentLogs: string
  readonly openWire?: OpenWire
  readonly newest?: typeof newestVersion
}): Promise<string[]> {
  const root = privateDirectory(rootPath, "--root")
  const [[firstName, firstNumber] = ["", ""], [secondName, secondNumber] = ["", ""]] = readPeople(root)
  using first = await openLogin(root, firstName, firstNumber)
  using second = await openLogin(root, secondName, secondNumber)
  const look = async (login: Login): Promise<Found> => [login, await groupsOf(login, options.openWire, options.newest ?? newestVersion)]
  const found = options.group === undefined && options.notes === undefined ? undefined : [await look(first), await look(second)] as const
  const { groups, summary } = found && options.group !== undefined ? chooseGroup(options.group, found) : { groups: [undefined, undefined], summary: undefined }
  const { notes, summary: notesSummary } = found && options.notes !== undefined ? chooseNotes(options.notes, found, groups.find(Boolean)?.jid)
    : { notes: [undefined, undefined], summary: undefined }
  if (options.messagesTo === "group" && !groups.every((group) => group?.reads === "person")) {
    throw new SetupRefusal("Messages can only go to a group that holds both people. Name one with --group.")
  }
  const device = (own: Login, other: Login, group: DeviceGroup | undefined, notes: DedicatedConfig["notes"]): DedicatedConfig => parseConfig({
    version: 2, account: own.name, ownerJid: own.ownerJid, person: other.name, personJid: other.ownerJid, personLid: other.lid,
    ...(group && { group }), ...(notes && { notes }), messagesTo: options.messagesTo, authDir: own.authDir, stateDir: join(own.directory, "state"),
    relaySocketPath: join(own.directory, "relay", "relay.sock"), sentLog: join(options.sentLogs, `${own.name}.jsonl`),
  })
  const configs = [[first, device(first, second, groups[0], notes[0])], [second, device(second, first, groups[1], notes[1])]] as const
  return [...[summary, notesSummary].filter((line) => line !== undefined), ...configs.map(([{ name, directory }, config]) => {
    const path = join(directory, "device.json")
    writePrivateText(path, `${JSON.stringify(config, null, 2)}\n`)
    return `Saved ${path}: the device of "${name}" writes to ${config.person}.`
  }), "Nothing was sent."]
}
