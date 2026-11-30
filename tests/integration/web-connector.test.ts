/**
 * Integration tests for the Web Connector
 *
 * Tests HTTP endpoints, WebSocket protocol, CORS, and origin enforcement.
 * Does NOT test ACP/OpenCode integration (that requires a running OpenCode).
 */

import { describe, test, expect, beforeAll, afterAll } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"

// ---------------------------------------------------------------------------
// Helpers -- start/stop a real web connector on a random port
// ---------------------------------------------------------------------------

let serverProc: ReturnType<typeof Bun.spawn> | null = null
let serverCwd: string | null = null
let PORT: number
let BASE: string
const TEST_BOT_NAME = "Web Test Bot"
const CONNECTOR_PATH = join(import.meta.dir, "../../connectors/web.ts")

/** Pick a free port, start the connector, wait until ready. */
async function startServer(
  env: Record<string, string> = {},
  configure?: (cwd: string) => Record<string, unknown>,
) {
  PORT = 10000 + Math.floor(Math.random() * 50000)
  BASE = `http://127.0.0.1:${PORT}`
  serverCwd = mkdtempSync(join(tmpdir(), "web-connector-test-"))
  writeFileSync(
    join(serverCwd, "chat-bridge.json"),
    JSON.stringify(configure?.(serverCwd) || { botName: TEST_BOT_NAME }),
  )

  serverProc = Bun.spawn(["bun", CONNECTOR_PATH], {
    cwd: serverCwd,
    env: {
      ...process.env,
      WEB_PORT: String(PORT),
      WEB_HOST: "127.0.0.1",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  })

  // Wait for server to be ready (poll health endpoint)
  for (let i = 0; i < 30; i++) {
    try {
      const res = await fetch(`${BASE}/health`)
      if (res.ok) return
    } catch {}
    await Bun.sleep(200)
  }
  throw new Error("Server did not start in time")
}

function stopServer() {
  if (serverProc) {
    serverProc.kill()
    serverProc = null
  }
  if (serverCwd) {
    rmSync(serverCwd, { recursive: true, force: true })
    serverCwd = null
  }
}

// =============================================================================
// HTTP endpoint tests
// =============================================================================

describe("web connector HTTP", () => {
  beforeAll(() => startServer())
  afterAll(stopServer)

  test("GET /health returns status JSON", async () => {
    const res = await fetch(`${BASE}/health`)
    expect(res.status).toBe(200)

    const body = await res.json()
    expect(body.status).toBe("ok")
    expect(body.connector).toBe("web")
    expect(typeof body.sessions).toBe("number")
    expect(typeof body.clients).toBe("number")
  })

  test("GET / returns same as /health", async () => {
    const res = await fetch(`${BASE}/`)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.status).toBe("ok")
  })

  test("GET /widget.js returns JavaScript", async () => {
    const res = await fetch(`${BASE}/widget.js`)
    expect(res.status).toBe(200)

    const ct = res.headers.get("content-type") || ""
    expect(ct).toContain("javascript")

    const js = await res.text()
    expect(js).toContain("OpenCode Chat Bridge")
    expect(js).toContain(`window.OpenCodeWidgetServerConfig = {"title":"${TEST_BOT_NAME}","attachments":`)
    expect(js).toContain('"enabled":false')
    expect(js).toContain("UC.title || SERVER_CFG.title")
    expect(js).toContain("createImageBitmap(file)")
    expect(js).toContain("inputEl.onpaste = onPaste")
    expect(js).toContain("OpenCodeWidgetState")
    expect(js).toContain("OpenCodeMessageRenderer")
    expect(js.indexOf("OpenCodeWidgetState")).toBeLessThan(js.indexOf("__ocWidgetLoaded"))
    expect(js.indexOf("OpenCodeMessageRenderer")).toBeLessThan(js.indexOf("__ocWidgetLoaded"))
    expect(js).toContain("__ocWidgetLoaded")
    expect(js).toContain('case "activity_update"')
    expect(js).toContain("Connection timed out")
    expect(js).toContain("The request timed out. Please try again.")
    expect(js).toMatch(/\.oc-activity\{[^}]*white-space:pre-wrap[^}]*overflow-wrap:anywhere/)
  })

  test("GET /favicon.svg returns the bundled robot favicon", async () => {
    const res = await fetch(`${BASE}/favicon.svg`)
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("image/svg+xml")

    const svg = await res.text()
    expect(svg).toContain("<title>Robot</title>")
    expect(svg).toContain("viewBox=\"0 0 64 64\"")
  })

  test("GET /widget.js includes CORS header", async () => {
    const res = await fetch(`${BASE}/widget.js`, {
      headers: { Origin: "https://example.com" },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("access-control-allow-origin")).toBeTruthy()
  })

  test("GET /chat returns a standalone full-page chat", async () => {
    const res = await fetch(`${BASE}/chat`)
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("text/html")

    const html = await res.text()
    expect(html).toContain(`<title>${TEST_BOT_NAME} Chat</title>`)
    expect(html).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml">')
    expect(html).toContain('id="chat"')
    expect(html).toContain('mode: "embedded"')
    expect(html).toContain('container: "#chat"')
    expect(html).toContain("height: 100dvh")
    expect(html).toContain('src="/widget.js"')
  })

  test("GET /test returns widget test page", async () => {
    const res = await fetch(`${BASE}/test`)
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain(`<title>${TEST_BOT_NAME} Chat - Widget</title>`)
    expect(html).toContain(`<h1>${TEST_BOT_NAME} Chat Bridge - Web Widget</h1>`)
    expect(html).toContain("/widget.js")
  })

  test("GET /test-embedded returns embedded test page", async () => {
    const res = await fetch(`${BASE}/test-embedded`)
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain(`<title>${TEST_BOT_NAME} Chat - Embedded</title>`)
    expect(html).toContain(`<h1>${TEST_BOT_NAME} Chat - Embedded Mode</h1>`)
    expect(html).toContain("/widget.js")
  })

  test("GET /unknown returns 404", async () => {
    const res = await fetch(`${BASE}/unknown`)
    expect(res.status).toBe(404)
  })

  test("OPTIONS preflight returns 204", async () => {
    const res = await fetch(`${BASE}/widget.js`, { method: "OPTIONS" })
    expect(res.status).toBe(204)
  })
})

