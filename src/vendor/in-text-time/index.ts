import { protectedSpans } from "./markdown.ts";

export type InTextTime = {
  readonly start: number;
  readonly end: number;
  readonly instant: number;
  readonly precision: "minute" | "second" | "fraction";
  readonly inferredDate: boolean;
  readonly original: string;
};

// Scan date-looking prefixes even when malformed. Once consumed, an invalid
// dated token cannot be retried as a time-only token on the message's date.
const CANDIDATE = /(?<!\d)(?:(?<date>\d+[-/.]\d+[-/.]\d+)(?<separator>(?:[Tt]|[^\S\r\n\u2028\u2029])+))?(?<hour>\d{2}):(?<minute>\d{2})(?::(?<second>\d{2})(?:\.(?<fraction>\d+))?)?(?<zone>Z|(?<sign>[+-])(?<offsetHours>\d{2}):?(?<offsetMinutes>\d{2}))/gu;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const JOINED_LEFT = /(?:[\p{L}\p{M}\p{N}_/\\@#%+\-]|[\p{L}\p{M}\p{N}_][.:])$/u;
const JOINED_RIGHT = /^(?:[\p{L}\p{M}\p{N}_/\\@#%&=+\-]|[.:][\p{L}\p{M}\p{N}_])/u;
const DATE_LIMIT_MS = 8_640_000_000_000_000;
// Non-whole-hour civil offsets, including seasonal offsets, in signed minutes.
const FRACTIONAL_OFFSETS = new Set([-570, -210, -150, 210, 270, 330, 345, 390, 525, 570, 630, 765, 825]);

function utcMidnight(date: string): number {
  const fields = DATE.exec(date);
  if (!fields) return NaN;
  const year = Number(fields[1]);
  const month = Number(fields[2]) - 1;
  const day = Number(fields[3]);
  const utc = new Date(0);
  // setUTCFullYear does not apply Date.UTC's 1900 offset for years 0-99.
  const instant = utc.setUTCFullYear(year, month, day);
  if (utc.getUTCMonth() !== month || utc.getUTCDate() !== day) return NaN;
  return instant;
}

/** Check the full original message, not individual Markdown text nodes. */
export function isWholeJsonPayload(text: string): boolean {
  if (!/^[\t\n\r ]*[\[{]/u.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

export function findInTextTimes(text: string, createdAt?: number | undefined): readonly InTextTime[] {
  const candidates = new RegExp(CANDIDATE);
  let match = candidates.exec(text);
  if (!match || isWholeJsonPayload(text)) return [];

  const spans: InTextTime[] = [];
  const protectedRanges = protectedSpans(text);
  let protectedRange = protectedRanges.next();
  const creationMidnight = typeof createdAt === "number" ? new Date(createdAt).setUTCHours(0, 0, 0, 0) : NaN;

  for (; match; match = candidates.exec(text)) {
    const [original] = match;
    const start = match.index;
    const end = start + original.length;
    if (JOINED_LEFT.test(text.slice(Math.max(0, start - 3), start)) || JOINED_RIGHT.test(text.slice(end, end + 3))) continue;
    while (!protectedRange.done && protectedRange.value.end <= start) protectedRange = protectedRanges.next();
    if (!protectedRange.done && protectedRange.value.start < end) continue;

    const { date, separator, hour, minute, second, fraction, zone, sign, offsetHours, offsetMinutes } = match.groups ?? {};
    if (hour === undefined || minute === undefined) continue;
    const inferredDate = date === undefined;
    if (inferredDate ? zone !== "Z" : separator !== "T" && separator !== " ") continue;

    const hours = Number(hour);
    const minutes = Number(minute);
    const seconds = Number(second ?? 0);
    const milliseconds = Number(fraction?.slice(0, 3).padEnd(3, "0") ?? 0);
    const offsetHour = Number(offsetHours ?? 0);
    const offsetMinute = Number(offsetMinutes ?? 0);
    if (hours > 23 || minutes > 59 || seconds > 59 || offsetMinute > 59) continue;

    const clockMinutes = hours * 60 + minutes;
    const offsetMagnitude = offsetHour * 60 + offsetMinute;
    const offset = sign === "-" ? -offsetMagnitude : offsetMagnitude;
    if (offset < -12 * 60 || offset > 14 * 60 || (offsetMinute !== 0 && !FRACTIONAL_OFFSETS.has(offset))) continue;
    // A later clock after a dash can be a range, not a negative UTC offset.
    if (separator === " " && second === undefined && sign === "-" && zone?.includes(":") && offsetMagnitude > clockMinutes) continue;

    const midnight = date === undefined ? creationMidnight : utcMidnight(date);
    const instant = midnight + ((clockMinutes - offset) * 60 + seconds) * 1000 + milliseconds;
    if (Number.isNaN(instant) || Math.abs(instant) > DATE_LIMIT_MS) continue;
    spans.push({
      start, end, instant, inferredDate, original,
      precision: fraction !== undefined ? "fraction" : second !== undefined ? "second" : "minute",
    });
  }
  return spans;
}
