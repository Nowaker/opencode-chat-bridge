import { isRecord } from "../otp/guards"
import { RelayError } from "../relay/client"
import type { RelayClient } from "../relay/client"
import type { NackRequest } from "../relay/types"
import { groupOf } from "./dedicated-config"
import type { DedicatedConfig } from "./dedicated-config"
import type { Provider, SendOutcome } from "./dedicated-provider"
import { AI_MESSAGE_BODY_LIMIT, oneAiMessage, providerMessageId } from "./dedicated-scope"
import { DAY_MS, RESTRICTED_CODE, WHICH } from "./dedicated-store"
import type { DeviceStore, Hold, SentKind, SentRow } from "./dedicated-store"
import { SentLogError } from "./sent-log"
import type { SentLog } from "./sent-log"

const WHICH_QUESTION = "More than one of my questions is open. Please press Reply on the one you mean and answer there."
const FIRST_PAUSE_MS = 5_000
const LONGEST_PAUSE_MS = 600_000

type OutboundStatus = "outbox-error" | "relay-settlement-error" | "send-uncertain" | "send-refused" | "send-limit" | "not-sent" | "recipient-unconfirmed" | "chat-unavailable" | "account-restricted" | "sent-log-error"
type Item = { readonly outboxId: string; readonly chat: string; readonly replyTo: string; readonly text: string; readonly kind: SentKind; readonly session: string; readonly asks: boolean }
type Settlement =
  | { readonly kind: "sent" | "uncertain"; readonly messageId: string }
  | ({ readonly kind: "not-sent" } & Pick<NackRequest, "error" | "definite" | "refusalReason" | "retryAt">)

const INVALID: Settlement = { kind: "not-sent", error: "invalid item", definite: true, refusalReason: "invalid-item" }

const NOT_SENT: Settlement = { kind: "not-sent", error: "not sent", definite: false }

/**
 * Every try asks WhatsApp who is there, and the relay offers what didn't leave again for a day. So after a try that came
 * to nothing the device sends nothing for a while, longer each time. It outlives a connection.
 */
export class SendPause {
  until = 0
  private next = FIRST_PAUSE_MS

  extend(now: number): void {
    this.until = now + this.next
    this.next = Math.min(LONGEST_PAUSE_MS, this.next * 2)
  }

  end(): void {
    this.until = 0
    this.next = FIRST_PAUSE_MS
  }
}

function held({ reason, until }: Hold): Settlement {
  return { kind: "not-sent", error: reason === "restricted" ? `WhatsApp restricted this account (code ${RESTRICTED_CODE})` : "send limit reached",
    definite: false, refusalReason: reason === "restricted" ? "account-restricted" : "send-limit", retryAt: until }
}

function outboxId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value)
}

/** Sends what the relay offers, each item once, for as long as one connection to WhatsApp lasts. */
export class DedicatedOutbound {
  constructor(
    private readonly config: Pick<DedicatedConfig, "personJid" | "group" | "notes">,
    private readonly connection: { readonly provider: Pick<Provider, "send">; readonly signal: AbortSignal },
    private readonly dependencies: {
      readonly store: DeviceStore
      readonly log: Pick<SentLog, "append">
      readonly relay: Pick<RelayClient, "ack" | "nack" | "markUncertain">
      readonly polling: Pick<RelayClient, "outbox">
      readonly now: () => number
      readonly pause: SendPause
      readonly wait: (ms: number, signal: AbortSignal) => Promise<void>
      readonly status: (status: OutboundStatus) => void
    },
  ) {}

  private read(value: Record<string, unknown>, id: string): Item | undefined {
    const { roomId, threadRootId, replyToEventId, text, kind, session, asks } = value
    const group = typeof roomId === "string" ? groupOf(this.config, roomId) : undefined
    if ((kind !== "reply" && kind !== "notice" && kind !== "message") || typeof roomId !== "string" || (roomId !== this.config.personJid && !group) ||
        threadRootId !== "" || (replyToEventId !== "" && !providerMessageId(replyToEventId)) || typeof session !== "string" ||
        (asks !== undefined && asks !== true) || typeof text !== "string") return
    // A group its owner is alone in is for what they ask there. A message of ours would make no phone ring.
    if (kind === "message" && group?.reads === "account") return
    const message = oneAiMessage(text)
    if (message) return { outboxId: id, chat: roomId, replyTo: replyToEventId, text: message, kind, session, asks: asks === true }
  }

  async deliver(value: unknown): Promise<void> {
    if (!isRecord(value) || !outboxId(value.outboxId)) return
    const id = value.outboxId
    const row = this.dependencies.store.sent(id)
    const item = row ? undefined : this.read(value, id)
    await this.tell(id, row ? this.known(row) : item ? await this.submit(item) : INVALID)
  }

  /** What became of an item that was sent before. It never goes out a second time. */
  private known({ state, messageId }: SentRow): Settlement {
    switch (state) {
      case "confirmed": return { kind: "sent", messageId }
      case "sending": return { kind: "uncertain", messageId }
      case "refused": return this.refused(undefined)
      case "restricted": return this.refused(RESTRICTED_CODE)
      default: return state satisfies never
    }
  }

