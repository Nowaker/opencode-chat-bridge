import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { MatrixConnector } from "../../connectors/matrix"
import { REQUEST_STAMP, RoomSync, type MatrixRoomsPort } from "../../connectors/matrix-rooms"
import type { SyncObserver } from "../../connectors/matrix-typing"
import { RelayClient, RelayError } from "../../src/relay/client"
import type { InboundRequest, InboundResponse, OutboxResponse, RoomsResponse, VoiceRequest } from "../../src/relay/types"

const BOT = "@bot:example.org"
const OWNER = "@owner:example.org"
const MAIN = "!main:example.org"
const LINE = "!desk:example.org"
const QUESTIONS = "!questions:example.org"
const SHARED = "!family:example.org"
const GUEST = "@guest:example.org"
const STRANGER = "@stranger:example.org"

const REGISTRY: RoomsResponse = {
  owners: [OWNER], space: null, spaceChildren: [], wanted: [], named: false,
  rooms: [
    { roomId: LINE, kind: "line", key: "desk", label: "Front desk", ownerJoined: true },
    { roomId: QUESTIONS, kind: "questions", key: "", label: "Questions", ownerJoined: true },
    { roomId: SHARED, kind: "shared", key: "family", label: "Family", ownerJoined: true, guests: [GUEST] },
  ],
}

/** The connector's own methods, with a homeserver and a relay that only record. */
function setup() {
  const said: Array<Record<string, unknown>> = []
  const taken: InboundRequest[] = []
  const relay = {
    down: false,
    refusal: undefined as RelayError | undefined,
    /** What the relay is doing before it takes a message or a typing report. */
    busy: Promise.resolve(),
    polled: (_says: unknown) => {},
    endPoll: () => {},
    async rooms(): Promise<RoomsResponse> {
      if (relay.down) throw new RelayError("relay /v1/rooms: refused")
      return structuredClone(REGISTRY)
    },
    async inbound(request: InboundRequest): Promise<InboundResponse> {
      await relay.busy
      if (relay.refusal) throw relay.refusal
      taken.push(request)
      return { state: "accepted", relayId: `rly_${taken.length}` }
    },
    voice: async (request: VoiceRequest) => await relay.inbound({ ...request, text: "(voice)" }),
    typing: () => relay.busy,
    /** Lasts until the test ends it. */
    outbox: (_route: string, _waitMs: number, says: unknown) => new Promise<OutboxResponse>((resolve) => {
      relay.endPoll = () => resolve({ items: [], typingRooms: [] })
      relay.polled(says)
    }),
  }
  const crypto = { decrypted: null as Record<string, unknown> | null, async decryptRoomEvent(_event: { eventId: string }) {
    if (!crypto.decrypted) throw new Error("no key")
    return { raw: crypto.decrypted }
  }, isRoomEncrypted: async () => false }
  const matrix = {
    crypto,
    syncObserver: null as SyncObserver | null,
    getUserId: async () => BOT,
    getJoinedRoomMembers: async () => [BOT, OWNER],
    downloadContent: async (_mxc: string) => ({ data: Buffer.from("audio"), contentType: "audio/ogg" }),
    doRequest: async (_method: string, path: string, _query: unknown, content: Record<string, unknown>) => {
      said.push({ roomId: decodeURIComponent(path.split("/")[5] ?? ""), ...content })
      return { event_id: `$said${said.length}` }
    },
  }
  const nothing = async () => {}
  const port: MatrixRoomsPort = {
    joinedRooms: async () => [], createRoom: async () => "", stateEvent: async () => ({ membership: "join" }), creator: async () => BOT, sendState: nothing,
    accountData: async () => ({}), setAccountData: nothing, leave: nothing, notice: nothing, hierarchy: async () => [], join: nothing, invite: nothing,
  }
  const roomSync = new RoomSync({
    matrix: port, botUserId: BOT, log: () => {}, now: () => 0,
    relay: { rooms: relay.rooms, created: nothing, member: nothing, gone: nothing, claim: async () => ({ state: "refused", reason: "" }) },
  })
  const connector = new MatrixConnector()
  Object.assign(connector, { matrix, relay, roomSync, allowedUsers: new Set([OWNER]), allowedChannels: new Set([MAIN]), decryptAgainMs: 0, retryDelaysMs: [0, 0], threadIsolation: true })
  const call = (method: string, ...args: unknown[]): Promise<void> => Reflect.get(connector, method).call(connector, ...args)
  /** An event as a sync brings it: whether it is done. */
  const arrive = (roomId: string, event: { type: string; origin_server_ts?: number }): Promise<unknown> =>
    call("track", roomId, event, () => call(event.type === "m.reaction" ? "handleReaction" : "handleRoomMessage", roomId, event))
  return { said, taken, relay, crypto, matrix, roomSync, connector, call, arrive }
}

let events = 0
function text(body: string, content: Record<string, unknown> = {}, sender = OWNER) {
  return { type: "m.room.message", event_id: `$in${++events}`, sender, origin_server_ts: Date.now(), content: { msgtype: "m.text", body, ...content } }
}