// =============================================================================
// WebSocket tests
// =============================================================================

describe("web connector WebSocket", () => {
  beforeAll(() => startServer())
  afterAll(stopServer)

  test("connects and receives connected message", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?clientId=test-1`)

    const msg = await new Promise<any>((resolve, reject) => {
      ws.onmessage = (ev) => resolve(JSON.parse(ev.data))
      ws.onerror = reject
      setTimeout(() => reject(new Error("timeout")), 5000)
    })

    expect(msg.type).toBe("connected")
    expect(msg.clientId).toBe("test-1")
    expect(msg.hasSession).toBe(false)
    expect(msg.state).toBe("new")
    ws.close()
  })

  test("assigns clientId if not provided", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`)

    const msg = await new Promise<any>((resolve, reject) => {
      ws.onmessage = (ev) => resolve(JSON.parse(ev.data))
      ws.onerror = reject
      setTimeout(() => reject(new Error("timeout")), 5000)
    })

    expect(msg.type).toBe("connected")
    expect(msg.clientId).toBeTruthy()
    expect(msg.clientId.length).toBeGreaterThan(0)
    expect(msg.hasSession).toBe(false)
    expect(msg.state).toBe("new")
    ws.close()
  })

  test("reports a persisted session as resumed after in-memory state is lost", async () => {
    const clientId = "test-persisted"
    const storePath = join(serverCwd!, ".opencode", "chat-sessions.json")
    mkdirSync(join(serverCwd!, ".opencode"), { recursive: true })
    writeFileSync(storePath, JSON.stringify({
      version: 1,
      sessions: [{
        connector: "web",
        threadId: clientId,
        sessionId: "persisted-acp-session",
        cwd: join(serverCwd!, "session-cwd"),
        backendId: "test-backend",
        updatedAt: new Date().toISOString(),
      }],
    }))

    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?clientId=${clientId}`)
    const msg = await new Promise<any>((resolve, reject) => {
      ws.onmessage = (event) => resolve(JSON.parse(event.data))
      ws.onerror = reject
      setTimeout(() => reject(new Error("timeout")), 5000)
    })

    expect(msg.type).toBe("connected")
    expect(msg.hasSession).toBe(true)
    expect(msg.state).toBe("resumed")
    ws.close()
  })

  test("confirms explicit clear commands with a cleared session state", async () => {
    const clientId = "test-clear-state"
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?clientId=${clientId}`)
    await new Promise<void>((resolve, reject) => {
      ws.onmessage = () => resolve()
      ws.onerror = reject
    })

    const events: any[] = []
    const cleared = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("clear confirmation timeout")), 5000)
      ws.onmessage = (event) => {
        const message = JSON.parse(event.data)
        events.push(message)
        if (message.type === "session_state" && message.state === "cleared") {
          clearTimeout(timeout)
          resolve()
        }
      }
    })
    ws.send(JSON.stringify({ type: "message", text: "/clear" }))
    await cleared

    expect(events.some((event) => event.type === "response")).toBe(true)
    ws.close()
  })

  test("keeps a replacement socket registered when the old socket closes", async () => {
    const clientId = "test-replacement"
    const first = new WebSocket(`ws://127.0.0.1:${PORT}/ws?clientId=${clientId}`)
    await new Promise<void>((resolve, reject) => {
      first.onmessage = () => resolve()
      first.onerror = reject
    })

    const replacement = new WebSocket(`ws://127.0.0.1:${PORT}/ws?clientId=${clientId}`)
    await new Promise<void>((resolve, reject) => {
      replacement.onmessage = () => resolve()
      replacement.onerror = reject
    })

    first.close()
    await new Promise((resolve) => setTimeout(resolve, 25))
    replacement.send(JSON.stringify({ type: "message", text: "/help" }))

    const response = await new Promise<any>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("replacement socket lost")), 1000)
      replacement.onmessage = (event) => {
        clearTimeout(timeout)
        resolve(JSON.parse(event.data))
      }
    })

    expect(response.type).toBe("response")
    expect(response.text).toContain("OpenCode Chat Bridge")
    replacement.close()
  })

  test("rejects invalid JSON", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?clientId=test-bad`)

    // Wait for connected
    await new Promise<void>((resolve) => {
      ws.onmessage = () => resolve()
    })

    // Send garbage
    ws.send("not json")

    const msg = await new Promise<any>((resolve) => {
      ws.onmessage = (ev) => resolve(JSON.parse(ev.data))
    })

    expect(msg.type).toBe("error")
    expect(msg.message).toContain("Invalid JSON")
    ws.close()
  })

  test("rejects image payloads when Web attachments are disabled", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?clientId=test-image-disabled`)
    await new Promise<void>((resolve, reject) => {
      ws.onmessage = () => resolve()
      ws.onerror = reject
    })

    ws.send(JSON.stringify({
      type: "message",
      text: "describe this",
      images: [{
        mimeType: "image/png",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z1ZsAAAAASUVORK5CYII=",
      }],
    }))
    const msg = await new Promise<any>((resolve, reject) => {
      ws.onmessage = (event) => resolve(JSON.parse(event.data))
      ws.onerror = reject
      setTimeout(() => reject(new Error("timeout")), 5000)
    })

    expect(msg.type).toBe("error")
    expect(msg.message).toContain("disabled")
    ws.close()
  })

  test("handles /help command", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?clientId=test-help`)

    // Wait for connected
    await new Promise<void>((resolve) => {
      ws.onmessage = () => resolve()
    })

    ws.send(JSON.stringify({ type: "message", text: "/help" }))

    const msg = await new Promise<any>((resolve) => {
      ws.onmessage = (ev) => resolve(JSON.parse(ev.data))
    })

    expect(msg.type).toBe("response")
    expect(msg.text).toContain("OpenCode Chat Bridge")
    expect(msg.text).toContain("/help")
    ws.close()
  })

  test("handles /status with no session", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?clientId=test-status`)

    await new Promise<void>((resolve) => {
      ws.onmessage = () => resolve()
    })

    ws.send(JSON.stringify({ type: "message", text: "/status" }))

    const msg = await new Promise<any>((resolve) => {
      ws.onmessage = (ev) => resolve(JSON.parse(ev.data))
    })

    expect(msg.type).toBe("response")
    expect(msg.text).toContain("No active session")
    ws.close()
  })

  test("ignores empty messages", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?clientId=test-empty`)

    await new Promise<void>((resolve) => {
      ws.onmessage = () => resolve()
    })

    // Send empty
    ws.send(JSON.stringify({ type: "message", text: "   " }))

    // Send a command after to prove the connection still works
    ws.send(JSON.stringify({ type: "message", text: "/help" }))

    const msg = await new Promise<any>((resolve) => {
      ws.onmessage = (ev) => resolve(JSON.parse(ev.data))
    })

    // Should get help response (empty was skipped)
    expect(msg.type).toBe("response")
    expect(msg.text).toContain("OpenCode Chat Bridge")
    ws.close()
  })

  test("ignores unknown message types", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?clientId=test-unk`)

    await new Promise<void>((resolve) => {
      ws.onmessage = () => resolve()
    })

    // Unknown type should be silently ignored
    ws.send(JSON.stringify({ type: "ping" }))

    // Followed by a valid command
    ws.send(JSON.stringify({ type: "message", text: "/help" }))

    const msg = await new Promise<any>((resolve) => {
      ws.onmessage = (ev) => resolve(JSON.parse(ev.data))
    })

    expect(msg.type).toBe("response")
    ws.close()
  })

  test("rate limits rapid messages", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?clientId=test-rate`)

    await new Promise<void>((resolve) => {
      ws.onmessage = () => resolve()
    })

    // First command should work
    ws.send(JSON.stringify({ type: "message", text: "/help" }))
    const msg1 = await new Promise<any>((resolve) => {
      ws.onmessage = (ev) => resolve(JSON.parse(ev.data))
    })
    expect(msg1.type).toBe("response")

    // Immediate second should be rate limited
    ws.send(JSON.stringify({ type: "message", text: "/help" }))
    const msg2 = await new Promise<any>((resolve) => {
      ws.onmessage = (ev) => resolve(JSON.parse(ev.data))
    })
    expect(msg2.type).toBe("error")
    expect(msg2.message).toContain("wait")

    ws.close()
  })
})

// =============================================================================
// Image forwarding tests
// =============================================================================

const protectedResponseCases = [
  {
    kind: "intact JSON",
    chunks: ['{\n  "time": "2000-01-02T05:', '57Z"\n}'],
    displayText: undefined,
  },
  {
    kind: "indented Markdown code with prose",
    chunks: ["    run --at 2000-01-02T05:", "57Z\n\nCheck at 2000-01-02T05:57Z."],
    displayText: "    run --at 2000-01-02T05:57Z\n\nCheck at 2000-01-02 14:57 GMT+9 (2000-01-02T05:57Z).",
  },
]

const historyBoundaryText = `${"x".repeat(775)} Time: 2000-01-02T05:57Z.`

async function requestCompletion(clientId: string, text: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?clientId=${clientId}`)
  const chunks: string[] = []
  try {
    const finalPacket = await new Promise<{ type: "done"; displayText?: string }>((resolve, reject) => {
      ws.onerror = () => reject(new Error("WebSocket failed"))
      ws.onmessage = (event) => {
        const packet = JSON.parse(event.data)
        if (packet.type === "connected") ws.send(JSON.stringify({ type: "message", text }))
        if (packet.type === "chunk") chunks.push(packet.text)
        if (packet.type === "error") reject(new Error(packet.message))
        if (packet.type === "done") resolve(packet)
      }
    })
    return { chunks, finalPacket }
  } finally {
    ws.close()
  }
}