  private refused(code: number | undefined): Settlement {
    const { store, now } = this.dependencies
    return {
      kind: "not-sent", error: `WhatsApp refused the message${code === undefined ? "" : ` (code ${code})`}`, definite: true,
      ...(code === RESTRICTED_CODE && { refusalReason: "account-restricted", retryAt: store.restrictedUntil(now()) }),
    }
  }

  private async submit({ outboxId, chat, replyTo, text, kind, session, asks }: Item): Promise<Settlement> {
    const { connection: { provider, signal }, dependencies: { store, log, now, pause, status } } = this
    const hold = store.held(kind, now())
    if (hold) {
      status(hold.reason === "restricted" ? "account-restricted" : "send-limit")
      return held(hold)
    }
    // The rest of what the relay had offered when the pause began.
    if (now() < pause.until) return NOT_SENT
    let messageId = ""
    let failure: unknown
    const outcome: SendOutcome = await provider.send({
      chat, text, quoted: replyTo ? store.quoted(chat, replyTo) : undefined,
      // From here on the message may leave, whatever happens to this process.
      commit(id) {
        const at = now()
        try {
          store.begin({ outboxId, messageId: id, chat, kind, asks, at })
          messageId = id
          log.append({ chat, id, at, kind, session })
        } catch (error) {
          failure = error
          throw error
        }
      },
    }, signal)
    if (failure !== undefined) {
      store.release(outboxId)
      store.sendOver()
      if (!(failure instanceof SentLogError)) throw failure
      status("sent-log-error")
      pause.extend(now())
      return { kind: "not-sent", error: failure.message, definite: false }
    }
    try {
      return this.outcome(outcome, outboxId, messageId)
    } finally {
      store.sendOver()
    }
  }

  private outcome(outcome: SendOutcome, outboxId: string, messageId: string): Settlement {
    const { store, now, pause, status } = this.dependencies
    if (outcome.kind === "unconfirmed" || outcome.kind === "not-sent") pause.extend(now())
    else if (outcome.kind !== "unavailable") pause.end()
    switch (outcome.kind) {
      case "confirmed":
        store.learn(messageId, "confirmed", now())
        return { kind: "sent", messageId }
      case "uncertain": {
        // A phone's receipt can have come in the meantime.
        const row = store.sent(outboxId)
        if (row && row.state !== "sending") return this.known(row)
        status("send-uncertain")
        return { kind: "uncertain", messageId }
      }
      case "refused":
        status("send-refused")
        store.learn(messageId, outcome.code === RESTRICTED_CODE ? "restricted" : "refused", now())
        return this.refused(outcome.code)
      case "unavailable":
        status("chat-unavailable")
        return { kind: "not-sent", error: outcome.reason, definite: true, refusalReason: "chat-unavailable" }
      case "unconfirmed":
        status("recipient-unconfirmed")
        return { kind: "not-sent", error: "WhatsApp did not say who the chat leads to", definite: false }
      case "not-sent":
        status("not-sent")
        store.release(outboxId)
        return NOT_SENT
      default: return outcome satisfies never
    }
  }

  private async tell(id: string, settlement: Settlement): Promise<void> {
    const { relay, status, store } = this.dependencies
    try {
      switch (settlement.kind) {
        case "sent":
          await relay.ack(id, settlement.messageId)
          store.toldRelay(id)
          break
        case "uncertain": await relay.markUncertain(id, settlement.messageId); break
        case "not-sent": {
          const { error, definite, refusalReason, retryAt } = settlement
          await relay.nack(id, error, definite, undefined, { refusalReason, retryAt })
          break
        }
        default: settlement satisfies never
      }
    } catch (error) {
      if (!(error instanceof RelayError)) throw error
      status("relay-settlement-error")
    }
  }

  /** Asks back about a message that could answer more than one question. */
  private async askWhich(): Promise<void> {
    const { store, now } = this.dependencies
    const item = store.nextUnclear()
    if (!item) return
    const { eventId, chat, postedAt } = item
    const id = `${WHICH}${eventId}`
    if (!store.sent(id) && postedAt > now() - DAY_MS) {
      const text = oneAiMessage(WHICH_QUESTION) ?? ""
      const settlement = await this.submit({ outboxId: id, chat, replyTo: eventId, text, kind: "notice", session: "", asks: false })
      if (settlement.kind === "not-sent" && !settlement.definite) return
    }
    store.settle(eventId)
  }

  async poll(): Promise<void> {
    const { connection: { signal }, dependencies: { now, pause, polling, status, wait } } = this
    let reachable = true
    while (!signal.aborted) {
      await wait(pause.until - now(), signal)
      if (signal.aborted) return
      await this.askWhich()
      if (signal.aborted) return
      try {
        const response = await polling.outbox("whatsapp", 5_000, { maxPresentationChars: AI_MESSAGE_BODY_LIMIT })
        if (!Array.isArray(response?.items)) throw new RelayError("invalid outbox envelope")
        reachable = true
        if (response.items.length === 0 && !signal.aborted) await Bun.sleep(250)
        for (const item of response.items) {
          if (signal.aborted) return
          await this.deliver(item)
        }
      } catch (error) {
        if (!(error instanceof RelayError)) throw error
        if (!signal.aborted) {
          if (reachable) status("outbox-error")
          reachable = false
          await Bun.sleep(1_000)
        }
      }
    }
  }
}
