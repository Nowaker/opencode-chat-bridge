import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { OutboxItem } from "../../src/relay/types"

const BOT = "@bot:example.org"
const OWNER = "@owner:example.org"
const ROOM = "!main:example.org"
const OTHER_ROOM = "!other:example.org"

const cleanup: Array<() => unknown> = []
afterEach(async () => { for (const undo of cleanup.splice(0).reverse()) await undo() })

/** What happened, in order. */
class Seen<T> {
  readonly all: T[] = []
  private wake = Promise.withResolvers<void>()

  add(item: T): void {
    this.all.push(item)
    this.wake.resolve()
    this.wake = Promise.withResolvers<void>()
  }

  async until(what: string, there: (all: readonly T[]) => boolean): Promise<void> {
    const late = Promise.withResolvers<never>()
    const timer = setTimeout(() => late.reject(new Error(`waited for ${what}, saw ${JSON.stringify(this.all)}`)), 20_000)
    try {
      while (!there(this.all)) await Promise.race([this.wake.promise, late.promise])
    } finally {
      clearTimeout(timer)
    }
  }
}

let events = 0
function message(body: string, hoursAgo = 0) {
  return { type: "m.room.message", event_id: `$${body}`, sender: OWNER, origin_server_ts: Date.now() - hoursAgo * 3_600_000 + ++events, content: { msgtype: "m.text", body: `!oc ${body}` } }
}

function sync(next: string, timeline?: object) {
  return { next_batch: next, ...(timeline ? { rooms: { join: { [ROOM]: { timeline } } } } : {}) }
}

