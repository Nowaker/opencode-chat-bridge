import { expect, test } from "bun:test"
import { MatrixRoomUpgrades } from "../../connectors/matrix-room-upgrades"
import { MatrixSeals } from "../../connectors/matrix-sealed"
import { MatrixConnector } from "../../connectors/matrix"
import { RoomState } from "../../connectors/matrix-sealed-policy"
import type { OutboxItem } from "../../src/relay/types"
import { BOT, CREATE, event, GUEST, HIST, OWNER, POWER, ROOM, room, SPACE, withEvent } from "./matrix-sealed-fixtures"

test("hardening writes only bot-owned or absent settings once and leaves the owner's state in place", async () => {
  let now = 0
  let events = withEvent(withEvent(room(), event(POWER, { invite: 0, events: { "m.room.name": 75 } })), event(HIST, { history_visibility: "shared" }, "", OWNER))
  const writes: string[] = []
  const logs: string[] = []
  const upgrade = new MatrixRoomUpgrades({
    bot: BOT, managed: (id) => id === SPACE, now: () => now,
    write: async (_id, type, content) => {
      writes.push(type)
      events = withEvent(events, event(type, content))
    },
    log: (line) => logs.push(line),
  })
  for (const id of [ROOM, SPACE, SPACE, SPACE, SPACE]) {
    now += 10_000
    const state = RoomState.parse(events)
    if (!state) throw new Error("invalid fixture")
    await upgrade.apply(id, state, () => true)
  }
  expect(writes).toEqual([GUEST, POWER])
  expect(logs).toHaveLength(1)
  expect(events.find((entry) => entry.type === HIST)).toEqual(event(HIST, { history_visibility: "shared" }, "", OWNER))
  expect(events.find((entry) => entry.type === POWER)?.content).toEqual({ invite: 100, events: { "m.room.name": 75 } })
})

function rehearsal() {
  const intact = "!intact:example.org"
  let now = 0
  const state = new Map([
    [ROOM, withEvent(room(), event(HIST, { history_visibility: "shared" }))],
    [SPACE, withEvent(room(), event(HIST, { history_visibility: "shared" }))],
    [intact, withEvent(room(), event(GUEST, { guest_access: "forbidden" }))],
  ])
  const writes: [string, string, number][] = []
  const upgrades = new MatrixRoomUpgrades({
    bot: BOT, managed: () => true, now: () => now,
    write: async (id, type, content) => {
      writes.push([id, type, now])
      if (writes.length === 1) throw { statusCode: 429, retryAfterMs: 25_000 }
      const old = state.get(id)
      if (old) state.set(id, withEvent(old, event(type, content)))
    },
    log: () => {},
  })
  const seals = new MatrixSeals({
    bot: BOT, owners: [OWNER], rooms: [...state.keys()], wall: () => now, mono: () => now,
    read: async (id) => state.get(id), upgrade: upgrades,
  })
  const syncAt = async (time: number) => {
    now = time
    const start = seals.syncStarted()
    seals.syncReceived({})
    seals.syncProcessed(start)
    await seals.waitForReads()
  }
  return { intact, state, writes, seals, syncAt }
}

test("a 429 defers every room, keeps unrelated proof and retries without spending the attempt", async () => {
  const { intact, writes, seals, syncAt, state } = rehearsal()
  await syncAt(0)
  await syncAt(10_000)
  await syncAt(24_999)
  expect(writes).toEqual([[ROOM, HIST, 0]])
  expect(seals.advertised()).toEqual([intact])
  await syncAt(25_000)
  expect(state.get(ROOM)?.find((entry) => entry.type === HIST)?.content).toEqual({ history_visibility: "joined" })
  await syncAt(34_999)
  expect(writes).toEqual([[ROOM, HIST, 0], [ROOM, HIST, 25_000]])
  await syncAt(35_000)
  expect(writes).toEqual([[ROOM, HIST, 0], [ROOM, HIST, 25_000], [ROOM, GUEST, 35_000]])
  await syncAt(45_000)
  expect(writes.at(-1)).toEqual([SPACE, HIST, 45_000])
})

