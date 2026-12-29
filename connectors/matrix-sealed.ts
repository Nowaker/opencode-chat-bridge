import { affectsSeal, record, RoomState, sealedRoom, SPACE_STATE_UNKNOWN } from "./matrix-sealed-policy"
import { matrixRequestSummary } from "./matrix-errors"
import type { MatrixRoomUpgrades } from "./matrix-room-upgrades"

const MAX_SYNC_AGE_MS = 45_000
const FINAL_ROOM_READ_MS = 2_500

interface SyncTime {
  readonly wall: number
  readonly mono: number
  readonly epoch: number
}

interface RoomRead {
  state?: RoomState
  reason?: string
  upgradeDeferred?: boolean
}

interface SealOptions {
  readonly bot: string
  readonly owners: readonly string[]
  readonly rooms: readonly string[]
  readonly read: (roomId: string, timeoutMs?: number) => Promise<unknown>
  readonly upgrade?: Pick<MatrixRoomUpgrades, "apply" | "ready">
  readonly wall: () => number
  readonly mono: () => number
  readonly log?: (line: string) => void
}

export class MatrixSeals {
  private rooms: ReadonlySet<string>
  private space: string | null = null
  private readonly reads = new Map<string, RoomRead>()
  private readonly pending = new Map<string, Promise<void>>()
  private readonly reported = new Map<string, true | string>()
  private readonly outside = new Set<string>()
  private joining: string[] = []
  private epoch = 0
  private lastWall = -Infinity
  private lastMono = -Infinity
  private completed: SyncTime | undefined
  private processing: ReturnType<typeof Promise.withResolvers<void>> | undefined

  constructor(private readonly options: SealOptions) {
    this.rooms = new Set(options.rooms)
  }

  targets(rooms: readonly string[], space: string | null): void {
    const next = new Set([...this.options.rooms, ...rooms])
    if (space !== this.space) {
      if (this.space) this.reads.delete(this.space)
      if (space) this.reads.delete(space)
    }
    for (const roomId of this.rooms) {
      if (next.has(roomId)) continue
      this.reported.delete(roomId)
      if (roomId !== space) this.reads.delete(roomId)
    }
    this.rooms = next
    this.space = space
    this.refresh()
  }

  syncStarted(): SyncTime {
    const wall = this.options.wall()
    const mono = this.options.mono()
    if (!Number.isFinite(wall) || !Number.isFinite(mono) || wall < this.lastWall || mono < this.lastMono) this.syncFailed()
    if (this.completed && !this.within(this.completed, { wall, mono, epoch: this.epoch })) {
      this.completed = undefined
      this.reads.clear()
    }
    this.lastWall = wall
    this.lastMono = mono
    return { wall, mono, epoch: this.epoch }
  }

  syncReceived(raw: unknown): void {
    this.processing ??= Promise.withResolvers<void>()
    this.joining = []
    const rooms = record(raw) ? raw.rooms : undefined
    if (rooms === undefined) return
    if (!record(rooms)) {
      this.syncFailed()
      return
    }
    for (const [section, changes] of Object.entries(rooms)) {
      if (changes === undefined) continue
      if (!record(changes)) {
        this.syncFailed()
        return
      }
      for (const [roomId, room] of Object.entries(changes)) {
        if (section !== "join") this.outside.add(roomId)
        else if (this.outside.has(roomId)) this.joining.push(roomId)
        if (section !== "join" || !record(room) || [room.state, room.state_after, room["org.matrix.msc4222.state_after"], room.timeline].some((batch) =>
          batch !== undefined && (!record(batch) || batch.limited === true || !Array.isArray(batch.events) ||
            batch.events.some((event) => affectsSeal(event, this.reads.get(roomId)?.state))),
        )) this.reads.delete(roomId)
      }
    }
  }

  syncFailed(): void {
    this.epoch++
    this.completed = undefined
    this.reads.clear()
    this.joining = []
    this.finishProcessing()
  }

  syncProcessed(start: SyncTime): void {
    const now = this.syncStarted()
    if (start.epoch === now.epoch && this.within(start, now)) {
      this.completed = start
      for (const roomId of this.joining) this.outside.delete(roomId)
    }
    this.finishProcessing()
    this.refresh()
    this.reportSettled()
  }

  private finishProcessing(): void {
    this.processing?.resolve()
    this.processing = undefined
  }

  allows(roomId: string): boolean {
    if (!this.fresh() || !this.rooms.has(roomId) || roomId === this.space) return false
    return this.verdict(roomId) === true
  }

