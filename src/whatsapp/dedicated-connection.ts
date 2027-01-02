import { DisconnectReason, proto } from "baileys"
import type { BaileysEventMap, WAVersion } from "baileys"
import { setTimeout as wait } from "node:timers/promises"
import { isRecord } from "../otp/guards"
import { DedicatedRefusal } from "./dedicated-config"
import type { AcceptedPosts } from "./dedicated-relay"
import type { AiScope, BoundOwner, Upsert } from "./dedicated-scope"
import { bindOwner } from "./dedicated-scope"
import { closeCode, removedDevice } from "./dedicated-provider"
import type { Provider, ProviderFactory } from "./dedicated-provider"

type Updates = BaileysEventMap
type Refusal = "refused" | "credentials" | "identity"
type ConnectionStatus = "online" | "reconnecting" | "device-removed" | Refusal | "operational-error" | `closed-${number}`
type Closure = "transient" | "outdated" | "device-removed" | Refusal | "stopped" | "operational"
type Active = {
  readonly signal: AbortSignal
  readonly provider: Provider
}
type ConnectionOptions = {
  readonly route: AiScope
  readonly signal: AbortSignal
  readonly now: () => number
  readonly posts: Pick<AcceptedPosts, "invalidate" | "clear">
  readonly status: (status: ConnectionStatus) => void
  readonly newestVersion: () => Promise<WAVersion | undefined>
  readonly openProvider: ProviderFactory
  readonly runLive: (active: Active & { readonly liveSince: number; readonly owner: BoundOwner }) => LiveConnection
}
type LiveConnection = {
  readonly ingest: (upsert: Upsert) => Promise<void>
  readonly poll: () => Promise<void>
}

/**
 * Only a dropped line or a server-side fault is worth another login as is, and 405, a client that is too old, one
 * with a newer version. With any other code WhatsApp refuses this client: 402 is a temporary ban, 403 a locked
 * account, 406 a ban, 409 a rejected client, 440 a second client on the same login. whatsmeow stops on those too.
 */
export function disconnect(error: unknown): Closure {
  if (error instanceof DedicatedRefusal) return error.code === "identity" ? "identity" : "credentials"
  const code = closeCode(error)
  if (code === undefined) return "transient"
  if ((isRecord(error) && removedDevice(error.data)) || code === DisconnectReason.loggedOut) return "device-removed"
  if (code === 405) return "outdated"
  const dropped = code === DisconnectReason.connectionLost || code === DisconnectReason.connectionClosed
  return dropped || code >= 500 ? "transient" : "refused"
}

async function runConnection(options: ConnectionOptions, version: WAVersion | undefined): Promise<{ readonly outcome: Closure; readonly readyAt?: number }> {
  const provider = options.openProvider(version)
  const generation = new AbortController()
  const signal = AbortSignal.any([options.signal, generation.signal])
  let open = false
  let drained = false
  let readyAt: number | undefined
  let live: LiveConnection | undefined
  let liveOwner: BoundOwner | undefined
  let polling: Promise<void> | undefined
  const pendingInbound = new Set<Promise<void>>()
  const closed = Promise.withResolvers<Closure>()
  function finish(outcome: Closure): void {
    generation.abort()
    closed.resolve(outcome)
  }
  const stop = (): void => finish("stopped")
  const fenceTimeout = setTimeout(() => finish("transient"), 90_000)

  function connection({ connection, lastDisconnect, receivedPendingNotifications, qr }: Updates["connection.update"]): void {
    if (signal.aborted) return
    if (connection === "close") {
      const code = closeCode(lastDisconnect?.error)
      if (code !== undefined) options.status(`closed-${code}`)
      return finish(disconnect(lastDisconnect?.error))
    }
    if (qr !== undefined) return finish("credentials")
    if (connection === "open") open = true
    if (receivedPendingNotifications === true) drained = true
    if (!open || !drained || live) return
    const owner = bindOwner(provider.user, options.route.ownerJid)
    if (!owner) return finish("identity")
    liveOwner = owner
    readyAt = options.now()
    clearTimeout(fenceTimeout)
    // WhatsApp dates a post to the second.
    live = options.runLive({ provider, signal, liveSince: readyAt - readyAt % 1_000, owner })
    polling = live.poll().catch(() => finish("operational"))
    options.status("online")
  }

  function upsert(event: Upsert): void {
    if (!live || !liveOwner || signal.aborted) return
    const owner = bindOwner(provider.user, options.route.ownerJid)
    if (!owner || owner.size !== liveOwner.size || ![...liveOwner].every((jid) => owner.has(jid))) return finish("identity")
    const operation = live.ingest(event).catch(() => finish("operational"))
    pendingInbound.add(operation)
    void operation.then(() => pendingInbound.delete(operation))
  }
  function deleted(event: Updates["messages.delete"]): void {
    if ("keys" in event) options.posts.invalidate(event.keys)
    else if (event.jid === options.route.aiGroupJid) options.posts.clear()
  }
  function updated(events: Updates["messages.update"]): void {
    options.posts.invalidate(events.filter(({ update }) => update.message !== undefined || update.messageStubType === proto.WebMessageInfo.StubType.REVOKE).map(({ key }) => key))
  }

  provider.ev.on("connection.update", connection)
  provider.ev.on("messages.upsert", upsert)
  provider.ev.on("messages.delete", deleted)
  provider.ev.on("messages.update", updated)
  options.signal.addEventListener("abort", stop, { once: true })
  if (options.signal.aborted) stop()
  const outcome = await closed.promise
  clearTimeout(fenceTimeout)
  options.signal.removeEventListener("abort", stop)
  provider.ev.off("connection.update", connection)
  provider.ev.off("messages.upsert", upsert)
  provider.ev.off("messages.delete", deleted)
  provider.ev.off("messages.update", updated)
  try {
    await provider.close()
  } finally {
    await Promise.all([polling, ...pendingInbound])
  }
  return { outcome, readyAt }
}

export async function runDedicatedConnection(options: ConnectionOptions): Promise<number> {
  let reconnectDelay = 1_000
  let version: WAVersion | undefined
  let renewed = false
  while (!options.signal.aborted) {
    const { outcome, readyAt } = await runConnection(options, version)
    if (readyAt !== undefined && options.now() - readyAt >= 60_000) {
      reconnectDelay = 1_000
      renewed = false
    }
    switch (outcome) {
      case "stopped": return 0
      case "operational": options.status("operational-error"); return 1
      case "device-removed": options.status(outcome); return 3
      case "identity":
      case "credentials":
      case "refused": options.status(outcome); return 2
      case "outdated":
        // WhatsApp turns away the version Baileys was released with some months later, long before Baileys stops working.
        if (!renewed) {
          version = await options.newestVersion()
          renewed = true
          if (version) break
        }
        options.status("refused")
        return 2
      case "transient":
        if (options.signal.aborted) return 0
        options.status("reconnecting")
        try {
          await wait(reconnectDelay, undefined, { signal: options.signal })
        } catch (error) {
          if (error instanceof Error && error.name === "AbortError") return 0
          throw error
        }
        reconnectDelay = Math.min(60_000, reconnectDelay * 2)
        break
      default: return outcome satisfies never
    }
  }
  return 0
}