describe("web connector image forwarding", () => {
  beforeAll(() => startServer({}, (cwd) => {
    const mockAcpPath = join(cwd, "mock-acp.js")
    writeFileSync(mockAcpPath, `
import readline from "node:readline"
const lines = readline.createInterface({ input: process.stdin })
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n")
lines.on("line", (line) => {
  const message = JSON.parse(line)
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: {
      protocolVersion: 1,
      agentCapabilities: { promptCapabilities: { image: true } },
      agentInfo: { name: "mock-acp", version: "1" },
    } })
  } else if (message.method === "session/new") {
    send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "mock-session" } })
  } else if (message.method === "session/load") {
    for (const [sessionUpdate, text] of [
      ["user_message_chunk", "User quoted 2000-01-02T05:57Z."],
      ["agent_message_chunk", "    archive --at 2000-01-03T05:57Z\\n\\nCheck 05:57Z; dated 2000-01-02T05:57Z. Code: \u00602000-01-02T05:57Z\u0060"],
      ["user_message_chunk", "Show the full timestamp near the preview boundary."],
      ["agent_message_chunk", ${JSON.stringify(historyBoundaryText)}],
    ]) {
      send({ jsonrpc: "2.0", method: "session/update", params: {
        sessionId: message.params.sessionId,
        update: { sessionUpdate, content: { type: "text", text } },
      } })
    }
    send({ jsonrpc: "2.0", id: message.id, result: {} })
  } else if (message.method === "session/prompt") {
    const count = message.params.prompt.filter((part) => part.type === "image").length
    const prompt = message.params.prompt.find((part) => part.type === "text")?.text
    const protectedChunks = ${JSON.stringify(Object.fromEntries(protectedResponseCases.map(({ kind, chunks }) => [kind, chunks])))}
    const chunks = prompt === "show times"
      ? ["Now at 05:", "57Z; then 2000-01-02T05:57Z. Code: \u006005:57Z\u0060"]
      : protectedChunks[prompt] ?? ["IMAGE_COUNT:" + count]
    for (const text of chunks) {
      send({ jsonrpc: "2.0", method: "session/update", params: {
        sessionId: "mock-session",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      } })
    }
    send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } })
  }
})
`)
    const sessionStorePath = join(cwd, "test-sessions.json")
    writeFileSync(sessionStorePath, JSON.stringify({
      version: 1,
      sessions: [{
        connector: "web", threadId: "test-response-history", sessionId: "mock-history-session",
        cwd, backendId: "web-fixture", updatedAt: "2000-01-02T00:00:00Z",
      }],
    }))
    return {
      botName: TEST_BOT_NAME,
      responseTimeZone: "Asia/Tokyo",
      sessionStorePath,
      sessionPicker: { enabled: true, connectors: ["web"] },
      acp: { command: "bun", args: [mockAcpPath], backendId: "web-fixture" },
      web: { attachments: { enabled: true } },
    }
  }))
  afterAll(stopServer)

  test("forwards validated images to ACP instead of response-image counters", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?clientId=test-image-forwarding`)
    const imageData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z1ZsAAAAASUVORK5CYII="

    const response = await new Promise<string>((resolve, reject) => {
      let chunks = ""
      const timeout = setTimeout(() => reject(new Error("timeout")), 5000)
      ws.onerror = reject
      ws.onmessage = (event) => {
        const message = JSON.parse(event.data)
        if (message.type === "connected") {
          ws.send(JSON.stringify({
            type: "message",
            text: "inspect this",
            images: [{ mimeType: "image/png", data: imageData }],
          }))
        } else if (message.type === "chunk") {
          chunks += message.text
        } else if (message.type === "error") {
          clearTimeout(timeout)
          reject(new Error(message.message))
        } else if (message.type === "done") {
          clearTimeout(timeout)
          resolve(chunks)
        }
      }
    })

    expect(response).toBe("IMAGE_COUNT:1")
    ws.close()
  })

  test("preserves raw ACP chunks and presents split timestamps only on completion", async () => {
    const { chunks, finalPacket } = await requestCompletion("test-response-times", "show times")

    expect(chunks).toEqual(["Now at 05:", "57Z; then 2000-01-02T05:57Z. Code: `05:57Z`"])
    // 05:57Z is 14:57 on the send UTC date in Tokyo. A local date appears
    // if the connector already crossed Tokyo midnight when it sent this.
    expect(finalPacket).toEqual({
      type: "done",
      displayText: expect.stringMatching(/^Now at (?:\d{4}-\d{2}-\d{2} )?14:57 GMT\+9 \(05:57Z\); then 2000-01-02 14:57 GMT\+9 \(2000-01-02T05:57Z\)\. Code: `05:57Z`$/),
    })
  })

  test.each(protectedResponseCases)("preserves $kind in the standalone completion", async (scenario) => {
    const { chunks, finalPacket } = await requestCompletion(crypto.randomUUID(), scenario.kind)

    expect(chunks).toEqual(scenario.chunks)
    expect(finalPacket.displayText).toBe(scenario.displayText)
  })

  test("presents dated assistant timestamps in reloaded ACP history only when they fit", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?clientId=test-response-history`)

    try {
      const response = await new Promise<string>((resolve, reject) => {
        ws.onerror = () => reject(new Error("WebSocket failed"))
        ws.onmessage = (event) => {
          const packet = JSON.parse(event.data)
          if (packet.type === "connected") ws.send(JSON.stringify({ type: "message", text: "/r" }))
          if (packet.type === "error") reject(new Error(packet.message))
          if (packet.type === "response") resolve(packet.text)
        }
      })

      expect(response).toContain("Session: mock-history-session\n")
      expect(response).toContain("User: User quoted 2000-01-02T05:57Z.\n")
      expect(response).toContain(
        "Assistant: archive --at 2000-01-03T05:57Z Check 05:57Z; dated 2000-01-02 14:57 GMT+9 (2000-01-02T05:57Z). Code: `2000-01-02T05:57Z`\n",
      )
      expect(response).toContain(`Assistant: ${historyBoundaryText}\n`)
    } finally {
      ws.close()
    }
  })
})

