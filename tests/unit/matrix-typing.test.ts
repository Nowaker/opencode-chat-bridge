import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { TypingAwareClient, TypingForwarder, TypingTransitions, typingSets } from "../../connectors/matrix-typing"
import { RelayError } from "../../src/relay/client"
import type { TypingRequest } from "../../src/relay/types"

const ROOM = "!room:example.org"
const OTHER_ROOM = "!other:example.org"
const OWNER = "@owner:example.org"
const BOT = "@bot:example.org"
const STRANGER = "@stranger:example.org"

interface RoomFixture {
  /** `content.user_ids` of the room's m.typing, as sent (possibly malformed). */
  typing: unknown
  /** More ephemeral events after it, in order. */
  ephemeral?: unknown[]
  timeline?: unknown[]
}

/** A raw /sync response: per joined room an m.receipt and an m.typing, as Synapse sends them. */
function sync(rooms: Record<string, RoomFixture>) {
  return {
    next_batch: "s2",
    rooms: {
      join: Object.fromEntries(Object.entries(rooms).map(([roomId, room]) => [roomId, {
        timeline: { events: room.timeline ?? [] },
        ephemeral: {
          events: [{ type: "m.receipt", content: {} }, { type: "m.typing", content: { user_ids: room.typing } }, ...(room.ephemeral ?? [])],
        },
      }])),
    },
  }
}

const TOPIC_EVENT = { type: "m.room.topic", event_id: "$t", sender: OWNER, content: { topic: "x" } }

function eventId(event: unknown): string {
  return typeof event === "object" && event !== null && "event_id" in event && typeof event.event_id === "string" ? event.event_id : "?"
}

/** The SDK's protected sync hooks, run on a fixture as the sync loop would. */
class SyncProbe extends TypingAwareClient {
  constructor(private readonly tookUntilMs = 0) {
    super("https://matrix.example.org", "token")
  }

  override async doRequest(): Promise<unknown> {
    if (this.tookUntilMs) setSystemTime(this.tookUntilMs)
    return {}
  }

  async runSync(raw: unknown): Promise<unknown> {
    await this.doSync("s1")
    return this.processSync(raw)
  }
}

describe("typingSets", () => {
  test("reads each joined room's typist set; the last m.typing in a response wins", () => {
    const raw = sync({ [ROOM]: { typing: [OWNER, BOT], ephemeral: [{ type: "m.typing", content: { user_ids: [] } }] } })
    expect([...typingSets(raw)]).toEqual([[ROOM, []]])
    expect([...typingSets(sync({ [ROOM]: { typing: [OWNER, OWNER] } }))]).toEqual([[ROOM, [OWNER]]])
  })

  test("malformed or missing ephemeral data yields nothing and never throws", () => {
    for (const raw of [null, {}, { rooms: null }, { rooms: { join: 5 } }, { rooms: { join: { [ROOM]: { ephemeral: { events: "x" } } } } },
      sync({ [ROOM]: { typing: "not a list" } }), sync({ [ROOM]: { typing: [OWNER, 7] } }),
      { rooms: { join: { [ROOM]: { ephemeral: { events: [null, { type: "m.typing" }, { type: "m.typing", content: [] }] } } } } }]) {
      expect(typingSets(raw).size).toBe(0)
    }
  })
})

describe("TypingTransitions", () => {
  const watched = (roomId: string, sender: string) => roomId === ROOM && sender === OWNER

  test("starts and stops of watched senders only; a start that may have come earlier is partial", () => {
    const transitions = new TypingTransitions(watched)
    expect(transitions.apply(ROOM, [OWNER, STRANGER], true)).toEqual([{ roomId: ROOM, sender: OWNER, state: "start", partial: true }])
    expect(transitions.apply(ROOM, [], false)).toEqual([{ roomId: ROOM, sender: OWNER, state: "stop" }])
    expect(transitions.apply(ROOM, [BOT, STRANGER], false)).toEqual([])
    expect(transitions.apply(ROOM, [OWNER, BOT], false)).toEqual([{ roomId: ROOM, sender: OWNER, state: "start" }])
    expect(transitions.apply(ROOM, [OWNER], false)).toEqual([])
    expect(transitions.apply(OTHER_ROOM, [OWNER], false)).toEqual([])
    expect(transitions.apply(OTHER_ROOM, [], false)).toEqual([])
  })
})

