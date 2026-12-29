/**
 * The connector's place in the conversation: the sync position the next start
 * goes on from.
 *
 * matrix-bot-sdk stores a sync's position before it processes that sync, and
 * never waits for the handlers of its events. A message still on its way to the
 * relay when the connector ended lay behind the stored place, so no later start
 * saw it. In relay mode the place is stored only once everything before it is
 * dealt with: the relay has it, or its room was told that it was not passed on.
 *
 * After a crash the relay can therefore get an event twice. It prompts nobody
 * twice for one event id, but looks for an answer first: a typed `Q5 2` that was
 * a prompt while there was no question 5 counts as its answer the second time.
 */
import { existsSync, readFileSync, renameSync } from "node:fs"
import { LogService, MemoryStorageProvider, type MatrixClient } from "matrix-bot-sdk"
import { writePrivateFileAtomically } from "./matrix-auth"
import { LeftForNextStart } from "./matrix-patience"
import { TypingAwareClient } from "./matrix-typing"
import type { MatrixSeals } from "./matrix-sealed"

/** The most events asked for at once, and how many of a gap are read. */
const PAGE_EVENTS = 100
const MAX_GAP_EVENTS = 5_000
/** How often a sync the library cannot process is asked for before its messages are given out without it. */
const SYNC_TRIES = 5

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** What this file holds, or nothing. One that cannot be read is kept for a look. */
function savedIn(filename: string): Record<string, unknown> {
  if (!existsSync(filename)) return {}
  try {
    const saved: unknown = JSON.parse(readFileSync(filename, "utf8"))
    return isRecord(saved) ? saved : {}
  } catch (error) {
    const aside = `${filename}.unreadable-${Date.now()}`
    renameSync(filename, aside)
    LogService.error("SettledPlace", `The place could not be read, so this start has none. Its file is now ${aside}:`, error)
    return {}
  }
}

/**
 * Keeps the place in the file where matrix-bot-sdk's own storage keeps it, so an older connector finds it too. That
 * storage writes over the file, which a full disk or a crash can leave half written; here the old one stays until the new
 * one is whole.
 *
 * Until there is a place, the file holds the time of the first start. A later one would otherwise take what was written
 * since then for older than itself.
 */
export class SettledPlace extends MemoryStorageProvider {
  /** When the connector first started without a place, unless there is one. */
  readonly firstStartMs: number | undefined
  private newest = 0
  private stored = 0

  /** `settled`: whether everything handed out so far is done, as soon as that is known. */
  constructor(private readonly filename: string, private readonly settled: () => Promise<boolean>) {
    super()
    const { syncToken, firstStartMs } = savedIn(filename)
    if (typeof syncToken === "string" && syncToken) {
      super.setSyncToken(syncToken)
      return
    }
    super.setSyncToken(null)
    this.firstStartMs = typeof firstStartMs === "number" ? firstStartMs : Date.now()
    if (this.firstStartMs !== firstStartMs) writePrivateFileAtomically(filename, JSON.stringify({ syncToken: null, firstStartMs: this.firstStartMs }))
  }

  override setSyncToken(place: string | null): void {
    const turn = ++this.newest
    this.settled().then((done) => {
      if (!done || turn < this.stored) return
      if (place !== this.getSyncToken()) writePrivateFileAtomically(this.filename, JSON.stringify({ syncToken: place }))
      super.setSyncToken(place)
      this.stored = turn
    }).catch((error) => LogService.error("SettledPlace", "The place could not be stored; the next one will be tried:", error))
  }
}

/** What a sync left out of a room: the events after the place it was asked from, `to`, and before the ones it lists, `from`. */
export interface Gap {
  readonly from: string | undefined
  readonly to: string
  /** The first event the sync lists. */
  readonly next: unknown
}

/**
 * A sync lists only a room's newest events, ten by default, and says `limited` when there were more, as after the
 * connector was off for a while. This reads the others, oldest first. `whole` is false when some are missing: the
 * homeserver would not give them, or there were too many. `ask` makes a request until it goes through, or throws.
 */