/** A homeserver and a relay that answer what the test says, and the real connector between them. */
function setup() {
  const box = mkdtempSync(join(tmpdir(), "matrix-place-"))
  cleanup.push(() => rmSync(box, { recursive: true, force: true }))
  const world = {
    /** The answer to a sync from this position; one without an answer waits, as with nothing new. */
    syncs: new Map<string, object>(),
    older: async (_query: URLSearchParams): Promise<Response> => Response.json({ chunk: [] }),
    inbound: async (_eventId: string): Promise<Response> => Response.json({ state: "accepted", relayId: "rly_1" }),
    members: (): Response => Response.json({ joined: { [BOT]: {}, [OWNER]: {} } }),
    /** What the relay wants posted, once. */
    outbox: [] as OutboxItem[],
    /** The rooms the bot shows as typing in, once. */
    typing: [] as string[],
    typingEnds: async (): Promise<Response> => Response.json({}),
    send: async (): Promise<Response> => Response.json({ event_id: "$posted" }),
    acknowledged: [] as string[],
    /** The position each sync started from, "" for the very first. */
    synced: new Seen<string>(),
    /** The messages the relay was given. */
    taken: new Seen<string>(),
    postedAt: new Map<string, number>(),
    /** What the connector wrote into the room. */
    posted: new Seen<{ body?: string }>(),
  }
  const idle = () => new Promise<Response>(() => {})
  const homeserver = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const path = decodeURIComponent(url.pathname)
      if (path.endsWith("/account/whoami")) return Response.json({ user_id: BOT, device_id: "DEVICE" })
      if (path.endsWith("/joined_rooms")) return Response.json({ joined_rooms: [ROOM] })
      if (path.endsWith("/joined_members")) return world.members()
      if (path.endsWith("/keys/upload")) return Response.json({ one_time_key_counts: { signed_curve25519: 50 } })
      if (path.endsWith("/state/m.room.encryption/")) return Response.json({ errcode: "M_NOT_FOUND" }, { status: 404 })
      if (path.endsWith("/messages")) return await world.older(url.searchParams)
      if (path.includes("/send/")) {
        world.posted.add(await request.json() as { body?: string })
        return await world.send()
      }
      if (path.endsWith(`/typing/${BOT}`)) return (await request.json() as { typing: boolean }).typing ? Response.json({}) : await world.typingEnds()
      if (!path.endsWith("/sync")) return Response.json({})
      const since = url.searchParams.get("since") ?? ""
      world.synced.add(since)
      const answer = world.syncs.get(since)
      return answer ? Response.json(answer) : await idle()
    },
  })
  cleanup.push(() => homeserver.stop(true))
  const socket = join(box, "relay.sock")
  const relay = Bun.serve({
    unix: socket,
    async fetch(request, server) {
      server.timeout(request, 0)
      const { pathname } = new URL(request.url)
      if (pathname === "/v1/rooms") return Response.json({ owners: [OWNER], space: null, spaceChildren: [], wanted: [], named: false, rooms: [] })
      if (pathname === "/v1/outbox") return world.outbox.length + world.typing.length ? Response.json({ items: world.outbox.splice(0), typingRooms: world.typing.splice(0) }) : await idle()
      if (pathname === "/v1/outbox/ack") world.acknowledged.push((await request.json() as { outboxId: string }).outboxId)
      if (pathname !== "/v1/inbound") return Response.json({})
      const { eventId, postedAt } = await request.json() as { eventId: string; postedAt: number }
      world.postedAt.set(eventId, postedAt)
      world.taken.add(eventId)
      return await world.inbound(eventId)
    },
  })
  cleanup.push(() => relay.stop(true))

  /** The file of a connector that ended at this position, as matrix-bot-sdk writes it. */
  const endedAt = (syncToken: string) => {
    mkdirSync(join(box, "store"))
    writeFileSync(join(box, "store/bot-state.json"), JSON.stringify({ syncToken, filter: null, appserviceUsers: {}, appserviceTransactions: {}, kvStore: {} }, null, 2))
  }
  /** Moves the time of the first start that a connector without a place wrote down. */
  const wroteFirstStart = (firstStartMs: number) => {
    const file = join(box, "store/bot-state.json")
    const saved = JSON.parse(readFileSync(file, "utf8"))
    expect(saved).toEqual({ syncToken: null, firstStartMs: expect.any(Number) })
    writeFileSync(file, JSON.stringify({ ...saved, firstStartMs }))
  }
  const start = () => {
    const connector = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../../connectors/matrix.ts")], {
      cwd: box,
      env: {
        PATH: process.env.PATH, HOME: box, MATRIX_STORAGE_PATH: join(box, "store"), MATRIX_ACCESS_TOKEN: "synthetic", MATRIX_HOMESERVER: homeserver.url.origin,
        MATRIX_ALLOWED_USERS: OWNER, MATRIX_ALLOWED_ROOMS: `${ROOM},${OTHER_ROOM}`, RELAY_SOCKET: socket,
      },
      stdout: "pipe", stderr: "inherit",
    })
    cleanup.push(async () => { connector.kill("SIGKILL"); await connector.exited })
    const said = new Seen<string>()
    const text = new TextDecoder()
    void connector.stdout.pipeTo(new WritableStream({ write: (part) => said.add(text.decode(part, { stream: true })) }))
    const says = (text: string) => said.until(text, (all) => all.join("").includes(text))
    return { connector, says, output: () => said.all.join("") }
  }
  return { world, endedAt, wroteFirstStart, start }
}

test("a message still on its way when the connector dies is handed over by the next one", async () => {
  const { world, start } = setup()
  world.syncs.set("", sync("s1"))
  world.syncs.set("s1", sync("s2", { events: [message("hello")] }))
  world.inbound = () => new Promise(() => {})
  const { connector } = start()
  await world.taken.until("the message", (all) => all.length === 1)
  await world.synced.until("the sync after it", (all) => all.includes("s2"))
  connector.kill("SIGKILL")
  await connector.exited

  world.inbound = async () => Response.json({ state: "accepted", relayId: "rly_1" })
  start()
  await world.taken.until("the message again", (all) => all.length === 2)
  expect(world.taken.all).toEqual(["$hello", "$hello"])
  expect(world.synced.all.slice(0, 4)).toEqual(["", "s1", "s2", "s1"])
}, 60_000)

test("a stop waits for the message in hand, and the next start goes on behind it", async () => {
  const { world, start } = setup()
  world.syncs.set("", sync("s1"))
  world.syncs.set("s1", sync("s2", { events: [message("hello")] }))
  const answer = Promise.withResolvers<Response>()
  world.inbound = () => answer.promise
  const first = start()
  await world.synced.until("the sync after the message", (all) => all.includes("s2"))
  await world.taken.until("the message", (all) => all.length === 1)
  first.connector.kill("SIGTERM")
  await first.says("Stopping...")
  answer.resolve(Response.json({ state: "accepted", relayId: "rly_1" }))
  expect(await first.connector.exited).toBe(0)
  expect(first.output()).toContain("[RELAY] accepted rly_1")

  start()
  await world.synced.until("the next start's sync", (all) => all.length === 4)
  expect(world.synced.all).toEqual(["", "s1", "s2", "s2"])
  expect(world.taken.all).toEqual(["$hello"])
}, 60_000)

