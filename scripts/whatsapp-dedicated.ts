#!/usr/bin/env bun
import { lstatSync, realpathSync, writeSync } from "node:fs"
import { dirname } from "node:path"
import { ensurePrivateDir } from "../src/otp/private-files"
import { RelayClient } from "../src/relay/client"
import { ReplyAttempts } from "../src/whatsapp/dedicated-attempts"
import { DedicatedRefusal, loadDedicatedConfig } from "../src/whatsapp/dedicated-config"
import { silenceDedicatedConsole } from "../src/whatsapp/dedicated-console"
import { AcceptedPosts, DedicatedRelay } from "../src/whatsapp/dedicated-relay"
import type { Provider } from "../src/whatsapp/dedicated-provider"
import { FamilyNotificationNotSubmitted, startFamilyNotifications } from "../src/whatsapp/family-notify"

function status(code: string): void {
  writeSync(1, `whatsapp-dedicated ${code}\n`)
}

function privateDirectory(path: string): void {
  if (realpathSync(path) !== path) throw new DedicatedRefusal("config")
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o700) throw new DedicatedRefusal("config")
}

function preparePrivateDirectory(path: string): void {
  if (realpathSync(dirname(path)) !== dirname(path)) throw new DedicatedRefusal("config")
  ensurePrivateDir(path)
  privateDirectory(path)
}

async function main(args: readonly string[]): Promise<number> {
  if (args.length === 1 && args[0] === "--help") {
    writeSync(1, "Usage: bun --no-env-file scripts/whatsapp-dedicated.ts --config ABSOLUTE_PRIVATE_FILE\nExit status: 0 stopped; 1 operational failure, or another process holds the login; 2 config/auth/identity refusal; 3 provider logout or removal.\n")
    return 0
  }
  const [option, path] = args
  if (args.length !== 2 || option !== "--config" || !path) throw new DedicatedRefusal("config")
  process.umask(0o077)
  const config = loadDedicatedConfig(path)
  silenceDedicatedConsole()
  const [{ lockDedicatedAuth, loadDedicatedAuth }, { runDedicatedConnection }, { dedicatedProvider, newestVersion }] = await Promise.all([
    import("../src/whatsapp/dedicated-auth"), import("../src/whatsapp/dedicated-connection"), import("../src/whatsapp/dedicated-provider"),
  ])
  using authLock = lockDedicatedAuth(config.authDir)
  const auth = await loadDedicatedAuth(config)
  preparePrivateDirectory(config.stateDir)
  privateDirectory(dirname(config.relaySocketPath))
  const relaySocket = lstatSync(config.relaySocketPath, { throwIfNoEntry: false })
  if (relaySocket && (!relaySocket.isSocket() || relaySocket.uid !== process.getuid?.() || (relaySocket.mode & 0o7777) !== 0o600)) {
    throw new DedicatedRefusal("config")
  }
  if (config.family) preparePrivateDirectory(dirname(config.family.socketPath))
  using attempts = new ReplyAttempts(config.stateDir)
  const posts = new AcceptedPosts(config.aiGroupJid)
  const relay = new RelayClient(config.relaySocketPath)
  const stop = new AbortController()
  const requestStop = (): void => stop.abort()
  // Everything this script starts is awaited, so this can only be a request of Baileys' own that failed. It reports a lost
  // connection separately.
  const strayFailure = (): void => status("library-error")
  let active: { readonly provider: Provider; readonly signal: AbortSignal } | undefined
  let notifications: ReturnType<typeof startFamilyNotifications> | undefined
  process.on("SIGINT", requestStop)
  process.on("SIGTERM", requestStop)
  process.on("unhandledRejection", strayFailure)
  try {
    if (config.family) {
      notifications = startFamilyNotifications({
        socketPath: config.family.socketPath,
        stateDir: config.stateDir,
        send: async (text) => {
          if (!active || active.signal.aborted) throw new FamilyNotificationNotSubmitted()
          return active.provider.sendFamily(text, active.signal)
        },
      })
    }
    status("starting")
    return await runDedicatedConnection({
      route: config,
      signal: stop.signal,
      now: Date.now,
      posts,
      status,
      newestVersion,
      openProvider: dedicatedProvider(config, auth),
      runLive: ({ provider, signal, liveSince, owner }) => {
        active = { provider, signal }
        // Only the long poll ends with the connection. A post or a receipt on its way to the relay still arrives.
        const polling = new RelayClient(config.relaySocketPath, Object.assign(
          (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => fetch(input, {
            ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
          }),
          { preconnect: fetch.preconnect },
        ))
        return new DedicatedRelay({ scope: { route: config, owner, liveSince }, signal, sendReply: (parent, text, validity) => provider.sendReply(parent, text, validity) },
          { posts, relay, polling, attempts, now: Date.now, status })
      },
    })
  } finally {
    try {
      notifications?.stop()
    } finally {
      process.off("SIGINT", requestStop)
      process.off("SIGTERM", requestStop)
      process.off("unhandledRejection", strayFailure)
    }
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2))
  } catch (error) {
    status(error instanceof DedicatedRefusal ? error.code : "operational-error")
    // The login can be held by a connector that is still closing its connection. Another run may help then, and until the
    // lock is free it never reaches WhatsApp.
    process.exitCode = error instanceof DedicatedRefusal && error.code !== "auth-locked" ? 2 : 1
  }
}
