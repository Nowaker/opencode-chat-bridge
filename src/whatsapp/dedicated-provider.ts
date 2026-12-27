import makeWASocket, { fetchLatestWaWebVersion, generateMessageIDV2 } from "baileys"
import type { AuthenticationCreds, AuthenticationState, BaileysEventEmitter, BinaryNode, CacheStore, Contact, GroupMetadata, proto, SocketConfig, WAMessage, WAMessageKey, WAVersion } from "baileys"
import { isRecord } from "../otp/guards"
import type { ReplyDisposition } from "./dedicated-attempts"
import { canonicalAccountJid, DedicatedRefusal } from "./dedicated-config"
import type { DedicatedConfig } from "./dedicated-config"
import { bindOwner, familyRosterMatches, memberJids, oneAiMessage, personForParticipant, providerMessageId } from "./dedicated-scope"
import type { AiParent } from "./dedicated-scope"
import { FamilyNotificationNotSubmitted } from "./family-notify"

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

/** Without `aiGroupJid` the connection can only look: nothing it can send has a target. */
export type ProviderScope = Pick<DedicatedConfig, "ownerJid" | "family" | "people"> & { readonly aiGroupJid?: string }
/** Without a version, the socket announces the one its Baileys was released with. */
export type ProviderFactory = (version?: WAVersion) => Provider
export interface Provider {
  readonly ev: Pick<BaileysEventEmitter, "on" | "off">
  readonly user: Contact | undefined
  close(): Promise<void>
  groups(): Promise<GroupMetadata[]>
  sendReply(parent: AiParent, text: string, signal: AbortSignal): Promise<ReplyDisposition>
  sendFamily(text: string, signal: AbortSignal): Promise<string>
}

type BaileysSocket = ReturnType<typeof makeWASocket>
type WireSocket = Pick<BaileysSocket, "ev" | "end" | "groupFetchAllParticipating" | "groupMetadata" | "sendMessage" | "sendPresenceUpdate"> & {
  readonly authState: Pick<AuthenticationState, "creds">
  readonly ws: { readonly isClosed: boolean; once(event: "close", callback: () => void): unknown }
  readonly waitForMessage: (id: string, timeoutMs: number) => Promise<BinaryNode | undefined>
}
export type OpenWire = (options: Parameters<typeof makeWASocket>[0]) => WireSocket
type Auth = { readonly state: AuthenticationState; readonly saveCreds: () => Promise<void> }

export class ProviderSendError extends Error {
  constructor() { super("provider send unconfirmed") }
}

/** The version WhatsApp's own web client runs right now, if it can be read. */
export async function newestVersion(): Promise<WAVersion | undefined> {
  const { version, isLatest } = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(10_000) })
  return isLatest ? version : undefined
}