describe("what the owner writes in a line", () => {
  test("goes to the relay as written, whatever it looks like, once and from nobody else", async () => {
    const { taken, roomSync, call } = setup()
    await roomSync.sync()
    const bodies = ["Q5 2", "!oc status", "/compact", "  - one\n    - two\n", `${BOT} hello`, "NO_REPLY"]
    for (const body of bodies) await call("handleRoomMessage", LINE, text(body))
    const last = text("twice")
    await call("handleRoomMessage", LINE, last)
    await call("handleRoomMessage", LINE, last)
    await call("handleRoomMessage", LINE, text("let me in", {}, STRANGER))
    await call("handleRoomMessage", LINE, text("the bot's own post", {}, BOT))
    expect(taken.map((request) => request.text)).toEqual([...bodies, "twice"])
    expect(taken[0]).toMatchObject({ route: "matrix", roomId: LINE, sender: OWNER, implicit: false, threadRootId: "" })
  })

  test("an edit is its new text, and a Reply has no quote but the owner's own", async () => {
    const { taken, roomSync, call } = setup()
    await roomSync.sync()
    await call("handleRoomMessage", LINE, text("* after lunch", { "m.new_content": { msgtype: "m.text", body: "after lunch" }, "m.relates_to": { rel_type: "m.replace", event_id: "$first" } }))
    const reply = { "m.relates_to": { "m.in_reply_to": { event_id: "$post" } } }
    await call("handleRoomMessage", LINE, text(`> <${BOT}> Restart it?\n> Now or later?\n\nlater`, reply))
    await call("handleRoomMessage", LINE, text("> Now or later?\n\nlater", reply))
    expect(taken).toMatchObject([
      { text: "after lunch", originalEventId: "$first" },
      { text: "later", replyToEventId: "$post" },
      { text: "> Now or later?\n\nlater", replyToEventId: "$post" },
    ])
  })

  test("a picture goes nowhere, and says so in the room as a message that rings", async () => {
    const { said, taken, roomSync, call } = setup()
    await roomSync.sync()
    const picture = text("look at this", { msgtype: "m.image", url: "mxc://example.org/a" })
    await call("handleRoomMessage", LINE, picture)
    expect(taken).toEqual([])
    expect(said).toEqual([{
      roomId: LINE, msgtype: "m.text", "m.relates_to": { "m.in_reply_to": { event_id: picture.event_id } },
      body: "⚠ Pictures don't reach the session, only text and voice messages do. Nothing of this message was passed on.",
    }])
  })

  test("a message the relay refuses says so in its thread, or as a Reply to what an edit edits", async () => {
    const { said, relay, roomSync, arrive } = setup()
    await roomSync.sync()
    relay.refusal = new RelayError("relay /v1/inbound: HTTP 400", 400)
    const threaded = text("in a thread", { "m.relates_to": { rel_type: "m.thread", event_id: "$root" } })
    await arrive(LINE, threaded)
    await arrive(LINE, text("* x", { "m.new_content": { body: "x" }, "m.relates_to": { rel_type: "m.replace", event_id: "$first" } }))
    expect(said).toMatchObject([
      { msgtype: "m.text", "m.relates_to": { rel_type: "m.thread", event_id: "$root", "m.in_reply_to": { event_id: threaded.event_id } } },
      { msgtype: "m.text", "m.relates_to": { "m.in_reply_to": { event_id: "$first" } } },
    ])
    expect(said[0]?.body).toContain("nothing of it was passed on: relay /v1/inbound: HTTP 400")
  })
})

describe("what the relay does not take", () => {
  const away = new RelayError("relay /v1/inbound: refused")
  const thumb = { type: "m.reaction", event_id: "$thumb", sender: OWNER, origin_server_ts: Date.now(), content: { "m.relates_to": { rel_type: "m.annotation", event_id: "$post", key: "👍" } } }

  test("goes to it as soon as it is there again, and the room hears once that it waits", async () => {
    const { said, taken, relay, arrive } = setup()
    relay.refusal = away
    const take = relay.inbound
    let tries = 0
    relay.inbound = async (request) => {
      if (++tries === 6) relay.refusal = undefined
      return await take(request)
    }
    const message = text("!oc hello")
    await Promise.all([arrive(MAIN, message), arrive(MAIN, text("!oc and this"))])
    expect(taken.map((request) => request.text)).toEqual(["hello", "and this"])
    expect(said).toMatchObject([{ roomId: MAIN, msgtype: "m.notice", "m.relates_to": { rel_type: "m.thread", event_id: message.event_id } }])
    expect(said[0]?.body).toContain("there is no need to write it again")
  })

  test("is passed over after a few errors, and the room hears that nobody knows what became of it", async () => {
    const { said, taken, relay, arrive } = setup()
    relay.refusal = new RelayError("relay /v1/inbound: HTTP 500 internal error", 500)
    const passedOver = arrive(MAIN, text("!oc hello"))
    const next = arrive(MAIN, text("!oc and this"))
    expect(await passedOver).toBe(true)
    relay.refusal = undefined
    await next
    expect(taken.map((request) => request.text)).toEqual(["and this"])
    expect(said).toHaveLength(1)
    expect(said[0]?.body).toContain("I can't tell whether this was passed on")
  })

  test("is named with the relay's own reason, once, and what it only ignores is not", async () => {
    const { said, relay, arrive } = setup()
    let tries = 0
    const answers: InboundResponse[] = [{ state: "rejected", reason: "route disabled" }, { state: "ignored", reason: "reply in a thread the relay does not serve" }, { state: "duplicate", relayId: "rly_1" }]
    const refused = text("!oc hello")
    relay.inbound = async () => answers[tries++] ?? { state: "accepted", relayId: "rly_2" }
    for (const event of [refused, text("!oc and this"), text("!oc again")]) await arrive(MAIN, event)
    expect(tries).toBe(3)
    expect(said).toEqual([{
      roomId: MAIN, msgtype: "m.notice", "m.relates_to": expect.objectContaining({ rel_type: "m.thread", event_id: refused.event_id }),
      body: "⚠ This was refused, so nothing of it was passed on: route disabled",
    }])
  })

  test("is answered under the post when it is a reaction, since no thread can begin at one", async () => {
    const { said, relay, arrive } = setup()
    relay.refusal = new RelayError("relay /v1/inbound: HTTP 413", 413)
    await arrive(MAIN, thumb)
    expect(said).toMatchObject([{ msgtype: "m.notice", "m.relates_to": { "m.in_reply_to": { event_id: "$post" } } }])
  })

  test("is left for the next start when the connector stops, with what came after it, and nobody is told anything", async () => {
    const { said, taken, relay, connector, arrive } = setup()
    for (const refusal of [away, new RelayError("relay /v1/inbound: HTTP 400", 400)]) {
      relay.refusal = refusal
      Reflect.get(connector, "ending").abort()
      expect(await Promise.all([arrive(MAIN, text("!oc hello")), arrive(MAIN, text("!oc and this"))])).toEqual([false, false])
    }
    expect({ said, taken }).toEqual({ said: [], taken: [] })
  })
})

