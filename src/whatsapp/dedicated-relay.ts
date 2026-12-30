import { createHash } from "node:crypto"
import { proto } from "baileys"
import type { WAMessageKey } from "baileys"
import { isRecord, isSafeInt } from "../otp/guards"
import { RelayError } from "../relay/client"
import type { RelayClient } from "../relay/client"
import type { InboundRequest, NackRequest } from "../relay/types"
import { AI_MESSAGE_BODY_LIMIT, observeLiveOwner, oneAiMessage, providerMessageId, REPLY_WINDOW_MS } from "./dedicated-scope"
import type { AiParent, LiveScope, Upsert } from "./dedicated-scope"
import type { ReplyAttempts, ReplyDisposition } from "./dedicated-attempts"

type RelayPort = Pick<RelayClient, "inbound" | "ack" | "nack" | "markUncertain">
type RefusalReason = NonNullable<NackRequest["refusalReason"]>
type Settlement = ReplyDisposition | { readonly kind: "refused"; readonly refusalReason: RefusalReason }
type RelayPolling = Pick<RelayClient, "outbox">
type DeliveryStatus = "inbound-error" | "outbox-error" | "relay-settlement-error" | "reply-uncertain" | "parent-capacity" | "post-ignored" | "post-unreadable"
type RelaySession = {
  readonly scope: LiveScope
  readonly signal: AbortSignal
  readonly sendReply: (parent: AiParent, text: string, signal: AbortSignal) => Promise<ReplyDisposition>
}
type ParentEntry = {
  readonly parent: AiParent
  readonly inbound: InboundRequest
  readonly validity: AbortController
  /** Whether the relay took the post. Undefined: it could not be asked, for one because it is restarting. */
  taken: Promise<boolean | undefined>
}
const MAX_PARENTS = 1024

function outboxId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value) && value === value.trim()
}

/** The posts this took as prompts. They outlive a connection: the relay is still offered one it missed, and an answer still finds its post. */
export class AcceptedPosts {
  readonly parents = new Map<string, ParentEntry>()
  readonly invalidated = new Map<string, number>()

  constructor(private readonly groupJid: string) {}

  expire(now: number): void {
    for (const [id, entry] of this.parents) if (entry.parent.replyBy <= now) this.parents.delete(id)
    for (const [id, replyBy] of this.invalidated) if (replyBy <= now) this.invalidated.delete(id)
  }

  /** An edited or deleted post gets no answer. */
  invalidate(keys: readonly WAMessageKey[]): void {
    for (const key of keys) {
      if (key.remoteJid !== this.groupJid || !providerMessageId(key.id)) continue
      const entry = this.parents.get(key.id)
      if (!entry) continue
      entry.validity.abort()
      this.invalidated.set(key.id, entry.parent.replyBy)
      this.parents.delete(key.id)
    }
  }

  clear(): void {
    for (const [id, entry] of this.parents) {
      entry.validity.abort()
      this.invalidated.set(id, entry.parent.replyBy)
    }
    this.parents.clear()
  }
}

export class DedicatedRelay {
  constructor(
    private readonly session: RelaySession,
    private readonly dependencies: { readonly posts: AcceptedPosts; readonly relay: RelayPort; readonly polling: RelayPolling; readonly attempts: ReplyAttempts; readonly now: () => number; readonly status: (status: DeliveryStatus) => void },
  ) {}

  async ingest({ type, requestId, messages }: Upsert): Promise<void> {
    if (type !== "notify" || requestId !== undefined || this.session.signal.aborted) return
    const { now, posts, status } = this.dependencies
    const observedAt = now()
    posts.expire(observedAt)
    const offers: Promise<void>[] = []
    for (const message of messages) {
      if (this.session.signal.aborted) break
      const observed = observeLiveOwner(message, this.session.scope, observedAt)
      if (!observed || posts.invalidated.has(observed.eventId)) continue
      const { command } = observed
      const previous = posts.parents.get(observed.eventId)?.parent
      if (previous) {
        // The same post again, when part of it had to be asked for twice, may carry a later time.
        if (!command || previous.quotedText !== command.parent.quotedText || previous.participantJid !== command.parent.participantJid) {
          posts.invalidate([message.key])
        }
        continue
      }
      if (!command) {
        status(message.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT ? "post-unreadable" : "post-ignored")
        continue
      }
      const { parent, inbound } = command
      if (posts.parents.size + posts.invalidated.size >= MAX_PARENTS) {
        status("parent-capacity")
        break
      }
      const entry: ParentEntry = { parent, inbound, validity: new AbortController(), taken: Promise.resolve(undefined) }
      posts.parents.set(parent.eventId, entry)
      offers.push(this.offer(entry).then((taken) => { if (!taken) status("inbound-error") }))
    }
    await Promise.all(offers)
  }

