import { DisconnectReason, proto } from "baileys"
import type { BaileysEventMap, WAMessageKey } from "baileys"
import { isBoom } from "@hapi/boom"
import { setTimeout as wait } from "node:timers/promises"
import { DedicatedRefusal } from "./dedicated-config"
import type { AiScope, BoundOwner, Upsert } from "./dedicated-scope"
import { bindOwner } from "./dedicated-scope"
import { removedDevice } from "./dedicated-provider"
import type { Disconnect, Provider, ProviderFactory } from "./dedicated-provider"

type Updates = BaileysEventMap
type ConnectionStatus = "online" | "reconnecting" | "device-removed" | "credentials" | "identity" | "operational-error"
type Closure = Disconnect | "identity" | "stopped" | "operational"
type Active = {
  readonly signal: AbortSignal
  readonly provider: Provider
}
type ConnectionOptions = {
  readonly route: AiScope
  readonly signal: AbortSignal
  readonly now: () => number
  readonly status: (status: ConnectionStatus) => void
  readonly openProvider: ProviderFactory
  readonly runLive: (active: Active & { readonly liveSince: number; readonly owner: BoundOwner }) => LiveConnection
}
type LiveConnection = {
  readonly ingest: (upsert: Upsert) => Promise<void>
  readonly invalidate: (keys: readonly WAMessageKey[]) => void
  readonly clearParents: () => void
  readonly poll: () => Promise<void>
}

export function disconnect(error: unknown): Closure {
  if (error instanceof DedicatedRefusal) return error.code === "identity" ? "identity" : "credentials"
  if (!isBoom(error)) return "transient"
  if (removedDevice(error.data) || error.output.statusCode === DisconnectReason.loggedOut) return "device-removed"
  switch (error.output.statusCode) {
    case DisconnectReason.connectionReplaced:
    case DisconnectReason.badSession:
    case DisconnectReason.multideviceMismatch:
    case DisconnectReason.forbidden:
      return "credentials"
    default:
      return "transient"
  }
}

async function runConnection(options: ConnectionOptions): Promise<{ readonly outcome: Closure; readonly readyAt?: number }> {
  const provider = options.openProvider()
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
    if (connection === "close") return finish(disconnect(lastDisconnect?.error))
    if (qr !== undefined) return finish("credentials")
    if (connection === "open") open = true
    if (receivedPendingNotifications === true) drained = true
    if (!open || !drained || live) return
    const owner = bindOwner(provider.user, options.route.ownerJid)
    if (!owner) return finish("identity")
    liveOwner = owner
    readyAt = options.now()
    clearTimeout(fenceTimeout)
    live = options.runLive({ provider, signal, liveSince: readyAt, owner })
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
    if (!live || signal.aborted) return
    if ("keys" in event) live.invalidate(event.keys)
    else if (event.jid === options.route.aiGroupJid) live.clearParents()
  }
  function updated(events: Updates["messages.update"]): void {
    if (!live || signal.aborted) return
    live.invalidate(events.filter(({ update }) => update.message !== undefined || update.messageStubType === proto.WebMessageInfo.StubType.REVOKE).map(({ key }) => key))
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
  while (!options.signal.aborted) {
    const { outcome, readyAt } = await runConnection(options)
    switch (outcome) {
      case "stopped": return 0
      case "operational": options.status("operational-error"); return 1
      case "device-removed": options.status(outcome); return 3
      case "identity":
      case "credentials": options.status(outcome); return 2
      case "transient":
        if (options.signal.aborted) return 0
        options.status("reconnecting")
        if (readyAt !== undefined && options.now() - readyAt >= 60_000) reconnectDelay = 1_000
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
