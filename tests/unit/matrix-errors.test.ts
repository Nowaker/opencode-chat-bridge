import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { LogLevel, LogService, MatrixClient, MemoryStorageProvider, RustSdkCryptoStorageProvider } from "matrix-bot-sdk"
import { errorSummary, failureKind, forLog, sdkLogger, statusOf } from "../../connectors/matrix-errors"
import { MatrixConnector } from "../../connectors/matrix"
import { RelayError } from "../../src/relay/client"

const LOGIN = "the-bots-login"

const cleanup: Array<() => unknown> = []
afterEach(() => { for (const undo of cleanup.splice(0).reverse()) undo() })

/** Everything printed, and a way to wait for it. */
let printed: string[]
let waiting: Array<() => void>
beforeEach(() => {
  printed = []
  waiting = []
  for (const channel of ["log", "warn", "error"] as const) {
    const print = spyOn(console, channel).mockImplementation((...args: unknown[]) => {
      printed.push(args.map((arg) => typeof arg === "string" ? arg : Bun.inspect(arg, { depth: 10 })).join(" "))
      for (const look of waiting.splice(0)) look()
    })
    cleanup.push(() => print.mockRestore())
  }
  LogService.setLogger(sdkLogger())
  LogService.setLevel(LogLevel.INFO)
})
const printedThat = async (words: string) => {
  while (!printed.some((line) => line.includes(words))) await new Promise<void>((look) => { waiting.push(look) })
}

/** A homeserver that gives this answer to whatever it is not asked in vain. */
function homeserver(answer: (request: Request) => Response) {
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: (request) => {
      const { pathname } = new URL(request.url)
      if (pathname.endsWith("/account/whoami")) return Response.json({ user_id: "@bot:example.org", device_id: "DEVICE" })
      if (pathname.endsWith("/joined_rooms")) return Response.json({ joined_rooms: [] })
      return answer(request)
    },
  })
  cleanup.push(() => server.stop(true))
  return server
}

/** What matrix-bot-sdk throws when the server gives this answer. */
async function thrownFor(answer: (request: Request) => Response): Promise<unknown> {
  return await new MatrixClient(homeserver(answer).url.origin, LOGIN).doRequest("GET", "/_matrix/client/v3/something").then(() => {
    throw new Error("the request went through")
  }, (error: unknown) => error)
}

const badGateway = (request: Request) => new Response(`<html>bad gateway\n${request.headers.get("authorization")}</html>`, { status: 502 })
const forbidden = (request: Request) => Response.json({ errcode: "M_FORBIDDEN", error: `not in the room\n${request.headers.get("authorization")}` }, { status: 403 })

describe("a failed request", () => {
  test("is its status and a code we know, in one line", async () => {
    const raw = await thrownFor(badGateway)
    expect(raw).not.toBeInstanceOf(Error)
    expect(statusOf(raw)).toBe(502)
    const refusal = await thrownFor(forbidden)
    expect(statusOf(refusal)).toBe(403)
    const odd = await thrownFor((request) => Response.json({ errcode: request.headers.get("authorization"), error: "no" }, { status: 400 }))
    const gone = homeserver(badGateway)
    const { origin } = gone.url
    await gone.stop(true)
    const nobodyThere = await new MatrixClient(origin, LOGIN).doRequest("GET", "/").catch((error: unknown) => error)
    const failures = [raw, refusal, odd, nobodyThere]
    expect(failures.map(errorSummary)).toEqual(["HTTP 502", "HTTP 403 M_FORBIDDEN", "HTTP 400", "ECONNREFUSED"])
    expect(failures.map(forLog)).toEqual(failures.map(errorSummary))
  })

  test("that the encryption library made says no more than its own words, since it quotes the answer", async () => {
    const store = mkdtempSync(join(tmpdir(), "matrix-errors-"))
    cleanup.push(() => rmSync(store, { recursive: true, force: true }))
    const server = homeserver((request) => Response.json({ one_time_key_counts: request.headers.get("authorization") }))
    // Its type wants a store type that the library does not export.
    const keys = Reflect.construct(RustSdkCryptoStorageProvider, [store])
    const client = new MatrixClient(server.url.origin, LOGIN, new MemoryStorageProvider(), keys)
    const error = await client.crypto.prepare([]).then(() => undefined, (error: unknown) => error)
    expect(String(error)).toContain(LOGIN)
    expect([errorSummary(error), forLog(error)]).toEqual(["encryption: deserialization failed", "encryption: deserialization failed"])
  })

  test("to the relay keeps the relay's words, which never hold the login, in one line", () => {
    expect(statusOf(new RelayError("relay /v1/inbound: HTTP 503", 503))).toBe(503)
    expect(statusOf(new RelayError("relay /v1/inbound: refused"))).toBeUndefined()
    for (const status of [400, undefined]) {
      const error = new RelayError("relay /v1/inbound: invalid\n  inbound", status)
      expect([errorSummary(error), forLog(error)]).toEqual(["relay /v1/inbound: invalid inbound", "relay /v1/inbound: invalid inbound"])
    }
  })

  test("says whether to ask again", async () => {
    const gone = homeserver(badGateway)
    const { origin } = gone.url
    await gone.stop(true)
    const nobodyThere = await new MatrixClient(origin, LOGIN).doRequest("GET", "/").catch((error: unknown) => error)
    const answered = (status: number) => thrownFor(() => Response.json({ errcode: "M_UNKNOWN", error: "no" }, { status }))
    const away = [nobodyThere, await thrownFor(badGateway), await answered(503), await answered(429), new RelayError("relay /v1/inbound: refused"), new RelayError("relay /v1/inbound: HTTP 503", 503)]
    expect(away.map(failureKind)).toEqual(away.map(() => "away"))
    const failed = [await answered(500), new RelayError("relay /v1/inbound: HTTP 500", 500), new TypeError("odd"), Object.assign(new Error("bad certificate"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" })]
    expect(failed.map(failureKind)).toEqual(failed.map(() => "failed"))
    const refused = [await thrownFor(forbidden), await answered(404), new RelayError("relay /v1/inbound: HTTP 413", 413)]
    expect(refused.map(failureKind)).toEqual(refused.map(() => "refused"))
  })

  test("never puts the bot's login into the connector's log", async () => {
    const raw = await thrownFor(badGateway)
    expect(Bun.inspect(raw, { depth: 10 })).toContain(LOGIN)
    Reflect.get(new MatrixConnector(), "logError").call(new MatrixConnector(), "It failed:", raw)
    expect(printed.at(-1)).toContain("It failed: HTTP 502")
    expect(printed.join("\n")).not.toContain(LOGIN)
  })

  test("nor into matrix-bot-sdk's own, which prints what the server answered", async () => {
    for (const [answer, shown] of [[badGateway, "(answer left out)"], [forbidden, "M_FORBIDDEN"]] as const) {
      printed.length = 0
      const client = new MatrixClient(homeserver(answer).url.origin, LOGIN)
      await client.start()
      await printedThat("Error handling sync")
      client.stop()
      const errors = printed.filter((line) => line.includes("[ERROR]"))
      expect(errors.at(-2)).toMatch(/\(REQ-\d+\) /)
      expect(errors.at(-2)).toEndWith(shown)
      expect(errors.at(-1)).toEndWith("Error handling sync")
      expect(printed.join("\n")).not.toContain(LOGIN)
    }
  })
})

test("an ordinary error keeps its stack in the log", () => {
  const error = new TypeError("odd")
  expect(errorSummary(error)).toBe("odd")
  expect(forLog(error)).toBe(error.stack ?? "")
  expect(forLog("just words")).toBe("just words")
})
