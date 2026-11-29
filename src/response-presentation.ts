import { getConfig } from "./config"
import { formatInTextTimes } from "./vendor/in-text-time/plain-text"

export function presentACPResponse(text: string, origin: "fresh" | "history"): string {
  const now = Date.now()
  return formatInTextTimes(text, {
    timeZone: getConfig().responseTimeZone,
    now,
    createdAt: origin === "fresh" ? now : undefined,
  })
}
