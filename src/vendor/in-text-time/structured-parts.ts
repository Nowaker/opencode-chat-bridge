import { isWholeJsonPayload } from "./index.ts";

export type TextSpan = { readonly start: number; readonly end: number };

const JSON_START = /^[\t\n\r ]*[\[{]/u;
const JSON_SPACE = /^[\t\n\r ]*$/u;
const MAX_COMPETING_STARTS = 64;

type Boundary = { depth: number; inString: boolean; escaped: boolean };

// Find a possible closing boundary without parsing every growing prefix.
function advanceBoundary(chunk: string, boundary: Boundary): boolean {
  for (let index = 0; index < chunk.length; index++) {
    const character = chunk[index];
    if (boundary.depth === 0) return JSON_SPACE.test(chunk.slice(index));
    if (boundary.inString) {
      if (chunk.charCodeAt(index) < 0x20) return false;
      if (boundary.escaped) boundary.escaped = false;
      else if (character === "\\") boundary.escaped = true;
      else if (character === '"') boundary.inString = false;
    } else if (character === '"') {
      boundary.inString = true;
    } else if (character === "[" || character === "{") {
      boundary.depth++;
    } else if (character === "]" || character === "}") {
      boundary.depth--;
    }
  }
  return true;
}

type SplitSearch = {
  readonly parts: readonly string[];
  readonly separator: string;
  readonly openerEnds: readonly (number | undefined)[];
};

function splitJsonEnd(search: SplitSearch, start: number, openerEnd: number): number | undefined {
  const { parts, separator, openerEnds } = search;
  const first = parts[start];
  if (first === undefined || start + 1 >= parts.length) return undefined;
  const boundary: Boundary = { depth: 1, inString: false, escaped: false };
  if (!advanceBoundary(first.slice(openerEnd), boundary) || boundary.depth === 0) return undefined;
  let competingStarts = 0;
  for (let index = start + 1; index < parts.length; index++) {
    if (openerEnds[index] !== undefined && ++competingStarts >= MAX_COMPETING_STARTS) return undefined;
    const part = parts[index];
    if (part === undefined) return undefined;
    if (!advanceBoundary(separator, boundary) || !advanceBoundary(part, boundary)) return undefined;
    if (boundary.depth !== 0) continue;
    return isWholeJsonPayload(parts.slice(start, index + 1).join(separator)) ? index : undefined;
  }
  return undefined;
}

/** Ordered disjoint ranges in the UTF-16 coordinates of parts.join(separator). */
export function structuredPartSpans(parts: readonly string[], separator: string): readonly TextSpan[] {
  const ranges: TextSpan[] = [];
  const partEnds: number[] = [];
  let offset = 0;
  for (const part of parts) {
    partEnds.push(offset + part.length);
    offset += part.length + separator.length;
  }

  // Bound overlap rather than document size: each part is examined by at most
  // this many candidate roots per separator, and earlier roots cannot starve later ones.
  const openerEnds = parts.map((part) => JSON_START.exec(part)?.[0].length);
  const joined = { parts, separator, openerEnds };
  const adjacent = { parts, separator: "", openerEnds };
  let nextUnclassified = 0;
  for (const [index, part] of parts.entries()) {
    if (index < nextUnclassified) continue;
    const openerEnd = openerEnds[index];
    if (openerEnd === undefined) continue;
    const firstEnd = partEnds[index];
    if (firstEnd === undefined) continue;
    let lastIndex = index;
    if (!isWholeJsonPayload(part)) {
      const joinedEnd = splitJsonEnd(joined, index, openerEnd);
      const adjacentEnd = separator === "" ? undefined : splitJsonEnd(adjacent, index, openerEnd);
      lastIndex = Math.min(joinedEnd ?? parts.length, adjacentEnd ?? parts.length);
    }
    const end = partEnds[lastIndex];
    if (end === undefined) continue;
    ranges.push({ start: firstEnd - part.length, end });
    nextUnclassified = lastIndex + 1;
  }
  return ranges;
}

/** Drop overlaps from ordered, nonempty half-open ranges in the same coordinate space. */
export function excludeSpans<T extends TextSpan>(matches: readonly T[], excludedSpans: readonly TextSpan[]): readonly T[] {
  if (excludedSpans.length === 0) return matches;
  let index = 0;
  return matches.filter((match) => {
    let exclusion = excludedSpans[index];
    while (exclusion !== undefined && exclusion.end <= match.start) exclusion = excludedSpans[++index];
    return exclusion === undefined || exclusion.start >= match.end;
  });
}
