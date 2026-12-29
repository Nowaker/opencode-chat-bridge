const GUARDED_STATE = [
  "m.room.join_rules", "m.room.history_visibility", "m.room.guest_access", "m.room.encryption", "m.room.power_levels",
] as const
const SEAL_STATE = new Set<string>([...GUARDED_STATE, "m.room.create", "m.room.member", "m.room.third_party_invite"])
const ROOM_VERSIONS = new Set(["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12"])

export const MEGOLM = "m.megolm.v1.aes-sha2"
export const CLOSED_HISTORY = { history_visibility: "joined" } as const
export const CLOSED_GUESTS = { guest_access: "forbidden" } as const
export const REQUEST_STAMP = "org.vibeterm.request_id"
export const SPACE_STATE_UNKNOWN = "the relay Space's state could not be verified"

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function userId(value: unknown): value is string {
  return typeof value === "string" && /^@[^:\s]+:[^\s]+$/.test(value)
}

interface StateEvent {
  readonly type: string
  readonly key: string
  readonly sender: string
  readonly content: Readonly<Record<string, unknown>>
}

export class RoomState {
  private constructor(private readonly events: ReadonlyMap<string, StateEvent>, readonly eventIds: ReadonlySet<string>) {}

  static parse(raw: unknown): RoomState | null {
    if (!Array.isArray(raw)) return null
    const events = new Map<string, StateEvent>()
    const ids = new Set<string>()
    for (const event of raw) {
      if (!record(event) || typeof event.type !== "string") return null
      if (!SEAL_STATE.has(event.type)) continue
      if (!eventId(event.event_id) || ids.has(event.event_id)) return null
      if (typeof event.state_key !== "string" || !userId(event.sender) || !record(event.content)) return null
      if (event.type !== "m.room.member" && event.type !== "m.room.third_party_invite" && event.state_key !== "") return null
      const key = JSON.stringify([event.type, event.state_key])
      if (events.has(key)) return null
      events.set(key, { type: event.type, key: event.state_key, sender: event.sender, content: event.content })
      ids.add(event.event_id)
    }
    return new RoomState(events, ids)
  }

  get(type: string): StateEvent | undefined {
    return this.events.get(JSON.stringify([type, ""]))
  }

  all(): Iterable<StateEvent> {
    return this.events.values()
  }
}

function eventId(value: unknown): value is string {
  return typeof value === "string" && /^\$\S+$/.test(value)
}

export function affectsSeal(event: unknown, state: RoomState | undefined): boolean {
  if (!record(event) || typeof event.type !== "string") return true
  if (event.type !== "m.room.redaction") return SEAL_STATE.has(event.type)
  if (!state) return true
  const targets = [event.redacts, record(event.content) ? event.content.redacts : undefined].filter((target) => target !== undefined)
  return targets.length === 0 || targets.some((target) => !eventId(target) || state.eventIds.has(target)) || new Set(targets).size > 1
}

export function creation(state: RoomState): { readonly version: number; readonly creators: ReadonlySet<string> } | null {
  const create = state.get("m.room.create")
  if (!create) return null
  const version = Object.hasOwn(create.content, "room_version") ? create.content.room_version : "1"
  if (typeof version !== "string" || !ROOM_VERSIONS.has(version)) return null
  const { creator, additional_creators: additional } = create.content
  if (Number(version) <= 10 && creator !== create.sender) return null
  const creators = new Set([create.sender])
  if (version === "12" && Object.hasOwn(create.content, "additional_creators")) {
    if (!Array.isArray(additional) || !additional.every(userId)) return null
    for (const user of additional) creators.add(user)
  }
  return { version: Number(version), creators }
}

const POWER_DEFAULTS = { users_default: 0, events_default: 0, state_default: 50, ban: 50, redact: 50, kick: 50, invite: 0 } as const

function levels(content: StateEvent["content"], field: string): ReadonlyMap<string, number> | null {
  if (!Object.hasOwn(content, field)) return new Map()
  const value = content[field]
  if (!record(value)) return null
  const out = new Map<string, number>()
  for (const [key, level] of Object.entries(value)) {
    if (typeof level !== "number" || !Number.isSafeInteger(level) || (field === "users" && !userId(key))) return null
    out.set(key, level)
  }
  return out
}

