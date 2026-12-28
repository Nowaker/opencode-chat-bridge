/**
 * Requests that are made again until they go through, so that a restart of the relay or the homeserver costs a message
 * time and nothing else.
 */
import { setTimeout as sleep } from "node:timers/promises"
import { errorSummary, failureKind } from "./matrix-errors"
import { rateLimitMs } from "./matrix-rooms"

/** The connector stops before this is done, so the next start gets it again. */
export class LeftForNextStart extends Error {
  constructor() {
    super("left for the next start")
  }
}

/** Waits, but not once the connector stops. */
export async function pause(ms: number, ending: AbortSignal): Promise<void> {
  await sleep(ms, undefined, { signal: ending }).catch(() => {})
}

export interface Patience {
  /** The pauses between the tries. One that fails gets no more tries than that; whoever is away is asked again after each last pause. */
  readonly delaysMs: readonly number[]
  /** When to give up on whoever is away. */
  readonly untilMs: number
  /** The connector stops: no more pauses, and what still fails is left for the next start. */
  readonly ending: AbortSignal
  /** Told of a failure, unless it is the same as the one before it. */
  failed(summary: string): void
  /** Called once, when whoever is asked is still away after all pauses. */
  waiting?(): Promise<void>
}

/** Makes a request until it goes through, or throws its last error when there is no point in going on. */
export async function patiently<T>(request: () => Promise<T>, patience: Patience): Promise<T> {
  const { delaysMs, untilMs, ending } = patience
  const tries = { away: 0, failed: 0 }
  let last = ""
  for (;;) {
    try {
      return await request()
    } catch (error) {
      const summary = errorSummary(error)
      if (summary !== last) patience.failed(summary)
      last = summary
      if (ending.aborted) throw new LeftForNextStart()
      const kind = failureKind(error)
      if (kind === "refused" || (kind === "failed" && tries.failed === delaysMs.length) || (kind === "away" && Date.now() >= untilMs)) throw error
      const tried = tries[kind]++
      if (tried === delaysMs.length) await patience.waiting?.()
      await pause(Math.max(delaysMs[tried] ?? delaysMs.at(-1) ?? 0, rateLimitMs(error) ?? 0), ending)
    }
  }
}
