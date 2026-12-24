import { describe, expect, test } from "bun:test"
import { MatrixConnector } from "../../connectors/matrix"
import { RoomSync, type MatrixRoomsPort } from "../../connectors/matrix-rooms"
import { RelayError } from "../../src/relay/client"
import type { InboundRequest, RoomsResponse } from "../../src/relay/types"

const BOT = "@bot:example.org"
const OWNER = "@owner:example.org"
const LINE = "!desk:example.org"
const QUESTIONS = "!questions:example.org"

const REGISTRY: RoomsResponse = {
  owners: [OWNER], space: null, spaceChildren: [], wanted: [], named: false,
  rooms: [
    { roomId: LINE, kind: "line", key: "desk", label: "Front desk", ownerJoined: true },
    { roomId: QUESTIONS, kind: "questions", key: "", label: "Questions", ownerJoined: true },
  ],
}

/** The connector's own methods, with a homeserver and a relay that only record. */
function setup() {
  const said: Array<Record<string, unknown>> = []
  const taken: InboundRequest[] = []
  const relay = {
    down: false,
    refusal: undefined as RelayError | undefined,
    async rooms(): Promise<RoomsResponse> {
      if (relay.down) throw new RelayError("relay /v1/rooms: refused")
      return structuredClone(REGISTRY)
    },
    async inbound(request: InboundRequest) {
      if (relay.refusal) throw relay.refusal
      taken.push(request)
      return { state: "accepted", relayId: `rly_${taken.length}` }
    },
  }
  const crypto = { decrypted: null as Record<string, unknown> | null, async decryptRoomEvent() {
    if (!crypto.decrypted) throw new Error("no key")
    return { raw: crypto.decrypted }
  } }
  const matrix = {
    crypto,
    getUserId: async () => BOT,
    getJoinedRoomMembers: async () => [BOT, OWNER],
    sendMessage: async (roomId: string, content: Record<string, unknown>) => {
      said.push({ roomId, ...content })
      return `$said${said.length}`
    },
  }
  const nothing = async () => {}
  const port: MatrixRoomsPort = {
    joinedRooms: async () => [], createRoom: async () => "", stateEvent: async () => ({ membership: "join" }), sendState: nothing,
    accountData: async () => ({}), setAccountData: nothing, leave: nothing, notice: nothing, hierarchy: async () => [], join: nothing,
  }
  const roomSync = new RoomSync({
    matrix: port, botUserId: BOT, log: () => {}, now: () => 0,
    relay: { rooms: relay.rooms, created: nothing, member: nothing, gone: nothing, claim: async () => ({ state: "refused", reason: "" }) },
  })
  const connector = new MatrixConnector()
  Object.assign(connector, { matrix, relay, roomSync, allowedUsers: new Set([OWNER]), allowedChannels: new Set(["!main:example.org"]), decryptAgainMs: 0, threadIsolation: true })
  const call = (method: string, ...args: unknown[]): Promise<void> => Reflect.get(connector, method).call(connector, ...args)
  return { said, taken, relay, crypto, roomSync, call }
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
    await call("handleRoomMessage", LINE, text("let me in", {}, "@stranger:example.org"))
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
    const { said, relay, roomSync, call } = setup()
    await roomSync.sync()
    relay.refusal = new RelayError("relay /v1/inbound: HTTP 400", 400)
    const threaded = text("in a thread", { "m.relates_to": { rel_type: "m.thread", event_id: "$root" } })
    await call("handleRoomMessage", LINE, threaded)
    await call("handleRoomMessage", LINE, text("* x", { "m.new_content": { body: "x" }, "m.relates_to": { rel_type: "m.replace", event_id: "$first" } }))
    expect(said).toMatchObject([
      { msgtype: "m.text", "m.relates_to": { rel_type: "m.thread", event_id: "$root", "m.in_reply_to": { event_id: threaded.event_id } } },
      { msgtype: "m.text", "m.relates_to": { "m.in_reply_to": { event_id: "$first" } } },
    ])
    expect(said[0]?.body).toContain("The relay did not take this message")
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
      call("handleReaction", LINE, { type: "m.reaction", event_id: "$thumb", sender: OWNER, content: { "m.relates_to": { rel_type: "m.annotation", event_id: "$post", key: "👍" } } }),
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
})

describe("a message in a line that cannot be decrypted", () => {
  const sealed = (extra: Record<string, unknown> = {}) => ({ type: "m.room.encrypted", event_id: `$sealed${++events}`, sender: OWNER, origin_server_ts: Date.now(), content: { ciphertext: "x" }, ...extra })

  test("goes to the relay when its key came late", async () => {
    const { said, taken, crypto, roomSync, call } = setup()
    await roomSync.sync()
    const event = sealed()
    crypto.decrypted = { ...event, type: "m.room.message", content: { msgtype: "m.text", body: "hello" } }
    await call("handleUndecryptable", LINE, event)
    expect(taken).toMatchObject([{ text: "hello", eventId: event.event_id }])
    expect(said).toEqual([])
  })

  test("is reported to the owner, unless it is old, deleted, somebody else's or in another room", async () => {
    const { said, taken, roomSync, call } = setup()
    await roomSync.sync()
    await call("handleUndecryptable", LINE, sealed({ origin_server_ts: Date.now() - 2 * 3_600_000 }))
    await call("handleUndecryptable", LINE, sealed({ content: {} }))
    await call("handleUndecryptable", LINE, sealed({ sender: "@stranger:example.org" }))
    await call("handleUndecryptable", QUESTIONS, sealed())
    expect(said).toEqual([])
    const event = sealed()
    await call("handleUndecryptable", LINE, event)
    expect(said).toMatchObject([{ roomId: LINE, msgtype: "m.text", "m.relates_to": { "m.in_reply_to": { event_id: event.event_id } } }])
    expect(said[0]?.body).toContain("could not decrypt this message")
    expect(taken).toEqual([])
  })
})
