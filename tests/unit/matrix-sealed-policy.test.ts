import { expect, test } from "bun:test"
import { RoomState, sealedRoom } from "../../connectors/matrix-sealed-policy"
import { BOT, CREATE, ENC, event, GUEST, HIST, JOIN, MEMBER, OTHER, OWNER, POWER, ROOM, room, SPACE, withEvent } from "./matrix-sealed-fixtures"

function proven(raw: unknown, space?: unknown): boolean {
  const state = RoomState.parse(raw)
  if (!state) return false
  return sealedRoom(state, { bot: BOT, owners: [OWNER], spaceId: SPACE, space: RoomState.parse(space) ?? undefined }) === true
}

test("a private Megolm room may have invited history and no guest event", () => {
  expect(proven(withEvent(room(), event(HIST, { history_visibility: "invited" })))).toBe(true)
})

const unsafe = [
  ["unknown room version", event(CREATE, { room_version: "13" })],
  ["untrusted v12 room creator", event(CREATE, { room_version: "12" }, "", OTHER)],
  ["untrusted v12 additional creator", event(CREATE, { room_version: "12", additional_creators: [OTHER] })],
  ["v12 creator appears in users", event(POWER, { invite: 100, users: { [BOT]: 0 } })],
  ["unrecognized encryption", event(ENC, { algorithm: "m.unknown" })],
  ["invalid membership", event(MEMBER, { membership: "pending" }, OWNER)],
  ["outsider joined", event(MEMBER, { membership: "join" }, OTHER)],
  ["outsider invited", event(MEMBER, { membership: "invite" }, OTHER)],
  ["outsider knocking", event(MEMBER, { membership: "knock" }, OTHER)],
  ["bot not joined", event(MEMBER, { membership: "leave" }, BOT)],
  ["third-party invite", event("m.room.third_party_invite", {}, "token")],
  ["public join rule", event(JOIN, { join_rule: "public" })],
  ["shared history", event(HIST, { history_visibility: "shared" })],
  ["guest access", event(GUEST, { guest_access: "can_join" })],
  ["malformed levels", event(POWER, { invite: 100, notifications: { room: "high" } })],
  ["default invite level", event(POWER, {})],
  ["outsider can invite", event(POWER, { invite: 25, state_default: 50, users: { [OTHER]: 25 } })],
  ["default user can change state", event(POWER, { invite: 100, users_default: 50 })],
  ...[JOIN, HIST, GUEST, ENC, POWER].map((type) => [type, event(POWER, { invite: 100, events: { [type]: 0 } })] as const),
] as const

for (const [name, bad] of unsafe) {
  test(`does not advertise a sealed room with ${name}`, () => {
    expect(proven(withEvent(room(), bad))).toBe(false)
  })
}

test("trusted v12 additional creator is allowed without a users entry", () => {
  const state = withEvent(withEvent(room(), event(CREATE, { room_version: "12", additional_creators: [OWNER] })), event(POWER, { invite: 100 }))
  expect(proven(state)).toBe(true)
})

test("missing, malformed or ambiguous full state proves nothing", () => {
  for (const type of [CREATE, JOIN, HIST, ENC, POWER]) expect(proven(room().filter((entry) => entry.type !== type))).toBe(false)
  expect(proven([...room(), event(POWER, { invite: 100 })])).toBe(false)
  expect(proven([...room(), { type: MEMBER, state_key: OTHER }])).toBe(false)
  expect(proven(room().map((entry) => entry.type === JOIN ? { ...entry, event_id: undefined } : entry))).toBe(false)
})

test("restricted join must name exactly the relay Space and that Space must be closed", () => {
  const allow = { type: "m.room_membership", room_id: SPACE }
  const restricted = withEvent(room(), event(JOIN, { join_rule: "restricted", allow: [allow] }))
  const space = room({ space: true })
  expect(proven(restricted, space)).toBe(true)
  expect(proven(restricted)).toBe(false)
  expect(proven(restricted, room())).toBe(false)
  for (const [, bad] of unsafe.filter(([, bad]) => [JOIN, MEMBER, POWER, GUEST, "m.room.third_party_invite"].includes(bad.type))) {
    expect(proven(restricted, withEvent(space, bad))).toBe(false)
  }
  expect(proven(withEvent(restricted, event(JOIN, { join_rule: "restricted", allow: [allow, allow] })), space)).toBe(false)
  expect(proven(withEvent(restricted, event(JOIN, { join_rule: "restricted", allow: [{ ...allow, room_id: ROOM }] })), space)).toBe(false)
})
