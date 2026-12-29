import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test"
import fs from "fs"
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { LogService, MemoryStorageProvider, SimpleFsStorageProvider } from "matrix-bot-sdk"
import { LeftForNextStart } from "../../connectors/matrix-patience"
import { CatchingUpClient, readGap, SettledPlace } from "../../connectors/matrix-place"

const ROOM = "!main:example.org"
const event = (id: string) => ({ type: "m.room.message", event_id: id, sender: "@owner:example.org", origin_server_ts: 1 })

LogService.setLogger({ info() {}, warn() {}, error() {}, debug() {}, trace() {} })

/** The client, with a homeserver that gives these answers in turn and keeps what it was asked for. */
function setup(...answers: unknown[]) {
  const client = new CatchingUpClient("http://127.0.0.1:9", "synthetic", new MemoryStorageProvider())
  const asked: string[] = []
  client.doRequest = async (_method: unknown, _path: unknown, query?: { since?: string; from?: string }) => {
    asked.push(query?.since ?? query?.from ?? "")
    const answer = answers.length > 1 ? answers.shift() : answers[0]
    if (answer instanceof Error) throw answer
    return answer
  }
  return { client, asked }
}

describe("the place", () => {
  const boxes: string[] = []
  afterEach(() => { for (const box of boxes.splice(0)) rmSync(box, { recursive: true, force: true }) })
  function place(content?: string) {
    const box = mkdtempSync(join(tmpdir(), "matrix-place-"))
    boxes.push(box)
    const file = join(box, "bot-state.json")
    if (content !== undefined) writeFileSync(file, content)
    return { box, file, open: (settled = async () => true) => new SettledPlace(file, settled) }
  }
  /** Stores a place. It is in the file once every promise that is due has run. */
  async function store(storage: SettledPlace, token: string): Promise<void> {
    storage.setSyncToken(token)
    await new Promise((resolve) => setImmediate(resolve))
  }

  test("is found again by the next start, and by a connector that uses the library's own storage", async () => {
    const { box, file, open } = place()
    const first = open()
    expect(first.getSyncToken()).toBeNull()
    await store(first, "s1")
    expect(open().getSyncToken()).toBe("s1")
    expect([statSync(file).mode & 0o777, readdirSync(box)]).toEqual([0o600, ["bot-state.json"]])
    const older = new SimpleFsStorageProvider(file)
    expect(older.getSyncToken()).toBe("s1")
    older.setSyncToken("s2")
    expect(open().getSyncToken()).toBe("s2")
  })

  test("is written whole or not at all, and only when it changed", async () => {
    const { box, file, open } = place()
    const storage = open()
    await store(storage, "s1")
    const { ino } = statSync(file)
    await store(storage, "s1")
    expect(statSync(file).ino).toBe(ino)
    chmodSync(box, 0o500)
    await store(storage, "s2")
    chmodSync(box, 0o700)
    expect(open().getSyncToken()).toBe("s1")
    await store(storage, "s2")
    expect(open().getSyncToken()).toBe("s2")
  })

  test("is none when the file cannot be read, which is then kept for a look", async () => {
    const { box, open } = place('{"syncToken": "s1')
    const storage = open()
    expect(storage.getSyncToken()).toBeNull()
    const aside = readdirSync(box).find((name) => name !== "bot-state.json")
    expect(aside).toStartWith("bot-state.json.unreadable-")
    expect(readFileSync(join(box, aside ?? ""), "utf8")).toBe('{"syncToken": "s1')
    await store(storage, "s2")
    expect(open().getSyncToken()).toBe("s2")
  })

  test("has the time of the first start until there is one, however often the connector starts before that", async () => {
    const { file, open } = place()
    try {
      setSystemTime(1_000)
      expect(open().firstStartMs).toBe(1_000)
      expect(new SimpleFsStorageProvider(file).getSyncToken()).toBeNull()
      setSystemTime(9_000)
      const again = open()
      expect(again.firstStartMs).toBe(1_000)
      await store(again, "s1")
      expect(open().firstStartMs).toBeUndefined()
      writeFileSync(file, '{"syncToken": null, "filter": null}')
      expect(open().firstStartMs).toBe(9_000)
    } finally {
      setSystemTime()
    }
  })

  test("is flushed to disk before it takes the old one's place, and its folder after, for the first start's time too", async () => {
    const { box, file, open } = place()
    const order: string[] = []
    const realFsync = fs.fsyncSync
    const realRename = fs.renameSync
    const flushes = spyOn(fs, "fsyncSync").mockImplementation((fd: number) => {
      order.push(fs.fstatSync(fd).isDirectory() ? "flush folder" : "flush file")
      return realFsync(fd)
    })
    const renames = spyOn(fs, "renameSync").mockImplementation((from: fs.PathLike, to: fs.PathLike) => {
      order.push("rename")
      return realRename(from, to)
    })
    try {
      const storage = open()
      await store(storage, "s1")
    } finally {
      flushes.mockRestore()
      renames.mockRestore()
    }
    expect(order).toEqual(["flush file", "rename", "flush folder", "flush file", "rename", "flush folder"])
    expect([open().getSyncToken(), readdirSync(box)]).toEqual(["s1", ["bot-state.json"]])
    expect(statSync(file).size).toBeGreaterThan(0)
  })

  test("when the flush fails the old place stays, and nothing is left behind", async () => {
    const { box, file, open } = place('{"syncToken": "s0"}')
    const renames = spyOn(fs, "renameSync")
    const flushes = spyOn(fs, "fsyncSync").mockImplementation(() => { throw new Error("disk gone") })
    try {
      await store(open(), "s1")
      expect(renames).not.toHaveBeenCalled()
    } finally {
      flushes.mockRestore()
      renames.mockRestore()
    }
    expect([readdirSync(box), readFileSync(file, "utf8")]).toEqual([["bot-state.json"], '{"syncToken": "s0"}'])
  })

  test("stays where it is while something before it is not done", async () => {
    const { open } = place('{"syncToken": "s1"}')
    await store(open(async () => false), "s2")
    expect(open().getSyncToken()).toBe("s1")
  })
})

