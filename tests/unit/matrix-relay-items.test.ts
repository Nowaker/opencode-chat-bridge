import { describe, expect, spyOn, test } from "bun:test"
import { MatrixError } from "matrix-bot-sdk"
import { MatrixConnector } from "../../connectors/matrix"
import type { OutboxItem } from "../../src/relay/types"

const ROOM = "!room:example.org"

/** The connector's own delivery, with a homeserver and a relay that only record. */
function setup(titleDelivery?: { allows: () => boolean; encrypt: () => Promise<unknown> }) {
  const requests: Array<{ method: string; path: string; body: unknown }> = []
  const answers: Array<Record<string, unknown> | Error | Promise<Record<string, unknown>>> = []
  const told: unknown[][] = []
  const firstRequest = Promise.withResolvers<void>()
  const firstAck = Promise.withResolvers<void>()
  const connector = new MatrixConnector()
  Object.assign(connector, {
    matrix: {
      ...(titleDelivery ? { crypto: { isRoomEncrypted: async () => true, encryptRoomEvent: titleDelivery.encrypt } } : {}),
      doRequest: async (method: string, path: string, _query: unknown, body: unknown) => {
        requests.push({ method, path, body })
        firstRequest.resolve()
        const answer = answers.shift() ?? { event_id: `$event${requests.length}` }
        if (answer instanceof Error) throw answer
        return answer
      },
    },
    ...(titleDelivery ? { seals: { beforeEncryption: () => ({ stillSealed: titleDelivery.allows, readCurrent: async () => true }) } } : {}),
    relay: {
      ack: async (...args: unknown[]) => { told.push(["ack", ...args]); firstAck.resolve() },
      nack: async (...args: unknown[]) => { told.push(["nack", ...args]) },
    },
  })
  const deliver = (item: OutboxItem): Promise<void> => Reflect.get(connector, "deliverRelayItem").call(connector, item)
  return { requests, answers, told, deliver, firstRequest: firstRequest.promise, firstAck: firstAck.promise }
}

function item(overrides: Partial<OutboxItem>): OutboxItem {
  return { outboxId: "obx_1", txnId: "aibr-obx_1", roomId: ROOM, threadRootId: "", replyToEventId: "$post", text: "", kind: "redaction", ...overrides }
}

const refused = new MatrixError({ errcode: "M_FORBIDDEN", error: "whatever the server wrote", retry_after_ms: 0 }, 403)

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
    expect(told).toEqual([["nack", "obx_1", "HTTP 403 M_FORBIDDEN", true], ["nack", "obx_1", "socket closed", false]])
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
  test("a marked edit without current seal sends nothing and reports a title guard nack", async () => {
    const { requests, told, deliver } = setup()
    await deliver(item({ kind: "edit", text: "Private title", titles: true }))
    expect(requests).toEqual([])
    expect(told).toEqual([["nack", "obx_1", expect.any(String), false, "title-guard"]])
  })

  test("a seal revoked during crypto stops the marked edit's PUT", async () => {
    const entered = Promise.withResolvers<void>()
    const encrypted = Promise.withResolvers<unknown>()
    let sealed = true
    const { requests, told, deliver } = setup({
      allows: () => sealed,
      encrypt: () => { entered.resolve(); return encrypted.promise },
    })
    const pending = deliver(item({ kind: "edit", text: "Private title", titles: true }))
    await entered.promise
    sealed = false
    encrypted.resolve({ algorithm: "m.megolm.v1.aes-sha2", ciphertext: "test-ciphertext" })
    await pending
    expect(requests).toEqual([])
    expect(told).toEqual([["nack", "obx_1", expect.any(String), false, "title-guard"]])
  })

  test("a marked reply PUTs ciphertext when sealed; ordinary replies do not need the seal", async () => {
    const { requests, told, deliver } = setup({
      allows: () => true,
      encrypt: async () => ({ algorithm: "m.megolm.v1.aes-sha2", ciphertext: "test-ciphertext" }),
    })
    await deliver(item({ kind: "reply", text: "Private title", titles: true }))
    expect(requests).toEqual([{
      method: "PUT", path: "/_matrix/client/v3/rooms/!room%3Aexample.org/send/m.room.encrypted/aibr-obx_1",
      body: { algorithm: "m.megolm.v1.aes-sha2", ciphertext: "test-ciphertext" },
    }])
    expect(told).toEqual([["ack", "obx_1", "$event1"]])

    const ordinary = setup({ allows: () => false, encrypt: async () => ({ ciphertext: "test-ciphertext" }) })
    await ordinary.deliver(item({ kind: "reply", text: "Ordinary" }))
    expect(ordinary.told).toEqual([["ack", "obx_1", "$event1"]])
  })

  test("a timed-out edit releases ordinary work and retries the same Matrix transaction", async () => {
    const { requests, answers, told, deliver, firstRequest } = setup()
    const deadline = new AbortController()
    const first = Promise.withResolvers<Record<string, unknown>>()
    answers.push(first.promise)
    const timer = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal)
    const edit = item({ kind: "edit", text: "Updated" })
    try {
      const pending = deliver(edit)
      await firstRequest
      const report = Promise.race([pending.then(() => true), new Promise<false>((resolve) => setImmediate(() => resolve(false)))])
      deadline.abort()
      expect(await report).toBe(true)
      expect(timer).toHaveBeenCalledWith(10_000)
      expect(told.map(([method, id, _error, definite]) => [method, id, definite])).toEqual([["nack", edit.outboxId, false]])
      await deliver(item({ kind: "attention", outboxId: "obx_next", txnId: "aibr-obx_next", text: "New question" }))
      first.resolve({ event_id: "$first" })
      timer.mockRestore()
      answers.push({ event_id: "$first" })
      await deliver(edit)
      expect(requests.map(({ path }) => path.split("/").at(-1))).toEqual([edit.txnId, "aibr-obx_next", edit.txnId])
      // The first attempt is confirmed when it arrives after all, and the retry is told the same event.
      expect(told.slice(1)).toEqual([["ack", "obx_next", "$event2"], ["ack", edit.outboxId, "$first"], ["ack", edit.outboxId, "$first"]])
    } finally {
      first.resolve({ event_id: "$first" })
      timer.mockRestore()
    }
  })

  test("a timed-out edit that the homeserver takes after all is confirmed then", async () => {
    const { answers, told, deliver, firstRequest, firstAck } = setup()
    const deadline = new AbortController()
    const late = Promise.withResolvers<Record<string, unknown>>()
    answers.push(late.promise)
    const timer = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal)
    try {
      const delivered = deliver(item({ kind: "edit", text: "Now three options" }))
      await firstRequest
      deadline.abort()
      await delivered
      expect(told.map(([what]) => what)).toEqual(["nack"])

      late.resolve({ event_id: "$late" })
      await firstAck
      expect(told.at(-1)).toEqual(["ack", "obx_1", "$late"])
    } finally {
      timer.mockRestore()
    }
  })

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
