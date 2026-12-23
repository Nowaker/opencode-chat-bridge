import makeWASocket, { generateMessageIDV2 } from "baileys"
import type { AuthenticationState, BaileysEventEmitter, BinaryNode, Contact, GroupMetadata, SocketConfig, WAMessage } from "baileys"
import { isRecord } from "../otp/guards"
import type { ReplyDisposition } from "./dedicated-attempts"
import { canonicalAccountJid, DedicatedRefusal } from "./dedicated-config"
import type { DedicatedConfig } from "./dedicated-config"
import { bindOwner, familyRosterMatches, oneAiMessage, providerMessageId } from "./dedicated-scope"
import type { AiParent } from "./dedicated-scope"
import { FamilyNotificationNotSubmitted } from "./family-notify"

const silentLogger: SocketConfig["logger"] = {
  level: "silent", child: () => silentLogger,
  trace() {}, debug() {}, info() {}, warn() {}, error() {},
}

/** Without `aiGroupJid` the connection can only look: nothing it can send has a target. */
export type ProviderScope = Pick<DedicatedConfig, "ownerJid" | "family"> & { readonly aiGroupJid?: string }
export type ProviderFactory = () => Provider
export interface Provider {
  readonly ev: Pick<BaileysEventEmitter, "on" | "off">
  readonly user: Contact | undefined
  close(): Promise<void>
  groups(): Promise<GroupMetadata[]>
  sendReply(parent: AiParent, text: string, signal: AbortSignal): Promise<ReplyDisposition>
  sendFamily(text: string, signal: AbortSignal): Promise<string>
}

type BaileysSocket = ReturnType<typeof makeWASocket>
type WireSocket = Pick<BaileysSocket, "ev" | "end" | "groupFetchAllParticipating" | "groupMetadata" | "sendMessage"> & {
  readonly authState: Pick<AuthenticationState, "creds">
  readonly ws: { readonly isClosed: boolean; once(event: "close", callback: () => void): unknown }
  readonly waitForMessage: (id: string, timeoutMs: number) => Promise<BinaryNode | undefined>
}
export type OpenWire = (options: Parameters<typeof makeWASocket>[0]) => WireSocket
type Auth = { readonly state: AuthenticationState; readonly saveCreds: () => Promise<void> }

export class ProviderSendError extends Error {
  constructor() { super("provider send unconfirmed") }
}

/** The SDK resolves sendMessage after writing the frame, before the server's acknowledgement. */
async function submit(socket: WireSocket, target: { readonly group: string; readonly quoted?: WAMessage }, text: string): Promise<string> {
  const id = generateMessageIDV2(socket.authState.creds.me?.id)
  const ack = socket.waitForMessage(id, 25_000).catch((error: unknown) => {
    if (error instanceof Error) return undefined
    throw error
  })
  const sent = await socket.sendMessage(target.group, { text, linkPreview: null }, {
    messageId: id, quoted: target.quoted,
  })
  const response = await ack
  if (sent?.key.id !== id || sent.key.remoteJid !== target.group || response?.tag !== "ack" || response.attrs.class !== "message" ||
      response.attrs.id !== id || response.attrs.from !== target.group || response.attrs.error !== undefined) throw new ProviderSendError()
  return id
}

