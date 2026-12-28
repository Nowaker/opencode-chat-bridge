import { describe, expect, test } from "bun:test"
import { RelayClient, RelayError } from "../../src/relay/client"
import type { InboundRequest, TypingRequest, VoiceRequest } from "../../src/relay/types"

const place = { route: "matrix", roomId: "!room:example.org", sender: "@owner:example.org" } as const
const message: InboundRequest = { ...place, eventId: "$one", threadRootId: "", postedAt: 1, text: "hello", implicit: false }
const note: VoiceRequest = { ...place, eventId: "$two", threadRootId: "", postedAt: 1, implicit: false, mimeType: "audio/ogg" }
const typing: TypingRequest = { ...place, state: "start", observedAt: 1, stream: "run-a", seq: 1 }

/** A relay that gives everything this answer. */
function relay(answer: object) {
  return new RelayClient("/relay.sock", Object.assign(async () => Response.json(answer), { preconnect: () => {} }))
}

describe("the relay's answers", () => {
  test("one that says it is stopping took nothing: the same as a relay that is not there", async () => {
    const stopping = relay({ state: "rejected", reason: "relay is stopping" })
    for (const asked of [stopping.inbound(message), stopping.voice(note, new Uint8Array([1])), stopping.typing(typing)]) {
      const error = await asked.catch((error: unknown) => error)
      expect(error).toBeInstanceOf(RelayError)
      expect(error).toMatchObject({ status: undefined, retryable: true })
    }
  })

  test("any other rejection is its answer", async () => {
    const answer = { state: "rejected", reason: "route is disabled" }
    expect(await relay(answer).inbound(message)).toEqual(answer)
  })
})
