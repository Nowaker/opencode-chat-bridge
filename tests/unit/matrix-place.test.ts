import { describe, expect, test } from "bun:test"
import { LogService, MemoryStorageProvider } from "matrix-bot-sdk"
import { LeftForNextStart } from "../../connectors/matrix-patience"
import { CatchingUpClient, readGap } from "../../connectors/matrix-place"

const ROOM = "!main:example.org"
const event = (id: string) => ({ type: "m.room.message", event_id: id, sender: "@owner:example.org" })

/** The client, with a homeserver that gives these answers in turn and keeps what it was asked for. */
function setup(...answers: unknown[]) {
  LogService.setLogger({ info() {}, warn() {}, error() {}, debug() {}, trace() {} })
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
    expect([read.events.length, read.whole]).toEqual([50, false])
  })

  test("is left for the next start when the connector stops", async () => {
    const { client } = setup({ chunk: [event("$3")] })
    const stopped = readGap(client, ROOM, gap, async () => { throw new LeftForNextStart() })
    expect(await stopped.catch((error: unknown) => error)).toBeInstanceOf(LeftForNextStart)
  })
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
})