describe("what is older than a day", () => {
  afterEach(() => { setSystemTime() })
  const now = Date.UTC(2026, 11, 28, 12)
  const old = <T extends object>(hours: number, event: T) => ({ ...event, origin_server_ts: now - hours * 3_600_000 })
  const thumb = { type: "m.reaction", event_id: "$thumb", sender: OWNER, content: { "m.relates_to": { rel_type: "m.annotation", event_id: "$post", key: "👍" } } }

  test("is not passed on, and the room hears once how much that was, behind everything that came with it", async () => {
    setSystemTime(now)
    const { said, taken, call, arrive } = setup()
    const voice = text("", { msgtype: "m.audio", url: "mxc://example.org/a", info: { mimetype: "audio/ogg" } })
    for (const event of [old(50, text("!oc one")), old(30, thumb), old(25, voice), text("!oc two")]) void arrive(MAIN, event)
    await call("handledSoFar")
    expect(taken.map((request) => request.text)).toEqual(["two"])
    expect(said).toEqual([{
      roomId: MAIN, msgtype: "m.notice",
      body: "⚠ 2 messages and 1 reaction, written Dec 26, 10:00 AM to Dec 27, 11:00 AM, reached me too late or waited too long, and were not passed on. Please write again only what is still open.",
    }])
    void arrive(MAIN, old(26, text("!oc three")))
    await call("handledSoFar")
    expect(said[1]?.body).toStartWith("⚠ 1 message, written Dec 27, 10:00 AM, reached me too late or waited too long, and was not passed on.")
  })

  test("holds up nothing for long when the homeserver does not take the line, and waits for nothing that came later", async () => {
    setSystemTime(now)
    const { said, relay, matrix, call, arrive } = setup()
    const post = matrix.doRequest
    let tries = 0
    matrix.doRequest = async () => {
      tries++
      throw Object.assign(new Error("away"), { statusCode: 503 })
    }
    void arrive(MAIN, old(50, text("!oc one")))
    expect<unknown>(await call("handledSoFar")).toBe(true)
    expect({ tries, said }).toEqual({ tries: 3, said: [] })

    matrix.doRequest = post
    const heard = arrive(MAIN, old(50, text("!oc two")))
    await heard
    relay.busy = new Promise(() => {})
    void arrive(MAIN, text("!oc three"))
    while (said.length === 0) await new Promise((resolve) => setImmediate(resolve))
    expect(said[0]?.body).toStartWith("⚠ 1 message, written Dec 26, 10:00 AM")
  })

  test("comes again on the next start, when the connector stops before the room heard of it", async () => {
    setSystemTime(now)
    const { said, connector, matrix, call, arrive } = setup()
    matrix.doRequest = async () => {
      Reflect.get(connector, "ending").abort()
      throw Object.assign(new Error("away"), { statusCode: 502 })
    }
    expect(await arrive(MAIN, old(50, text("!oc one")))).toBe(true)
    expect(await Reflect.get(connector, "handledSoFar").call(connector)).toBe(false)
    expect(said).toEqual([])
    void call
  })

  test("is no command that a first start finds in the rooms", async () => {
    setSystemTime(now)
    const { said, taken, connector, call, arrive } = setup()
    Object.assign(connector, { firstStartMs: now })
    for (const event of [old(200, text("!oc one")), old(3, text("!oc two")), text("!oc three")]) void arrive(MAIN, event)
    await call("handledSoFar")
    expect(taken.map((request) => request.text)).toEqual(["three"])
    expect(said.map(({ body }) => body)).toEqual([expect.stringContaining("⚠ 1 message, written Dec 28, 9:00 AM, reached me too late")])

    const later = text("!oc four")
    setSystemTime(now + 30 * 3_600_000)
    void arrive(MAIN, later)
    await call("handledSoFar")
    expect(said[1]?.body).toContain("⚠ 1 message, written Dec 28, 12:00 PM, reached me too late")
  })
})

