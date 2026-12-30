/**
 * Markdown as HTML that Element X can show.
 *
 * Element X keeps the text of a tag it has no use for and drops the tag. The
 * cells of a table would run together without a space between them, an image
 * and the box of a checklist would vanish, and so would `<name>` in the middle
 * of a sentence, because it reads as a tag. So a table becomes a list with one
 * entry per row, an image a link, a box a character, and whatever looks like a
 * tag stays text.
 */

import { Marked, type Tokens } from "marked"

/** With a longer cell than this, the values of a row stand on lines of their own. */
const SHORT_CELL = 40

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;")
}

const markdown = new Marked({
  renderer: {
    link({ raw, href, text }: Tokens.Link): string | false {
      // Bare GFM email links have no authored brackets or angle delimiters.
      if (raw !== text || href !== `mailto:${text}`) return false
      const ending = text.slice(text.lastIndexOf("@") + 1).split(".").at(-1) ?? ""
      if (/^(?:[a-z]{2,}|xn--[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)$/i.test(ending)) return false
      return escapeHtml(text)
    },
    html({ text, block }: Tokens.HTML | Tokens.Tag): string {
      const written = text.replace(/\n+$/, "").split(/(<br\s*\/?>)/i)
        .map((part, index) => (index % 2 === 1 ? "<br>" : escapeHtml(part).replaceAll("\n", "<br>"))).join("")
      return block ? `<p>${written}</p>\n` : written
    },
    image({ href, text }: Tokens.Image): string {
      return `<a href="${escapeHtml(href)}">${escapeHtml(text || href)}</a>`
    },
    checkbox({ checked }: Tokens.Checkbox): string {
      return checked ? "☑ " : "☐ "
    },
    table({ header, rows }: Tokens.Table): string {
      const show = (cell: Tokens.TableCell) => this.parser.parseInline(cell.tokens)
      const [naming, ...columns] = header
      const between = rows.flat().some(({ text }) => text.length > SHORT_CELL) ? "<br>" : " · "
      const entries = rows.map(([name, ...cells]) => [
        ...(name.text === "" ? [] : [`<strong>${show(name)}</strong>`]),
        ...cells.flatMap((cell, index) => {
          if (cell.text === "") return []
          return columns[index].text === "" ? [show(cell)] : [`${show(columns[index])}: ${show(cell)}`]
        }),
      ].join(between))
      const what = naming.text === "" ? "" : `<p><strong>${show(naming)}</strong></p>\n`
      return `${what}<ul>\n${entries.map((entry) => `<li>${entry}</li>\n`).join("")}</ul>\n`
    },
  },
})

/** `breaks`: a line break in the text is one in the message. */
export function matrixHtml(text: string, options: { breaks?: boolean } = {}): string {
  return markdown.parse(text, { ...options, async: false })
}
