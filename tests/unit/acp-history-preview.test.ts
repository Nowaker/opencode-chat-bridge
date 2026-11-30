import { afterEach, beforeEach, expect, test } from "bun:test"
import { clearConfigCache } from "../../src/config"
import { formatACPHistoryPreview } from "../../src/response-presentation"

const previousZone = process.env.ACP_RESPONSE_TIME_ZONE

beforeEach(() => {
  process.env.ACP_RESPONSE_TIME_ZONE = "Asia/Tokyo"
  clearConfigCache()
})

afterEach(() => {
  if (previousZone === undefined) delete process.env.ACP_RESPONSE_TIME_ZONE
  else process.env.ACP_RESPONSE_TIME_ZONE = previousZone
  clearConfigCache()
})

test("mirror keeps the full raw preview when only localization exceeds the aggregate cap", () => {
  const heading = "Mirror update:\n"
  const instant = "2000-01-02T05:57Z"
  const filler = ["a", "b", "c", "d", "e"].map((letter) => ({ role: "user" as const, content: letter.repeat(700) }))
  const prefix = heading + filler.map(({ content }) => `User: ${content}\n`).join("") + "Assistant: "
  const ending = ` Reference: ${instant}. Keep this tail.`
  const content = "x".repeat(3999 - prefix.length - ending.length) + ending

  const preview = formatACPHistoryPreview(heading, [...filler, { role: "assistant", content }], "mirror")

  expect(preview).toBe(`${prefix}${content}\n`)
})

test("mirror clipping preserves earlier localized times and keeps a boundary timestamp raw", () => {
  const heading = "Mirror update:\n"
  const instant = "2000-01-02T05:57Z"
  const earlier = `Assistant: Earlier at 2000-01-02 14:57 GMT+9 (${instant}).\n`
  const filler = ["a", "b", "c", "d"].map((letter) => letter.repeat(800))
  const prefix = heading + earlier + filler.map((content) => `User: ${content}\n`).join("") + "Assistant: "
  const rawEnding = ` At ${instant}.`
  const rawLine = "x".repeat(3899 - prefix.length - rawEnding.length) + rawEnding

  const preview = formatACPHistoryPreview(heading, [
    { role: "assistant", content: `Earlier at ${instant}.` },
    ...filler.map((content) => ({ role: "user" as const, content })),
    { role: "assistant", content: `${rawLine} ${"y".repeat(160)}` },
  ], "mirror")

  expect(preview).toBe(prefix + rawLine + "\n... [mirror update truncated]")
})