  private verdict(roomId: string): true | string | undefined {
    if (this.outside.has(roomId)) return "the bot is not joined"
    const read = this.reads.get(roomId)
    if (!read?.state) return read?.reason
    const space = this.space ? this.reads.get(this.space) : undefined
    const answer = sealedRoom(read.state, {
      bot: this.options.bot, owners: this.options.owners, spaceId: this.space,
      space: space?.state,
    })
    if (answer === SPACE_STATE_UNKNOWN) {
      if (space?.reason) return `in the relay Space, ${space.reason}`
      if (this.space && this.outside.has(this.space)) return answer
      return undefined
    }
    return answer
  }

  /** The same full reads must still be current after the SDK prepares ciphertext. */
  beforeEncryption(roomId: string) {
    const room = this.reads.get(roomId)?.state
    const spaceId = room?.get("m.room.join_rules")?.content.join_rule === "restricted" ? this.space : null
    const space = spaceId ? this.reads.get(spaceId)?.state : undefined
    const stillSealed = () => room !== undefined && room === this.reads.get(roomId)?.state &&
      (!spaceId || (spaceId === this.space && space === this.reads.get(spaceId)?.state)) && this.allows(roomId)
    return {
      stillSealed,
      readCurrent: async (deadline?: AbortSignal): Promise<boolean> => {
        if (deadline?.aborted || !stillSealed()) return false
        const stopped = Promise.withResolvers<null>()
        const stop = () => stopped.resolve(null)
        const timer = setTimeout(stop, FINAL_ROOM_READ_MS)
        deadline?.addEventListener("abort", stop, { once: true })
        try {
          const current = RoomState.parse(await Promise.race([this.options.read(roomId, FINAL_ROOM_READ_MS), stopped.promise]))
          return current !== null && sealedRoom(current, {
            bot: this.options.bot, owners: this.options.owners, spaceId, space,
          }) === true
        } catch {
          return false
        } finally {
          clearTimeout(timer)
          deadline?.removeEventListener("abort", stop)
        }
      },
    }
  }

  advertised(): string[] {
    return [...this.rooms].filter((room) => this.allows(room))
  }

  async waitForReads(): Promise<void> {
    if (!this.pending.size) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const expired = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), 1_000) })
    try {
      while (this.pending.size) {
        const settled = await Promise.race([Promise.all(this.pending.values()).then(() => true), expired])
        if (!settled) return
      }
    } finally {
      clearTimeout(timer)
    }
  }

  private within(start: SyncTime, now: SyncTime): boolean {
    return now.wall >= start.wall && now.mono >= start.mono && now.wall - start.wall <= MAX_SYNC_AGE_MS && now.mono - start.mono <= MAX_SYNC_AGE_MS
  }

  private fresh(): boolean {
    const now = this.syncStarted()
    return this.completed !== undefined && this.within(this.completed, now)
  }

  private refresh(): void {
    if (this.processing || !this.fresh()) return
    const targets = this.space ? new Set([...this.rooms, this.space]) : this.rooms
    let refreshDeferred = this.options.upgrade?.ready() === true
    for (const roomId of targets) {
      if (this.outside.has(roomId) || this.pending.has(roomId)) continue
      const previous = this.reads.get(roomId)
      if (previous?.state) {
        if (!previous.upgradeDeferred || !refreshDeferred) continue
        refreshDeferred = false
      }
      const read: RoomRead = {}
      this.reads.set(roomId, read)
      const ready = Promise.withResolvers<void>()
      this.pending.set(roomId, ready.promise)
      void this.read(roomId, read).then(ready.resolve, ready.reject)
    }
  }

  private async read(roomId: string, read: RoomRead): Promise<void> {
    const current = () => this.fresh() && this.reads.get(roomId) === read
    try {
      for (;;) {
        const state = RoomState.parse(await this.options.read(roomId))
        while (this.processing && current()) await this.processing.promise
        if (!current()) return
        if (!state) {
          read.reason = "its state could not be read"
          return
        }
        const upgrade = this.options.upgrade ? await this.options.upgrade.apply(roomId, state, () => !this.processing && current()) : undefined
        if (upgrade === "reread") {
          if (!current()) return
          continue
        }
        while (this.processing && current()) await this.processing.promise
        if (current()) {
          read.state = state
          read.upgradeDeferred = upgrade === "deferred"
        }
        return
      }
    } catch (error) {
      while (this.processing && current()) await this.processing.promise
      if (current()) {
        const summary = matrixRequestSummary(error)
        read.reason = summary ? `its state could not be read: ${summary}` : "its state could not be read"
      }
    } finally {
      this.pending.delete(roomId)
      if (this.reads.get(roomId) !== read) this.refresh()
      this.reportSettled()
    }
  }

  private reportSettled(): void {
    if (!this.options.log || !this.fresh()) return
    for (const room of this.rooms) {
      if (room === this.space) continue
      const answer = this.verdict(room)
      if (answer === undefined || this.reported.get(room) === answer) continue
      this.reported.set(room, answer)
      this.options.log(answer === true ? `titles on in ${room}` : `no titles in ${room}: ${answer}`)
    }
  }
}
