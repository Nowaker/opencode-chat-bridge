import { describe, expect, spyOn, test } from "bun:test"
import { MatrixError } from "matrix-bot-sdk"
import { MatrixConnector } from "../../connectors/matrix"
import { RelayError } from "../../src/relay/client"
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

function outage(failure: object, probe: (attempt: number, signal: AbortSignal, redirect?: RequestRedirect) => Promise<Response>, options: { lostResponse?: boolean; relayFailure?: RelayError; probeTimeoutMs?: number; maxWaitMs?: number; failedSends?: number } = {}) {
  const connector = new MatrixConnector()
  const ending: AbortController = Reflect.get(connector, "ending")
  const items = ["one", "two"].map((id) => item({ kind: "reply", text: id, outboxId: id, txnId: id }))
  const steps: string[] = []
  const logs: string[] = []
  const events = new Map<string, string>()
  const record = (id: string) => {
    const event = events.get(id) ?? `$${id}`
    events.set(id, event)
    return event
  }
  let polls = 0
  let probes = 0
  let failedSends = options.failedSends ?? 1
  const finalPoll = failedSends + 2
  const fetchProbe = spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    expect(String(url)).toBe("https://matrix.example.org/_matrix/client/versions")
    expect(init?.credentials).toBe("omit")
    expect(init?.headers).toBeUndefined()
    if (!init?.signal) throw new Error("expected a cancellable probe")
    steps.push("probe")
    return probe(++probes, init.signal, init.redirect)
  })
  Object.assign(connector, {
    homeserver: "https://matrix.example.org",
    outboxProbeTimeoutMs: options.probeTimeoutMs ?? 20,
    outboxProbeMaxPauseMs: 1,
    outboxRecoveryMaxWaitMs: options.maxWaitMs ?? 60_000,
    log: (line: string) => logs.push(line),
    logError: (line: string) => logs.push(line),
    matrix: { doRequest: async (method: string, path: string) => {
      if (method !== "PUT") ending.abort()
      expect(method).toBe("PUT")
      const id = path.split("/").at(-1) ?? ""
      steps.push(`send ${id}`)
      if (failedSends > 0) {
        failedSends--
        if (options.lostResponse) record(id)
        throw failure
      }
      return { event_id: record(id) }
    } },
    relay: {
      outbox: async () => {
        steps.push("poll")
        if (++polls === finalPoll) ending.abort()
        return { items: ending.signal.aborted ? [] : items, typingRooms: [] }
      },
      ack: async (id: string, event: string) => {
        steps.push(`ack ${id} ${event}`)
        if (options.relayFailure) throw options.relayFailure
      },
      nack: async (id: string, _error: string, definite: boolean) => {
        steps.push(`nack ${id} ${definite}`)
        if (options.relayFailure) throw options.relayFailure
      },
    },
  })
  const run: Promise<void> = Reflect.get(connector, "runRelayOutbox").call(connector)
  return { run: run.finally(() => fetchProbe.mockRestore()), connector, ending, steps, logs, events }
}

const gateway = { statusCode: 502 }
const connectionRefused = { code: "ECONNREFUSED" }

test.each([connectionRefused, gateway])("outbox stops claiming on %j and resumes in order", async (failure) => {
  const { run, steps, events, logs, ending } = outage(failure, async (attempt) => {
    if (attempt === 1) return new Response(null, { status: 502 })
    return Response.json({ versions: ["v1.11"] })
  }, { lostResponse: failure === gateway })
  try {
    await run
    expect(steps).toEqual(["poll", "send one", "nack one false", "nack two false", "probe", "probe", "poll", "send one", "ack one $one", "send two", "ack two $two", "poll"])
    expect([...events]).toEqual([["one", "$one"], ["two", "$two"]])
    expect(logs.filter((line) => line.includes("homeserver"))).toHaveLength(2)
  } finally {
    ending.abort()
  }
})