describe("TypingAwareClient", () => {
  afterEach(() => { setSystemTime() })

  test("reports typing before the SDK processes the same response, and afterwards when that sync was asked for", async () => {
    setSystemTime(1_000)
    const client = new SyncProbe(9_000)
    const order: string[] = []
    client.syncObserver = {
      typing: (sets) => order.push(`typing ${JSON.stringify([...sets])}`),
      synced: (askedMs) => order.push(`synced ${askedMs}`),
      failed: (error) => order.push(`failed ${String(error)}`),
    }
    client.on("room.event", (_roomId: string, event: unknown) => order.push(`event ${eventId(event)}`))
    await client.runSync(sync({ [ROOM]: { typing: [OWNER], timeline: [TOPIC_EVENT] } }))
    await client.runSync({ next_batch: "s3" })
    expect(order).toEqual([`typing [["${ROOM}",["${OWNER}"]]]`, "event $t", "synced 1000", "typing []", "synced 9000"])
  })

  test("a throwing observer is reported as failed, and the sync is still processed", async () => {
    const client = new SyncProbe()
    const failures: unknown[] = []
    const events: string[] = []
    const boom = new Error("boom")
    client.syncObserver = { typing: () => { throw boom }, synced: () => {}, failed: (error) => failures.push(error) }
    client.on("room.event", (_roomId: string, event: unknown) => events.push(eventId(event)))
    await client.runSync(sync({ [ROOM]: { typing: [OWNER], timeline: [TOPIC_EVENT] } }))
    expect(failures).toEqual([boom])
    expect(events).toEqual(["$t"])
  })

  test("without an observer the sync is processed as the SDK does", async () => {
    const client = new SyncProbe()
    const events: string[] = []
    client.on("room.event", (_roomId: string, event: unknown) => events.push(eventId(event)))
    await client.runSync(sync({ [ROOM]: { typing: [OWNER], timeline: [TOPIC_EVENT] } }))
    expect(events).toEqual(["$t"])
  })
})

/** A relay socket whose typing POSTs, and the pauses after failed ones, the test settles one by one. */
class SlowRelay {
  readonly calls: TypingRequest[] = []
  private readonly settles: Array<{ resolve: () => void; reject: (error: Error) => void }> = []
  private readonly pauses: Array<() => void> = []

  send = (request: TypingRequest): Promise<void> => {
    this.calls.push(request)
    return new Promise<void>((resolve, reject) => { this.settles.push({ resolve, reject }) })
  }

  pause = (): Promise<void> => new Promise<void>((resolve) => { this.pauses.push(resolve) })

  /** Settles the oldest unsettled POST, then lets the forwarder hand out the next one. */
  async settle(error?: Error): Promise<void> {
    await drain()
    const next = this.settles.shift()
    if (!next) throw new Error("no POST in flight")
    if (error) next.reject(error)
    else next.resolve()
    await drain()
  }

  async settleAll(posts: number): Promise<void> {
    for (let sent = 0; sent < posts; sent++) await this.settle()
  }

  /** Ends the pause after a failed POST. */
  async resume(): Promise<void> {
    const next = this.pauses.shift()
    if (!next) throw new Error("no pause")
    next()
    await drain()
  }
}

/** Lets the forwarder's promise chain run up to its next POST; no timer involved. */
async function drain(): Promise<void> {
  for (let tick = 0; tick < 8; tick++) await Promise.resolve()
}

/** Watches the owner in ROOM, and in whatever `rooms` allows later, as the relay's registry does. */
function forwarder(relay: SlowRelay, { failures = [], clock = { ms: 1_000 }, rooms = new Set() }: { failures?: unknown[]; clock?: { ms: number }; rooms?: Set<string> } = {}) {
  return new TypingForwarder({
    stream: "run-a", botUserId: BOT, rooms: [ROOM], users: [OWNER],
    allowed: (roomId, sender) => (roomId === ROOM || rooms.has(roomId)) && sender === OWNER,
    send: relay.send, failed: (error) => failures.push(error), pause: relay.pause, now: () => clock.ms,
  })
}

/** The typist sets of one sync. */
const typists = (sets: Record<string, string[]>) => new Map(Object.entries(sets))
const brief = (request: TypingRequest) => [request.state, request.seq, request.observedAt]
const refused = new Error("relay down")

