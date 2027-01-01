import { describe, expect, test } from "bun:test"
import { failureKind } from "../../connectors/matrix-errors"
import { RelayClient, RelayError } from "../../src/relay/client"
import type { InboundRequest, InboundResponse, TypingRequest, VoiceRequest } from "../../src/relay/types"

const place = { route: "matrix", roomId: "!room:example.org", sender: "@owner:example.org" } as const
const message: InboundRequest = { ...place, eventId: "$one", threadRootId: "", postedAt: 1, text: "hello", implicit: false }
const note: VoiceRequest = { ...place, eventId: "$two", threadRootId: "", postedAt: 1, implicit: false, mimeType: "audio/ogg" }
const typing: TypingRequest = { ...place, state: "start", observedAt: 1, stream: "run-a", seq: 1 }

/** A relay that gives everything this answer. */
function relay(answer: unknown) {
  return new RelayClient("/relay.sock", Object.assign(async () => Response.json(answer), { preconnect: () => {} }))
}

describe("a request without an answer", () => {
  const failing = (error: Error) => new RelayClient("/relay.sock", Object.assign(async () => { throw error }, { preconnect: () => {} }))
  const mayHaveArrived = async (client: RelayClient) => Reflect.get(await client.inbound(message).catch((error: unknown) => error) as object, "mayHaveArrived")

  test("may have arrived, unless nobody was there to take it", async () => {
    for (const code of ["ECONNREFUSED", "ENOENT"]) expect(await mayHaveArrived(failing(Object.assign(new TypeError(code), { code })))).toBe(false)
    expect(await mayHaveArrived(failing(Object.assign(new TypeError("closed"), { code: "ECONNRESET" })))).toBe(true)
    expect(await mayHaveArrived(failing(new DOMException("timed out", "TimeoutError")))).toBe(true)
    // What Bun says of a socket that is not there.
    expect(await mayHaveArrived(new RelayClient(`/nowhere/${crypto.randomUUID()}.sock`))).toBe(false)
  })

  test("and an answer says whether it did", async () => {
    expect([400, 429, 503, 500].map((status) => new RelayError("", status).mayHaveArrived)).toEqual([false, false, false, true])
    expect(await mayHaveArrived(relay({ state: "rejected", reason: "relay is stopping" }))).toBe(false)
  })
})

describe("the relay's answers", () => {
  test("title proofs use repeated sealed parameters and refusals identify the before-send guard", async () => {
    const requests: { url: URL; body: unknown }[] = []
    const client = new RelayClient("/relay.sock", Object.assign(async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: url instanceof Request ? new URL(url.url) : new URL(url), body: typeof init?.body === "string" ? JSON.parse(init.body) : null })
      return Response.json({ items: [], typingRooms: [] })
    }, { preconnect: () => {} }))
    await client.outbox("matrix", 10, { sealed: [place.roomId, "!second:example.org"] })
    await client.nack("obx_1", "not sealed", false, "title-guard")
    await client.nack("obx_2", "not sent", true)
    await client.nack("obx_3", "send limit reached", false, undefined, { refusalReason: "send-limit", retryAt: 5 })
    await client.markUncertain("obx_4", "3EB0AA")
    expect(requests[0]?.url.searchParams.getAll("sealed")).toEqual([place.roomId, "!second:example.org"])
    expect(requests[0]?.url.searchParams.has("private")).toBe(false)
    expect(requests[0]?.url.searchParams.has("maxPresentationChars")).toBe(false)
    expect(requests[1]?.body).toEqual({ outboxId: "obx_1", error: "not sealed", definite: false, beforeSend: "title-guard" })
    expect(requests[2]?.body).toEqual({ outboxId: "obx_2", error: "not sent", definite: true })
    expect(requests[3]?.body).toEqual({ outboxId: "obx_3", error: "send limit reached", definite: false, refusalReason: "send-limit", retryAt: 5 })
    expect([requests[4]?.url.pathname, requests[4]?.body]).toEqual(["/v1/outbox/uncertain", { outboxId: "obx_4", reason: "provider submission unconfirmed", chatEventId: "3EB0AA" }])
  })
  test("the rooms are asked for with the bot's id, which says that shared rooms can be served", async () => {
    const asked: URL[] = []
    const client = new RelayClient("/relay.sock", Object.assign(async (url: string | URL | Request) => {
      asked.push(new URL(url instanceof Request ? url.url : url))
      return Response.json({})
    }, { preconnect: () => {} }))
    await client.rooms("matrix", "@bot:example.org")
    await client.rooms("matrix")
    expect(asked.map((url) => Object.fromEntries(url.searchParams))).toEqual([{ route: "matrix", shared: "1", bot: "@bot:example.org" }, { route: "matrix" }])
  })

  test("one that says it is stopping took nothing: the same as a relay that is not there", async () => {
    const stopping = relay({ state: "rejected", reason: "relay is stopping" })
    for (const asked of [stopping.inbound(message), stopping.voice(note, new Uint8Array([1])), stopping.typing(typing)]) {
      const error = await asked.catch((error: unknown) => error)
      expect(error).toBeInstanceOf(RelayError)
      expect(error).toMatchObject({ status: undefined, retryable: true })
    }
  })

  test("one that cannot be read says nothing about what became of it, and another try may be answered better", async () => {
    for (const answer of [{}, { state: "fine" }, [], "ok"]) {
      for (const asked of [relay(answer).inbound(message), relay(answer).voice(note, new Uint8Array([1]))]) {
        const error = await asked.catch((error: unknown) => error)
        expect(error).toMatchObject({ status: 200, mayHaveArrived: true, retryable: true })
        expect(failureKind(error)).toBe("failed")
      }
    }
  })

  test("any other rejection is its answer", async () => {
    const answer: InboundResponse = { state: "rejected", reason: "route is disabled" }
    expect(await relay(answer).inbound(message)).toEqual(answer)
  })
})
