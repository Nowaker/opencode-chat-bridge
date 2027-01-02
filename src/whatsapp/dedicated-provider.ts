import makeWASocket, { DEFAULT_CONNECTION_CONFIG, fetchLatestWaWebVersion, generateMessageIDV2, USyncQuery, USyncUser } from "baileys"
import type { AuthenticationCreds, AuthenticationState, BaileysEventEmitter, BinaryNode, CacheStore, Contact, GroupMetadata, proto, SocketConfig, WAMessage, WAMessageKey, WAVersion } from "baileys"
import { isRecord } from "../otp/guards"
import { canonicalAccountJid, DedicatedRefusal, groupOf } from "./dedicated-config"
import { bindOwner, groupMembers, holdsExactly, personAliases } from "./dedicated-scope"
import type { Aliases, DeviceChats } from "./dedicated-scope"
import type { Quoted } from "./dedicated-store"

const silentLogger: SocketConfig["logger"] = {
  level: "silent", child: () => silentLogger,
  trace() {}, debug() {}, info() {}, warn() {}, error() {},
}

/**
 * For a post it can't decrypt, Baileys first messages the owner's phone, and only then sends the receipt that makes the
 * sender encrypt the post again. The receipt is all this connection needs, and it sends no message of its own accord,
 * so the phone always counts as asked already.
 */
const phoneAlreadyAsked: CacheStore = {
  get<T>(): T {
    const asked: unknown = true
    return asked as T
  },
  set() {}, del() {}, flushAll() {},
}

/** Without `chats` the connection can only look: it reads no message, and nothing it can send has a target. */
export type ProviderScope = { readonly ownerJid: string; readonly chats?: DeviceChats }
/** Without a version, the socket announces the one its Baileys was released with. */
export type ProviderFactory = (version?: WAVersion) => Provider
export type Outgoing = {
  readonly chat: string
  readonly text: string
  readonly quoted: Quoted | undefined
  /** Called once, with the message's id, right before anything can leave. If it throws, nothing does. */
  readonly commit: (messageId: string) => void
}
export type SendOutcome =
  | { readonly kind: "confirmed" | "uncertain" }
  | NotSendable
  /** WhatsApp took the message and turned it down. */
  | { readonly kind: "refused"; readonly code: number }
type NotSendable =
  /** "unconfirmed": WhatsApp didn't say who the chat leads to. */
  | { readonly kind: "not-sent" | "unconfirmed" }
  /** The chat no longer leads to exactly the people it should. */
  | { readonly kind: "unavailable"; readonly reason: string }
export interface Provider {
  readonly ev: Pick<BaileysEventEmitter, "on" | "off">
  readonly user: Contact | undefined
  close(): Promise<void>
  groups(): Promise<GroupMetadata[]>
  send(message: Outgoing, signal: AbortSignal): Promise<SendOutcome>
  /** What WhatsApp says of a message after `send` has stopped waiting for it. `code`: why it was refused. */
  onLateAnswer(listener: (messageId: string, code: number | undefined) => void): void
}

type BaileysSocket = ReturnType<typeof makeWASocket>
type WireSocket = Pick<BaileysSocket, "ev" | "end" | "executeUSyncQuery" | "groupFetchAllParticipating" | "groupMetadata" | "messageMutex" | "registerSocketEndHandler" | "sendMessage" | "sendPresenceUpdate"> & {
  readonly authState: Pick<AuthenticationState, "creds">
  readonly ws: {
    readonly isClosed: boolean
    once(event: "close", callback: () => void): unknown
    on(event: "CB:ack,class:message", callback: (node: BinaryNode) => void): unknown
  }
  readonly waitForMessage: (id: string, timeoutMs: number) => Promise<BinaryNode | undefined>
}
export type OpenWire = (options: Parameters<typeof makeWASocket>[0]) => WireSocket
type Auth = { readonly state: AuthenticationState; readonly saveCreds: () => Promise<void> }

/** A message without content, padded as WhatsApp pads one. */
const NO_CONTENT = new Uint8Array([1])

class NotSent extends Error {
  constructor() { super("not sent") }
}

/** The version WhatsApp's own web client runs right now, if it can be read. */
export async function newestVersion(): Promise<WAVersion | undefined> {
  const { version, isLatest } = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(10_000) })
  return isLatest ? version : undefined
}

