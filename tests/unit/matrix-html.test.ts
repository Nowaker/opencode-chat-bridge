import { describe, expect, test } from "bun:test"
import { matrixHtml } from "../../connectors/matrix-html"
import { matrixPlain } from "../../connectors/matrix-plain"

describe("what Element X would drop or run together", () => {
  test("a table is a list with an entry per row, which names each value and leaves out empty ones", () => {
    expect(matrixHtml("| | Costs | You get |\n|---|---|---|\n| Small | $6 | **$5** |\n| Big | $9 | |")).toBe(
      "<ul>\n<li><strong>Small</strong> · Costs: $6 · You get: <strong>$5</strong></li>\n<li><strong>Big</strong> · Costs: $9</li>\n</ul>\n",
    )
  })

  test("a table with long cells has a line per value, and its first heading stands above it", () => {
    const long = "Tries again after 1, 2, 5 and 10 minutes, then every 15"
    expect(matrixHtml(`| Fault | What happens |\n|---|---|\n| Network | ${long}.<br>Then it asks. |\n| | nothing |`)).toBe(
      `<p><strong>Fault</strong></p>\n<ul>\n<li><strong>Network</strong><br>What happens: ${long}.<br>Then it asks.</li>\n<li>What happens: nothing</li>\n</ul>\n`,
    )
  })

  test("what looks like a tag stays text, in a sentence and on a line of its own; only a line break is one", () => {
    expect(matrixHtml("see <name> & <b>x</b>\n\n<path a=\"1\">\nnext<br/>last")).toBe(
      "<p>see &lt;name&gt; &amp; &lt;b&gt;x&lt;/b&gt;</p>\n<p>&lt;path a=&quot;1&quot;&gt;<br>next<br>last</p>\n",
    )
  })

  test("a checklist shows its boxes, and an image is a link", () => {
    expect(matrixHtml("- [x] done\n- [ ] open")).toBe("<ul>\n<li>☑ done</li>\n<li>☐ open</li>\n</ul>\n")
    expect(matrixHtml("![a shot](https://x.org/a.png?b=1&c=2) ![](https://x.org/b.png)")).toBe(
      '<p><a href="https://x.org/a.png?b=1&amp;c=2">a shot</a> <a href="https://x.org/b.png">https://x.org/b.png</a></p>\n',
    )
  })
})

test("line breaks are kept only where asked for", () => {
  expect(matrixHtml("a\nb", { breaks: true })).toBe("<p>a<br>b</p>\n")
  expect(matrixHtml("a\nb")).toBe("<p>a\nb</p>\n")
})

test("bare package versions stay text in HTML and plain Matrix messages", () => {
  const text = "Install python@3.15 & tool@1.x"
  expect(matrixPlain(text)).toBe(text)
  expect(matrixHtml(text)).toBe("<p>Install python@3.15 &amp; tool@1.x</p>\n")
})

test("bare email addresses keep their links with alphabetic or punycode endings", () => {
  expect(matrixHtml("dev@example.org dev@example.xn--p1ai")).toBe(
    '<p><a href="mailto:dev@example.org">dev@example.org</a> <a href="mailto:dev@example.xn--p1ai">dev@example.xn--p1ai</a></p>\n',
  )
})

test("explicit Markdown mailto links keep their links even with a numeric ending", () => {
  const link = '<a href="mailto:python@3.15">python@3.15</a>'
  expect(matrixHtml("[python@3.15](mailto:python@3.15) <python@3.15>")).toBe(`<p>${link} ${link}</p>\n`)
})