  private offer(entry: ParentEntry): Promise<boolean | undefined> {
    entry.taken = this.dependencies.relay.inbound(entry.inbound).then((result) => result?.state === "accepted" || result?.state === "duplicate", (error: unknown) => {
      if (!(error instanceof RelayError)) throw error
      return error.retryable ? undefined : false
    })
    return entry.taken
  }

  /** `definite`: a refusal that another offer of the same answer cannot change. */
  private async settle(id: string, disposition: Settlement = { kind: "refused" }, definite = true): Promise<void> {
    const { relay, status } = this.dependencies
    try {
      switch (disposition.kind) {
        case "confirmed": await relay.ack(id, disposition.providerId); break
        case "refused": await relay.nack(id, "dedicated transport refused before submission", definite, undefined,
          "refusalReason" in disposition ? disposition.refusalReason : undefined); break
        case "uncertain": await relay.markUncertain(id); break
        default: disposition satisfies never
      }
    } catch (error) {
      if (!(error instanceof RelayError)) throw error
      status("relay-settlement-error")
    }
  }

  private settleAttempt(id: string, fingerprint: string, prior: ReturnType<ReplyAttempts["prior"]>): Promise<void> {
    if (prior?.outbox === fingerprint) return this.settle(id, prior.disposition)
    return this.settle(id, { kind: "refused", refusalReason: prior?.disposition.kind === "confirmed"
      ? "reply-already-answered" : "reply-already-attempted" })
  }

  async deliver(value: unknown): Promise<void> {
    if (!isRecord(value) || !outboxId(value.outboxId)) return
    const { outboxId: id, roomId, replyToEventId, threadRootId, replyBy, kind, text } = value
    const { scope, signal, sendReply } = this.session
    const { attempts, now, posts, status } = this.dependencies
    // A notice is the relay's own word that a post failed for good. It takes the place of the reply.
    if ((kind !== "reply" && kind !== "notice") || roomId !== scope.route.aiGroupJid || !providerMessageId(replyToEventId) ||
        threadRootId !== replyToEventId || !isSafeInt(replyBy) || typeof text !== "string") {
      return this.settle(id, { kind: "refused", refusalReason: "invalid-item" })
    }
    const formatted = oneAiMessage(text)
    if (!formatted) return this.settle(id, { kind: "refused", refusalReason: "invalid-item" })
    const fingerprint = createHash("sha256").update(JSON.stringify([id, replyBy, formatted])).digest("hex")
    const prior = attempts.prior(roomId, replyToEventId)
    if (prior) return this.settleAttempt(id, fingerprint, prior)

    const entry = posts.parents.get(replyToEventId)
    if (signal.aborted) return this.settle(id)
    const taken = await entry?.taken
    if (signal.aborted) return this.settle(id)
    if (entry && (posts.parents.get(replyToEventId) !== entry || entry.parent.replyBy !== replyBy || taken === false)) {
      return this.settle(id, { kind: "refused", refusalReason: "parent-unavailable" })
    }
    const remaining = replyBy - now()
    if (remaining <= 0) return this.settle(id, { kind: "refused", refusalReason: "reply-window-expired" })
    if (!entry) return this.settle(id, { kind: "refused", refusalReason: "parent-unavailable" })
    if (taken === undefined) return this.settle(id)
    if (remaining > REPLY_WINDOW_MS) return this.settle(id, { kind: "refused", refusalReason: "invalid-item" })
    if (!attempts.reserve(roomId, replyToEventId, fingerprint)) {
      return this.settleAttempt(id, fingerprint, attempts.prior(roomId, replyToEventId))
    }
    const disposition = await sendReply(entry.parent, formatted, AbortSignal.any([signal, entry.validity.signal]))
    switch (disposition.kind) {
      case "confirmed": attempts.confirm(roomId, replyToEventId, disposition.providerId); break
      case "uncertain": status("reply-uncertain"); break
      // Nothing left, for one because the line was dead without anyone knowing. While the post waits, the next offer may do.
      case "refused": attempts.release(roomId, replyToEventId); break
      default: disposition satisfies never
    }
    await this.settle(id, disposition, false)
  }

  async poll(): Promise<void> {
    const { signal } = this.session
    const { now, polling, posts, status } = this.dependencies
    while (!signal.aborted) {
      posts.expire(now())
      for (const entry of posts.parents.values()) {
        if ((await entry.taken) === undefined && !signal.aborted) await this.offer(entry)
      }
      try {
        const response = await polling.outbox("whatsapp", 5_000, { maxPresentationChars: AI_MESSAGE_BODY_LIMIT })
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
