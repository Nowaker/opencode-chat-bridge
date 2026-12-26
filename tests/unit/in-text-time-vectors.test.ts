import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { findInTextTimes } from "../../src/vendor/in-text-time"
import vectors from "../../src/vendor/in-text-time/vectors.json"

test("uses the exact canonical detector vectors from Tools", () => {
  const source = readFileSync(new URL("../../src/vendor/in-text-time/vectors.json", import.meta.url))
  expect(createHash("sha256").update(source).digest("hex")).toBe(
    "3f53956745841f31865b058bbc9b12ae3d8d6e85e792d5164eb27e9f0d1fe3ef",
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
