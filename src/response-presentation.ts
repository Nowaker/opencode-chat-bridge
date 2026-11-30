import { getConfig } from "./config"
import { removeDocMarkers, removeImageMarkers, sanitizeServerPaths } from "./session-utils"
import { formatInTextTimes } from "./vendor/in-text-time/plain-text"

export function cleanACPResponse(text: string, attachments: "images" | "images-and-documents" = "images"): string {
  const withoutImages = removeImageMarkers(text, "preserve")
  const body = attachments === "images-and-documents" ? removeDocMarkers(withoutImages, "preserve") : withoutImages
  // Drop leading blank lines, not the indentation that makes a first line code.
  return sanitizeServerPaths(body.trimEnd().replace(/^(?:[^\S\r\n]*(?:\r\n|[\r\n]))+/u, ""))
}

export function presentACPResponse(text: string, origin: "fresh" | "history"): string {
  const now = Date.now()
  return formatInTextTimes(text, {
    timeZone: getConfig().responseTimeZone,
    now,
    createdAt: origin === "fresh" ? now : undefined,
  })
}
