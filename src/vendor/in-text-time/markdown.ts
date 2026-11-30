type Span = { readonly start: number; readonly end: number };
type Container = "quote" | number;
type Fence = {
  readonly start: number;
  readonly marker: string;
};

const QUOTE = /^ {0,3}> ?/u;
const LIST_ITEM = /^ {0,3}([-+*]|\d{1,9}[.)])( +|$)/u;
const BLANK = /^ *$/u;
const THEMATIC_BREAK = /^ {0,3}(?:(?:- *){3,}|(?:\* *){3,}|(?:_ *){3,})$/u;
const HEADING = /^ {0,3}#{1,6}(?: +|$)/u;
const SETEXT = /^ {0,3}(?:=+|-+) *$/u;
const FENCE_OPEN = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/u;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u;
const LOCAL_FIELD = /^\s*(?:[\w.-]*_local|"[\w.-]*_local"|'[\w.-]*_local')[ \t]*[:=]/u;
const LINK_DEFINITION = /^ {0,3}\[[^\]\r\n]+\]:[ \t]*\S/u;
const INLINE = /`+|\]\(|\]\[(?:\\[^\r\n]|[^\\\]\r\n])*\]|(?<![\w.+-])(?:[a-z][a-z\d+.-]*:\/\/|mailto:|www\.|\.{0,2}[/\\]|[a-z]:\\|[\w.-]+[/\\])[^\s<>"'`]+/giu;
const LINK_END = /[ \t]*(?:<(?:\\[^\r\n]|[^\\<>\r\n])*>|(?:\\[^\r\n]|[^\\()\s<>]|\([^()\s]*\))+)(?:[ \t]+(?:"(?:\\[^\r\n]|[^\\"\r\n])*"|'(?:\\[^\r\n]|[^\\'\r\n])*'|\([^()\r\n]*\)))?[ \t]*\)/uy;

function expandTabs(line: string): string {
  let addedColumns = 0;
  return line.replace(/\t/gu, (_tab, index: number) => {
    const width = 4 - (index + addedColumns) % 4;
    addedColumns += width - 1;
    return " ".repeat(width);
  });
}

function stripOpeningContainers(line: string, inParagraph: boolean): { readonly content: string; readonly opened: readonly Container[] } {
  const opened: Container[] = [];
  let content = line;
  for (;;) {
    const quote = QUOTE.exec(content)?.[0];
    if (quote !== undefined) {
      opened.push("quote");
      content = content.slice(quote.length);
      continue;
    }
    if (THEMATIC_BREAK.test(content)) return { content, opened };
    const item = LIST_ITEM.exec(content);
    if (!item) return { content, opened };
    const [prefix, marker = "", gap = ""] = item;
    if (inParagraph && opened.length === 0 && (prefix.length === content.length ||
      (marker.length > 1 && Number(marker.slice(0, -1)) !== 1))) return { content, opened };
    const padding = gap.length >= 1 && gap.length <= 4 ? gap.length : 1;
    const width = prefix.length - gap.length + padding;
    opened.push(width);
    content = content.slice(width);
  }
}

function continueContainers(line: string, containers: readonly Container[]): { readonly content: string; readonly depth: number } {
  let content = line;
  let depth = 0;
  for (const container of containers) {
    if (container === "quote") {
      const quote = QUOTE.exec(content)?.[0];
      if (quote === undefined) break;
      content = content.slice(quote.length);
    } else {
      const indent = " ".repeat(container);
      if (content.startsWith(indent)) content = content.slice(indent.length);
      else if (!BLANK.test(content)) break;
    }
    depth++;
  }
  return { content, depth };
}

function isEscaped(text: string, start: number): boolean {
  let boundary = start;
  while (text[boundary - 1] === "\\") boundary--;
  return (start - boundary) % 2 === 1;
}

function* inlineSpans(text: string, range: Span): IterableIterator<Span> {
  const block = text.slice(range.start, range.end);
  const closesAt = new Map<number, number>();
  const endByOpening = new Map<number, number>();
  // Index same-length closers backwards so unmatched backtick runs do not rescan the paragraph.
  for (const tick of [...block.matchAll(/`+/gu)].reverse()) {
    const start = tick.index;
    if (start === undefined) continue;
    const run = tick[0].length;
    const close = closesAt.get(run - Number(isEscaped(block, start)));
    if (close !== undefined) endByOpening.set(start, close);
    closesAt.set(run, start + run);
  }

  const tokens = new RegExp(INLINE);
  const linkEnd = new RegExp(LINK_END);
  for (let token = tokens.exec(block); token; token = tokens.exec(block)) {
    const start = token.index;
    const spelling = token[0];
    let end = tokens.lastIndex;
    if (spelling.startsWith("`")) {
      const close = endByOpening.get(start);
      if (close === undefined) continue;
      end = close;
    } else if (spelling === "](") {
      if (isEscaped(block, start)) continue;
      linkEnd.lastIndex = end;
      if (!linkEnd.test(block)) continue;
      end = linkEnd.lastIndex;
    }
    tokens.lastIndex = end;
    yield { start: range.start + start, end: range.start + end };
  }
}

export function* protectedSpans(text: string): IterableIterator<Span, void> {
  const lines = /([^\r\n]*)(?:\r\n|[\r\n]|$)/gu;
  let containers: readonly Container[] = [];
  let paragraph: boolean = false;
  let fence: Fence | undefined;
  let proseStart = 0;
  for (let match = lines.exec(text); match && match[0].length > 0; match = lines.exec(text)) {
    const start = match.index;
    const end = lines.lastIndex;
    // The block grammar reads columns; spans still use the original line offsets.
    const continued = continueContainers(expandTabs(match[1] ?? ""), containers);
    const sameContainers = continued.depth === containers.length;
    if (fence !== undefined) {
      if (sameContainers) {
        const close = FENCE_CLOSE.exec(continued.content)?.[1];
        if (close !== undefined && close[0] === fence.marker[0] && close.length >= fence.marker.length) {
          yield { start: fence.start, end };
          fence = undefined;
          proseStart = end;
        }
        continue;
      }
      yield { start: fence.start, end: start };
      fence = undefined;
      proseStart = start;
    }

    const { content, opened } = stripOpeningContainers(continued.content, paragraph && sameContainers);
    const continuingParagraph: boolean = paragraph && sameContainers && opened.length === 0;
    const marker = FENCE_OPEN.exec(content)?.[1];
    const protectedLine = LOCAL_FIELD.test(content) || LINK_DEFINITION.test(content);
    const blank = BLANK.test(content);
    const block: boolean = marker !== undefined || protectedLine || HEADING.test(content) || THEMATIC_BREAK.test(content) ||
      (continuingParagraph && SETEXT.test(content));
    const lazyParagraph = !sameContainers && paragraph && opened.length === 0 && !blank && !block;
    if (lazyParagraph) continue;
    if (!sameContainers || opened.length > 0) containers = [...containers.slice(0, continued.depth), ...opened];
    const indentedCode: boolean = !blank && !continuingParagraph && content.startsWith("    ");
    paragraph = !blank && !block && !indentedCode;
    if (marker === undefined && !protectedLine && !indentedCode && !blank) continue;
    yield* inlineSpans(text, { start: proseStart, end: start });
    if (marker !== undefined) fence = { start, marker };
    else if (protectedLine || indentedCode) yield { start, end };
    proseStart = end;
  }
  if (fence !== undefined) yield { start: fence.start, end: text.length };
  else yield* inlineSpans(text, { start: proseStart, end: text.length });
}