export async function readGap(
  client: MatrixClient, roomId: string, gap: Gap, ask: (request: () => Promise<unknown>) => Promise<unknown>,
): Promise<{ events: unknown[]; whole: boolean }> {
  const newestFirst: unknown[] = []
  let from = gap.from
  while (from !== undefined && newestFirst.length < MAX_GAP_EVENTS) {
    const query = { dir: "b", from, to: gap.to, limit: PAGE_EVENTS }
    let answer: unknown
    try {
      answer = await ask(() => client.doRequest("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/messages`, query))
    } catch (error) {
      if (error instanceof LeftForNextStart) throw error
      break
    }
    if (!isRecord(answer) || !Array.isArray(answer.chunk)) break
    newestFirst.push(...answer.chunk)
    if (newestFirst.length > MAX_GAP_EVENTS) break
    if (typeof answer.end !== "string") return { events: newestFirst.reverse(), whole: true }
    // An answer that leads nowhere is no end.
    from = answer.end === from ? undefined : answer.end
  }
  return { events: newestFirst.slice(0, MAX_GAP_EVENTS).reverse(), whole: false }
}

/** Each joined room's timeline in a raw sync. */
function timelines(raw: unknown): Array<[string, Record<string, unknown>]> {
  const rooms = isRecord(raw) && isRecord(raw.rooms) && isRecord(raw.rooms.join) ? raw.rooms.join : {}
  return Object.entries(rooms).flatMap(([roomId, room]): Array<[string, Record<string, unknown>]> =>
    isRecord(room) && isRecord(room.timeline) ? [[roomId, room.timeline]] : [])
}

/** Has its place stored only after a sync was processed, and goes behind no sync that was not. */
export class CatchingUpClient extends TypingAwareClient {
  protected override persistTokenAfterSync = true
  override syncingTimeout = 15_000
  seals?: MatrixSeals
  private sealSyncStart?: ReturnType<MatrixSeals["syncStarted"]>
  /** Told of each room's gap before the events behind it are given out. */
  gapFound?: (roomId: string, gap: Gap) => void
  /** Given a room's events when the library cannot process their sync. */
  unprocessed?: (roomId: string, events: readonly unknown[]) => void
  /** Each sync waits for this before it is asked for. */
  roomForMore?: () => Promise<void>
  /** Whether the sync being given out, or else the last one, was processed. If not, it comes again. */
  handedOut: Promise<boolean> = Promise.resolve(true)
  private position = ""
  private failures = 0

  protected override async doSync(token: string): Promise<unknown> {
    // The library goes on behind a sync it could not process.
    if (this.failures === 0) this.position = token
    await this.roomForMore?.()
    this.sealSyncStart = this.seals?.syncStarted()
    try {
      const raw = await super.doSync(this.position)
      // It would also go on from nowhere, and that would be stored.
      if (!isRecord(raw) || typeof raw.next_batch !== "string" || !raw.next_batch) throw new Error("a sync was answered without a new place")
      this.seals?.syncReceived(raw)
      return raw
    } catch (error) {
      this.seals?.syncFailed()
      throw error
    }
  }

  protected override async processSync(
    raw: unknown,
    emitFn?: (emitEventType: string, ...payload: unknown[]) => Promise<unknown>,
  ): Promise<unknown> {
    const processed = Promise.withResolvers<boolean>()
    this.handedOut = processed.promise
    try {
      if (this.position) {
        for (const [roomId, timeline] of timelines(raw)) {
          if (timeline.limited !== true) continue
          const from = typeof timeline.prev_batch === "string" ? timeline.prev_batch : undefined
          this.gapFound?.(roomId, { from, to: this.position, next: Array.isArray(timeline.events) ? timeline.events[0] : undefined })
        }
      }
      const result = await super.processSync(raw, emitFn)
      if (this.sealSyncStart) this.seals?.syncProcessed(this.sealSyncStart)
      this.failures = 0
      processed.resolve(true)
      return result
    } catch (error) {
      this.seals?.syncFailed()
      if (++this.failures < SYNC_TRIES) {
        processed.resolve(false)
        throw error
      }
      LogService.error("CatchingUpClient", "A sync could not be processed again and again. Its messages are given out without the library:", error)
      for (const [roomId, { events }] of timelines(raw)) if (Array.isArray(events)) this.unprocessed?.(roomId, events)
      this.failures = 0
      processed.resolve(true)
      return undefined
    }
  }
}
