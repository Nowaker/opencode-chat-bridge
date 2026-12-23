import { writeSync } from "node:fs"
import { createRequire } from "node:module"
import { createInterface } from "node:readline/promises"
import { Writable } from "node:stream"
import { parseArgs } from "node:util"
import makeWASocket, { initAuthCreds, useMultiFileAuthState } from "baileys"
import type { AuthenticationCreds, AuthenticationState, SocketConfig, WAVersion } from "baileys"
import baileysPackage from "baileys/package.json" with { type: "json" }
import { dependencies } from "../package.json" with { type: "json" }
import { silenceDedicatedConsole } from "../src/whatsapp/dedicated-console"
import { newestVersion } from "../src/whatsapp/dedicated-provider"
import { checkFreshStore, linkedOwner, lockFreshStore, PairingError, publishLinkedStore } from "./pair-whatsapp-store"
import { enroll, trackKeyWrites } from "./pair-whatsapp-session"
import type { PairingDisplay } from "./pair-whatsapp-session"

const usage = `Usage: bun --no-env-file scripts/pair-whatsapp.ts --auth-dir ABSOLUTE_PATH [--check | --qr]
  Default: phone pairing code; enter the number in the private prompt, not on the command line.
  --check  Offline readiness only; no files created or changed and no sockets opened.
  --qr     Scan a QR instead of requesting a phone pairing code.
Live enrollment requires a private foreground terminal (direct SSH or local; no capture or multiplexer).
Exit codes: 0 ready/linked, 2 usage or private terminal, 3 preflight/store/lock, 4 pairing/socket,
            5 auth persistence, 124 deadline, 130 interrupted (Ctrl-C or termination).
`

function renderQr(text: string): string {
  const renderer: unknown = createRequire(import.meta.url)("qrcode-terminal")
  if (typeof renderer !== "object" || !renderer || !("generate" in renderer) || typeof renderer.generate !== "function") {
    throw new PairingError(3, "The pinned QR renderer is unavailable.")
  }
  let picture: string | undefined
  renderer.generate(text, { small: true }, (output: string) => { picture = output })
  if (!picture) throw new PairingError(3, "The pinned QR renderer did not render a QR.")
  return picture
}

const screenClear = "\x1b[2J\x1b[H"
function showPairing(display: PairingDisplay): void {
  let text: string
  switch (display.kind) {
    case "code":
      text = `WhatsApp > Linked devices > Link a device > Link with phone number instead\n\n${display.value.slice(0, 4)}-${display.value.slice(4)}`
      break
    case "qr":
      text = `WhatsApp > Linked devices > Link a device\n\n${renderQr(display.value)}`
      break
    case "waiting": text = "Waiting for WhatsApp to offer enrollment..."; break
    case "reconnecting": text = "WhatsApp requested a restart. Verifying the new linked device..."; break
    case "verifying": text = "Closing enrollment or verifying the new linked device..."; break
  }
  writeSync(1, `${screenClear}${text}\n\nCtrl-C to cancel.\n`)
}

async function askPhone(controller: AbortController): Promise<string> {
  const muted = new Writable({ write(_chunk, _encoding, callback) { callback() } })
  const input = createInterface({ input: process.stdin, output: muted, terminal: true, historySize: 0 })
  input.once("SIGINT", () => controller.abort(new PairingError(130, "Pairing interrupted.")))
  input.once("close", () => controller.abort(new PairingError(130, "Pairing input closed.")))
  writeSync(1, `${screenClear}Enter your WhatsApp phone number including country code (digits only; not echoed): `)
  try {
    const number = (await input.question("", { signal: controller.signal })).trim()
    if (!/^[1-9]\d{6,14}$/.test(number)) throw new PairingError(2, "Expected 7-15 digits with a country code, without a leading zero or +.")
    return number
  } finally {
    input.removeAllListeners("close")
    input.close()
  }
}

function connect(auth: AuthenticationState, version?: WAVersion) {
  const discard = () => undefined
  const silent: SocketConfig["logger"] = {
    level: "silent", child: () => silent, trace: discard, debug: discard, info: discard, warn: discard, error: discard,
  }
  return makeWASocket({
    ...(version && { version }), auth, logger: silent, fireInitQueries: false, markOnlineOnConnect: false,
    syncFullHistory: false, shouldSyncHistoryMessage: () => false,
    connectTimeoutMs: 15_000, defaultQueryTimeoutMs: 15_000,
  })
}

function requirePrivateTerminal(): void {
  if (!process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY ||
      process.env.TMUX || process.env.STY || process.env.VIBETERM_CALL_ID || process.env.AGENT ||
      process.env.NODE_DEBUG || process.env.NODE_DEBUG_NATIVE || !process.env.TERM || process.env.TERM === "dumb") {
    throw new PairingError(2, "Run live enrollment in a private foreground terminal, outside agents, pipes and terminal multiplexers.")
  }
}

/** Only fixed operator messages cross the CLI boundary. */
function pairingError(error: unknown): PairingError {
  return error instanceof PairingError ? error : new PairingError(4, "Pairing could not finish; private provider details are suppressed.")
}

