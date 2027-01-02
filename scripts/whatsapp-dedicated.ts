#!/usr/bin/env bun
import { lstatSync, realpathSync, writeSync } from "node:fs"
import { dirname } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { ensurePrivateDir } from "../src/otp/private-files"
import { RelayClient } from "../src/relay/client"
import { DedicatedRefusal, loadDedicatedConfig } from "../src/whatsapp/dedicated-config"
import { silenceDedicatedConsole } from "../src/whatsapp/dedicated-console"
import { DeviceStore } from "../src/whatsapp/dedicated-store"
import { SentLog } from "../src/whatsapp/sent-log"

function status(code: string): void {
  writeSync(1, `whatsapp-dedicated ${code}\n`)
}

function preparePrivateDirectory(path: string): void {
  if (realpathSync(dirname(path)) !== dirname(path)) throw new DedicatedRefusal("config")
  ensurePrivateDir(path)
  const stat = lstatSync(path)
  if (realpathSync(path) !== path || (stat.mode & 0o7777) !== 0o700) throw new DedicatedRefusal("config")
}

async function main(args: readonly string[]): Promise<number> {
  if (args.length === 1 && args[0] === "--help") {
    writeSync(1, `Usage: bun --no-env-file scripts/whatsapp-dedicated.ts --config DIR/ACCOUNT/device.json
  Runs the device linked to one account, as whatsapp-configure.ts set it up. One process per account.
Exit status: 0 stopped; 1 operational failure, or another process holds the login; 2 config/auth/identity refusal; 3 provider logout or removal.
`)
    return 0
  }
  const [option, path] = args
  if (args.length !== 2 || option !== "--config" || !path) throw new DedicatedRefusal("config")
  process.umask(0o077)
  const config = loadDedicatedConfig(path)
  silenceDedicatedConsole()
  const [{ lockDedicatedAuth, loadDedicatedAuth }, { runDedicatedConnection }, { DedicatedInbound }, { DedicatedOutbound, SendPause }, { dedicatedProvider, newestVersion }, { Pictures }] = await Promise.all([
    import("../src/whatsapp/dedicated-auth"), import("../src/whatsapp/dedicated-connection"), import("../src/whatsapp/dedicated-inbound"),
    import("../src/whatsapp/dedicated-outbound"), import("../src/whatsapp/dedicated-provider"), import("../src/whatsapp/dedicated-pictures"),
  ])
  using _authLock = lockDedicatedAuth(config.authDir)
  const auth = await loadDedicatedAuth(config)
  preparePrivateDirectory(config.stateDir)
  preparePrivateDirectory(dirname(config.relaySocketPath))
  const relaySocket = lstatSync(config.relaySocketPath, { throwIfNoEntry: false })
  if (relaySocket && (!relaySocket.isSocket() || relaySocket.uid !== process.getuid?.() || (relaySocket.mode & 0o7777) !== 0o600)) {
    throw new DedicatedRefusal("config")
  }
  using store = new DeviceStore(config.stateDir)
  const log = new SentLog(config.sentLog, config.account)
  const relay = new RelayClient(config.relaySocketPath)
  const pictures = new Pictures(config.stateDir)
  pictures.forget(Date.now())
  const inbound = new DedicatedInbound(config, { store, relay, pictures, now: Date.now, pause: Bun.sleep, status })
  const pause = new SendPause()
  const wait = async (ms: number, signal: AbortSignal): Promise<void> => {
    // It rejects only when the connection ends, and then there is nothing to wait for.
    if (ms > 0) await sleep(ms, undefined, { signal }).catch(() => {})
  }
  const stop = new AbortController()
  const requestStop = (): void => stop.abort()
  // Everything this script starts is awaited, so this can only be a request of Baileys' own that failed. It reports a lost
  // connection separately.
  const strayFailure = (): void => status("library-error")
  process.on("SIGINT", requestStop)
  process.on("SIGTERM", requestStop)
  process.on("unhandledRejection", strayFailure)
  const cleaning = setInterval(() => pictures.forget(Date.now()), 3_600_000)
  try {
    status("starting")
    // A stop or a refusal by WhatsApp ends both.
    const ended = new AbortController()
    let failed = false
    const forwarding = inbound.forward(ended.signal).catch(() => {
      failed = true
      stop.abort()
    })
    try {
      const exit = await runDedicatedConnection({
        ownerJid: config.ownerJid,
        signal: stop.signal,
        now: Date.now,
        status,
        newestVersion,
        openProvider: dedicatedProvider({ ownerJid: config.ownerJid, chats: config }, auth),
        ingest: (upsert, owner) => inbound.take(upsert, owner),
        receipts: (updates) => inbound.receipts(updates),
        lateAnswer: (messageId, code) => inbound.lateAnswer(messageId, code),
        runLive: ({ provider, signal }) => {
          // Only the long poll ends with the connection. What became of a message still reaches the relay.
          const polling = new RelayClient(config.relaySocketPath, Object.assign(
            (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => fetch(input, {
              ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
            }),
            { preconnect: fetch.preconnect },
          ))
          return new DedicatedOutbound(config, { provider, signal }, { store, log, relay, polling, now: Date.now, pause, wait, status }).poll()
        },
      })
      if (!failed) return exit
      status("operational-error")
      return 1
    } finally {
      ended.abort()
      await forwarding
    }
  } finally {
    clearInterval(cleaning)
    process.off("SIGINT", requestStop)
    process.off("SIGTERM", requestStop)
    process.off("unhandledRejection", strayFailure)
  }
}

if (import.meta.main) {
  try {
    // Everything that matters was awaited. Baileys leaves timers behind that would keep the process for half a minute.
    process.exit(await main(process.argv.slice(2)))
  } catch (error) {
    status(error instanceof DedicatedRefusal ? error.code : "operational-error")
    // The login can be held by a connector that is still closing its connection. Another run may help then, and until the
    // lock is free it never reaches WhatsApp.
    process.exit(error instanceof DedicatedRefusal && error.code !== "auth-locked" ? 2 : 1)
  }
}
