import { describe, expect, test } from "bun:test"
import { MatrixConnector } from "../../connectors/matrix"
import type { OutboxItem } from "../../src/relay/types"

const ROOM = "!room:example.org"

/** The connector's own delivery, with a homeserver and a relay that only record. */
function setup() {
  const requests: Array<{ method: string; path: string; body: unknown }> = []
  const answers: Array<Record<string, unknown> | Error> = []
  const told: unknown[][] = []
  const connector = new MatrixConnector()
  Object.assign(connector, {
    matrix: {
      doRequest: async (method: string, path: string, _query: unknown, body: unknown) => {
        requests.push({ method, path, body })
        const answer = answers.shift() ?? { event_id: `$event${requests.length}` }
        if (answer instanceof Error) throw answer
        return answer
      },
    },
    relay: {
      ack: async (...args: unknown[]) => { told.push(["ack", ...args]) },
      nack: async (...args: unknown[]) => { told.push(["nack", ...args]) },
    },
  })
  const deliver = (item: OutboxItem): Promise<void> => Reflect.get(connector, "deliverRelayItem").call(connector, item)
  return { requests, answers, told, deliver }
}

function item(overrides: Partial<OutboxItem>): OutboxItem {
  return { outboxId: "obx_1", txnId: "aibr-obx_1", roomId: ROOM, threadRootId: "", replyToEventId: "$post", text: "", kind: "redaction", ...overrides }
}

const refused = Object.assign(new Error("M_FORBIDDEN"), { statusCode: 403 })

describe("a mark the relay takes back", () => {
  test("is redacted under the item's own transaction, and the redaction acknowledges it", async () => {
    const { requests, told, deliver } = setup()
    await deliver(item({ redacts: "$mark" }))
    expect(requests).toEqual([{ method: "PUT", path: "/_matrix/client/v3/rooms/!room%3Aexample.org/redact/%24mark/aibr-obx_1", body: {} }])
    expect(told).toEqual([["ack", "obx_1", "$event1"]])
  })

  test("stays when the homeserver refuses, and is tried again when it did not answer", async () => {
    const { answers, told, deliver } = setup()
    answers.push(refused, new Error("socket closed"))
    await deliver(item({ redacts: "$mark" }))
    await deliver(item({ redacts: "$mark" }))
    expect(told).toEqual([["nack", "obx_1", "M_FORBIDDEN", true], ["nack", "obx_1", "socket closed", false]])
  })

  test("that names no reaction is given up without a request", async () => {
    const { requests, told, deliver } = setup()
    await deliver(item({}))
    expect(requests).toEqual([])
    expect(told).toEqual([["nack", "obx_1", "it names no reaction to take back", true]])
  })
})

describe("a mark that replaces another", () => {
  test("is set first; the old one goes afterwards, and failing at that changes nothing", async () => {
    const { requests, answers, told, deliver } = setup()
    answers.push({ event_id: "$new" }, refused)
    await deliver(item({ kind: "reaction", text: "✅", redacts: "$old" }))
    expect(requests.map(({ path }) => path)).toEqual([
      "/_matrix/client/v3/rooms/!room%3Aexample.org/send/m.reaction/aibr-obx_1",
      "/_matrix/client/v3/rooms/!room%3Aexample.org/redact/%24old/aibr-obx_1-redact",
    ])
    expect(told).toEqual([["ack", "obx_1", "$new"]])
  })
})

describe("a post that has to say something else", () => {
  test("is changed in place, under the item's own transaction, and the change acknowledges it", async () => {
    const { requests, told, deliver } = setup()
    await deliver(item({ kind: "edit", text: "**Q1** · Deploy now?" }))
    expect(requests).toEqual([{
      method: "PUT",
      path: "/_matrix/client/v3/rooms/!room%3Aexample.org/send/m.room.message/aibr-obx_1",
      body: {
        msgtype: "m.text",
        body: "* (changed)",
        "m.new_content": expect.objectContaining({ msgtype: "m.text", body: "**Q1** · Deploy now?" }),
        "m.relates_to": { rel_type: "m.replace", event_id: "$post" },
      },
    }])
    expect(told).toEqual([["ack", "obx_1", "$event1"]])
  })

  test("that names no post is given up without a request", async () => {
    const { requests, told, deliver } = setup()
    await deliver(item({ kind: "edit", replyToEventId: "", text: "Deploy now?" }))
    expect(requests).toEqual([])
    expect(told).toEqual([["nack", "obx_1", "it names no post to change", true]])
  })
})
