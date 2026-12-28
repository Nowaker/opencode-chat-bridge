/**
 * The connector's place in the conversation: the sync position the next start
 * goes on from.
 *
 * matrix-bot-sdk stores a sync's position before it processes that sync, and
 * never waits for the handlers of its events. A message still on its way to the
 * relay when the connector ended lay behind the stored place, so no later start
 * saw it. In relay mode the place is stored only once everything before it is
 * done. What comes twice after that counts once: the relay knows each event by
 * its id.
 */
import { LogService, SimpleFsStorageProvider } from "matrix-bot-sdk"
import { TypingAwareClient } from "./matrix-typing"

/** The most a homeserver has to give at once, and where a room's gap is given up as endless. */
const PAGE_EVENTS = 100
const MAX_PAGES = 50
/** The waits before older events are asked for again; the last one repeats. */
const RETRY_MS = [1_000, 3_000, 10_000, 30_000]

export class SettledPlace extends SimpleFsStorageProvider {
  private newest = 0
  private stored = 0

  /** `settled`: whether everything handed out so far is done, as soon as that is known. */
  constructor(filename: string, private readonly settled: () => Promise<boolean>) {
    super(filename)
  }

  override setSyncToken(place: string | null): void {
    const turn = ++this.newest
    this.settled().then((done) => {
      if (!done || turn < this.stored) return
      super.setSyncToken(place)
      this.stored = turn
    }).catch((error) => LogService.error("SettledPlace", "The place could not be stored; the next one will be tried:", error))
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function refused(error: unknown): boolean {
  const status = isRecord(error) ? error.statusCode : undefined
  return typeof status === "number" && status >= 400 && status < 500 && status !== 429
}

/** Hands out every event of its rooms, in order, and has its place stored only afterwards. */
export class CatchingUpClient extends TypingAwareClient {
  protected override persistTokenAfterSync = true
  private since = ""

  protected override doSync(token: string): Promise<unknown> {
    this.since = token
    return super.doSync(token)
  }

  protected override async processSync(
    raw: unknown,
    emitFn?: (emitEventType: string, ...payload: unknown[]) => Promise<unknown>,
  ): Promise<unknown> {
    const rooms = isRecord(raw) && isRecord(raw.rooms) ? raw.rooms.join : undefined
    if (this.since && isRecord(rooms)) {
      for (const [roomId, room] of Object.entries(rooms)) if (isRecord(room)) await this.complete(roomId, room.timeline)
    }
    return await super.processSync(raw, emitFn)
  }

  /**
   * A sync lists only a room's newest events, ten by default, and says
   * `limited` when there were more, as after the connector was off for a while.
   */
  private async complete(roomId: string, timeline: unknown): Promise<void> {
    if (!isRecord(timeline) || timeline.limited !== true || !Array.isArray(timeline.events)) return
    const missing: unknown[] = []
    let from = timeline.prev_batch
    for (let page = 0; typeof from === "string"; page++) {
      if (page === MAX_PAGES) {
        LogService.error("CatchingUpClient", `${roomId}: more than ${missing.length} events since the last sync; older ones are left out`)
        break
      }
      const answer = await this.olderEvents(roomId, from)
      if (Array.isArray(answer?.chunk)) missing.push(...answer.chunk)
      from = answer?.end === from ? undefined : answer?.end
    }
    timeline.events.unshift(...missing.reverse())
  }

  /** One page of what came between the last sync and `from`, newest first. Asks until it has an answer, as the sync itself does. */
  private async olderEvents(roomId: string, from: string): Promise<Record<string, unknown> | undefined> {
    for (let attempt = 0; ; attempt++) {
      try {
        const query = { dir: "b", from, to: this.since, limit: PAGE_EVENTS }
        const answer: unknown = await this.doRequest("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/messages`, query)
        return isRecord(answer) ? answer : undefined
      } catch (error) {
        LogService.error("CatchingUpClient", `${roomId}: older events could not be read: ${error instanceof Error ? error.message : String(error)}`)
        if (refused(error)) return undefined
        await Bun.sleep(RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)])
      }
    }
  }
}