describe("TypingForwarder", () => {
  test("numbers each transition per room and sender, reset first, and never counts the bot or another room", async () => {
    const relay = new SlowRelay()
    const clock = { ms: 1_000 }
    const typing = forwarder(relay, { clock })
    typing.start()
    clock.ms = 2_000
    typing.sync(typists({}))
    typing.sync(typists({ [OTHER_ROOM]: [OWNER], [ROOM]: [OWNER, BOT, STRANGER] }))
    clock.ms = 3_000
    typing.sync(typists({ [ROOM]: [BOT] }))
    await relay.settleAll(3)
    expect(relay.calls).toEqual([
      { route: "matrix", roomId: ROOM, sender: OWNER, state: "reset", observedAt: 1_000, stream: "run-a", seq: 0 },
      { route: "matrix", roomId: ROOM, sender: OWNER, state: "start", observedAt: 2_000, stream: "run-a", seq: 1 },
      { route: "matrix", roomId: ROOM, sender: OWNER, state: "stop", observedAt: 3_000, stream: "run-a", seq: 2 },
    ])
  })

  test("an owner already typing in the first sync gets a partial start; one who begins later does not", async () => {
    const relay = new SlowRelay()
    const typing = forwarder(relay)
    typing.start()
    typing.sync(typists({ [ROOM]: [OWNER] }))
    typing.sync(typists({ [ROOM]: [] }))
    typing.sync(typists({ [ROOM]: [OWNER] }))
    await relay.settleAll(4)
    expect(relay.calls[1]).toEqual({ route: "matrix", roomId: ROOM, sender: OWNER, state: "start", partial: true, observedAt: 1_000, stream: "run-a", seq: 1 })
    expect(relay.calls.map((request) => [request.state, request.partial])).toEqual([["reset", undefined], ["start", true], ["stop", undefined], ["start", undefined]])
  })

  test("a slow POST holds back the next one: transitions reach the relay one at a time, in order", async () => {
    const relay = new SlowRelay()
    const typing = forwarder(relay)
    typing.start()
    typing.sync(typists({ [ROOM]: [OWNER] }))
    typing.sync(typists({ [ROOM]: [] }))
    await drain()
    expect(relay.calls.map(brief)).toEqual([["reset", 0, 1_000]])
    await relay.settle()
    expect(relay.calls.map((request) => request.seq)).toEqual([0, 1])
    await relay.settleAll(2)
    expect(relay.calls.map((request) => request.state)).toEqual(["reset", "start", "stop"])
  })

  test("a failed POST is sent again until the relay takes it, and the ones after it wait", async () => {
    const relay = new SlowRelay()
    const failures: unknown[] = []
    const typing = forwarder(relay, { failures })
    typing.start()
    typing.sync(typists({ [ROOM]: [OWNER] }))
    typing.sync(typists({ [ROOM]: [] }))
    await relay.settle()
    await relay.settle(refused)
    expect(relay.calls.map((request) => request.seq)).toEqual([0, 1])
    await relay.resume()
    await relay.settle(new RelayError("relay /v1/typing: HTTP 503", 503))
    await relay.resume()
    await relay.settleAll(2)
    expect(failures).toHaveLength(2)
    expect(relay.calls.map((request) => [request.state, request.seq])).toEqual([["reset", 0], ["start", 1], ["start", 1], ["start", 1], ["stop", 2]])
  })

  test("a report the relay will never take, or that is ten minutes old, is given up", async () => {
    const relay = new SlowRelay()
    const clock = { ms: 1_000 }
    const typing = forwarder(relay, { clock })
    typing.start()
    typing.sync(typists({ [ROOM]: [OWNER] }))
    clock.ms = 61_000
    typing.sync(typists({ [ROOM]: [] }))
    await relay.settle(new RelayError("relay /v1/typing: HTTP 400", 400))
    clock.ms = 600_999
    await relay.settle(refused)
    clock.ms = 601_000
    await relay.resume()
    await relay.settle(refused)
    await relay.settle(refused)
    await relay.resume()
    await relay.settle()
    expect(relay.calls.map((request) => request.seq)).toEqual([0, 1, 1, 2, 2])
  })

  test("the oldest report the relay has not taken is known until it is taken or given up", async () => {
    const relay = new SlowRelay()
    const clock = { ms: 1_000 }
    const typing = forwarder(relay, { clock })
    expect(typing.oldestMs()).toBeUndefined()
    typing.start()
    clock.ms = 2_000
    typing.sync(typists({ [ROOM]: [OWNER] }))
    expect(typing.oldestMs()).toBe(1_000)
    await relay.settle()
    await relay.settle(refused)
    expect(typing.oldestMs()).toBe(2_000)
    await relay.resume()
    await relay.settle()
    expect(typing.oldestMs()).toBeUndefined()
  })
})