describe("what gets older than a day while it waits", () => {
  afterEach(() => { setSystemTime() })
  const now = Date.UTC(2026, 11, 28, 12)
  const late = now + 24 * 3_600_000 + 1
  const note = () => text("", { msgtype: "m.audio", url: "mxc://example.org/a", info: { mimetype: "audio/ogg" } })
  const leftOut = { roomId: MAIN, body: expect.stringContaining("⚠ 1 message, written Dec 28, 12:00 PM, reached me too late or waited too long, and was not passed on.") }

  test("is not handed over any more, whatever it waited for, and the room hears of it", async () => {
    const waits: Array<[string, (world: ReturnType<typeof setup>) => void, () => ReturnType<typeof text>]> = [
      ["for a relay that is away", ({ relay }) => {
        const take = relay.inbound
        let tries = 0
        relay.inbound = async (request) => {
          if (++tries > 1) return await take(request)
          setSystemTime(late)
          throw new RelayError("relay /v1/inbound: refused")
        }
      }, () => text("!oc hello")],
      ["for the typing before it", ({ connector }) => {
        Object.assign(connector, { typingForwarder: { fence: () => ({ passed: async () => { setSystemTime(late) } }) } })
      }, () => text("!oc hello")],
      ["for the homeserver", ({ matrix }) => {
        matrix.getJoinedRoomMembers = async () => {
          setSystemTime(late)
          throw Object.assign(new Error("away"), { statusCode: 502 })
        }
      }, () => text("!oc hello")],
      ["for its audio", ({ matrix }) => {
        matrix.downloadContent = async () => {
          setSystemTime(late)
          return { data: Buffer.from("audio"), contentType: "audio/ogg" }
        }
      }, note],
      ["for audio that cannot be had", ({ matrix }) => {
        matrix.downloadContent = async () => {
          setSystemTime(late)
          throw Object.assign(new Error("away"), { statusCode: 502 })
        }
      }, note],
    ]
    for (const [what, wait, message] of waits) {
      setSystemTime(now)
      const world = setup()
      wait(world)
      await world.arrive(MAIN, message())
      await world.call("handledSoFar")
      expect({ what, taken: world.taken, said: world.said }).toMatchObject({ what, taken: [], said: [leftOut] })
    }
  })

  test("is not called lost when the relay may have it", async () => {
    for (const reason of [new RelayError("relay /v1/inbound: timed out", undefined, true), new RelayError("relay /v1/inbound: HTTP 500", 500)]) {
      setSystemTime(now)
      const { said, taken, relay, call, arrive } = setup()
      relay.inbound = async () => {
        setSystemTime(late)
        throw reason
      }
      const message = text("!oc hello")
      await arrive(MAIN, message)
      await call("handledSoFar")
      expect(taken).toEqual([])
      expect(said).toMatchObject([{ body: expect.stringContaining("I can't tell whether this was passed on"), "m.relates_to": { event_id: message.event_id } }])
    }
  })
})

describe("what its author takes back while it waits", () => {
  const redaction = (redacts: unknown, sender = OWNER) => ({ type: "m.room.redaction", event_id: "$gone", sender, redacts, content: {} })
  /** A relay that is away for these messages' first tries, in which `meanwhile` happens. */
  function waiting(meanwhile: (world: ReturnType<typeof setup>) => void, reason = new RelayError("relay /v1/inbound: refused")) {
    const world = setup()
    const take = world.relay.inbound
    let tries = 0
    world.relay.inbound = async (request) => {
      if (++tries > 1) return await take(request)
      meanwhile(world)
      throw reason
    }
    return world
  }

  test("is not handed over any more, nor is an edit of it, and what comes after it goes on", async () => {
    const message = text("!oc do it")
    const edit = text("* !oc do it now", { "m.new_content": { msgtype: "m.text", body: "!oc do it now" }, "m.relates_to": { rel_type: "m.replace", event_id: message.event_id } })
    for (const event of [redaction(message.event_id), { ...redaction(undefined), content: { redacts: message.event_id } }]) {
      const { said, taken, arrive } = waiting(({ call }) => call("noteRedaction", MAIN, event))
      await Promise.all([arrive(MAIN, message), arrive(MAIN, edit), arrive(MAIN, text("!oc and this"))])
      expect(taken.map((request) => request.text)).toEqual(["and this"])
      expect(said).toEqual([])
    }
  })

  test("is handed over when somebody else removed it, or something else was removed", async () => {
    const message = text("!oc do it")
    const { taken, arrive } = waiting(({ call }) => {
      void call("noteRedaction", MAIN, redaction(message.event_id, "@admin:example.org"))
      void call("noteRedaction", MAIN, redaction("$other"))
      void call("noteRedaction", MAIN, redaction(undefined))
    })
    await arrive(MAIN, message)
    expect(taken.map((request) => request.text)).toEqual(["do it"])
  })

  test("may have reached the relay before, which the room hears", async () => {
    const message = text("!oc do it")
    const { said, taken, arrive } = waiting(({ call }) => call("noteRedaction", MAIN, redaction(message.event_id)), new RelayError("relay /v1/inbound: timed out", undefined, true))
    await arrive(MAIN, message)
    expect(taken).toEqual([])
    expect(said.map(({ body }) => body)).toEqual(["⚠ You deleted a message that may have been passed on just before."])
  })

  test("is not counted among what came too late", async () => {
    const old = { ...text("!oc do it"), origin_server_ts: Date.now() - 50 * 3_600_000 }
    const { said, relay, call, arrive } = setup()
    let free = () => {}
    relay.busy = new Promise((resolve) => { free = resolve })
    void arrive(MAIN, text("!oc before it"))
    void arrive(MAIN, old)
    void call("noteRedaction", MAIN, redaction(old.event_id))
    free()
    await call("handledSoFar")
    expect(said).toEqual([])
  })

  test("is remembered only while something waits, and not when the bot takes back a mark of its own", async () => {
    const { connector, call, arrive } = setup()
    const known = () => Reflect.get(connector, "takenBack").size
    void call("noteRedaction", MAIN, redaction("$before"))
    expect(known()).toBe(0)
    const done = arrive(MAIN, text("!oc do it"))
    void call("noteRedaction", MAIN, redaction("$mark", BOT))
    expect(known()).toBe(0)
    void call("noteRedaction", MAIN, redaction("$other"))
    expect(known()).toBe(1)
    await done
    expect(known()).toBe(0)
  })
})

