import { expect, test } from "bun:test"
import { CatchingUpClient } from "../../connectors/matrix-place"
import { MatrixConnector } from "../../connectors/matrix"
import { RelayClient } from "../../src/relay/client"
import type { OutboxItem } from "../../src/relay/types"
import { MatrixSeals } from "../../connectors/matrix-sealed"
import { MEGOLM } from "../../connectors/matrix-sealed-policy"
import { BOT, event, HIST, JOIN, MEMBER, OTHER, OWNER, ROOM, room, SPACE, withEvent } from "./matrix-sealed-fixtures"

function cache(logs: string[] = [], finalRead?: () => Promise<unknown>) {
  const clock = { wall: 100_000, mono: 1_000 }
  const reads: ReturnType<typeof Promise.withResolvers<unknown>>[] = []
  const seals = new MatrixSeals({
    bot: BOT, owners: [OWNER], rooms: [ROOM], wall: () => clock.wall, mono: () => clock.mono,
    log: (line: string) => logs.push(line),
    read: (_roomId: string, timeout?: number) => {
      if (timeout !== undefined && finalRead) return finalRead()
      const read = Promise.withResolvers<unknown>()
      reads.push(read)
      return read.promise
    },
  })
  const sync = (raw: unknown = {}) => {
    const start = seals.syncStarted()
    seals.syncReceived(raw)
    seals.syncProcessed(start)
  }
  const resolveRead = async (raw: unknown = room()) => {
    reads.at(-1)?.resolve(raw)
    await Promise.resolve()
    await Promise.resolve()
  }
  return { clock, reads, seals, sync, resolveRead }
}


for (const key of ["wall", "mono"] as const) {
  test(`the ${key} clock expires proof from request start and a later sync cannot revive it`, async () => {
    const { clock, seals, sync, resolveRead } = cache()
    const start = seals.syncStarted()
    clock[key] += 20_000
    seals.syncReceived({})
    seals.syncProcessed(start)
    await resolveRead()
    clock[key] += 25_000
    expect(seals.advertised()).toEqual([ROOM])
    clock[key]++
    expect(seals.advertised()).toEqual([])
    sync()
    expect(seals.advertised()).toEqual([])
  })
}

test("a backwards wall clock destroys proof rather than bringing old state back", async () => {
  const { clock, seals, sync, resolveRead } = cache()
  sync()
  await resolveRead()
  clock.wall += 15_000
  expect(seals.allows(ROOM)).toBe(true)
  clock.wall--
  expect(seals.allows(ROOM)).toBe(false)
  clock.wall++
  sync()
  expect(seals.allows(ROOM)).toBe(false)
})

function timeline(roomId: string, ...events: unknown[]) {
  return { rooms: { join: { [roomId]: { timeline: { events } } } } }
}

for (const sender of [BOT, OWNER]) {
  test(`a reaction redaction by ${sender === BOT ? "the bot" : "an owner"} keeps the seal`, async () => {
    const { seals, sync, resolveRead } = cache()
    sync()
    await resolveRead()
    const target = sender === BOT ? { redacts: "$reaction" } : { content: { redacts: "$reaction" } }
    sync(timeline(ROOM, { type: "m.room.redaction", sender, ...target }))
    expect(seals.advertised()).toEqual([ROOM])
  })
}

for (const redaction of [{ redacts: `$${JOIN}:` }, { content: { redacts: `$${JOIN}:` } }, { content: {} }]) {
  test(`a redaction of seal state or missing target invalidates proof (${JSON.stringify(redaction)})`, async () => {
    const { seals, sync, resolveRead } = cache()
    sync()
    await resolveRead()
    seals.syncReceived(timeline(ROOM, { type: "m.room.redaction", ...redaction }))
    expect(seals.advertised()).toEqual([])
  })
}

test("a redaction during the first room read prevents that read from proving the seal", async () => {
  const { seals, sync, resolveRead, reads } = cache()
  sync()
  sync(timeline(ROOM, { type: "m.room.redaction", redacts: `$${JOIN}:` }))
  await resolveRead()
  expect(seals.advertised()).toEqual([])
  expect(reads).toHaveLength(2)
})

test("a completed read waits for the current sync before publishing new proof", async () => {
  const { seals, sync, resolveRead } = cache()
  sync()
  const start = seals.syncStarted()
  seals.syncReceived(timeline(ROOM, { type: "m.room.message" }))
  await resolveRead()
  expect(seals.advertised()).toEqual([])
  seals.syncProcessed(start)
  await seals.waitForReads()
  expect(seals.advertised()).toEqual([ROOM])
})

for (const roomId of [SPACE, ROOM]) {
  test(`a marked post sends during an unrelated ${roomId === ROOM ? "same-room" : "other-room"} sync`, async () => {
    const { seals, sync, resolveRead } = cache([], async () => room())
    sync()
    await resolveRead()
    const puts: string[] = []
    const connector = new MatrixConnector()
    Object.assign(connector, { seals, matrix: {
      crypto: { isRoomEncrypted: async () => true, encryptRoomEvent: async () => ({ algorithm: MEGOLM, ciphertext: "cipher" }) },
      doRequest: async (_method: string, path: string) => { puts.push(path); return { event_id: "$posted" } },
    } })
    const item: OutboxItem = { outboxId: "obx_1", txnId: "txn", roomId: ROOM, threadRootId: "", replyToEventId: "", kind: "reply", text: "title", titles: true }
    seals.syncReceived(timeline(roomId, { type: "m.room.message" }))
    expect(await Reflect.get(connector, "sendRelayItem").call(connector, item).catch(() => null)).toBe("$posted")
    expect(puts).toEqual([`/_matrix/client/v3/rooms/${encodeURIComponent(ROOM)}/send/m.room.encrypted/txn`])
  })
}