/** A chat that was just found to lead to the right people. `is`: whether WhatsApp means it by this id. */
type Target = { readonly jid: string; readonly is: (jid: string | undefined) => boolean; readonly readers: ReadonlySet<string>; readonly metadata?: GroupMetadata }
type Sent = Pick<Target, "is" | "readers"> & { readonly content: proto.IMessage }
const MAX_SENT = 100
/** How long a message under way may keep a connection that is to close. */
const LAST_SEND_MS = 5_000

/** What went out lately: a phone that can't decrypt a message asks for it again, and only those it was meant for get it. */
class SentMessages {
  private readonly byId = new Map<string, Sent>()

  add(id: string, sent: Sent): void {
    this.byId.set(id, sent)
    const [oldest] = this.byId.keys()
    if (oldest !== undefined && this.byId.size > MAX_SENT) this.byId.delete(oldest)
  }

  forReader({ remoteJid, id, participant }: WAMessageKey): proto.IMessage | undefined {
    const sent = id ? this.byId.get(id) : undefined
    const reader = canonicalAccountJid(participant)
    if (sent?.is(remoteJid ?? undefined) && reader && sent.readers.has(reader)) return sent.content
  }

  /** The owner's other devices get a message wrapped as one of their own. */
  includes(message: proto.IMessage): boolean {
    const content = message.deviceSentMessage?.message ?? message
    return [...this.byId.values()].some((sent) => sent.content === content)
  }
}

