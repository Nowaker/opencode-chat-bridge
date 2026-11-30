import { findInTextTimes, type InTextTime } from "./index.ts";
import { excludeSpans, type TextSpan } from "./structured-parts.ts";

const LOCAL_FORMAT = {
  calendar: "iso8601",
  numberingSystem: "latn",
  era: "short",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
  timeZoneName: "short",
} as const satisfies Intl.DateTimeFormatOptions;

function localTimeParts(formatter: Intl.DateTimeFormat, instant: number) {
  const { era, year, month, day, hour, minute, second, timeZoneName } = Object.fromEntries(
    formatter.formatToParts(instant).map(({ type, value }) => [type, value]),
  );
  const isoYear = era === "BC" ? 1 - Number(year) : Number(year);
  const dateYear = isoYear < 0 || isoYear > 9999
    ? `${isoYear < 0 ? "-" : "+"}${String(Math.abs(isoYear)).padStart(6, "0")}`
    : String(isoYear).padStart(4, "0");
  return { date: `${dateYear}-${month}-${day}`, minute: `${hour}:${minute}`, second, timeZoneName };
}

function utcReference(match: InTextTime, fraction: string): string {
  if (match.original.endsWith("Z")) return match.original;

  const iso = new Date(match.instant).toISOString();
  const decimal = iso.indexOf(".");
  const end = match.precision === "minute" ? decimal - 3 : decimal;
  return `${iso.slice(0, end)}${fraction}Z`;
}

export function formatInTextTimes(
  text: string,
  context: {
    readonly timeZone?: string | undefined;
    readonly createdAt?: number | undefined;
    readonly now: number;
    readonly excludedSpans?: readonly TextSpan[] | undefined;
  },
): string {
  const detected = findInTextTimes(text, context.createdAt);
  const matches = context.excludedSpans === undefined ? detected : excludeSpans(detected, context.excludedSpans);
  if (matches.length === 0) return text;

  let formatter: Intl.DateTimeFormat;
  try {
    // English (US) supplies CST/CDT; h23 and parts keep the clock and date locale-independent.
    formatter = new Intl.DateTimeFormat("en-US", {
      ...LOCAL_FORMAT,
      ...(context.timeZone === undefined ? {} : { timeZone: context.timeZone }),
    });
  } catch (error) {
    if (error instanceof RangeError) return text;
    throw error;
  }

  const now = new Date(context.now).getTime();
  const today = Number.isNaN(now) ? undefined : localTimeParts(formatter, now).date;
  const chunks: string[] = [];
  let cursor = 0;
  for (const match of matches) {
    const local = localTimeParts(formatter, match.instant);
    const date = local.date === today ? "" : `${local.date} `;
    const seconds = match.precision === "minute" ? "" : `:${local.second}`;
    const fraction = match.precision === "fraction" ? match.original.match(/\.\d+/u)?.[0] ?? "" : "";
    // The scanner resolves instants to milliseconds; the UTC reference retains any finer source digits.
    const localClock = `${local.minute}${seconds}${fraction.slice(0, 4)}`;
    chunks.push(text.slice(cursor, match.start), `${date}${localClock} ${local.timeZoneName} (${utcReference(match, fraction)})`);
    cursor = match.end;
  }
  chunks.push(text.slice(cursor));
  return chunks.join("");
}