function outbox() {
  const { seals, sync, resolveRead } = cache()
  const urls: URL[] = []
  const connector = new MatrixConnector()
  const ending = new AbortController()
  const relay = new RelayClient("/relay.sock", Object.assign(async (url: string | URL | Request) => {
    urls.push(new URL(url instanceof Request ? url.url : url))
    ending.abort()
    return Response.json({ items: [], typingRooms: [] })
  }, { preconnect: () => {} }))
  Object.assign(connector, { seals, ending, relay })
  sync()
  const polling: Promise<void> = Reflect.get(connector, "runRelayOutbox").call(connector)
  return { urls, polling, resolveRead }
}

test("an outbox poll opened during a state read advertises the room if the read completes in time", async () => {
  const { urls, polling, resolveRead } = outbox()
  await resolveRead()
  await polling
  expect(urls.map((url) => url.searchParams.getAll("sealed"))).toEqual([[ROOM]])
})

test("an outbox poll opens without the room when a state read outlasts its one-second wait", async () => {
  const { urls, polling, resolveRead } = outbox()
  expect(urls).toHaveLength(0)
  await polling
  expect(urls.map((url) => url.searchParams.getAll("sealed"))).toEqual([[]])
  await resolveRead()
}, 2_500)

test("seal logs report changes once and leave out homeserver text", async () => {
  const logs: string[] = []
  const { seals, sync, resolveRead, reads } = cache(logs)
  const shared = withEvent(room(), event(HIST, { history_visibility: "shared" }))
  const changed = timeline(ROOM, event(HIST, {}))
  for (let i = 0; i < 2; i++) {
    sync(changed)
    await resolveRead(shared)
    seals.advertised()
  }
  for (let i = 0; i < 2; i++) {
    sync(changed)
    reads.at(-1)?.reject(Object.assign(new Error("server echoed private text"), { statusCode: 500 }))
    await Promise.resolve()
    seals.advertised()
  }
  sync(changed)
  await resolveRead()
  seals.advertised()
  sync(changed)
  expect(seals.advertised()).toEqual([])
  await resolveRead()
  expect(logs).toEqual([`no titles in ${ROOM}: its history is shared`, `no titles in ${ROOM}: its state could not be read: HTTP 500`, `titles on in ${ROOM}`])
})

test("a failed sync invalidates all proof and the next sync's failed state read cannot restore it", async () => {
  const { reads, seals, sync, resolveRead } = cache()
  sync()
  await resolveRead()
  expect(seals.advertised()).toEqual([ROOM])
  seals.syncFailed()
  expect(seals.advertised()).toEqual([])
  sync()
  reads.at(-1)?.reject(new Error("state unavailable"))
  await Promise.resolve()
  expect(seals.advertised()).toEqual([])
  sync()
  await resolveRead()
  expect(seals.advertised()).toEqual([ROOM])
})

test("SDK dispatch failure and its fifth-attempt fallback cannot certify titles", async () => {
  const { seals, resolveRead } = cache()
  class TestClient extends CatchingUpClient {
    answer: unknown = { next_batch: "s2" }
    override async doRequest(): Promise<unknown> {
      if (this.answer instanceof Error) throw this.answer
      return this.answer
    }
    async receive() {
      await this.processSync(await this.doSync("s1"))
    }
  }
  const client = new TestClient("https://matrix.example.org", "fake-token")
  client.seals = seals
  client.on("account_data", () => { throw new Error("SDK dispatch failed") })
  await client.receive()
  await resolveRead()
  expect(seals.advertised()).toEqual([ROOM])
  client.answer = new Error("sync request failed")
  await expect(client.receive()).rejects.toThrow("sync request failed")
  expect(seals.advertised()).toEqual([])
  client.answer = { next_batch: "s2" }
  await client.receive()
  await resolveRead()
  expect(seals.advertised()).toEqual([ROOM])
  client.answer = { next_batch: "s3", account_data: { events: [{}] } }
  for (let i = 0; i < 4; i++) await expect(client.receive()).rejects.toThrow("SDK dispatch failed")
  await client.receive()
  expect(await client.handedOut).toBe(true)
  expect(seals.advertised()).toEqual([])
})

test("a limited timeline supersedes a pending read and only fresh full state can prove the seal", async () => {
  const { reads, seals, sync, resolveRead } = cache()
  sync()
  sync({ rooms: { join: { [ROOM]: { timeline: { limited: true, events: [] } } } } })
  expect(reads).toHaveLength(1)
  await resolveRead()
  expect(seals.advertised()).toEqual([])
  expect(reads).toHaveLength(2)
  await resolveRead(withEvent(room(), event(MEMBER, { membership: "invite" }, OTHER)))
  expect(seals.advertised()).toEqual([])
  sync({ rooms: { join: { [ROOM]: { state: { events: [event(MEMBER, { membership: "leave" }, OTHER)] } } } } })
  await resolveRead()
  expect(seals.advertised()).toEqual([ROOM])
})

test("a replacement seal cannot authorize ciphertext prepared under the previous read", async () => {
  const { seals, sync, resolveRead } = cache()
  sync()
  await resolveRead()
  const { stillSealed: beforeEncryption } = seals.beforeEncryption(ROOM)
  expect(beforeEncryption()).toBe(true)
  sync({ rooms: { join: { [ROOM]: { timeline: { limited: true, events: [] } } } } })
  await resolveRead()
  expect(seals.allows(ROOM)).toBe(true)
  expect(beforeEncryption()).toBe(false)
})