test("a send timeout pauses claims through stalled probe headers and shutdown cancels the next probe", async () => {
  const entered = Promise.withResolvers<void>()
  const signals: AbortSignal[] = []
  const { run, connector, ending, steps } = outage({ code: "ETIMEDOUT" }, async (attempt, signal) => {
    signals.push(signal)
    if (attempt === 1) {
      Object.assign(connector, { outboxProbeTimeoutMs: 60_000 })
      return new Promise<Response>(() => {})
    }
    entered.resolve()
    return new Promise<Response>(() => {})
  })
  try {
    expect(await Promise.race([entered.promise.then(() => true), run.then(() => false)])).toBe(true)
    ending.abort()
    await run
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true])
    expect(steps).toEqual(["poll", "send one", "nack one false", "nack two false", "probe", "probe"])
  } finally {
    ending.abort()
  }
}, 4_000)

test.each([401, 302])("HTTP %i ends the probe wait without waiting for body cancellation", async (status) => {
  let redirect: RequestRedirect | undefined
  let cancelled = false
  const { run, ending, steps } = outage(gateway, async (attempt, _signal, mode) => {
    if (attempt === 1) return new Response(null, { status: 503 })
    if (attempt > 2) return Response.json({ versions: ["v1.11"] })
    redirect = mode
    return new Response(new ReadableStream({ cancel() { cancelled = true; return new Promise<void>(() => {}) } }), { status })
  })
  try {
    await run
    expect(steps.slice(4, 8)).toEqual(["probe", "probe", "poll", "send one"])
    expect(redirect).toBe("manual")
    expect(cancelled).toBe(true)
  } finally {
    ending.abort()
  }
})

test("stalled probes cannot stop periodic posts or repeat outage transitions", async () => {
  const { run, ending, steps, logs } = outage(gateway, () => new Promise<Response>(() => {}), {
    failedSends: 3, maxWaitMs: 30, probeTimeoutMs: 60_000,
  })
  const watchdog = setTimeout(() => ending.abort(), 4_000)
  try {
    await run
    expect(steps.filter((step) => step === "send one")).toHaveLength(4)
    expect(steps.slice(-5)).toEqual(["send one", "ack one $one", "send two", "ack two $two", "poll"])
    expect(logs.filter((line) => line.includes("homeserver"))).toEqual([
      expect.stringContaining("homeserver unavailable"),
      expect.stringContaining("homeserver reachable again"),
    ])
  } finally {
    clearTimeout(watchdog)
    ending.abort()
  }
})

test("a 429 does not pause outbox claims or the rest of the batch", async () => {
  const { run, steps } = outage({ statusCode: 429 }, async () => Response.json({}))
  await run
  expect(steps.slice(0, 6)).toEqual(["poll", "send one", "nack one false", "send two", "ack two $two", "poll"])
  expect(steps).not.toContain("probe")
})

test("relay ACK and nack disconnects do not start a Matrix outage wait", async () => {
  const { run, steps } = outage(refused, async () => Response.json({}), { relayFailure: new RelayError("relay unavailable", 502) })
  await run
  expect(steps.slice(0, 6)).toEqual(["poll", "send one", "nack one true", "send two", "ack two $two", "poll"])
  expect(steps).not.toContain("probe")
})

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

  test("posts readable text without changing the thread relation", async () => {
    const { requests, deliver } = setup()
    await deliver(item({ kind: "reply", threadRootId: "$root", text: "## Next steps\n\n- **Check** [the guide](https://example.org)\n- Run `a ** b`\n\n```sh\nprintf '# heading'\n```" }))
    expect(requests[0]?.body).toMatchObject({
      body: "Next steps\n\n- Check the guide (https://example.org)\n- Run a ** b\n\nprintf '# heading'",
      "m.relates_to": { rel_type: "m.thread", event_id: "$root", is_falling_back: true, "m.in_reply_to": { event_id: "$post" } },
    })
  })

  test("keeps nested lists and does not repeat visible or oversized link addresses", async () => {
    const { requests, deliver } = setup()
    const address = "https://example.org/" + "a".repeat(200)
    const text = `- **First**\n  - **Nested**\n    - *Deeper*\n  - [Guide][ref] [Again][ref]\n- [https://example.org](https://example.org)\n\n[ref]: ${address}`
    await deliver(item({ kind: "notice", text }))
    expect(requests[0]?.body).toMatchObject({
      msgtype: "m.notice",
      body: "- First\n  - Nested\n    - Deeper\n  - Guide Again\n- https://example.org",
    })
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
        "m.new_content": expect.objectContaining({ msgtype: "m.text", body: "Q1 · Deploy now?" }),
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