test("an owner change during Retry-After survives the next read and is never overwritten", async () => {
  const { state, writes, syncAt } = rehearsal()
  await syncAt(0)
  const ownerHistory = event(HIST, { history_visibility: "invited" }, "", OWNER)
  state.set(ROOM, withEvent(room(), ownerHistory))
  await syncAt(25_000)
  expect(writes).toEqual([[ROOM, HIST, 0], [ROOM, GUEST, 25_000]])
  expect(state.get(ROOM)?.find((entry) => entry.type === HIST)).toEqual(ownerHistory)
})

test("an ordinary outbox post submits while hardening is on hold", async () => {
  const { seals, writes, syncAt } = rehearsal()
  await syncAt(0)
  const connector = new MatrixConnector()
  const submitted: string[] = []
  Object.assign(connector, { seals, matrix: {
    doRequest: async (_method: string, path: string) => { submitted.push(path); return { event_id: "$ordinary" } },
  } })
  const item: OutboxItem = { outboxId: "obx_1", txnId: "txn", roomId: ROOM, threadRootId: "", replyToEventId: "", kind: "reply", text: "ordinary" }
  expect(await Reflect.get(connector, "sendRelayItem").call(connector, item)).toBe("$ordinary")
  expect(submitted).toEqual([`/_matrix/client/v3/rooms/${encodeURIComponent(ROOM)}/send/m.room.message/txn`])
  expect(writes).toEqual([[ROOM, HIST, 0]])
})

test("a real refusal still spends the setting's one attempt", async () => {
  let now = 0
  const writes: string[] = []
  const upgrades = new MatrixRoomUpgrades({
    bot: BOT, managed: () => true, now: () => now,
    write: async (_id, type) => { writes.push(type); throw Object.assign(new Error("refused"), { statusCode: 403 }) },
    log: () => {},
  })
  const state = RoomState.parse(withEvent(room(), event(HIST, { history_visibility: "shared" })))
  if (!state) throw new Error("invalid fixture")
  await upgrades.apply(ROOM, state, () => true)
  now += 25_000
  await upgrades.apply(ROOM, state, () => true)
  expect(writes).toEqual([HIST, GUEST])
})

for (const failure of [502, 503, 504, "ECONNRESET"] as const) {
  test(`hardening retries ${failure} at the next write slot`, async () => {
    let now = 0
    const writes: string[] = []
    const upgrades = new MatrixRoomUpgrades({
      bot: BOT, managed: () => true, now: () => now,
      write: async (_id, type) => {
        writes.push(type)
        if (writes.length === 1) throw Object.assign(new Error("unavailable"), typeof failure === "number" ? { statusCode: failure } : { code: failure })
      },
      log: () => {},
    })
    const state = RoomState.parse(withEvent(room(), event(HIST, { history_visibility: "shared" })))
    if (!state) throw new Error("invalid fixture")
    for (const time of [0, 9_999, 10_000]) {
      now = time
      await upgrades.apply(ROOM, state, () => true)
    }
    expect(writes).toEqual([HIST, HIST])
  })
}

test("an unstamped bot-made configured room can harden all three bot-written settings", async () => {
  let now = 0
  let events = [
    event(CREATE, { room_version: "12" }), event(HIST, { history_visibility: "shared" }),
    event(GUEST, { guest_access: "can_join" }), event(POWER, { invite: 0 }),
  ]
  const upgrades = new MatrixRoomUpgrades({
    bot: BOT, managed: () => false, configuredRooms: [ROOM], now: () => now,
    write: async (_id, type, content) => { events = withEvent(events, event(type, content)) },
    log: () => {},
  })
  for (let i = 0; i < 4; i++) {
    now += 10_000
    const state = RoomState.parse(events)
    if (!state) throw new Error("invalid fixture")
    await upgrades.apply(ROOM, state, () => true)
  }
  expect(events.map(({ content }) => content)).toEqual([
    { room_version: "12" }, { history_visibility: "joined" }, { guest_access: "forbidden" }, { invite: 100 },
  ])
})