export function powerLevels(content: StateEvent["content"], made: NonNullable<ReturnType<typeof creation>>) {
  const values: Record<keyof typeof POWER_DEFAULTS, number> = { ...POWER_DEFAULTS }
  for (const field of Object.keys(POWER_DEFAULTS) as (keyof typeof POWER_DEFAULTS)[]) {
    if (!Object.hasOwn(content, field)) continue
    const level = content[field]
    if (typeof level !== "number" || !Number.isSafeInteger(level)) return null
    values[field] = level
  }
  const users = levels(content, "users")
  const events = levels(content, "events")
  if (!users || !events || !levels(content, "notifications")) return null
  if (made.version === 12 && [...made.creators].some((user) => users.has(user))) return null
  return { values, users, events }
}

type SealVerdict = true | string

function closedAccess(state: RoomState, bot: string, trusted: ReadonlySet<string>): SealVerdict {
  let botJoined = false
  for (const event of state.all()) {
    if (event.type === "m.room.third_party_invite") return "it has a third-party invitation"
    if (event.type !== "m.room.member") continue
    if (!userId(event.key)) return "its membership could not be read"
    const { membership } = event.content
    if (membership === "leave" || membership === "ban") continue
    if (membership !== "join" && membership !== "invite" && membership !== "knock") return "its membership could not be read"
    if (!trusted.has(event.key)) return "it has an untrusted member, invitee or knock"
    if (event.key === bot && membership === "join") botJoined = true
  }
  if (!botJoined) return "the bot is not joined"
  const guest = state.get("m.room.guest_access")
  if (guest && guest.content.guest_access !== "forbidden") return "its guest access is not forbidden"

  const made = creation(state)
  const power = state.get("m.room.power_levels")
  if (!made) return "its room version or creators could not be verified"
  if (!power) return "its power levels are missing"
  if (made.version === 12 && [...made.creators].some((user) => !trusted.has(user))) return "it has an untrusted creator"
  const rules = powerLevels(power.content, made)
  if (!rules) return "its power levels could not be read"
  const required = Math.min(rules.values.invite, ...GUARDED_STATE.map((type) => rules.events.get(type) ?? rules.values.state_default))
  return rules.values.users_default < required && [...rules.users].every(([user, level]) => trusted.has(user) || level < required)
    ? true : "an untrusted user could invite or change seal state"
}

export function sealedRoom(state: RoomState, options: {
  readonly bot: string
  readonly owners: readonly string[]
  readonly spaceId: string | null
  readonly space: RoomState | undefined
}): SealVerdict {
  const { bot, owners, spaceId, space } = options
  const trusted = new Set([bot, ...owners])
  if (state.get("m.room.encryption")?.content.algorithm !== MEGOLM) return "it does not use Megolm"
  const access = closedAccess(state, bot, trusted)
  if (access !== true) return access
  const history = state.get("m.room.history_visibility")?.content.history_visibility
  if (history === "shared") return "its history is shared"
  if (history === "world_readable") return "its history is world-readable"
  if (history !== "joined" && history !== "invited") return "its history visibility could not be verified"
  const join = state.get("m.room.join_rules")?.content
  if (join?.join_rule === "invite") return true
  if (join?.join_rule !== "restricted" || (creation(state)?.version ?? 0) < 8 || !spaceId) return "its join rule is not invite-only or restricted to the relay Space"
  const allow = join.allow
  if (!(Array.isArray(allow) && allow.length === 1 && record(allow[0]) &&
    allow[0].type === "m.room_membership" && allow[0].room_id === spaceId)) return "its join rule is not restricted to exactly the relay Space"
  if (!space) return SPACE_STATE_UNKNOWN
  if (space.get("m.room.create")?.content.type !== "m.space" || space.get("m.room.join_rules")?.content.join_rule !== "invite") return "the relay Space is not an invite-only Space"
  const spaceAccess = closedAccess(space, bot, trusted)
  return spaceAccess === true ? true : `in the relay Space, ${spaceAccess}`
}