test("a stop has one limit, whatever does not answer, and keeps what was done by then", async () => {
  const { world, start } = setup()
  world.syncs.set("", sync("s1"))
  world.syncs.set("s1", sync("s2", { events: [message("hello")] }))
  world.typing.push(ROOM)
  world.typingEnds = () => new Promise(() => {})
  const answer = Promise.withResolvers<Response>()
  world.inbound = () => answer.promise
  const first = start()
  await world.taken.until("the message", (all) => all.length === 1)
  await world.synced.until("the sync after it", (all) => all.includes("s2"))
  first.connector.kill("SIGTERM")
  await first.says("Stopping...")
  const stopping = performance.now()
  answer.resolve(Response.json({ state: "accepted", relayId: "rly_1" }))
  expect(await first.connector.exited).toBe(0)
  expect(performance.now() - stopping).toBeLessThan(15_000)

  const before = world.synced.all.length
  start()
  await world.synced.until("the next start's sync", (all) => all.length > before)
  expect(world.synced.all.at(-1)).toBe("s2")
}, 60_000)

test("a homeserver that is away while a message is handled costs it nothing but time", async () => {
  const { world, start } = setup()
  world.syncs.set("", sync("s1"))
  world.syncs.set("s1", sync("s2", { events: [message("hello")] }))
  const members = world.members
  world.members = () => {
    world.members = members
    return new Response("<html>bad gateway</html>", { status: 502 })
  }
  start()
  await world.taken.until("the message", (all) => all.length === 1)
  expect(world.posted.all).toEqual([])
}, 60_000)

test("a message the relay cannot take yet is left to the next start with those behind it, and nobody is told that it is lost", async () => {
  const { world, start } = setup()
  world.syncs.set("", sync("s1"))
  world.syncs.set("s1", sync("s2", { events: [message("hello"), message("behind it")] }))
  world.inbound = async () => Response.json({ error: "starting" }, { status: 503 })
  const first = start()
  await world.taken.until("the message", (all) => all.length === 1)
  first.connector.kill("SIGTERM")
  expect(await first.connector.exited).toBe(0)
  const tries = world.taken.all.length
  expect(new Set(world.taken.all)).toEqual(new Set(["$hello"]))

  world.inbound = async () => Response.json({ state: "accepted", relayId: "rly_1" })
  start()
  await world.taken.until("both", (all) => all.length === tries + 2)
  expect(world.taken.all.slice(tries)).toEqual(["$hello", "$behind it"])
  expect(world.posted.all).toEqual([])
}, 60_000)

test("messages a sync leaves out, because a room had more than it lists, are fetched and keep their order", async () => {
  const { world, start } = setup()
  world.syncs.set("", sync("s1"))
  world.syncs.set("s1", sync("s2", { limited: true, prev_batch: "p5", events: [message("five"), message("six")] }))
  const pages: Record<string, object> = {
    p5: { chunk: [message("four"), message("three")], end: "p3" },
    p3: { chunk: [message("two"), message("one")] },
  }
  const asked: string[] = []
  world.older = async (query) => {
    asked.push(`${query.get("dir")} ${query.get("from")} ${query.get("to")}`)
    // The first try fails, as it does while the server restarts.
    return asked.length === 1 ? Response.json({ errcode: "M_UNKNOWN" }, { status: 502 }) : Response.json(pages[query.get("from") ?? ""])
  }
  start()
  await world.taken.until("all six", (all) => all.length === 6)
  expect(world.taken.all).toEqual(["$one", "$two", "$three", "$four", "$five", "$six"])
  expect(asked).toEqual(["b p5 s1", "b p5 s1", "b p3 s1"])
}, 60_000)

