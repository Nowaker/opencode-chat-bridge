/**
 * Received typing: when the owner starts and stops typing in an allowlisted
 * room, as Matrix reports it in the same /sync the client already runs.
 *
 * The homeserver puts `m.typing` in each joined room's `ephemeral` events: the
 * room's whole current typist set (`content.user_ids`), sent only when that set
 * changes. matrix-bot-sdk's `processSync` ignores `ephemeral`, so
 * `TypingAwareClient` reads it before handing the same response on. There is
 * no second /sync and no change to the SDK. Typing is live only: the server
 * keeps no history of it, and the owner's client sends it only while their
 * "Send typing notifications" setting is on.
 */
import { MatrixClient } from "matrix-bot-sdk"
import { RelayError } from "../src/relay/client"
import type { TypingRequest, TypingWatermark } from "../src/relay/types"
import { stampEventTimes, timelines } from "./matrix-timestamps"

/** A report the relay has not taken by then is given up. */
const REPORT_LIFETIME_MS = 10 * 60_000

export type TypingState = "start" | "stop"

export interface TypingTransition {
  roomId: string
  sender: string
  state: TypingState
  /** They may have begun before observation did: the real start is unknown. */
  partial?: true
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const strings: string[] = []
  for (const item of value) {
    if (typeof item !== "string") return null
    strings.push(item)
  }
  return strings
}

/** Each joined room's typist set in a raw /sync response; a malformed entry is skipped, never thrown on. */
export function typingSets(raw: unknown): Map<string, string[]> {
  const sets = new Map<string, string[]>()
  const rooms = isRecord(raw) ? raw.rooms : undefined
  const join = isRecord(rooms) ? rooms.join : undefined
  if (!isRecord(join)) return sets
  for (const [roomId, room] of Object.entries(join)) {
    const ephemeral = isRecord(room) ? room.ephemeral : undefined
    const events = isRecord(ephemeral) ? ephemeral.events : undefined
    if (!Array.isArray(events)) continue
    for (const event of events) {
      if (!isRecord(event) || event.type !== "m.typing") continue
      const content = event.content
      const ids = isRecord(content) ? stringList(content.user_ids) : null
      if (ids === null) continue
      // Several in one response: the last is the room's current set.
      sets.set(roomId, [...new Set(ids)])
    }
  }
  return sets
}

/** Turns typist sets into start/stop transitions for the senders `watched` accepts. */
export class TypingTransitions {
  private readonly typing = new Map<string, Set<string>>()

  constructor(private readonly watched: (roomId: string, sender: string) => boolean) {}

  /** `underway`: whoever is new in this set may have been typing before anyone watched. */
  apply(roomId: string, userIds: readonly string[], underway: boolean): TypingTransition[] {
    const now = new Set(userIds.filter((sender) => this.watched(roomId, sender)))
    const before = this.typing.get(roomId) ?? new Set<string>()
    this.typing.set(roomId, now)
    const transitions: TypingTransition[] = []
    for (const sender of now) {
      if (!before.has(sender)) transitions.push({ roomId, sender, state: "start", ...(underway ? { partial: true } : {}) })
    }
    for (const sender of before) if (!now.has(sender)) transitions.push({ roomId, sender, state: "stop" })
    return transitions
  }
}

export interface TypingForwarding {
  /** This connector run: every transition names it, so the relay can tell runs apart. */
  stream: string
  /** The bot's own user id: its typing never counts. */
  botUserId: string
  rooms: readonly string[]
  users: readonly string[]
  /** The allowlists: whether `sender` in `roomId` may be observed. */
  allowed(roomId: string, sender: string): boolean
  /** Delivers one transition; it is not called again until this settles. */
  send(request: TypingRequest): Promise<void>
  /** A send failed. */
  failed(error: unknown): void
  /** The wait before a failed send is tried again. */
  pause(): Promise<void>
  now(): number
}

/** A message on its way to the relay, and the transitions handed out before it. */
export interface TypingFence {
  /** The last transition of its room and sender before it. */
  watermark?: TypingWatermark
  /** Waits until the relay has them or they were given up, at most `timeoutMs`. */
  passed(timeoutMs: number): Promise<void>
}

/**
 * Forwards received typing to the relay, in order. Each transition is
 * numbered per room and sender within this run (`reset` is 0, then 1, 2, ...)
 * and sent only after the previous one settled. One that fails is sent again
 * until the relay takes it, so a relay that restarts misses nothing. After
 * `REPORT_LIFETIME_MS`, or when the relay refuses it for good, it is given up,
 * and the relay sees the gap in `seq`.
 *
 * A message waits at its `fence` for the transitions before it, each time it
 * is tried, so in the usual case the relay has them all. When a send is slow
 * the message goes on anyway, and the relay, missing a transition the
 * watermark names, knows that its typing is not complete yet.
 */
export class TypingForwarder {
  private readonly transitions: TypingTransitions
  private readonly seqs = new Map<string, number>()
  /** Rooms whose observation began: each got a `reset` for every user. */
  private readonly observed = new Set<string>()
  /** Each room's last typist set, allowed or not: a room may be allowed only after the sync that named it. */
  private readonly lastSets = new Map<string, readonly string[]>()
  private firstSync = true
  /** Handed out and not settled, oldest first. */
  private readonly pending: TypingRequest[] = []
  private tail: Promise<void> = Promise.resolve()

