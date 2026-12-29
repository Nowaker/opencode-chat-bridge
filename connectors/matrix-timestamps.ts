const MAX_FUTURE_MS = 5 * 60_000

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Normalize before the SDK can copy an encrypted event into its decrypted form. */
export function stampEventTimes(events: unknown, arrivedMs: number, fallbacks?: Map<string, number>): void {
  if (!Array.isArray(events)) return
  for (const event of events) {
    if (!isRecord(event)) continue
    const id = typeof event.event_id === "string" ? event.event_id : undefined
    const previous = id === undefined ? undefined : fallbacks?.get(id)
    if (previous !== undefined) {
      event.origin_server_ts = previous
      continue
    }
    const sent = event.origin_server_ts
    if (typeof sent === "number" && Number.isSafeInteger(sent) && sent >= 0 && sent <= arrivedMs + MAX_FUTURE_MS) continue
    event.origin_server_ts = arrivedMs
    if (id !== undefined) fallbacks?.set(id, arrivedMs)
  }
}

/** Each joined room's timeline in a raw sync. */
export function timelines(raw: unknown): Array<[string, Record<string, unknown>]> {
  const rooms = isRecord(raw) && isRecord(raw.rooms) && isRecord(raw.rooms.join) ? raw.rooms.join : {}
  return Object.entries(rooms).flatMap(([roomId, room]): Array<[string, Record<string, unknown>]> =>
    isRecord(room) && isRecord(room.timeline) ? [[roomId, room.timeline]] : [])
}