describe("a gap", () => {
  const straight = <T>(request: () => Promise<T>) => request()
  const gap = { from: "p3", to: "s1", next: event("$4") }

  test("is read back to the last sync, oldest event first", async () => {
    const { client, asked } = setup({ chunk: [event("$3"), event("$2")], end: "p2" }, { chunk: [event("$1")] })
    expect(await readGap(client, ROOM, gap, straight)).toEqual({ events: [event("$1"), event("$2"), event("$3")], whole: true })
    expect(asked).toEqual(["p3", "p2"])
  })

  test("keeps what could be read of it, and says that this is not all", async () => {
    const refused = setup({ chunk: [event("$3")], end: "p2" }, new Error("no"))
    expect(await readGap(refused.client, ROOM, gap, straight)).toEqual({ events: [event("$3")], whole: false })
    const nowhere = setup({ chunk: [event("$3")] })
    expect(await readGap(nowhere.client, ROOM, { ...gap, from: undefined }, straight)).toEqual({ events: [], whole: false })
    const garbled = setup("<html>please wait</html>")
    expect(await readGap(garbled.client, ROOM, gap, straight)).toEqual({ events: [], whole: false })
    let page = 0
    const endless = setup(null)
    endless.client.doRequest = async () => ({ chunk: [event(`$${page}`)], end: `p${++page}` })
    const read = await readGap(endless.client, ROOM, gap, straight)
    expect([read.events.length, page, read.whole]).toEqual([5_000, 5_000, false])
    const generous = setup({ chunk: Array.from({ length: 5_003 }, (_, i) => event(`$${5_003 - i}`)) })
    const newest = await readGap(generous.client, ROOM, gap, straight)
    expect([newest.events.length, newest.events[0], newest.whole]).toEqual([5_000, event("$4"), false])
    const stuck = setup({ chunk: [event("$3")], end: "p2" }, { chunk: [event("$2")], end: "p2" })
    expect(await readGap(stuck.client, ROOM, gap, straight)).toEqual({ events: [event("$2"), event("$3")], whole: false })
    expect(stuck.asked).toEqual(["p3", "p2"])
  })

  test("is left for the next start when the connector stops", async () => {
    const { client } = setup({ chunk: [event("$3")] })
    const stopped = readGap(client, ROOM, gap, async () => { throw new LeftForNextStart() })
    expect(await stopped.catch((error: unknown) => error)).toBeInstanceOf(LeftForNextStart)
  })

  test("a backfill page's odd timestamp counts from the answer, not when its caller resumes", async () => {
    const arrival = Date.UTC(2026, 0, 1)
    const { client } = setup({ chunk: [{ ...event("$3"), origin_server_ts: -1 }] })
    setSystemTime(arrival)
    try {
      const result = await readGap(client, ROOM, gap, async (request) => {
        const answer = await request()
        setSystemTime(arrival + 60_000)
        return answer
      })
      expect(result.events).toEqual([{ ...event("$3"), origin_server_ts: arrival }])
    } finally {
      setSystemTime()
    }
  })
})