// =============================================================================
// Origin enforcement tests
// =============================================================================

describe("web connector origin enforcement", () => {
  beforeAll(() =>
    startServer({ WEB_ALLOWED_ORIGINS: "https://allowed.com,https://also-ok.com" }),
  )
  afterAll(stopServer)

  test("allows WebSocket from permitted origin", async () => {
    // Bun's WebSocket client doesn't send Origin, so we test via HTTP upgrade
    // with fetch (which won't actually upgrade but lets us check the status)
    const res = await fetch(`${BASE}/ws?clientId=origin-ok`, {
      headers: {
        Upgrade: "websocket",
        Connection: "Upgrade",
        Origin: "https://allowed.com",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version": "13",
      },
    })
    // Successful upgrade returns 101 or Bun may handle it differently
    // The key test: it should NOT be 403
    expect(res.status).not.toBe(403)
  })

  test("rejects WebSocket from forbidden origin", async () => {
    const res = await fetch(`${BASE}/ws?clientId=origin-bad`, {
      headers: {
        Upgrade: "websocket",
        Connection: "Upgrade",
        Origin: "https://evil.com",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version": "13",
      },
    })
    expect(res.status).toBe(403)
  })

  test("CORS headers reflect allowed origin", async () => {
    const res = await fetch(`${BASE}/widget.js`, {
      headers: { Origin: "https://allowed.com" },
    })
    expect(res.headers.get("access-control-allow-origin")).toBe("https://allowed.com")
  })

  test("CORS headers reject unknown origin", async () => {
    const res = await fetch(`${BASE}/widget.js`, {
      headers: { Origin: "https://evil.com" },
    })
    const acao = res.headers.get("access-control-allow-origin")
    expect(acao).not.toBe("https://evil.com")
  })
})