describe("TypingForwarder, a message", () => {
  test("waits for the transitions before it, not for later ones, and names the last one before it", async () => {
    const relay = new SlowRelay()
    const typing = forwarder(relay)
    typing.start()
    typing.sync(typists({ [ROOM]: [OWNER] }))
    typing.sync(typists({ [ROOM]: [] }))
    const fence = typing.fence(ROOM, OWNER)
    typing.sync(typists({ [ROOM]: [OWNER] }))
    let passed = false
    const waiting = fence.passed(60_000).then(() => { passed = true })
    await relay.settleAll(2)
    expect(passed).toBe(false)
    await relay.settle()
    await waiting
    expect(fence.watermark).toEqual({ stream: "run-a", seq: 2 })
  })

  test("waits only up to the bound for a stop still in flight, each time it is tried, and still names the stop", async () => {
    const relay = new SlowRelay()
    const typing = forwarder(relay)
    typing.start()
    typing.sync(typists({ [ROOM]: [OWNER] }))
    await relay.settleAll(2)
    typing.sync(typists({ [ROOM]: [] }))
    const fence = typing.fence(ROOM, OWNER)
    await fence.passed(5)
    await relay.settle(refused)
    await fence.passed(5)
    expect(fence.watermark).toEqual({ stream: "run-a", seq: 2 })
    expect(relay.calls.map((request) => request.state)).toEqual(["reset", "start", "stop"])
    const passed = fence.passed(60_000)
    await relay.resume()
    await relay.settle()
    await passed
  })

  test("a sender never observed gets no watermark", () => {
    expect(forwarder(new SlowRelay()).fence(ROOM, STRANGER).watermark).toBeUndefined()
  })
})

describe("TypingForwarder, rooms allowed after start", () => {
  test("a room allowed later gets its own reset once, then numbers from it", async () => {
    const relay = new SlowRelay()
    const rooms = new Set<string>()
    const clock = { ms: 1_000 }
    const typing = forwarder(relay, { rooms, clock })
    typing.start()
    typing.sync(typists({}))
    clock.ms = 2_000
    typing.watch(OTHER_ROOM)
    rooms.add(OTHER_ROOM)
    typing.watch(OTHER_ROOM)
    typing.watch(OTHER_ROOM)
    clock.ms = 3_000
    typing.sync(typists({ [OTHER_ROOM]: [OWNER] }))
    await relay.settleAll(3)
    expect(relay.calls.filter((call) => call.roomId === OTHER_ROOM)).toEqual([
      { route: "matrix", roomId: OTHER_ROOM, sender: OWNER, state: "reset", observedAt: 2_000, stream: "run-a", seq: 0 },
      { route: "matrix", roomId: OTHER_ROOM, sender: OWNER, state: "start", observedAt: 3_000, stream: "run-a", seq: 1 },
    ])
    expect(typing.fence(OTHER_ROOM, OWNER).watermark).toEqual({ stream: "run-a", seq: 1 })
  })

  test("an owner already typing there when it is allowed gets a partial start, also when no sync names the room again", async () => {
    const allowed = async (allow: (typing: TypingForwarder) => void) => {
      const relay = new SlowRelay()
      const rooms = new Set<string>()
      const typing = forwarder(relay, { rooms })
      typing.start()
      typing.sync(typists({ [OTHER_ROOM]: [OWNER] }))
      rooms.add(OTHER_ROOM)
      allow(typing)
      await relay.settleAll(3)
      return relay.calls.filter((call) => call.roomId === OTHER_ROOM)
    }
    const partial = [
      { route: "matrix", roomId: OTHER_ROOM, sender: OWNER, state: "reset", observedAt: 1_000, stream: "run-a", seq: 0 },
      { route: "matrix", roomId: OTHER_ROOM, sender: OWNER, state: "start", partial: true, observedAt: 1_000, stream: "run-a", seq: 1 },
    ]
    expect(await allowed((typing) => typing.watch(OTHER_ROOM))).toEqual(partial as TypingRequest[])
    expect(await allowed((typing) => typing.sync(typists({ [OTHER_ROOM]: [OWNER] })))).toEqual(partial as TypingRequest[])
  })
})
