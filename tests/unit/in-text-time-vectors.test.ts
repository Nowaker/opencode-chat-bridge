import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { findInTextTimes } from "../../src/vendor/in-text-time"
import vectors from "../../src/vendor/in-text-time/vectors.json"

test("uses the exact canonical detector vectors from Tools", () => {
  const source = readFileSync(new URL("../../src/vendor/in-text-time/vectors.json", import.meta.url))
  expect(createHash("sha256").update(source).digest("hex")).toBe(
    "78f1b79000868e9a6f328fc876e12cac250aab356bb03abf9253a2e43fd9dbfa",
  )
})

for (const { name, text, createdAt, expected } of vectors) {
  test(name, () => {
    expect(findInTextTimes(text, createdAt)).toEqual(expected)
  })
}

test.each([NaN, Infinity, -Infinity])("does not infer a date from %s", (createdAt) => {
  expect(findInTextTimes("Starts at 12:34Z.", createdAt)).toEqual([])
})
