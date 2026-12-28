import { afterEach, expect, test } from "bun:test"
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { tryExclusiveLock } from "../../src/file-lock"

const cleanup: Array<() => void> = []
afterEach(() => { for (const undo of cleanup.splice(0).reverse()) undo() })

/** Starts the connector on a key store that is in use, so it always ends before it contacts a server; with `free` it goes on. */
async function start(env: Record<string, string>, settings?: object, free = false) {
  const storage = mkdtempSync(join(tmpdir(), "matrix-homeserver-"))
  cleanup.push(() => rmSync(storage, { recursive: true, force: true }))
  if (!free) {
    const held = openSync(join(storage, "lock"), "w", 0o600)
    cleanup.push(() => closeSync(held))
    expect(tryExclusiveLock(held)).toBe("acquired")
  }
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

/** What a proxy may answer instead of the homeserver, with the whole request in it, and what the log then says. */
const echoes: Array<[string, (request: string) => Response, string]> = [
  ["a page", (request) => new Response(`<html>bad gateway\n${request}</html>`, { status: 502 }), "HTTP 502"],
  ["an error's text", (request) => Response.json({ errcode: "M_FORBIDDEN", error: `refused\n${request}` }, { status: 403 }), "HTTP 403 M_FORBIDDEN"],
  ["an error's code", (request) => Response.json({ errcode: request, error: "refused" }, { status: 403 }), "HTTP 403"],
  ["other JSON", (request) => Response.json({ message: request }, { status: 502 }), "HTTP 502"],
]

test.each(echoes)("a proxy that answers with the request itself, as %s, does not get the login into the log", async (_shape, answer, summary) => {
  const proxy = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: async (request) => answer(`${JSON.stringify([...request.headers])}\n${await request.text()}`),
  })
  cleanup.push(() => { void proxy.stop(true) })
  const byToken = await start({ MATRIX_HOMESERVER: proxy.url.origin }, undefined, true)
  expect(byToken.stderr).toContain(`Fatal error: ${summary}\n`)
  const byPassword = await start({ MATRIX_HOMESERVER: proxy.url.origin, MATRIX_ACCESS_TOKEN: "", MATRIX_PASSWORD: "synthetic", MATRIX_USER_ID: "@bot:example.org" }, undefined, true)
  expect(byPassword.stderr).toContain(`Password login failed: ${summary}\n`)
  for (const { stdout, stderr, code } of [byToken, byPassword]) {
    expect(stdout + stderr).not.toContain("synthetic")
    expect(stdout + stderr).not.toContain("bad gateway")
    expect(code).toBe(1)
  }
})
