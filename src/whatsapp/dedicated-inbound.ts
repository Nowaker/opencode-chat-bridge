import type { BaileysEventMap, WAMessage } from "baileys"
import { RelayError } from "../relay/client"
import type { RelayClient } from "../relay/client"
import type { InboundRequest } from "../relay/types"
import { groupOf } from "./dedicated-config"
import type { DedicatedConfig } from "./dedicated-config"
import type { Pictures } from "./dedicated-pictures"
import { noteText, observe } from "./dedicated-scope"
import type { Aliases, Observed } from "./dedicated-scope"
import { DAY_MS, RESTRICTED_CODE, WHICH } from "./dedicated-store"
import type { Asked, AwaitedPicture, DeviceStore, InboxItem, SentRow } from "./dedicated-store"

export type Upsert = BaileysEventMap["messages.upsert"]
type InboundStatus = "relay-unreachable" | "inbound-expired" | "inbound-not-taken"
type Message = Extract<Observed, { readonly kind: "message" }>
type Unreadable = { readonly chat: string; readonly asked: Asked; passed: readonly string[] }

/** How long an answer waits for the relay to hear of the message it answers, which may be the other device's. */
const UNKNOWN_MS = 600_000
const UNKNOWN = "unknown-message"

/**
 * Decides which messages are for the AI and hands those to the relay. Baileys has told WhatsApp that a message arrived
 * before it gets here, so nobody sends it again: it is on disk before anything else happens.
 */
export class DedicatedInbound {
  /** Messages that came without a key. The same message follows once its sender has encrypted it again. */
  private readonly unreadable = new Map<string, Unreadable>()
  private arrived = Promise.withResolvers<void>()

  constructor(
    private readonly config: Pick<DedicatedConfig, "ownerJid" | "personJid" | "personLid" | "group" | "notes">,
    private readonly dependencies: {
      readonly store: DeviceStore
      readonly relay: Pick<RelayClient, "inbound" | "ack">
      readonly pictures: Pick<Pictures, "fetch">
      readonly now: () => number
      readonly pause: (ms: number) => Promise<void>
      readonly status: (status: InboundStatus) => void
    },
  ) {}

  /** Messages the phone hands over on request are none that just arrived. */
  take({ messages, requestId }: Upsert, owner: Aliases): void {
    if (requestId !== undefined) return
    for (const message of messages) this.dependencies.store.atomically(() => this.takeOne(message, owner))
    this.arrived.resolve()
  }

  /** A phone has one of this device's messages. After a dropped line or a crash that can be the first word of it. */
  receipts(updates: BaileysEventMap["message-receipt.update"]): void {
    const { store, now } = this.dependencies
    for (const { key } of updates) if (key.fromMe && key.id) store.learn(key.id, "confirmed", now())
    this.arrived.resolve()
  }

  /** WhatsApp can also answer after this device has stopped waiting for it. */
  lateAnswer(messageId: string, code: number | undefined): void {
    const { store, now } = this.dependencies
    store.learn(messageId, code === undefined ? "confirmed" : code === RESTRICTED_CODE ? "restricted" : "refused", now())
    this.arrived.resolve()
  }

  private takeOne(message: WAMessage, owner: Aliases): void {
    const { config, dependencies: { store, now } } = this
    const time = now()
    const observed = observe(message, owner, config)
    if (!observed || store.has(observed.eventId)) return
    const { chat, eventId, postedAt, participant } = observed
    const earlier = this.unreadable.get(eventId)
    if (observed.kind === "unreadable") {
      if (!earlier) this.unreadable.set(eventId, { chat, ...store.passQuestions(chat, postedAt) })
      return
    }
    this.unreadable.delete(eventId)
    if (observed.kind === "ai" || store.sentAs(chat, eventId)) {
      if (earlier) store.reopenQuestions(earlier.passed)
      return
    }
    const toAccount = groupOf(config, chat)?.reads === "account"
    const read = observed.writer === (toAccount ? "owner" : "person") && postedAt > time - DAY_MS
    const keep = (typed: string, request: Pick<InboundRequest, "text" | "implicit" | "replyToEventId" | "reaction"> | undefined): void => {
      store.keep({ eventId, chat, participant, typed, postedAt, request: request && {
        route: "whatsapp", eventId, roomId: chat, threadRootId: "", sender: toAccount ? config.ownerJid : config.personJid, postedAt: Math.min(postedAt, time), ...request,
      } })
    }
    if (observed.kind === "reaction") {
      const target = read && !toAccount ? store.sentAs(chat, observed.target) : null
      // A reaction to the device's own question says nothing.
      if (target && !target.outboxId.startsWith(WHICH)) {
        store.learn(observed.target, "confirmed", time)
        keep(observed.emoji, { text: observed.emoji, implicit: false, replyToEventId: observed.target, reaction: true })
      }
      return
    }
    if (chat === config.notes?.jid) {
      if (read) this.note(observed, keep)
      return
    }
    const asked = earlier?.asked ?? store.passQuestions(chat, postedAt).asked
    // Somebody has written since, so what an unreadable message passed stays passed, whatever that one turns out to be.
    for (const other of this.unreadable.values()) if (other.chat === chat) other.passed = []
    if (read) this.answer(observed, toAccount ? { kind: "nothing" } : asked, keep)
  }

