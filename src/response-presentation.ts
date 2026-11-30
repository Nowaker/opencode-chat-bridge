import { getConfig } from "./config"
import type { LoadedSessionHistoryItem } from "./acp-client"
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

type PreviewItem = Readonly<Pick<LoadedSessionHistoryItem, "role" | "content">>

const PREVIEW_LIMITS = {
  history: { max: 6000, cutoff: 5900, marker: "\n... [history truncated]" },
  mirror: { max: 4000, cutoff: 3900, marker: "\n... [mirror update truncated]" },
} as const

function previewLine(item: PreviewItem, max: number) {
  const raw = item.content.replace(/\s+/g, " ").trim()
  const original = raw.length > max ? raw.slice(0, max - 3) + "..." : raw
  const localized = item.role === "assistant"
    ? presentACPResponse(item.content, "history").replace(/\s+/g, " ").trim()
    : original
  const label = item.role === "user" ? "User" : item.role === "assistant" ? "Assistant" : "Tool"
  return {
    original: `${label}: ${original}\n`,
    displayed: `${label}: ${localized.length > max ? original : localized}\n`,
  }
}

export function formatACPHistoryPreview(
  heading: string,
  items: readonly PreviewItem[],
  mode: keyof typeof PREVIEW_LIMITS,
): string {
  const { max, cutoff, marker } = PREVIEW_LIMITS[mode]
  const lines = items.map((item) => previewLine(item, mode === "mirror" && item.role === "tool" ? 500 : 800))
  const preview = heading + lines.map((line) => line.displayed).join("")
  if (preview.length <= max) return preview
  const rawPreview = heading + lines.map((line) => line.original).join("")
  if (rawPreview.length <= max) return rawPreview

  let clipped = heading.slice(0, cutoff)
  for (const { original, displayed } of lines) {
    const remaining = cutoff - clipped.length
    if (remaining === 0) break
    // Never slice a localized time away from its UTC reference.
    clipped += displayed.length <= remaining ? displayed : original.slice(0, remaining)
  }
  return clipped.trimEnd() + marker
}
