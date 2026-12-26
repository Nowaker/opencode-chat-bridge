import { afterEach, expect, test } from "bun:test"
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { tryExclusiveLock } from "../../src/file-lock"

const cleanup: Array<() => void> = []
afterEach(() => { for (const undo of cleanup.splice(0).reverse()) undo() })

/** Starts the connector on a key store that is in use, so it always ends before it contacts a server. */
async function start(env: Record<string, string>, settings?: object) {
  const storage = mkdtempSync(join(tmpdir(), "matrix-homeserver-"))
  cleanup.push(() => rmSync(storage, { recursive: true, force: true }))
  const held = openSync(join(storage, "lock"), "w", 0o600)
  cleanup.push(() => closeSync(held))
  expect(tryExclusiveLock(held)).toBe("acquired")
  if (settings) writeFileSync(join(storage, "chat-bridge.json"), JSON.stringify(settings))

  const connector = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../../connectors/matrix.ts")], {
    cwd: storage,
    env: { PATH: process.env.PATH, HOME: storage, MATRIX_STORAGE_PATH: storage, MATRIX_ACCESS_TOKEN: "synthetic", ...env },
    stdout: "pipe",
    stderr: "pipe",
  })
  cleanup.push(() => connector.kill())
  const [stdout, stderr, code] = await Promise.all([new Response(connector.stdout).text(), new Response(connector.stderr).text(), connector.exited])
  return { stdout, stderr, code }
}

test("the environment names the homeserver when no settings file does", async () => {
  const { stdout, stderr } = await start({ MATRIX_HOMESERVER: "http://127.0.0.1:9" })
  expect(stdout).toContain("Homeserver: http://127.0.0.1:9\n")
  expect(stderr).toContain("is in use by another Matrix connector")
})

test("the settings file's homeserver comes before the environment's", async () => {
  const { stdout } = await start({ MATRIX_HOMESERVER: "http://127.0.0.1:9" }, { matrix: { homeserver: "http://127.0.0.1:10" } })
  expect(stdout).toContain("Homeserver: http://127.0.0.1:10\n")
})

test("a connector nobody gave a homeserver ends, and its login goes nowhere", async () => {
  const { stdout, stderr, code } = await start({})
  expect(stderr).toContain("matrix.homeserver in chat-bridge.json or MATRIX_HOMESERVER must be set")
  expect(stdout).not.toContain("matrix.org")
  expect(code).toBe(1)
})
