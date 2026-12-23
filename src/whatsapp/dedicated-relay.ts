import { createHash } from "node:crypto"
import type { WAMessageKey } from "baileys"
import { isRecord, isSafeInt } from "../otp/guards"
import { RelayError } from "../relay/client"
import type { RelayClient } from "../relay/client"
import { observeLiveOwner, oneAiMessage, providerMessageId, REPLY_WINDOW_MS } from "./dedicated-scope"
import type { AiParent, LiveScope, Upsert } from "./dedicated-scope"
import type { ReplyAttempts, ReplyDisposition } from "./dedicated-attempts"

type RelayPort = Pick<RelayClient, "inbound" | "outbox">
type Settlements = Pick<RelayClient, "ack" | "nack" | "markUncertain">
type DeliveryStatus = "inbound-error" | "outbox-error" | "relay-settlement-error" | "reply-uncertain" | "parent-capacity"
type RelaySession = {
  readonly scope: LiveScope
  readonly signal: AbortSignal
  readonly sendReply: (parent: AiParent, text: string, signal: AbortSignal) => Promise<ReplyDisposition>
}
type ParentEntry = { readonly parent: AiParent; readonly accepted: Promise<boolean>; readonly validity: AbortController }
const MAX_PARENTS = 1024

function outboxId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value) && value === value.trim()
}

export class DedicatedRelay {
  private readonly parents = new Map<string, ParentEntry>()
  private readonly invalidated = new Map<string, number>()

  constructor(
    private readonly session: RelaySession,
    private readonly dependencies: { readonly relay: RelayPort; readonly settlements: Settlements; readonly attempts: ReplyAttempts; readonly now: () => number; readonly status: (status: DeliveryStatus) => void },
  ) {}

  async ingest({ type, requestId, messages }: Upsert): Promise<void> {
    if (type !== "notify" || requestId !== undefined || this.session.signal.aborted) return
    const { now, relay, status } = this.dependencies
    const observedAt = now()
    for (const [id, entry] of this.parents) if (entry.parent.replyBy <= observedAt) this.parents.delete(id)
    for (const [id, replyBy] of this.invalidated) if (replyBy <= observedAt) this.invalidated.delete(id)
    const requests: Promise<boolean>[] = []
    for (const message of messages) {
      if (this.session.signal.aborted) break
      const observed = observeLiveOwner(message, this.session.scope, observedAt)
      if (!observed || this.invalidated.has(observed.eventId)) continue
      const { command } = observed
      const previous = this.parents.get(observed.eventId)?.parent
      if (previous) {
        if (!command || previous.postedAt !== command.parent.postedAt || previous.quotedText !== command.parent.quotedText ||
            previous.participantJid !== command.parent.participantJid) this.invalidate([message.key])
        continue
      }
      if (!command) continue
      const { parent, inbound } = command
      if (this.parents.size + this.invalidated.size >= MAX_PARENTS) {
        status("parent-capacity")
        break
      }
      const accepted = relay.inbound(inbound).then((result) => result?.state === "accepted" || result?.state === "duplicate", (error: unknown) => {
        if (!(error instanceof RelayError)) throw error
        status("inbound-error")
        return false
      })
      this.parents.set(parent.eventId, { parent, accepted, validity: new AbortController() })
      requests.push(accepted)
    }
    await Promise.all(requests)
  }

  invalidate(keys: readonly WAMessageKey[]): void {
    for (const key of keys) {
      if (key.remoteJid !== this.session.scope.route.aiGroupJid || !providerMessageId(key.id)) continue
      const entry = this.parents.get(key.id)
      if (!entry) continue
      entry.validity.abort()
      this.invalidated.set(key.id, entry.parent.replyBy)
      this.parents.delete(key.id)
    }
  }

  clearParents(): void {
    for (const [id, entry] of this.parents) {
      entry.validity.abort()
      this.invalidated.set(id, entry.parent.replyBy)
    }
    this.parents.clear()
  }

  private async settle(id: string, disposition: ReplyDisposition = { kind: "refused" }): Promise<void> {
    const { settlements, status } = this.dependencies
    try {
      switch (disposition.kind) {
        case "confirmed": await settlements.ack(id, disposition.providerId); break
        case "refused": await settlements.nack(id, "dedicated transport refused before submission", true); break
        case "uncertain": await settlements.markUncertain(id); break
        default: disposition satisfies never
      }
    } catch (error) {
      if (!(error instanceof RelayError)) throw error
      status("relay-settlement-error")
    }
  }

  async deliver(value: unknown): Promise<void> {
    if (!isRecord(value) || !outboxId(value.outboxId)) return
    const { outboxId: id, roomId, replyToEventId, threadRootId, replyBy, kind, text } = value
    const { scope, signal, sendReply } = this.session
    const { attempts, now, status } = this.dependencies
    if (kind !== "reply" || roomId !== scope.route.aiGroupJid || !providerMessageId(replyToEventId) ||
        threadRootId !== replyToEventId || !isSafeInt(replyBy) || typeof text !== "string") return this.settle(id)
    const formatted = oneAiMessage(text)
    if (!formatted) return this.settle(id)
    const fingerprint = createHash("sha256").update(JSON.stringify([id, replyBy, formatted])).digest("hex")
    const prior = attempts.prior(roomId, replyToEventId)
    if (prior) return this.settle(id, prior.outbox === fingerprint ? prior.disposition : undefined)

    const entry = this.parents.get(replyToEventId)
    if (!entry || !(await entry.accepted) || this.parents.get(replyToEventId) !== entry || signal.aborted ||
        entry.parent.replyBy !== replyBy || replyBy <= now() || replyBy - now() > REPLY_WINDOW_MS) return this.settle(id)
    if (!attempts.reserve(roomId, replyToEventId, fingerprint)) return this.settle(id)
    const disposition = await sendReply(entry.parent, formatted, AbortSignal.any([signal, entry.validity.signal]))
    if (disposition.kind === "uncertain") status("reply-uncertain")
    else attempts.settle(roomId, replyToEventId, disposition)
    await this.settle(id, disposition)
  }

  async poll(): Promise<void> {
    const { signal } = this.session
    const { relay, status } = this.dependencies
    while (!signal.aborted) {
      try {
        const response = await relay.outbox("whatsapp", 5_000)
        if (!Array.isArray(response?.items)) throw new RelayError("invalid outbox envelope")
        if (response.items.length === 0 && !signal.aborted) await Bun.sleep(250)
        for (const item of response.items) {
          if (signal.aborted) return
          await this.deliver(item)
        }
      } catch (error) {
        if (!(error instanceof RelayError)) throw error
        if (!signal.aborted) {
          status("outbox-error")
          await Bun.sleep(1_000)
        }
      }
    }
  }
}
