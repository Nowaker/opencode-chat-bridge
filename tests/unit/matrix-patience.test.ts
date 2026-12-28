import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { LeftForNextStart, patiently, TooLate, type Patience } from "../../connectors/matrix-patience"
import { RelayError } from "../../src/relay/client"

const away = new RelayError("relay /v1/inbound: refused")
const broken = new RelayError("relay /v1/inbound: HTTP 500 internal error", 500)
const refused = new RelayError("relay /v1/inbound: HTTP 400 invalid inbound", 400)

/** A request that ends as listed, one after the other, and what was said about it. */
function setup(outcomes: unknown[], options: Partial<Patience> = {}) {
  const steps: string[] = []
  const ending = new AbortController()
  const patience: Patience = {
    delaysMs: [0, 0], untilMs: Infinity, ending: ending.signal,
    failed: (summary) => { steps.push(summary) },
    waiting: async () => { steps.push("waiting") },
    ...options,
  }
  const request = async () => {
    const outcome = outcomes.shift()
    steps.push("try")
    if (outcome instanceof Error) throw outcome
    return outcome
  }
  return { steps, ending, done: () => patiently(request, patience) }
}

describe("a request that has to go through", () => {
  afterEach(() => { setSystemTime() })
  test("is made again for as long as whoever is asked is away, which is said once", async () => {
    const { steps, done } = setup([away, away, away, away, away, "there"])
    expect(await done()).toBe("there")
    expect(steps).toEqual(["try", away.message, "try", "try", "waiting", "try", "try", "try"])
  })

  test("is not made after its time: not once more, and not at all when what comes before it took too long", async () => {
    setSystemTime(1_000)
    const again = setup([away, "too late"], { untilMs: 2_000, failed: () => { setSystemTime(2_001) } })
    expect(await again.done().catch((error: unknown) => error)).toBeInstanceOf(TooLate)
    expect(again.steps).toEqual(["try"])
    setSystemTime(1_000)
    const first = setup(["too late"], { untilMs: 2_000, before: async () => { setSystemTime(2_001) } })
    expect(await first.done().catch((error: unknown) => error)).toBeInstanceOf(TooLate)
    expect(first.steps).toEqual([])
  })

  test("waits no longer for its next try than it has time", async () => {
    // A try in the last millisecond is still in time.
    const { done } = setup(Array(50).fill(away), { delaysMs: [3_600_000], untilMs: Date.now() + 20 })
    expect(await done().catch((error: unknown) => error)).toBeInstanceOf(TooLate)
  })

  test("gets only a few tries when it fails there, and one when it is refused", async () => {
    const failing = setup([broken, away, broken, broken, "there"])
    expect(await failing.done().catch((error: unknown) => error)).toBe(broken)
    expect(failing.steps.filter((step) => step === "try")).toHaveLength(4)
    const unwanted = setup([refused, "there"])
    expect(await unwanted.done().catch((error: unknown) => error)).toBe(refused)
    expect(unwanted.steps).toEqual(["try", refused.message])
  })

  test("gets only a few tries in all when nothing may wait for it", async () => {
    const { steps, done } = setup([away, broken, away, "there"], { few: true })
    expect(await done().catch((error: unknown) => error)).toBe(away)
    expect(steps.filter((step) => step === "try")).toHaveLength(3)
  })

  test("waits as long as a rate limit asks for", async () => {
    const limited = Object.assign(new Error("Too Many Requests"), { statusCode: 429, errcode: "M_LIMIT_EXCEEDED", retryAfterMs: 50 })
    const { done } = setup([limited, "there"])
    const before = performance.now()
    expect(await done()).toBe("there")
    expect(performance.now() - before).toBeGreaterThanOrEqual(49)
  })

  test("is tried once more when the connector stops during a pause, and then left for the next start", async () => {
    for (const last of ["there", away, refused]) {
      const { steps, ending, done } = setup([away, last, "too late"], { delaysMs: [3_600_000], failed: () => { setImmediate(() => ending.abort()) } })
      const result = await done().catch((error: unknown) => error)
      if (last === "there") expect(result).toBe("there")
      else expect(result).toBeInstanceOf(LeftForNextStart)
      expect(steps).toEqual(["try", "try"])
    }
  })
})