async function live(path: string, qr: boolean): Promise<void> {
  requirePrivateTerminal()
  process.umask(0o077)
  using _lock = openFreshStore(path)
  const controller = new AbortController()
  const signal = controller.signal
  const interrupt = () => controller.abort(new PairingError(130, "Pairing interrupted."))
  const expired = new PairingError(124, "Enrollment timed out; no successful result was confirmed.")
  const fatal = (error: PairingError): never => {
    writeSync(1, `${screenClear}\x1b[?1049l`)
    writeSync(2, `${error.message}\n`)
    process.exit(error.status)
  }
  const unexpected = () => fatal(new PairingError(4, "An unexpected socket/runtime failure interrupted enrollment."))
  process.once("uncaughtException", unexpected)
  // WhatsApp closes the connection right after accepting a new device, and what Baileys was still asking for may fail then.
  // Enrollment itself is awaited below and has a deadline.
  process.on("unhandledRejection", () => {})
  process.on("SIGINT", interrupt)
  process.on("SIGTERM", interrupt)
  process.on("SIGHUP", interrupt)
  const timeout = setTimeout(() => controller.abort(expired), 180_000)
  const watchdog = setTimeout(() => fatal(expired), 195_000)
  silenceDedicatedConsole()
  writeSync(1, "\x1b[?1049h")
  let creds: AuthenticationCreds | undefined
  try {
    const method = qr ? { kind: "qr" } as const : { kind: "phone", number: await askPhone(controller) } as const
    showPairing({ kind: "waiting" })
    const { state } = await useMultiFileAuthState(path)
    creds = state.creds
    const writes = trackKeyWrites(state.keys, controller)
    try {
      await enroll({ auth: { creds: state.creds, keys: writes.keys }, method, connect, newestVersion, show: showPairing, signal })
    } finally {
      await writes.seal()
    }
    signal.throwIfAborted()
    try {
      publishLinkedStore(path, creds, signal)
    } catch (error) { // no-excuse-ok: catch - filesystem details are not part of the terminal output contract
      if (error instanceof PairingError) throw error
      throw new PairingError(5, "Could not persist and verify the linked auth store.")
    }
  } catch (error) { // no-excuse-ok: catch - translate interrupted prompts without showing private input
    const { status, message } = pairingError(signal.aborted ? signal.reason : error)
    throw new PairingError(status, creds && linkedOwner(creds)
      ? `${message}\nThe phone had already accepted the new device, but it will not work. Remove it under Linked devices, then run this command again.` : message)
  } finally {
    writeSync(1, `${screenClear}\x1b[?1049l`)
    clearTimeout(timeout)
    clearTimeout(watchdog)
    process.off("SIGINT", interrupt)
    process.off("SIGTERM", interrupt)
    process.off("SIGHUP", interrupt)
  }
}

function openFreshStore(path: string): Disposable {
  try {
    return lockFreshStore(path)
  } catch (error) {
    if (error instanceof PairingError) throw error
    throw new PairingError(3, "Could not prepare or lock the fresh auth directory.")
  }
}

async function main(): Promise<void> {
  let values: { "auth-dir"?: string; check?: boolean; qr?: boolean; help?: boolean }
  try {
    ;({ values } = parseArgs({ options: {
      "auth-dir": { type: "string" }, check: { type: "boolean" }, qr: { type: "boolean" }, help: { type: "boolean" },
    } }))
  } catch { // no-excuse-ok: catch - parseArgs errors can echo an accidental phone-number argument
    throw new PairingError(2, usage)
  }
  if (values.help) { writeSync(1, usage); return }
  const path = values["auth-dir"]
  if (!path || (values.check && values.qr)) throw new PairingError(2, usage)

  try {
    // A checkout that was updated without its packages would only fail on the phone, with "Couldn't link device".
    if (!Bun.semver.satisfies(baileysPackage.version, dependencies.baileys)) {
      throw new PairingError(3, `Baileys ${baileysPackage.version} is installed, but this checkout needs ${dependencies.baileys}. Run bun install --frozen-lockfile.`)
    }
    const creds = initAuthCreds()
    if (creds.registered || creds.noiseKey.public.length !== 32) throw new PairingError(3, "Baileys did not initialize fresh credentials.")
    renderQr("offline-readiness")
    checkFreshStore(path)
  } catch (error) { // no-excuse-ok: catch - keep dependency and path exceptions private
    if (error instanceof PairingError) throw error
    throw new PairingError(3, "Offline preflight failed (dependency, path or permissions).")
  }
  if (values.check) {
    writeSync(1, `Ready offline: Baileys ${baileysPackage.version}, Bun ${Bun.version}, fresh store and QR renderer available.\n`)
    return
  }
  await live(path, values.qr === true)
  writeSync(1, "Linked and verified: registered auth and dedicated-link marker saved. No bridge was started.\n")
}

try {
  await main()
  process.exit(0)
} catch (error) {
  const { status, message } = pairingError(error)
  writeSync(2, `${message}\n`)
  process.exit(status)
}