type Target = { readonly group: string; readonly readers: ReadonlySet<string>; readonly quoted?: WAMessage }
type Sent = Pick<Target, "group" | "readers"> & { readonly content: proto.IMessage }
const MAX_SENT = 100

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
    if (sent && sent.group === remoteJid && reader && sent.readers.has(reader)) return sent.content
  }

  includes(content: proto.IMessage): boolean {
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
    let familySnapshot: GroupMetadata | undefined
    let onEncrypt: ((content: proto.IMessage) => void) | undefined
    let lastSend: Promise<void> = Promise.resolve()
    /** One send at a time: the patch hook below cannot tell whose message Baileys is about to encrypt. */
    function inTurn<T>(send: () => Promise<T>): Promise<T> {
      const result = lastSend.then(send)
      lastSend = result.then(() => {}, () => {})
      return result
    }
    /**
     * Baileys resolves sendMessage after writing the frame, before WhatsApp acknowledges it. What it rejects with is not
     * always an Error: a connection that closes meanwhile rejects with the bare close code.
     */
    async function submit({ group, readers, quoted }: Target, text: string, valid: () => boolean): Promise<ReplyDisposition> {
      const id = generateMessageIDV2(socket.authState.creds.me?.id)
      let prepared = false
      onEncrypt = (content) => {
        if (!valid()) throw new ProviderSendError()
        // The message comes first, and after it the group key for phones that lack it. A phone may ask for the message
        // again while Baileys is still busy with the rest.
        if (!prepared) messages.add(id, { group, readers, content })
        prepared = true
      }
      try {
        const acknowledged = socket.waitForMessage(id, 25_000).catch(() => undefined)
        await socket.sendMessage(group, { text, linkPreview: null }, { messageId: id, quoted })
        const ack = await acknowledged
        const { class: kind, id: about, from, error } = ack?.attrs ?? {}
        return ack?.tag === "ack" && kind === "message" && about === id && from === group && error === undefined
          ? { kind: "confirmed", providerId: id } : { kind: "uncertain" }
      } catch {
        return { kind: prepared ? "uncertain" : "refused" }
      } finally {
        onEncrypt = undefined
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
      shouldIgnoreJid: (jid) => {
        const canonical = canonicalAccountJid(jid)
        const self = bindOwner(auth.state.creds.me, config.ownerJid)
        // What an ignored group sends is refused unread: the senders' group keys, and the family group's requests for
        // new keys, without which a reinstalled phone could never read a note again. Until the AI group is known, any
        // group may be the one.
        const group = config.aiGroupJid === undefined ? jid.endsWith("@g.us") : jid === config.aiGroupJid || jid === config.family?.groupJid
        return !group && !(canonical && self?.has(canonical))
      },
      fireInitQueries: false,
      emitOwnEvents: false,
      enableRecentMessageCache: false,
      enableAutoSessionRecreation: false,
      // A post that can't be decrypted is asked for again. A connection that only looks sees every group and asks for nothing.
      maxMsgRetryCount: config.aiGroupJid === undefined ? 0 : 5,
      placeholderResendCache: phoneAlreadyAsked,
      getMessage: async (key) => messages.forReader(key),
      patchMessageBeforeSending: (message) => {
        // A message that already went out goes only to the device that asked for it again.
        if (messages.includes(message)) return message
        if (!onEncrypt) throw new ProviderSendError()
        onEncrypt(message)
        return message
      },
      cachedGroupMetadata: async (jid) => {
        if (jid !== config.family?.groupJid) return undefined
        if (!familySnapshot) throw new DedicatedRefusal("family-scope")
        return familySnapshot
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

    return {
      ev: socket.ev,
      get user() { return socket.authState.creds.me },
      async close() {
        const ws = socket.ws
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
      sendReply(parent, text, signal) {
        const authorizedOwner = (): ReadonlySet<string> | undefined => {
          const owner = bindOwner(socket.authState.creds.me, config.ownerJid)
          if (owner && (owner.has(parent.participantJid) || personForParticipant(config.people, owner, parent.participantJid))) return owner
        }
        const valid = (): boolean => !signal.aborted && parent.replyBy > Date.now() && authorizedOwner() !== undefined
        return inTurn(async () => {
          const owner = authorizedOwner()
          if (ending || !owner || !valid() || parent.groupJid !== config.aiGroupJid || !providerMessageId(parent.eventId)) return { kind: "refused" }
          const readers = new Set([...owner, ...(config.people ?? []).flatMap(({ jids }) => jids)])
          // Baileys quotes its PN for fromMe. Preserve the checked on-wire participant instead, including LID groups.
          const quoted: WAMessage = {
            key: { remoteJid: config.aiGroupJid, id: parent.eventId, participant: parent.participantJid, fromMe: false },
            message: { conversation: parent.quotedText },
          }
          // Baileys awaits more work after the patch hook. end() moves an open ws to
          // CLOSING synchronously, and sendRawMessage checks isOpen before ws.send.
          const cancel = (): void => { void end(new ProviderSendError()) }
          signal.addEventListener("abort", cancel, { once: true })
          const expiry = setTimeout(cancel, parent.replyBy - Date.now())
          try {
            return await submit({ group: config.aiGroupJid, readers, quoted }, text, valid)
          } finally {
            signal.removeEventListener("abort", cancel)
            clearTimeout(expiry)
          }
        })
      },
      sendFamily(text, signal) {
        return inTurn(async () => {
          const family = config.family
          const formatted = oneAiMessage(text)
          if (ending || !family || !formatted || signal.aborted || !bindOwner(socket.authState.creds.me, config.ownerJid)) throw new FamilyNotificationNotSubmitted()
          const metadata = await socket.groupMetadata(family.groupJid).catch(() => { throw new FamilyNotificationNotSubmitted() })
          const owner = bindOwner(socket.authState.creds.me, config.ownerJid)
          if (signal.aborted || !owner || !familyRosterMatches(metadata, family, owner)) throw new FamilyNotificationNotSubmitted()
          // The SDK must encrypt to the same freshly verified roster, not a second unverified lookup.
          familySnapshot = metadata
          const result = await submit({ group: family.groupJid, readers: memberJids(metadata) }, formatted,
            () => !signal.aborted && bindOwner(socket.authState.creds.me, config.ownerJid) !== undefined)
          familySnapshot = undefined
          if (result.kind === "refused") throw new FamilyNotificationNotSubmitted()
          if (result.kind === "uncertain") throw new ProviderSendError()
          return result.providerId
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