  /** All that the owner writes in their notes group is for the AI, in whatever form. */
  private note(message: Message, keep: (typed: string, request: Pick<InboundRequest, "text" | "implicit" | "replyToEventId">) => void): void {
    const { store, now } = this.dependencies
    const { chat, eventId, picture, reply, typed } = message
    const own = reply && store.sentAs(chat, reply.eventId)
    if (own && reply) store.learn(reply.eventId, "confirmed", now())
    const toAi = Boolean(own) || reply?.toAi === true
    const says = (text: string): string => noteText({ ...message, text }, toAi)
    const text = says(message.text)
    if (!text) return
    keep(typed, { text, implicit: false, ...(toAi && reply && { replyToEventId: reply.eventId }) })
    if (picture) store.awaitPicture(eventId, { source: picture.source, fetched: says(picture.fetched), tooBig: says(picture.tooBig) })
  }

  private answer({ chat, command, forwarded, reply, text, typed }: Message, asked: Asked,
    keep: (typed: string, request: Pick<InboundRequest, "text" | "implicit" | "replyToEventId"> | undefined) => void): void {
    const { store, now } = this.dependencies
    const own = reply && store.sentAs(chat, reply.eventId)
    // The relay knows nothing of this question, so an answer to it says no more than before.
    if (own?.outboxId.startsWith(WHICH)) return keep(typed, undefined)
    if (own && reply) store.learn(reply.eventId, "confirmed", now())
    if (reply && (own || reply.toAi)) return text ? keep(typed, { text, implicit: false, replyToEventId: reply.eventId }) : undefined
    // A forwarded text is somebody else's.
    if (command) return text && !forwarded ? keep(typed, { text, implicit: false }) : undefined
    if (reply || !text) return
    if (asked.kind === "several") return keep(typed, undefined)
    if (asked.kind === "one") keep(typed, { text: forwarded ? `(forwarded) ${text}` : text, implicit: true, replyToEventId: asked.messageId })
  }

  /** Hands what is for the AI to the relay, in order, for as long as the process runs, with or without a connection to WhatsApp. */
  async forward(signal: AbortSignal): Promise<void> {
    const { store, now, pause, status } = this.dependencies
    const stopped = new Promise<"stopped">((resolve) => {
      if (signal.aborted) resolve("stopped")
      signal.addEventListener("abort", () => resolve("stopped"), { once: true })
    })
    /** Answers to a message the relay doesn't know yet. They hold no other one back. */
    const unknown = new Map<string, { readonly since: number; readonly again: number }>()
    /** The chat whose picture is being fetched. What came after it there waits, and nothing else does. */
    let fetching: string | undefined
    let fetched: Promise<void> | undefined
    let failure: { readonly error: unknown } | undefined
    let reachable = true
    while (!signal.aborted) {
      if (failure) throw failure.error
      this.arrived = Promise.withResolvers()
      // The relay takes an answer only to a message it knows went out, so it hears that first.
      const untold = store.untold()
      const item = untold ? undefined : store.forRelay().find(({ chat, eventId }) => chat !== fetching && (unknown.get(eventId)?.again ?? 0) <= now())
      if (!untold && !item) {
        store.forget(now())
        await Promise.race([this.arrived.promise, stopped, ...(unknown.size > 0 ? [pause(5_000)] : [])])
        continue
      }
      if (item && item.postedAt <= now() - DAY_MS) {
        store.settle(item.eventId)
        status("inbound-expired")
        continue
      }
      const picture = item && store.awaitedPicture(item.eventId)
      if (item && picture) {
        fetching = item.chat
        fetched = this.fetchPicture(item, picture, signal).catch((error: unknown) => { failure = { error } }).finally(() => {
          fetching = undefined
          this.arrived.resolve()
        })
        continue
      }
      // Whether it got through is unknown after a stop. The next run offers it again, and the relay knows its id.
      const answer = await Promise.race([stopped, untold ? this.tell(untold) : item ? this.offer(item.request) : undefined])
      if (answer === "stopped") break
      if (answer === "unreachable") {
        if (reachable) status("relay-unreachable")
        reachable = false
        await Promise.race([pause(1_000), stopped])
        continue
      }
      reachable = true
      if (!item) continue
      const since = unknown.get(item.eventId)?.since ?? now()
      if (answer === "unknown" && now() - since < UNKNOWN_MS) {
        unknown.set(item.eventId, { since, again: now() + 5_000 })
        continue
      }
      unknown.delete(item.eventId)
      if (answer === "taken") store.accepted(item)
      else {
        store.settle(item.eventId)
        status("inbound-not-taken")
      }
    }
    await fetched
  }

  /** One that a stop interrupts is fetched by the next run. */
  private async fetchPicture(item: InboxItem, picture: AwaitedPicture, signal: AbortSignal): Promise<void> {
    const { store, pictures, now } = this.dependencies
    const outcome = await pictures.fetch(item.eventId, picture.source, now(), signal)
    if (!signal.aborted) store.pictureOver(item, picture, outcome)
  }

  private async tell({ outboxId, messageId }: SentRow): Promise<"told" | "unreachable"> {
    const { store, relay } = this.dependencies
    try {
      await relay.ack(outboxId, messageId)
    } catch (error) {
      if (!(error instanceof RelayError)) throw error
      if (error.retryable) return "unreachable"
    }
    store.toldRelay(outboxId)
    return "told"
  }

  private async offer(request: InboundRequest): Promise<"taken" | "refused" | "unknown" | "unreachable"> {
    try {
      const { state, reason } = await this.dependencies.relay.inbound(request)
      return state === "accepted" || state === "duplicate" ? "taken" : state === "rejected" && reason === UNKNOWN ? "unknown" : "refused"
    } catch (error) {
      if (!(error instanceof RelayError)) throw error
      return error.retryable ? "unreachable" : "refused"
    }
  }
}
