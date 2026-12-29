import { Marked, type Tokens } from "marked"

const utf8 = new TextEncoder()

function wireBytes(text: string): number {
  return utf8.encode(JSON.stringify(text)).length
}

const markdown = new Marked({
  renderer: {
    space: () => "",
    def: () => "",
    hr: () => "---\n\n",
    code: ({ text }) => `${text}\n\n`,
    blockquote({ tokens }) {
      return this.parser.parse(tokens).replace(/\n+$/, "").replace(/^/gm, "> ") + "\n\n"
    },
    html({ text }) {
      return text.replace(/<br\s*\/?>/gi, "\n")
    },
    heading({ tokens }) {
      return this.parser.parseInline(tokens) + "\n\n"
    },
    paragraph({ tokens }) {
      return this.parser.parseInline(tokens) + "\n\n"
    },
    list({ items }) {
      return items.map((item) => this.listitem(item)).join("\n") + "\n\n"
    },
    listitem({ raw, tokens }) {
      const marker = raw.match(/^[ \t]*(?:[-+*]|\d+[.)])[ \t]*/)?.[0] || "- "
      const text = tokens.map((token) => this.parser.parse([token]).replace(/\n+$/, "")).join("\n")
      return marker + text.replace(/\n(?=[^\n])/g, "\n" + " ".repeat(marker.length))
    },
    checkbox: ({ checked }) => checked ? "[x] " : "[ ] ",
    table({ header, rows }) {
      return [header, ...rows].map((row) => row.map(({ tokens }) => this.parser.parseInline(tokens)).join(" | ")).join("\n") + "\n\n"
    },
    strong({ tokens }) { return this.parser.parseInline(tokens) },
    em({ tokens }) { return this.parser.parseInline(tokens) },
    del({ tokens }) { return this.parser.parseInline(tokens) },
    codespan: ({ text }) => text,
    br: () => "\n",
    link(token) { return linkText(this.parser.parseInline(token.tokens), token) },
    image(token) { return linkText(this.parser.parseInline(token.tokens), token) },
    text(token) {
      return "tokens" in token && token.tokens ? this.parser.parseInline(token.tokens) : token.text
    },
  },
})

function linkText(label: string, { href, raw }: Tokens.Link | Tokens.Image): string {
  if (!label || label === href || href === `mailto:${label}`) return label || href
  const full = `${label} (${href})`
  // A reference can expand to an arbitrarily long URL, repeated at every use.
  return wireBytes(full) <= wireBytes(raw) ? full : label
}

export function matrixPlain(text: string): string {
  const plain = markdown.parse(text, { async: false }).replace(/\n+$/, "")
  return plain && wireBytes(plain) <= wireBytes(text) ? plain : text
}