describe("after a start", () => {
  test("messages from the relay's rooms wait until those are known, and keep their order", async () => {
    const { taken, relay, roomSync, call } = setup()
    relay.down = true
    const waiting = [
      call("handleRoomMessage", LINE, text("one")),
      call("handleRoomMessage", QUESTIONS, text("Q5 2")),
      call("handleRoomMessage", LINE, text("two")),
      call("handleRoomMessage", "!stranger:example.org", text("three")),
      call("handleReaction", LINE, { type: "m.reaction", event_id: "$thumb", sender: OWNER, origin_server_ts: Date.now(), content: { "m.relates_to": { rel_type: "m.annotation", event_id: "$post", key: "👍" } } }),
    ]
    await roomSync.sync()
    expect(taken).toEqual([])
    relay.down = false
    await roomSync.sync()
    await Promise.all(waiting)
    expect(taken.filter((request) => request.roomId === LINE).map((request) => request.text)).toEqual(["one", "two", "👍"])
    expect(taken.map((request) => request.roomId)).toContain(QUESTIONS)
    expect(taken).toHaveLength(4)
  })

  test("a message waits for the relay's rooms no longer than it may be passed on, and then lets the place go on", async () => {
    const { said, taken, connector, call, arrive } = setup()
    const dayAgo = Date.now() - 24 * 3_600_000
    Object.assign(connector, { startedMs: dayAgo })
    void arrive("!unknown:example.org", { ...text("hello"), origin_server_ts: dayAgo + 20 })
    void arrive("!unknown:example.org", { ...text("and this"), origin_server_ts: dayAgo + 30 })
    expect<unknown>(await call("handledSoFar")).toBe(true)
    expect({ said, taken }).toEqual({ said: [], taken: [] })
  })

  test("a message that is too old when it comes waits for them as well, so that its room hears of it", async () => {
    const { said, taken, roomSync, call, arrive } = setup()
    void arrive(QUESTIONS, { ...text("hello"), origin_server_ts: Date.now() - 50 * 3_600_000 })
    // Goes off after any timer that was set before it for a moment that had passed.
    await new Promise((resolve) => setTimeout(resolve, 1))
    await roomSync.sync()
    await call("handledSoFar")
    expect(taken).toEqual([])
    expect(said).toMatchObject([{ roomId: QUESTIONS, body: expect.stringMatching(/^⚠ 1 message, written .* was not passed on\./) }])
  })

  test("a gap waits for them from when it was found, not from when its turn comes", async () => {
    const day = 24 * 3_600_000
    const now = Date.UTC(2026, 11, 28, 12)
    setSystemTime(now)
    try {
      const { connector, call, arrive } = setup()
      Object.assign(connector, { startedMs: now - day, syncs: { handedOut: Promise.resolve(true) } })
      void arrive("!unknown:example.org", { ...text("before it"), origin_server_ts: now - day })
      void call("gapFound", "!unknown:example.org", { from: "t2", to: "t1", next: undefined })
      setSystemTime(now + day + 1)
      expect<unknown>(await call("handledSoFar")).toBe(true)
    } finally {
      setSystemTime()
    }
  })
})

test("no more is asked for while too much waits, and the next sync comes as soon as something is done", async () => {
  const { relay, connector, call, arrive } = setup()
  Object.assign(connector, { maxUnderway: 2 })
  let free = () => {}
  relay.busy = new Promise((resolve) => { free = resolve })
  const first = arrive(MAIN, text("!oc one"))
  await call("roomForMore")
  void arrive(MAIN, text("!oc two"))
  let asked = false
  const next = call("roomForMore").then(() => { asked = true })
  await new Promise((resolve) => setImmediate(resolve))
  expect(asked).toBe(false)
  free()
  await first
  await next

  relay.busy = new Promise(() => {})
  for (const body of ["!oc three", "!oc four"]) void arrive(MAIN, text(body))
  const stopped = call("roomForMore")
  Reflect.get(connector, "ending").abort()
  await stopped
})