  constructor(private readonly options: TypingForwarding) {
    this.transitions = new TypingTransitions((roomId, sender) => sender !== options.botUserId && options.allowed(roomId, sender))
  }

  /** Observation (re)starts now: a `reset` for every room and sender. */
  start(): void {
    for (const roomId of this.options.rooms) this.watch(roomId)
  }

  /**
   * Observation of a room that became allowed after `start` (a room of the
   * relay's registry) begins now: a `reset` for every sender it allows there,
   * once, as `start` gives a configured room. Without it this run's first
   * transition there would follow the previous run's numbering, and the relay
   * would count the next input in that room as a break.
   */
  watch(roomId: string): void {
    if (this.observed.has(roomId)) return
    const senders = this.options.users.filter((sender) => this.options.allowed(roomId, sender))
    if (senders.length === 0) return
    this.observed.add(roomId)
    const observedAt = this.options.now()
    for (const sender of senders) this.enqueue({ roomId, sender, state: "reset" }, observedAt)
    this.report(roomId, this.lastSets.get(roomId) ?? [], true, observedAt)
  }

  /**
   * Every typist set of the sync about to be processed. A set is sent only
   * when it changes, so someone who is typing in the first one of this run may
   * have begun before it; from then on a start is seen as it happens.
   */
  sync(sets: ReadonlyMap<string, readonly string[]>): void {
    const observedAt = this.options.now()
    for (const [roomId, userIds] of sets) {
      // A room allowed since start whose typing arrives before the room sync names it.
      this.watch(roomId)
      this.lastSets.set(roomId, userIds)
      this.report(roomId, userIds, this.firstSync, observedAt)
    }
    this.firstSync = false
  }

  /** When the oldest transition the relay has not taken yet was observed. */
  oldestMs(): number | undefined {
    return this.pending[0]?.observedAt
  }

  fence(roomId: string, sender: string): TypingFence {
    const seq = this.seqs.get(key(roomId, sender))
    const before = this.tail
    return {
      ...(seq === undefined ? {} : { watermark: { stream: this.options.stream, seq } }),
      passed: async (timeoutMs) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs) })
        try {
          await Promise.race([before, timeout])
        } finally {
          clearTimeout(timer)
        }
      },
    }
  }

  private report(roomId: string, userIds: readonly string[], underway: boolean, observedAt: number): void {
    for (const transition of this.transitions.apply(roomId, userIds, underway)) this.enqueue(transition, observedAt)
  }

  private enqueue(transition: { roomId: string; sender: string; state: TypingRequest["state"]; partial?: true }, observedAt: number): void {
    const id = key(transition.roomId, transition.sender)
    const seq = transition.state === "reset" ? 0 : (this.seqs.get(id) ?? 0) + 1
    this.seqs.set(id, seq)
    const request: TypingRequest = { route: "matrix", ...transition, observedAt, stream: this.options.stream, seq }
    this.pending.push(request)
    this.tail = this.tail.then(() => this.deliver(request)).then(() => { this.pending.shift() })
  }

  private async deliver(request: TypingRequest): Promise<void> {
    for (;;) {
      try {
        return await this.options.send(request)
      } catch (error) {
        this.options.failed(error)
        if (error instanceof RelayError && !error.retryable) return
        if (this.options.now() - request.observedAt >= REPORT_LIFETIME_MS) return
      }
      await this.options.pause()
    }
  }
}

function key(roomId: string, sender: string): string {
  return `${roomId}\u0000${sender}`
}

export interface SyncObserver {
  /** Every room's typist set in the sync about to be processed. */
  typing(sets: Map<string, string[]>): void
  /** `typing` threw. The sync is processed anyway: typing is a side channel. */
  failed(error: unknown): void
  /** The sync asked for at `askedMs` was processed: everything the homeserver had by then has been handed out. */
  synced(askedMs: number): void
}

/** A MatrixClient that also reports the typist sets of the sync it already makes, and how far that sync reached. */
export class TypingAwareClient extends MatrixClient {
  syncObserver: SyncObserver | null = null
  private askedMs = 0
  protected timestampFallbacks?: Map<string, number>

  protected override async doSync(token: string): Promise<unknown> {
    this.askedMs = Date.now()
    const raw = await super.doSync(token)
    const arrivedMs = Date.now()
    for (const [, timeline] of timelines(raw)) stampEventTimes(timeline.events, arrivedMs, this.timestampFallbacks)
    return raw
  }

  protected override async processSync(
    raw: unknown,
    emitFn?: (emitEventType: string, ...payload: unknown[]) => Promise<unknown>,
  ): Promise<unknown> {
    const observer = this.syncObserver
    try {
      observer?.typing(typingSets(raw))
    } catch (error) {
      observer?.failed(error)
    }
    const processed = await super.processSync(raw, emitFn)
    observer?.synced(this.askedMs)
    return processed
  }
}
