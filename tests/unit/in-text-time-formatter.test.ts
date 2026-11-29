import { expect, test } from "bun:test"
import { formatInTextTimes } from "../../src/vendor/in-text-time/plain-text"

const chicago = {
  timeZone: "America/Chicago",
  createdAt: Date.parse("2026-11-29T05:58:00Z"),
  now: Date.parse("2026-11-29T05:59:00Z"),
} as const

test.each([
  {
    name: "renders both UTC spellings on the same local day without changing surrounding text",
    text: "🕒 Check at 05:57Z; deadline **2026-11-29T05:57Z**.",
    context: chicago,
    expected: "🕒 Check at 23:57 CST (05:57Z); deadline **23:57 CST (2026-11-29T05:57Z)**.",
  },
  {
    name: "includes the local calendar date after local midnight",
    text: "Last check: 05:57Z",
    context: { ...chicago, now: Date.parse("2026-11-29T06:00:00Z") },
    expected: "Last check: 2026-11-28 23:57 CST (05:57Z)",
  },
  {
    name: "canonicalizes an offset across a date rollover without losing source precision",
    text: "Started 2026-11-29 00:05:12.007900+0130.",
    context: chicago,
    expected: "Started 16:35:12.007 CST (2026-11-28T22:35:12.007900Z).",
  },
  {
    name: "does not invent seconds or fractions for a minute-precision offset",
    text: "Started 2026-11-29T00:00+00:30.",
    context: chicago,
    expected: "Started 17:30 CST (2026-11-28T23:30Z).",
  },
  {
    name: "resolves daylight saving at the timestamp, not at presentation time",
    text: "Started 2026-07-12 05:02:09.7Z.",
    context: chicago,
    expected: "Started 2026-07-12 00:02:09.7 CDT (2026-07-12 05:02:09.7Z).",
  },
  {
    name: "renders a non-whole-hour local offset without inventing a fraction",
    text: "Started 2026-11-28T13:45:01Z.",
    context: { ...chicago, timeZone: "Australia/Adelaide" },
    expected: "Started 00:15:01 GMT+10:30 (2026-11-28T13:45:01Z).",
  },
  {
    name: "formats only the dated instant when the source creation date is missing",
    text: "Check at 05:57Z; deadline 2026-11-29T05:57Z.",
    context: { now: chicago.now, timeZone: chicago.timeZone },
    expected: "Check at 05:57Z; deadline 23:57 CST (2026-11-29T05:57Z).",
  },
  {
    name: "preserves source bytes when a supplied zone is invalid",
    text: "Check at 05:57Z.",
    context: { ...chicago, timeZone: "Invalid/Zone" },
    expected: "Check at 05:57Z.",
  },
])("$name", ({ text, context, expected }) => {
  expect(formatInTextTimes(text, context)).toBe(expected)
})

test("copies code, paths and local provenance bytes while rendering nearby prose", () => {
  const protectedText = "`05:57Z` /logs/2026-11-29T05:57Z\r\n"
    + "sent_at_local: 2026-11-28T23:57-06:00 (America/Chicago)\r\n"
    + "```text\r\n2026-11-29T05:57Z\r\n```\r\n"
  expect(formatInTextTimes(`${protectedText}Check at 05:57Z.`, chicago)).toBe(
    `${protectedText}Check at 23:57 CST (05:57Z).`,
  )
})

test("uses the runtime's local zone when no zone is supplied", () => {
  const now = Date.parse("2026-11-29T05:57:00Z")
  const date = new Date(now)
  const hours = String(date.getHours()).padStart(2, "0")
  const minutes = String(date.getMinutes()).padStart(2, "0")
  const zone = new Intl.DateTimeFormat("en-US", { timeZoneName: "short" })
    .formatToParts(date).find((part) => part.type === "timeZoneName")?.value

  expect(formatInTextTimes("Check at 05:57Z.", { now, createdAt: now })).toBe(
    `Check at ${hours}:${minutes} ${zone} (05:57Z).`,
  )
})