export function dedicatedProvider(config: ProviderScope, auth: Auth, openWire: OpenWire = makeWASocket): ProviderFactory {
  return () => {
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
      })
      return operationResult
    }
    let familySnapshot: GroupMetadata | undefined
    let activeSend: (() => void) | undefined
    const { keys } = auth.state
    const socket = openWire({
      auth: { creds: auth.state.creds, keys: { get: (type, ids) => track(() => keys.get(type, ids)), set: (data) => track(() => keys.set(data)) } },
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
        // An ignored group message is refused unread, and the sender's group key inside it is lost for good.
        // Until the AI group is known, any group may be the one.
        const group = config.aiGroupJid === undefined ? jid.endsWith("@g.us") : jid === config.aiGroupJid
        return !group && !(canonical && self?.has(canonical))
      },
      fireInitQueries: false,
      emitOwnEvents: false,
      enableRecentMessageCache: false,
      enableAutoSessionRecreation: false,
      maxMsgRetryCount: 0,
      getMessage: async () => undefined,
      patchMessageBeforeSending: (message) => {
        if (!activeSend) throw new ProviderSendError()
        activeSend()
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
    const saveCreds = (): void => {
      void track(auth.saveCreds).catch((error: unknown) => {
        const failure = error instanceof Error ? new DedicatedRefusal("credentials") : new ProviderSendError()
        void end(failure)
      })
    }
    socket.ev.on("creds.update", saveCreds)

    return {
      ev: socket.ev,
      get user() { return socket.authState.creds.me },
      async close() {
        const ws = socket.ws
        const closed = ws.isClosed ? undefined : new Promise<void>((resolve) => ws.once("close", resolve))
        await end()
        if (!ws.isClosed) await closed
        socket.ev.off("creds.update", saveCreds)
        authClosed = true
        await Promise.allSettled([...pendingAuth])
        if (authFailed) throw new DedicatedRefusal("credentials")
      },
      async groups() {
        return Object.values(await socket.groupFetchAllParticipating())
      },
      async sendReply(parent, text, signal) {
        const remaining = parent.replyBy - Date.now()
        const valid = (): boolean => !signal.aborted && parent.replyBy > Date.now() &&
          bindOwner(socket.authState.creds.me, config.ownerJid)?.has(parent.participantJid) === true
        if (ending || activeSend || !valid() || parent.groupJid !== config.aiGroupJid || !providerMessageId(parent.eventId)) return { kind: "refused" }
        // Baileys quotes its PN for fromMe. Preserve the checked on-wire participant instead, including LID groups.
        const quoted: WAMessage = {
          key: { remoteJid: config.aiGroupJid, id: parent.eventId, participant: parent.participantJid, fromMe: false },
          message: { conversation: parent.quotedText },
        }
        let prepared = false
        activeSend = () => {
          if (!valid()) throw new ProviderSendError()
          prepared = true
        }
        // rc13 awaits more work after the patch hook. end() moves an open ws to
        // CLOSING synchronously, and sendRawMessage checks isOpen before ws.send.
        const cancel = (): void => { void end(new ProviderSendError()) }
        signal.addEventListener("abort", cancel, { once: true })
        const expiry = setTimeout(cancel, remaining)
        try {
          const providerId = await submit(socket, { group: config.aiGroupJid, quoted }, text)
          return providerMessageId(providerId) ? { kind: "confirmed", providerId } : { kind: "uncertain" }
        } catch (error) {
          if (!(error instanceof Error)) throw error
          return prepared ? { kind: "uncertain" } : { kind: "refused" }
        } finally {
          signal.removeEventListener("abort", cancel)
          clearTimeout(expiry)
          activeSend = undefined
        }
      },
      async sendFamily(text, signal) {
        const family = config.family
        const formatted = oneAiMessage(text)
        if (ending || !family || !formatted || signal.aborted || activeSend || !bindOwner(socket.authState.creds.me, config.ownerJid)) throw new FamilyNotificationNotSubmitted()
        activeSend = () => { throw new ProviderSendError() }
        try {
          const metadata = await socket.groupMetadata(family.groupJid).catch((error: unknown) => {
            if (error instanceof Error) throw new FamilyNotificationNotSubmitted()
            throw error
          })
          const owner = bindOwner(socket.authState.creds.me, config.ownerJid)
          if (signal.aborted || !owner || !familyRosterMatches(metadata, family, owner)) throw new FamilyNotificationNotSubmitted()
          // The SDK must encrypt to the same freshly verified roster, not a second unverified lookup.
          familySnapshot = metadata
          activeSend = () => {
            if (signal.aborted || !bindOwner(socket.authState.creds.me, config.ownerJid)) throw new ProviderSendError()
          }
          return await submit(socket, { group: family.groupJid }, formatted)
        } finally {
          familySnapshot = undefined
          activeSend = undefined
        }
      },
    }
  }
}

export type Disconnect = "transient" | "credentials" | "device-removed"

export function removedDevice(data: unknown): boolean {
  if (!isRecord(data)) return false
  const attrs = isRecord(data.attrs) ? data.attrs : data
  return [attrs.type, attrs.reason, data.tag].some((value) => value === "device_removed" || value === "device-removed")
}
