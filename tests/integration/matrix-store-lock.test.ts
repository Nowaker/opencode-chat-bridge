import { afterEach, expect, test } from "bun:test"
import { closeSync, mkdtempSync, openSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { tryExclusiveLock } from "../../src/file-lock"

const cleanup: Array<() => void> = []
afterEach(() => { for (const undo of cleanup.splice(0).reverse()) undo() })

test("a second connector on the same key store ends before it opens it", async () => {
  const storage = mkdtempSync(join(tmpdir(), "matrix-store-"))
  cleanup.push(() => rmSync(storage, { recursive: true, force: true }))
  const first = openSync(join(storage, "lock"), "w", 0o600)
  cleanup.push(() => closeSync(first))
  expect(tryExclusiveLock(first)).toBe("acquired")

  // Port 9 answers nothing: a connector that got past the lock would fail differently.
  const second = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../../connectors/matrix.ts")], {
    cwd: storage,
    env: { PATH: process.env.PATH, HOME: storage, MATRIX_STORAGE_PATH: storage, MATRIX_ACCESS_TOKEN: "synthetic", MATRIX_HOMESERVER: "http://127.0.0.1:9" },
    stdout: "ignore",
    stderr: "pipe",
  })
  cleanup.push(() => second.kill())
  const [stderr, code] = await Promise.all([new Response(second.stderr).text(), second.exited])

  expect(stderr).toContain(`${storage} is in use by another Matrix connector`)
  expect(code).toBe(1)
})