test("while a room's gap is being read the other rooms go on, and what cannot be read is named in the room", async () => {
  const { world, start } = setup()
  world.syncs.set("", sync("s1"))
  const timeline = (...bodies: string[]) => ({ limited: true, prev_batch: "p", events: bodies.map((body) => message(body)) })
  world.syncs.set("s1", { next_batch: "s2", rooms: { join: { [ROOM]: { timeline: timeline("five", "six") }, [OTHER_ROOM]: { timeline: { events: [message("elsewhere")] } } } } })
  world.older = async () => {
    await world.taken.until("the other room's message", (all) => all.includes("$elsewhere"))
    return Response.json({ errcode: "M_FORBIDDEN", error: "no history for you" }, { status: 403 })
  }
  const first = start()
  await world.taken.until("all that came", (all) => all.length === 3)
  expect(world.taken.all).toEqual(["$elsewhere", "$five", "$six"])
  expect(world.posted.all.map((post) => post.body)).toEqual([expect.stringContaining("I could not read everything that was written here")])
  first.connector.kill("SIGTERM")
  expect(await first.connector.exited).toBe(0)
  const before = world.synced.all.length
  start()
  await world.synced.until("the next start's sync", (all) => all.length > before)
  expect(world.synced.all.at(-1)).toBe("s2")
}, 60_000)

test("a gap's old messages are not passed on, and the room hears of them in one line", async () => {
  const { world, endedAt, start } = setup()
  endedAt("s1")
  world.syncs.set("s1", sync("s2", { limited: true, prev_batch: "p", events: [message("yesterday", 25), message("today")] }))
  world.older = async () => Response.json({ chunk: [message("two days ago", 48), message("three days ago", 72)] })
  start()
  await world.posted.until("the line", (all) => all.length === 1)
  expect(world.taken.all).toEqual(["$today"])
  expect(world.posted.all[0]?.body).toContain("⚠ 3 messages, written ")
}, 60_000)

test("a start without a place carries out nothing that was written before it", async () => {
  const { world, start } = setup()
  world.syncs.set("", sync("s1", { limited: true, prev_batch: "p", events: [message("last week", 200), message("an hour ago", 1), message("now")] }))
  start()
  await world.posted.until("the line", (all) => all.length === 1)
  expect(world.taken.all).toEqual(["$now"])
  expect(world.posted.all[0]?.body).toContain("⚠ 1 message, written ")
}, 60_000)

test("a message that came after the first start is still new to the next one, when no place was saved in between", async () => {
  const { world, start, wroteFirstStart } = setup()
  world.syncs.set("", sync("s1", { events: [message("written before", 0.1), message("hello")] }))
  world.inbound = async () => Response.json({ error: "starting" }, { status: 503 })
  const first = start()
  await world.taken.until("the message", (all) => all.length === 1)
  first.connector.kill("SIGKILL")
  await first.connector.exited
  const tries = world.taken.all.length
  // As if the first start had been an hour ago, and the message had come soon after it.
  wroteFirstStart(Date.now() - 3_600_000)
  world.syncs.set("", sync("s1", { events: [message("written before", 1.1), message("hello", 0.9)] }))
  world.inbound = async () => Response.json({ state: "accepted", relayId: "rly_1" })
  start()
  await world.taken.until("it again", (all) => all.length > tries)
  await world.synced.until("the sync after it", (all) => all.includes("s1"))
  expect(world.taken.all.slice(tries)).toEqual(["$hello"])
}, 60_000)

test("a room's messages reach the relay in the order they were written, and another room waits for none of them", async () => {
  const { world, start } = setup()
  world.syncs.set("", sync("s1"))
  const timeline = (...bodies: string[]) => ({ timeline: { events: bodies.map((body) => message(body)) } })
  world.syncs.set("s1", { next_batch: "s2", rooms: { join: { [ROOM]: timeline("do it", "no, don't", "later"), [OTHER_ROOM]: timeline("elsewhere") } } })
  const answers = [Response.json({ error: "starting" }, { status: 503 }), Response.json({ state: "accepted", relayId: "rly_2" })]
  world.inbound = async (eventId) => {
    if (eventId !== "$do it") return Response.json({ state: "accepted", relayId: "rly_1" })
    await world.taken.until("the other room's message", (all) => all.includes("$elsewhere"))
    return answers.shift() ?? Response.error()
  }
  start()
  await world.taken.until("all of them", (all) => ["$do it", "$no, don't", "$later", "$elsewhere"].every((id) => all.includes(id)) && all.length === 5)
  expect(world.taken.all.filter((id) => id !== "$elsewhere")).toEqual(["$do it", "$do it", "$no, don't", "$later"])
}, 60_000)