function sealed(extra: Record<string, unknown> = {}) {
  return { type: "m.room.encrypted", event_id: `$sealed${++events}`, sender: OWNER, origin_server_ts: Date.now(), content: { ciphertext: "x" }, ...extra }
}

test("events the library did not hand out are opened here, in order, and a stranger's not at all", async () => {
  const { said, taken, crypto, roomSync, call } = setup()
  await roomSync.sync()
  const reply = sealed({ content: { ciphertext: "x", "m.relates_to": { "m.in_reply_to": { event_id: "$post" } } } })
  const [stranger, lost] = [sealed({ sender: STRANGER }), sealed()]
  const tried: string[] = []
  crypto.decryptRoomEvent = async ({ eventId }) => {
    tried.push(eventId)
    if (eventId === lost.event_id) throw new Error("no key")
    return { raw: { ...reply, type: "m.room.message", content: { msgtype: "m.text", body: "one" } } }
  }
  const thumb = { type: "m.reaction", event_id: "$thumb", sender: OWNER, origin_server_ts: Date.now(), content: { "m.relates_to": { rel_type: "m.annotation", event_id: "$post", key: "👍" } } }
  await call("handleMissed", LINE, [stranger, reply, { type: "m.room.name", sender: OWNER, content: {} }, text("two"), lost, thumb])
  expect(taken).toMatchObject([{ text: "one", replyToEventId: "$post" }, { text: "two" }, { text: "👍", reaction: true }])
  expect(tried).toEqual([reply.event_id, lost.event_id, lost.event_id])
  expect(said).toMatchObject([{ "m.relates_to": { "m.in_reply_to": { event_id: lost.event_id } }, body: expect.stringContaining("could not decrypt this message") }])
})

describe("a message in a line that cannot be decrypted", () => {
  test("goes to the relay when its key came late", async () => {
    const { said, taken, crypto, roomSync, call } = setup()
    await roomSync.sync()
    const event = sealed()
    crypto.decrypted = { ...event, type: "m.room.message", content: { msgtype: "m.text", body: "hello" } }
    await call("handleUndecryptable", LINE, event, 0)
    crypto.decrypted = { ...event, event_id: "$thumb", type: "m.reaction", content: { "m.relates_to": { rel_type: "m.annotation", event_id: "$post", key: "👍" } } }
    await call("handleUndecryptable", LINE, sealed(), 0)
    expect(taken).toMatchObject([{ text: "hello", eventId: event.event_id }, { text: "👍", reaction: true, replyToEventId: "$post" }])
    expect(said).toEqual([])
  })

  test("is reported to the owner, unless it is deleted, somebody else's or in another room", async () => {
    const { said, taken, roomSync, call } = setup()
    await roomSync.sync()
    await call("handleUndecryptable", LINE, sealed({ content: {} }), 0)
    await call("handleUndecryptable", LINE, sealed({ sender: STRANGER }), 0)
    await call("handleUndecryptable", QUESTIONS, sealed(), 0)
    expect(said).toEqual([])
    const event = sealed({ origin_server_ts: Date.now() - 2 * 3_600_000 })
    await call("handleUndecryptable", LINE, event, 0)
    await call("handleUndecryptable", LINE, sealed({ origin_server_ts: Date.now() - 25 * 3_600_000 }), 0)
    await call("handledSoFar")
    expect(said).toMatchObject([{ roomId: LINE, msgtype: "m.text", "m.relates_to": { "m.in_reply_to": { event_id: event.event_id } } }, { roomId: LINE, msgtype: "m.text" }])
    expect(said.map(({ body }) => body)).toEqual([expect.stringContaining("could not decrypt this message"), expect.stringContaining("1 message, written")])
    expect(taken).toEqual([])
  })
})

