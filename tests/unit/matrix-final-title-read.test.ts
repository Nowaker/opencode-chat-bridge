import { expect, spyOn, test } from "bun:test"
import { MatrixConnector } from "../../connectors/matrix"
import { MatrixSeals } from "../../connectors/matrix-sealed"
import { MEGOLM } from "../../connectors/matrix-sealed-policy"
import type { OutboxItem } from "../../src/relay/types"
import { BOT, event, MEMBER, OTHER, OWNER, ROOM, room, withEvent } from "./matrix-sealed-fixtures"

for (const scenario of ["join", "invite", "failure", "hang", "sync", "ordinary", "edit deadline"] as const) {
  test(`final title state check: ${scenario}`, async () => {
    const activity: string[] = []
    const receipts: unknown[][] = []
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<unknown>()
    const outsider = (membership: "join" | "invite") => event(MEMBER, { membership }, OTHER)
    const seals = new MatrixSeals({
      bot: BOT, owners: [OWNER], rooms: [ROOM], wall: () => 100_000, mono: () => 1_000,
      read: async (_roomId, timeoutMs) => {
        if (timeoutMs === undefined) return room()
        activity.push("read")
        started.resolve()
        if (scenario === "join" || scenario === "invite") return withEvent(room(), outsider(scenario))
        if (scenario === "failure") throw new Error("state read failed")
        return release.promise
      },
    })
    const start = seals.syncStarted()
    seals.syncReceived({})
    seals.syncProcessed(start)
    await seals.waitForReads()
    const connector = new MatrixConnector()
    Object.assign(connector, { seals, matrix: {
      crypto: { isRoomEncrypted: async () => true, encryptRoomEvent: async () => {
        activity.push("encrypted")
        return { algorithm: MEGOLM, ciphertext: "cipher" }
      } },
      doRequest: async (method: string) => { activity.push(method); return { event_id: "$posted" } },
    }, relay: {
      ack: async (...args: unknown[]) => { receipts.push(["ack", ...args]) },
      nack: async (...args: unknown[]) => { receipts.push(["nack", ...args]) },
    } })
    const deadline = new AbortController()
    const item: OutboxItem = { outboxId: "obx_1", txnId: "txn", roomId: ROOM, threadRootId: "", replyToEventId: "$original",
      kind: scenario === "edit deadline" ? "edit" : "reply", text: "synthetic", ...(scenario === "ordinary" ? {} : { titles: true }) }
    const deliver = (): Promise<void> => Reflect.get(connector, "deliverRelayItem").call(connector, item)
    const timer = scenario === "edit deadline" ? spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal) : undefined
    try {
      const sent = deliver()
      if (scenario === "sync" || scenario === "edit deadline") {
        expect(await Promise.race([started.promise.then(() => "reading"), sent.then(() => "sent")])).toBe("reading")
        if (scenario === "sync") seals.syncReceived({ rooms: { join: { [ROOM]: { timeline: { events: [outsider("join")] } } } } })
        else deadline.abort()
        release.resolve(room())
      }
      await sent
      expect(activity).toEqual(scenario === "ordinary" ? ["encrypted", "PUT"] : ["encrypted", "read"])
      expect(receipts).toEqual(scenario === "ordinary" ? [["ack", "obx_1", "$posted"]] : [["nack", "obx_1", expect.any(String), false, "title-guard"]])
    } finally {
      release.resolve(room())
      timer?.mockRestore()
    }
  }, 4_500)
}
