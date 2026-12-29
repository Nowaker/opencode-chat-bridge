import { failureKind, matrixRequestSummary } from "./matrix-errors"
import { rateLimitMs } from "./matrix-rooms"
import { CLOSED_GUESTS, CLOSED_HISTORY, creation, powerLevels, type RoomState } from "./matrix-sealed-policy"

interface UpgradeOptions {
  readonly bot: string
  readonly managed: (roomId: string) => boolean
  readonly configuredRooms?: readonly string[]
  readonly write: (roomId: string, type: string, content: Record<string, unknown>) => Promise<void>
  readonly log: (line: string) => void
  readonly now: () => number
}

const WRITE_SPACING_MS = 10_000

export class MatrixRoomUpgrades {
  private readonly attempted = new Set<string>()
  private nextWrite = -Infinity
  private writing = false

  constructor(private readonly options: UpgradeOptions) {}

  ready(): boolean {
    return !this.writing && this.options.now() >= this.nextWrite
  }

  async apply(roomId: string, state: RoomState, current: () => boolean): Promise<"settled" | "deferred" | "reread"> {
    const { bot, managed, write, log } = this.options
    const create = state.get("m.room.create")
    const made = creation(state)
    if ((!this.options.configuredRooms?.includes(roomId) && !managed(roomId)) || create?.sender !== bot || !made) return "settled"
    const settings = [
      ["m.room.history_visibility", CLOSED_HISTORY, "history_visibility", "joined"],
      ["m.room.guest_access", CLOSED_GUESTS, "guest_access", "forbidden"],
      ["m.room.power_levels", { invite: 100 }, "invite", 100],
    ] as const
    for (const [type, replacement, field, wanted] of settings) {
      const old = state.get(type)
      const value = old?.content[field]
      if (value === wanted || (field === "invite" && typeof value === "number" && Number.isSafeInteger(value) && value > 100)) continue
      const key = JSON.stringify([roomId, type])
      if (this.attempted.has(key)) continue
      if (!current()) return "deferred"
      if (old && old.sender !== bot) {
        this.attempted.add(key)
        log(`[ROOMS] left ${type} in ${roomId} unchanged: not set by the bot`)
        continue
      }
      if (field === "invite" && old && !powerLevels(old.content, made)) {
        this.attempted.add(key)
        log(`[ROOMS] left ${type} in ${roomId} unchanged: unreadable power levels`)
        continue
      }
      if (!this.ready()) return "deferred"
      const content = field === "invite"
        ? { ...(old?.content ?? (made.version === 12 ? {} : { users: { [bot]: 100 } })), ...replacement }
        : replacement
      this.writing = true
      this.nextWrite = this.options.now() + WRITE_SPACING_MS
      try {
        await write(roomId, type, content)
      } catch (error) {
        const wait = rateLimitMs(error)
        if (wait !== null) {
          this.nextWrite = Math.max(this.nextWrite, this.options.now() + wait)
          log(`[ROOMS] hardening rate limited; waiting at least ${Math.ceil(wait / 1_000)} s`)
          return "deferred"
        }
        const reason = matrixRequestSummary(error)
        if (failureKind(error) === "away") {
          log(`[ROOMS] hardening deferred for ${roomId}${reason ? `: ${reason}` : ""}`)
          return "deferred"
        }
        log(`[ROOMS] could not harden ${type} in ${roomId}${reason ? `: ${reason}` : ""}`)
      } finally {
        this.writing = false
      }
      this.attempted.add(key)
      return "reread"
    }
    return "settled"
  }
}