test("odd timestamps use sync arrival, even when messages wait in their room", async () => {
  const { world, endedAt, start } = setup()
  endedAt("s1")
  const release = Promise.withResolvers<void>()
  const { origin_server_ts: valid, ...missing } = message("missing")
  world.syncs.set("s1", sync("s2", { events: [
    message("blocker"), missing, { ...message("invalid"), origin_server_ts: "invalid" },
    { ...message("future"), origin_server_ts: valid + 6 * 60_000 },
    { ...message("valid"), origin_server_ts: valid },
  ] }))
  world.inbound = async (id) => {
    if (id === "$blocker") await release.promise
    return Response.json({ state: "accepted" })
  }
  const before = Date.now()
  start()
  await world.synced.until("the next sync", (all) => all.includes("s2"))
  const after = Date.now()
  await Bun.sleep(50)
  release.resolve()
  await world.taken.until("all the queued messages", (all) => all.includes("$valid"))
  expect(world.postedAt.get("$valid")).toBe(valid)
  for (const id of ["$missing", "$invalid", "$future"]) {
    expect(world.postedAt.get(id)).toBeGreaterThanOrEqual(before)
    expect(world.postedAt.get(id)).toBeLessThanOrEqual(after)
    expect(world.postedAt.get(id)).toBe(world.postedAt.get("$missing"))
  }
}, 60_000)

test("a message that is deleted while the relay is away is not carried out when the relay is back", async () => {
  const { world, start } = setup()
  world.syncs.set("", sync("s1"))
  world.syncs.set("s1", sync("s2", { events: [message("do it")] }))
  world.syncs.set("s2", sync("s3", { events: [{ type: "m.room.redaction", event_id: "$gone", sender: OWNER, origin_server_ts: Date.now(), redacts: "$do it", content: { redacts: "$do it" } }, message("something else")] }))
  world.inbound = async (eventId) => {
    if (eventId !== "$do it") return Response.json({ state: "accepted", relayId: "rly_1" })
    await world.synced.until("the sync with the deletion", (all) => all.includes("s3"))
    return Response.json({ error: "starting" }, { status: 503 })
  }
  start()
  await world.taken.until("the next message", (all) => all.includes("$something else"))
  expect(world.taken.all).toEqual(["$do it", "$something else"])
  expect(world.posted.all).toEqual([])
}, 60_000)

test("an event whose handling fails is passed over: the room hears of it, and no start trips over it again", async () => {
  const { world, start } = setup()
  world.syncs.set("", sync("s1"))
  world.syncs.set("s1", sync("s2", { events: [message("odd")] }))
  const members = world.members
  world.members = () => {
    world.members = members
    world.syncs.set("s2", sync("s3", { events: [message("next")] }))
    return Response.json({ errcode: "M_FORBIDDEN", error: "not in the room" }, { status: 403 })
  }
  const first = start()
  await first.says("[RELAY] accepted rly_1")
  expect(world.posted.all.map((post) => post.body)).toEqual([expect.stringContaining("nothing of it was passed on: HTTP 403 M_FORBIDDEN")])
  first.connector.kill("SIGTERM")
  expect(await first.connector.exited).toBe(0)
  const before = world.synced.all.length
  start()
  await world.synced.until("the next start's sync", (all) => all.length > before)
  expect(world.synced.all.at(-1)).toBe("s3")
  expect(world.taken.all).toEqual(["$next"])
}, 60_000)

test("a post that is being sent when the connector stops is confirmed to the relay first", async () => {
  const { world, start } = setup()
  const accepted = Promise.withResolvers<Response>()
  world.send = () => accepted.promise
  world.outbox.push({ outboxId: "obx_1", txnId: "txn_1", roomId: ROOM, threadRootId: "", replyToEventId: "", kind: "reply", text: "an answer" })
  const { connector, says } = start()
  await world.posted.until("the post", (all) => all.length === 1)
  connector.kill("SIGTERM")
  await says("Stopping...")
  accepted.resolve(Response.json({ event_id: "$posted" }))
  expect(await connector.exited).toBe(0)
  expect(world.acknowledged).toEqual(["obx_1"])
}, 60_000)
