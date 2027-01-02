import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Boom } from "@hapi/boom"
import { Pictures } from "../../src/whatsapp/dedicated-pictures"
import { MAX_PICTURE_BYTES } from "../../src/whatsapp/dedicated-scope"
import { DAY_MS } from "../../src/whatsapp/dedicated-store"

const now = 1_800_000_000_000
const source = { url: "https://mmg.whatsapp.net/x", mediaKey: "", mimeType: "image/png" }
const never = new AbortController().signal

/** `tries`: what each download gives, one after the other. */
function pictures(...tries: (Uint8Array[] | Error)[]) {
  const directory = mkdtempSync(join(tmpdir(), "wa-pic-"))
  const signals: AbortSignal[] = []
  return {
    directory, signals, folder: join(directory, "pictures"),
    pictures: new Pictures(directory, async (_source, signal) => {
      signals.push(signal)
      const next = tries.shift()
      if (!next) throw new Error("no more tries")
      if (next instanceof Error) throw next
      return (async function* () { yield* next })()
    }, 1),
    [Symbol.dispose]: () => rmSync(directory, { recursive: true }),
  }
}

test("a picture is saved for its owner's eyes only, under its message's id", async () => {
  using f = pictures([Buffer.from("ab"), Buffer.from("c")])
  const path = join(f.folder, "MESSAGE.png")
  expect(await f.pictures.fetch("MESSAGE", source, now, never)).toEqual({ path, mimeType: "image/png", bytes: 3, keptUntil: now + 7 * DAY_MS })
  expect(readFileSync(path, "utf8")).toBe("abc")
  expect([statSync(path).mode & 0o777, statSync(f.folder).mode & 0o777]).toEqual([0o600, 0o700])
})

test("a line that drops is tried again, and what WhatsApp no longer has is not", async () => {
  using f = pictures(new Error("dropped"), new Boom("busy", { statusCode: 503 }), [Buffer.from("abc")], new Boom("gone", { statusCode: 410 }), [Buffer.from("never")])
  expect(await f.pictures.fetch("ONE", source, now, never)).toMatchObject({ bytes: 3 })
  expect(await f.pictures.fetch("TWO", source, now, never)).toBe("failed")
  expect([f.signals.length, readdirSync(f.folder)]).toEqual([4, ["ONE.png"]])
})

test("one that turns out larger than it said is given up and leaves no file", async () => {
  using f = pictures([new Uint8Array(MAX_PICTURE_BYTES), new Uint8Array(1)])
  expect(await f.pictures.fetch("BIG", source, now, never)).toBe("too-big")
  expect(readdirSync(f.directory)).toEqual([])
})

test("a stop ends it", async () => {
  using f = pictures()
  const stop = new AbortController()
  const fetching = f.pictures.fetch("ONE", source, now, stop.signal)
  stop.abort()
  expect(await fetching).toBe("failed")
})

test("after a week a picture is deleted, whichever run saved it", async () => {
  using f = pictures([Buffer.from("abc")])
  f.pictures.forget(now)
  await f.pictures.fetch("NEW", source, now, never)
  const old = join(f.folder, "OLD.jpg")
  writeFileSync(old, "x")
  utimesSync(old, now / 1_000 - 60, now / 1_000 - 60)
  mkdirSync(join(f.folder, "elsewhere"))
  const nextRun = new Pictures(f.directory)
  nextRun.forget(now + 7 * DAY_MS - 1_000)
  expect(readdirSync(f.folder).sort()).toEqual(["NEW.png", "elsewhere"])
  nextRun.forget(now + 7 * DAY_MS)
  expect(readdirSync(f.folder)).toEqual(["elsewhere"])
})