test("a sync's answer that names no new place is none, and the same one is asked for again", async () => {
  const { client, asked } = setup({}, null, { next_batch: "" }, { next_batch: "s2" })
  const doSync = async () => await Reflect.get(client, "doSync").call(client, "s1").catch((error: unknown) => error)
  for (let i = 0; i < 3; i++) expect(await doSync()).toBeInstanceOf(Error)
  expect(await doSync()).toEqual({ next_batch: "s2" })
  expect(asked).toEqual(["s1", "s1", "s1", "s1"])
})

test("a sync is asked for only when there is room for what it brings", async () => {
  const { client, asked } = setup({ next_batch: "s2" })
  const room = Promise.withResolvers<void>()
  client.roomForMore = () => room.promise
  const answer = Reflect.get(client, "doSync").call(client, "s1")
  await new Promise((resolve) => setImmediate(resolve))
  expect(asked).toEqual([])
  room.resolve()
  expect(await answer).toEqual({ next_batch: "s2" })
})

describe("a sync the library cannot process", () => {
  /** One round of the library's loop: it goes on behind a sync however that ended. */
  async function round(client: CatchingUpClient, token: string): Promise<{ next: string; stored: boolean }> {
    const call = (name: string, ...args: unknown[]) => Reflect.get(client, name).call(client, ...args)
    const raw = await call("doSync", token)
    return await call("processSync", raw).then(() => ({ next: raw.next_batch, stored: true }), () => ({ next: raw.next_batch, stored: false }))
  }
  const batch = { next_batch: "s2", account_data: { events: [{ type: "odd" }] }, rooms: { join: { [ROOM]: { timeline: { events: [event("$1")], limited: true, prev_batch: "p1" } } } } }

  test("is asked for again, and what came after it waits", async () => {
    const { client, asked } = setup(batch)
    let broken = true
    client.on("account_data", () => { if (broken) throw new Error("odd") })
    const given: string[] = []
    client.on("room.message", (_room: string, { event_id }: { event_id: string }) => { given.push(event_id) })
    const gaps: Array<Promise<boolean>> = []
    client.gapFound = () => { gaps.push(client.handedOut) }
    expect(await round(client, "s1")).toEqual({ next: "s2", stored: false })
    broken = false
    expect(await round(client, "s2")).toEqual({ next: "s2", stored: true })
    await round(client, "s2")
    expect(asked).toEqual(["s1", "s1", "s2"])
    expect(given).toEqual(["$1", "$1"])
    expect(await Promise.all(gaps)).toEqual([false, true, true])
  })

  test("gives out its messages without the library when it fails again and again, so that it holds up nothing for good", async () => {
    const { client, asked } = setup(batch)
    client.on("account_data", () => { throw new Error("odd") })
    const given: unknown[] = []
    client.unprocessed = (room, events) => { given.push([room, events]) }
    let token = "s1"
    const stored: boolean[] = []
    for (let i = 0; i < 6; i++) {
      const done = await round(client, token)
      token = done.next
      stored.push(done.stored)
    }
    expect(asked).toEqual(["s1", "s1", "s1", "s1", "s1", "s2"])
    expect(stored).toEqual([false, false, false, false, true, false])
    expect(given).toEqual([[ROOM, [event("$1")]]])
  })

  test("the fallback batch retains the first arrival through SDK retries", async () => {
    const arrival = Date.UTC(2026, 0, 1)
    const odd = { ...event("$1"), origin_server_ts: NaN }
    const answers = Array.from({ length: 5 }, () => ({ ...batch, rooms: { join: { [ROOM]: { timeline: { events: [{ ...odd }] } } } } }))
    const { client } = setup(...answers)
    client.on("account_data", () => { throw new Error("odd") })
    const given: unknown[] = []
    client.unprocessed = (_room, events) => { given.push(...events) }
    try {
      for (let i = 0; i < 5; i++) {
        setSystemTime(arrival + i * 60_000)
        await round(client, i === 0 ? "s1" : "s2")
      }
      expect(given).toEqual([{ ...odd, origin_server_ts: arrival }])
    } finally {
      setSystemTime()
    }
  })
})
