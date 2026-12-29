import { MEGOLM, REQUEST_STAMP } from "../../connectors/matrix-sealed-policy"

export const ROOM = "!room:example.org"
export const SPACE = "!space:example.org"
export const BOT = "@bot:example.org"
export const OWNER = "@owner:example.org"
export const OTHER = "@other:example.org"
export const POWER = "m.room.power_levels"
export const JOIN = "m.room.join_rules"
export const HIST = "m.room.history_visibility"
export const GUEST = "m.room.guest_access"
export const CREATE = "m.room.create"
export const MEMBER = "m.room.member"
export const ENC = "m.room.encryption"

export function event(type: string, content: Record<string, unknown>, key = "", sender = BOT) {
  return { type, state_key: key, content, sender, event_id: `$${type}:${key}` }
}

export function room({ space = false, version = "12" } = {}) {
  return [
    event(CREATE, { room_version: version, [REQUEST_STAMP]: "room:fixture", ...(space ? { type: "m.space" } : {}) }),
    event(POWER, { invite: 100, users: { [OWNER]: 100 } }),
    event(MEMBER, { membership: "join" }, BOT),
    event(MEMBER, { membership: "invite" }, OWNER),
    event(JOIN, { join_rule: "invite" }),
    event(HIST, { history_visibility: "joined" }),
    ...(space ? [] : [event(ENC, { algorithm: MEGOLM })]),
  ]
}

export function withEvent(state: ReturnType<typeof room>, next: ReturnType<typeof event>) {
  return [...state.filter((old) => old.type !== next.type || old.state_key !== next.state_key), next]
}