describe("a room with guests", () => {
  const voice = (sender: string) => text("note", { msgtype: "m.audio", url: "mxc://example.org/a", info: { mimetype: "audio/ogg", size: 5 } }, sender)
  const thumb = (sender: string) => ({ type: "m.reaction", event_id: `$thumb${++events}`, sender, origin_server_ts: Date.now(), content: { "m.relates_to": { rel_type: "m.annotation", event_id: "$post", key: "👍" } } })

  test("hears the owner and its guests as written, and nobody else", async () => {
    const { said, taken, roomSync, arrive } = setup()
    await roomSync.sync()
    for (const sender of [OWNER, GUEST, STRANGER, BOT]) {
      await arrive(SHARED, text("stop all codes", {}, sender))
      await arrive(SHARED, voice(sender))
      await arrive(SHARED, thumb(sender))
    }
    expect(taken.map(({ sender, text }) => [sender, text])).toEqual([OWNER, GUEST].flatMap((sender) => [[sender, "stop all codes"], [sender, "(voice)"]]))
    expect(taken.filter(({ sender }) => sender === GUEST).some((request) => "typingWatermark" in request)).toBe(false)
    expect(said).toEqual([])
  })

  test("anywhere else a guest is a stranger", async () => {
    const { said, taken, roomSync, call, arrive, crypto } = setup()
    await roomSync.sync()
    crypto.decrypted = text("!oc hello", {}, GUEST)
    for (const roomId of [MAIN, LINE, QUESTIONS]) {
      for (const event of [text("!oc hello", {}, GUEST), voice(GUEST), thumb(GUEST)]) await arrive(roomId, event)
      await call("handleMissed", roomId, [text("!oc hello", {}, GUEST), sealed({ sender: GUEST })])
      await call("handleUndecryptable", roomId, sealed({ sender: GUEST }), 0)
    }
    expect({ said, taken }).toEqual({ said: [], taken: [] })
  })

  test("tells a guest what was not passed on, as the owner in a line", async () => {
    const { said, taken, relay, roomSync, call, arrive } = setup()
    await roomSync.sync()
    const lost = sealed({ sender: GUEST })
    await call("handleUndecryptable", SHARED, lost, 0)
    await arrive(SHARED, text("look", { msgtype: "m.image", url: "mxc://example.org/a" }, GUEST))
    relay.refusal = new RelayError("relay /v1/inbound: HTTP 400", 400)
    await arrive(SHARED, text("hello", {}, GUEST))
    expect(taken).toEqual([])
    expect(said.map(({ roomId, msgtype }) => [roomId, msgtype])).toEqual([[SHARED, "m.text"], [SHARED, "m.text"], [SHARED, "m.text"]])
    expect(said.map(({ body }) => String(body).slice(0, 24))).toEqual(["⚠ I could not decrypt th", "⚠ Pictures don't reach t", "⚠ This was refused, so n"])
    expect(said[0]).toMatchObject({ "m.relates_to": { "m.in_reply_to": { event_id: lost.event_id } } })
  })

  test("a guest's messages from while the bot or the relay was away wait until the guests are known", async () => {
    const { taken, relay, roomSync, call, arrive } = setup()
    relay.down = true
    const missed = call("handleMissed", SHARED, [text("one", {}, GUEST), { type: "m.room.name", sender: STRANGER, content: {} }, text("nobody", {}, STRANGER)])
    const live = arrive(SHARED, text("two", {}, GUEST))
    await roomSync.sync()
    expect(taken).toEqual([])
    relay.down = false
    await roomSync.sync()
    await Promise.all([missed, live])
    expect(taken.map(({ text }) => text).sort()).toEqual(["one", "two"])
  })

  test("what a guest takes back while it waits is not handed over, and nobody else can take it back", async () => {
    for (const [by, known, handed] of [[GUEST, true, []], [GUEST, false, []], [STRANGER, true, ["hello"]]] as const) {
      const { taken, relay, roomSync, call, arrive } = setup()
      if (known) await roomSync.sync()
      let free = () => {}
      relay.busy = new Promise((resolve) => { free = resolve })
      const first = arrive(SHARED, text("before it", {}, GUEST))
      const message = text("hello", {}, GUEST)
      const second = arrive(SHARED, message)
      void call("noteRedaction", SHARED, { type: "m.room.redaction", event_id: "$gone", sender: by, redacts: message.event_id, content: {} })
      if (!known) await roomSync.sync()
      free()
      await Promise.all([first, second])
      expect(taken.map(({ text }) => text)).toEqual(["before it", ...handed])
    }
  })

  test("who made a room is the sender of its creation event, never what its content says", async () => {
    const { connector, matrix, relay } = setup()
    const asked: string[] = []
    Object.assign(matrix, {
      getJoinedRooms: async () => ["!theirs:example.org", "!earlier:example.org"],
      getRoomStateEvent: async () => ({ creator: BOT, [REQUEST_STAMP]: "shared:late" }),
      getRoomState: async (roomId: string) => {
        asked.push(roomId)
        return [{ type: "m.room.name", sender: BOT }, { type: "m.room.create", sender: roomId === "!theirs:example.org" ? OWNER : BOT, content: { creator: BOT } }]
      },
    })
    const reported: string[] = []
    Object.assign(relay, {
      rooms: async () => ({ owners: [], rooms: [], space: null, spaceChildren: [], wanted: [{ requestId: "shared:late", kind: "shared", name: "Late", topic: "", guests: [] }], named: false }),
      roomCreated: async ({ roomId }: { roomId: string }) => { reported.push(roomId) },
    })
    const sync: RoomSync = Reflect.get(connector, "startRoomSync").call(connector, matrix, relay, BOT)
    await sync.sync()
    expect(asked).toEqual(["!theirs:example.org", "!earlier:example.org"])
    expect(reported).toEqual(["!earlier:example.org"])
  })

  test("a guest cannot invite the bot", async () => {
    const { matrix, roomSync, call } = setup()
    await roomSync.sync()
    const left: string[] = []
    Object.assign(matrix, { leaveRoom: async (roomId: string) => { left.push(roomId) }, joinRoom: async () => { throw new Error("joined") } })
    await call("handleInvite", "!theirs:example.org", { type: "m.room.member", sender: GUEST, state_key: BOT, content: { membership: "invite" } }, BOT)
    expect(left).toEqual(["!theirs:example.org"])
  })

  test.each([["the owner", OWNER, "joined"], ["a guest", GUEST, "left"]])("an invite of %s is answered although the homeserver is busy at first", async (_who, sender, answered) => {
    const { matrix, roomSync, call } = setup()
    await roomSync.sync()
    const done: string[] = []
    let tries = 0
    const answer = (what: string) => async () => {
      if (++tries < 3) throw Object.assign(new Error("M_LIMIT_EXCEEDED: Too Many Requests"), { statusCode: 429, body: { errcode: "M_LIMIT_EXCEEDED", retry_after_ms: 1 } })
      done.push(what)
    }
    Object.assign(matrix, { leaveRoom: answer("left"), joinRoom: answer("joined") })
    await call("handleInvite", "!new:example.org", { type: "m.room.member", sender, state_key: BOT, content: { membership: "invite" } }, BOT)
    expect(done).toEqual([answered])
  })
})