export function dedicatedProvider(config: ProviderScope, auth: Auth, openWire: OpenWire = makeWASocket): ProviderFactory {
  const messages = new SentMessages()
  return (version) => {
    let authClosed = false
    let authFailed = false
    const pendingAuth = new Set<Promise<unknown>>()
    function track<T>(operation: () => T | Promise<T>): Promise<T> {
      if (authClosed) return Promise.reject(new DedicatedRefusal("credentials"))
      const operationResult = Promise.resolve().then(operation)
      pendingAuth.add(operationResult)
      void operationResult.then(() => pendingAuth.delete(operationResult), () => {
        pendingAuth.delete(operationResult)
        authFailed = true
        void end(new DedicatedRefusal("credentials"))
      })
      return operationResult
    }
    let awaited: string | undefined
    /** When a connection ends, Baileys can leave a send or the wait for its answer hanging for half a minute. */
    const ended = Promise.withResolvers<undefined>()
    let verifiedGroup: GroupMetadata | undefined
    let onEncrypt: ((content: proto.IMessage) => void) | undefined
    let lastSend: Promise<void> = Promise.resolve()
    /** One send at a time: the patch hook below cannot tell whose message Baileys is about to encrypt. */
    function inTurn<T>(send: () => Promise<T>): Promise<T> {
      const result = lastSend.then(send)
      lastSend = result.then(() => {}, () => {})
      return result
    }

    const target = async (chat: string): Promise<Target | NotSendable> => {
      const { chats, ownerJid } = config
      const owner = bindOwner(socket.authState.creds.me, ownerJid)
      if (!chats || !owner) return { kind: "not-sent" }
      const person = personAliases(chats)
      if (chat === chats.personJid) {
        // A number can go to a stranger one day. The LID stays with the account.
        const answer = await socket.executeUSyncQuery(new USyncQuery().withLIDProtocol().withUser(new USyncUser().withId(chats.personJid)))
        const lid = answer?.list.find(({ id }) => canonicalAccountJid(id) === chats.personJid)?.lid
        if (typeof lid !== "string") return { kind: "unconfirmed" }
        if (canonicalAccountJid(lid) !== chats.personLid) return { kind: "unavailable", reason: "the person's number belongs to another account now" }
        return { jid: chats.personJid, is: (jid) => person.has(canonicalAccountJid(jid) ?? ""), readers: new Set([...owner, ...person]) }
      }
      const group = groupOf(chats, chat)
      if (!group) return { kind: "not-sent" }
      const metadata = await socket.groupMetadata(chat)
      const members = groupMembers(group, owner, person)
      if (metadata.id !== chat || !holdsExactly(metadata, members)) return { kind: "unavailable", reason: "the group does not hold exactly the expected members" }
      return { jid: chat, is: (jid) => jid === chat, readers: new Set(members.flatMap((account) => [...account])), metadata }
    }

    /**
     * Baileys resolves sendMessage after writing the frame, before WhatsApp acknowledges it. What it rejects with is not
     * always an Error: a connection that closes meanwhile rejects with the bare close code.
     */
    async function submit({ jid, is, readers, metadata }: Target, { text, quoted, commit }: Outgoing, signal: AbortSignal): Promise<SendOutcome> {
      const id = generateMessageIDV2(socket.authState.creds.me?.id)
      awaited = id
      let committed = false
      // Baileys encrypts for both accounts side by side, and one refusal has to stop both.
      let refused = false
      // For a private chat Baileys shows the message to the hook once more, before it looks up the devices. That can still
      // fail without anything having left.
      let early = metadata === undefined
      onEncrypt = (content) => {
        if (early) {
          early = false
          return
        }
        if (committed) return
        if (signal.aborted || refused) throw new NotSent()
        refused = true
        commit(id)
        refused = false
        committed = true
        // A phone may ask for the message again while Baileys is still busy with the rest.
        messages.add(id, { is, readers, content: content.deviceSentMessage?.message ?? content })
      }
      // The SDK must encrypt to the same freshly verified members, not to a second unverified lookup.
      verifiedGroup = metadata
      try {
        const answered = Promise.race([socket.waitForMessage(id, 25_000).catch(() => undefined), ended.promise])
        const sending = socket.sendMessage(jid, { text, linkPreview: null }, { messageId: id, ...(quoted && {
          // Baileys quotes its own number for the owner's posts. Keep the id the writer had on the wire instead.
          quoted: { key: { remoteJid: jid, id: quoted.eventId, participant: quoted.participant, fromMe: false }, message: { conversation: quoted.typed } } satisfies WAMessage,
        }) })
        await Promise.race([sending, ended.promise])
        if (!committed) return { kind: "not-sent" }
        const answer = await answered
        const { class: kind, from, error } = answer?.attrs ?? {}
        // A phone's receipt for it is as good as the server's word.
        if (answer?.tag === "receipt") return { kind: "confirmed" }
        if (answer?.tag !== "ack" || kind !== "message" || !is(from)) return { kind: "uncertain" }
        return error === undefined ? { kind: "confirmed" } : { kind: "refused", code: Number(error) }
      } catch {
        return { kind: committed ? "uncertain" : "not-sent" }
      } finally {
        awaited = undefined
        onEncrypt = undefined
        verifiedGroup = undefined
      }
    }
    const { keys } = auth.state
    const socket = openWire({
      ...(version && { version }),
      auth: { creds: auth.state.creds, keys: {
        get: (type, ids) => track(() => keys.get(type, ids)),
        // Baileys would add a file to the login folder for every message, to read votes and edits with later. It also
        // remembers them for as long as the connection lasts, which is enough here.
        set: ({ "message-secret": _secrets, ...data }) => track(() => keys.set(data)),
      } },
      logger: silentLogger,
      connectTimeoutMs: 20_000,
      defaultQueryTimeoutMs: 15_000,
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      // What is ignored is refused unread. That includes the group keys it may bring, which the sender repeats when asked.
      shouldIgnoreJid: (jid) => {
        const { chats } = config
        return !chats || (!groupOf(chats, jid) && !personAliases(chats).has(canonicalAccountJid(jid) ?? ""))
      },
      // Baileys asks the hook above about a group, not about who wrote in it. What anybody else writes there is taken for
      // empty instead of being decrypted. Failing would make Baileys ask that person's phone for it again.
      makeSignalRepository: (...args) => {
        const repository = DEFAULT_CONNECTION_CONFIG.makeSignalRepository(...args)
        const { decryptGroupMessage, decryptMessage } = repository
        const isStranger = (jid: string): boolean => {
          const account = canonicalAccountJid(jid) ?? ""
          return !bindOwner(auth.state.creds.me, config.ownerJid)?.has(account) && !(config.chats && personAliases(config.chats).has(account))
        }
        return Object.assign(repository, {
          decryptGroupMessage: async (options) => isStranger(options.authorJid) ? NO_CONTENT : decryptGroupMessage(options),
          decryptMessage: async (options) => isStranger(options.jid) ? NO_CONTENT : decryptMessage(options),
        } satisfies Pick<typeof repository, "decryptGroupMessage" | "decryptMessage">)
      },
      fireInitQueries: false,
      emitOwnEvents: false,
      enableRecentMessageCache: false,
      enableAutoSessionRecreation: false,
      maxMsgRetryCount: 5,
      placeholderResendCache: phoneAlreadyAsked,
      getMessage: async (key) => messages.forReader(key),
      patchMessageBeforeSending: (message) => {
        // A message that already went out goes only to the device that asked for it again.
        if (messages.includes(message)) return message
        if (!onEncrypt) throw new NotSent()
        onEncrypt(message)
        return message
      },
      cachedGroupMetadata: async (jid) => {
        if (verifiedGroup?.id !== jid) throw new NotSent()
        return verifiedGroup
      },
    })
    let ending: Promise<void> | undefined
    const end = (reason?: Error): Promise<void> => ending ??= socket.end(reason)
    const saveCreds = (): void => { void track(auth.saveCreds).catch(() => {}) }
    socket.ev.on("creds.update", saveCreds)
    // Baileys passes a new profile name on in a way that makes WhatsApp count this device as online, and while one is,
    // the phone gets no notifications.
    let profileName = auth.state.creds.me?.name
    const stayOffline = ({ me }: Partial<AuthenticationCreds>): void => {
      if (!me?.name || me.name === profileName) return
      profileName = me.name
      void socket.sendPresenceUpdate("unavailable").catch(() => {})
    }
    socket.ev.on("creds.update", stayOffline)
    // Baileys confirms a message, holds it for a moment to hand it over with others, and throws away what it holds when the
    // connection ends. WhatsApp would never send it again.
    socket.registerSocketEndHandler(async () => {
      ended.resolve(undefined)
      await socket.messageMutex.exclusive(async () => {})
      socket.ev.flush()
    })

    return {
      ev: socket.ev,
      get user() { return socket.authState.creds.me },
      async close() {
        const ws = socket.ws
        // What is on its way out gets a moment to hear that it arrived.
        if (!ws.isClosed) {
          const enough = Promise.withResolvers<void>()
          const timer = setTimeout(enough.resolve, LAST_SEND_MS)
          ws.once("close", enough.resolve)
          await Promise.race([lastSend, enough.promise])
          clearTimeout(timer)
        }
        const closed = ws.isClosed ? undefined : new Promise<void>((resolve) => ws.once("close", resolve))
        await end()
        if (!ws.isClosed) await closed
        socket.ev.off("creds.update", saveCreds)
        socket.ev.off("creds.update", stayOffline)
        authClosed = true
        await Promise.allSettled([...pendingAuth])
        if (authFailed) throw new DedicatedRefusal("credentials")
      },
      async groups() {
        return Object.values(await socket.groupFetchAllParticipating())
      },
      onLateAnswer(listener) {
        // Baileys reports a refusal as an event of its own, but not that WhatsApp took a message.
        socket.ws.on("CB:ack,class:message", ({ attrs: { id, error } }) => {
          if (id && id !== awaited) listener(id, error === undefined ? undefined : Number(error))
        })
      },
      send(message, signal) {
        return inTurn(async () => {
          if (ending || signal.aborted) return { kind: "not-sent" }
          const found = await target(message.chat).catch((): NotSendable => ({ kind: ending || signal.aborted ? "not-sent" : "unconfirmed" }))
          return "kind" in found ? found : submit(found, message, signal)
        })
      },
    }
  }
}

/** The code a closed connection carries, WhatsApp's or Baileys' own. */
export function closeCode(error: unknown): number | undefined {
  const output = isRecord(error) ? error.output : undefined
  if (isRecord(output) && typeof output.statusCode === "number") return output.statusCode
}

export function removedDevice(data: unknown): boolean {
  if (!isRecord(data)) return false
  const attrs = isRecord(data.attrs) ? data.attrs : data
  return [attrs.type, attrs.reason, data.tag].some((value) => value === "device_removed" || value === "device-removed")
}