describe("what the relay hears of typing and syncs", () => {
  afterEach(() => { setSystemTime() })

  test("each poll names the connector's run and up to when the relay has everything", async () => {
    const { relay, matrix, roomSync, connector, call } = setup()
    await roomSync.sync()
    call("observeTyping", matrix, relay, BOT)
    /** Ends the running poll; what the next one says. */
    const poll = () => new Promise<unknown>((resolve) => {
      relay.polled = resolve
      relay.endPoll()
    })
    const first = poll()
    void call("runRelayOutbox")
    const says = { reactions: true, redactions: true, edits: true, stream: expect.any(String) }
    expect(await first).toEqual(says)
    matrix.syncObserver?.synced(5_000)
    expect(await poll()).toEqual({ ...says, syncedMs: 5_000 })

    let free = () => {}
    relay.busy = new Promise((resolve) => { free = resolve })
    const message = { ...text("hello"), origin_server_ts: 4_000 }
    const handled = call("track", LINE, message, () => call("handleRoomMessage", LINE, message))
    expect(await poll()).toEqual({ ...says, syncedMs: 4_000 })
    free()
    await handled
    expect(await poll()).toEqual({ ...says, syncedMs: 5_000 })

    relay.busy = new Promise((resolve) => { free = resolve })
    setSystemTime(6_000)
    matrix.syncObserver?.typing(new Map([[LINE, [OWNER]]]))
    matrix.syncObserver?.synced(8_000)
    expect(await poll()).toEqual({ ...says, syncedMs: 6_000 })
    free()
    await Reflect.get(connector, "typingForwarder").fence(LINE, OWNER).passed(1_000)
    expect(await poll()).toEqual({ ...says, syncedMs: 8_000 })
  })

  test("a message waits for the typing before it each time it is tried, and names the last of it", async () => {
    const { taken, relay, roomSync, connector, call } = setup()
    await roomSync.sync()
    const steps: string[] = []
    const watermark = { stream: "run-a", seq: 4 }
    const typingForwarder = { fence: () => ({ watermark, passed: async () => { steps.push("typing") } }) }
    Object.assign(connector, { typingForwarder })
    const failures = [new RelayError("relay /v1/inbound: refused"), new RelayError("relay /v1/inbound: HTTP 503", 503)]
    const take = relay.inbound
    relay.inbound = async (request) => {
      steps.push("message")
      const failure = failures.shift()
      if (failure) throw failure
      return await take(request)
    }
    await call("handleRoomMessage", LINE, text("hello"))
    expect(steps).toEqual(["typing", "message", "typing", "message", "typing", "message"])
    expect(taken).toMatchObject([{ text: "hello", typingWatermark: watermark }])
  })

  test("a message that waits for the one before it names the typing before itself, not what came while it waited", async () => {
    const { taken, relay, matrix, roomSync, call } = setup()
    await roomSync.sync()
    call("observeTyping", matrix, relay, BOT)
    const typists = (...users: string[]) => matrix.syncObserver?.typing(new Map([[LINE, users]]))
    typists(OWNER)
    typists()
    const reached = Promise.withResolvers<void>()
    const free = Promise.withResolvers<void>()
    const take = relay.inbound
    relay.inbound = async (request) => {
      reached.resolve()
      await free.promise
      return await take(request)
    }
    const handled = [text("one"), text("two")].map((message) => call("track", LINE, message, () => call("handleRoomMessage", LINE, message)))
    await reached.promise
    typists(OWNER)
    free.resolve()
    await Promise.all(handled)
    expect(taken.map(({ text, typingWatermark }) => [text, typingWatermark?.seq])).toEqual([["one", 2], ["two", 2]])
  })

  test("the poll puts it into the relay's query", async () => {
    const urls: string[] = []
    const client = new RelayClient("/relay.sock", Object.assign(async (url: unknown) => {
      urls.push(String(url))
      return Response.json({ items: [], typingRooms: [] })
    }, { preconnect: () => {} }))
    await client.outbox("matrix", 8_000, { reactions: true, redactions: true, edits: true, stream: "run-a", syncedMs: 5_000 })
    await client.outbox("slack", 8_000)
    expect(urls).toEqual(["http://relay/v1/outbox?route=matrix&waitMs=8000&reactions=1&redactions=1&edits=1&stream=run-a&syncedMs=5000", "http://relay/v1/outbox?route=slack&waitMs=8000"])
  })
})
