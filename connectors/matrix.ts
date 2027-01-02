#!/usr/bin/env bun
/**
 * Matrix Connector for OpenCode Chat Bridge
 *
 * Bridges Matrix rooms to OpenCode via ACP protocol.
 * Uses matrix-bot-sdk with native Rust crypto for E2EE support.
 *
 * Thread Isolation (configurable via chat-bridge.json matrix.threadIsolation):
 *   When enabled, sessions are keyed on room:threadRootEventId so each
 *   Matrix thread gets its own isolated OpenCode session. Plain replies
 *   within a thread are forwarded automatically.
 *
 * Usage:
 *   bun connectors/matrix.ts
 *
 * Environment variables (see .env.example):
 *   MATRIX_HOMESERVER - Matrix server URL (e.g., https://matrix.org)
 *   MATRIX_ACCESS_TOKEN - Bot access token (or use PASSWORD for auto-login)
 *   MATRIX_PASSWORD - Bot password (will login and save token)
 *   MATRIX_USER_ID - Bot user ID (e.g., @mybot:matrix.org)
 *   MATRIX_TRIGGER - Message prefix to trigger bot (default: !oc)
 */

import fs from "fs"
import path from "path"
import os from "os"

// matrix-bot-sdk with native Rust crypto for E2EE
import {
  EncryptedRoomEvent,
  LogLevel,
  LogService,
  MatrixAuth,
  MatrixClient,
  MessageEvent,
  RustSdkCryptoStorageProvider,
  SimpleFsStorageProvider,
} from "matrix-bot-sdk"

import { ACPClient, type ImageContent, type PermissionRequest } from "../src"
import { getConfig } from "../src/config"
import { tryExclusiveLock } from "../src/file-lock"
import { cleanACPResponse, presentACPResponse } from "../src/response-presentation"
import {
  BaseConnector,
  type BaseSession,
  parseCsvList,
  ToolActivityController,
  shouldShowToolOutput,
  extractImagePaths,
} from "../src"

// =============================================================================
// Configuration
// =============================================================================

const config = getConfig()
const HOMESERVER = config.matrix.homeserver || process.env.MATRIX_HOMESERVER || ""
const ACCESS_TOKEN = config.matrix.accessToken || process.env.MATRIX_ACCESS_TOKEN
const PASSWORD = config.matrix.password || process.env.MATRIX_PASSWORD
const USER_ID = config.matrix.userId || process.env.MATRIX_USER_ID
const TRIGGER = process.env.MATRIX_TRIGGER || config.trigger
const BOT_NAME = config.botName
const RATE_LIMIT_SECONDS = config.rateLimitSeconds
const FORMAT_HTML = config.matrix.formatHtml || false
const SESSION_RETENTION_DAYS = parseInt(process.env.SESSION_RETENTION_DAYS || "7", 10)
const THREAD_ISOLATION = config.matrix.threadIsolation
const ENV_ALLOWED_USERS = parseCsvList(process.env.MATRIX_ALLOWED_USERS)
const ALLOWED_USERS = ENV_ALLOWED_USERS.length > 0 ? ENV_ALLOWED_USERS : config.matrix.allowedUsers
const ENV_ALLOWED_ROOMS = parseCsvList(process.env.MATRIX_ALLOWED_ROOMS)
const ALLOWED_ROOMS = ENV_ALLOWED_ROOMS.length > 0 ? ENV_ALLOWED_ROOMS : config.matrix.allowedRooms
const LOG_INBOUND_MESSAGES = config.matrix.logInboundMessages
const AUTO_UPLOAD_FILES = config.matrix.autoUploadFiles
const IGNORE_ROOMS = new Set(config.matrix.ignoreRooms)

// Storage paths
const STORAGE_PATH = process.env.MATRIX_STORAGE_PATH ||
  path.join(os.homedir(), ".local", "share", "opencode-matrix-bot")
const STATE_STORAGE_PATH = path.join(STORAGE_PATH, "bot-state.json")
const CRYPTO_STORAGE_PATH = path.join(STORAGE_PATH, "crypto")
const TOKEN_FILE_PATH = path.join(STORAGE_PATH, "access_token")

// =============================================================================
// Thread Context Helpers (imported from standalone file for testability)
// =============================================================================

export {
  type MatrixEventContext,
  extractThreadRootId,
  extractBotNameQuery,
  resolveThreadRoot,
  buildMatrixSessionId,
  normalizeMatrixEventContext,
  buildThreadRelation,
  shouldHandleThreadReply,
} from "./matrix-thread-helpers"
import {
  type MatrixEventContext,
  extractThreadRootId,
  extractBotNameQuery,
  normalizeMatrixEventContext,
  buildThreadRelation,
  shouldHandleThreadReply,
  EncryptedRelations,
  extractReplacedEventId,
  extractReplyToEventId,
  messageText,
  relayInboundRequest,
  relayReactionContent,
  extractReaction,
  isShortIdAnswer,
} from "./matrix-thread-helpers"
import { diagnoseEmptyResponse } from "../src/acp-response-diagnostics"
import { errorSummary, failureKind, forLog, sdkLogger, statusOf } from "./matrix-errors"
import { LeftForNextStart, patiently, pause, TooLate, type Patience } from "./matrix-patience"
import { resolveMatrixAccessToken, writePrivateFileAtomically } from "./matrix-auth"
import { RelayClient, RelayError } from "../src/relay/client"
import { fetchVoiceAudio } from "../src/relay/voice"
import { downloadMatrixAudio, matrixAudio, matrixVoiceRequest, type MatrixAudio, type MatrixMediaClient } from "./matrix-media"
import type { InboundRequest, InboundResponse, OutboxItem, TypingRequest } from "../src/relay/types"
import { TypingAwareClient, TypingForwarder, type TypingFence } from "./matrix-typing"
import { CatchingUpClient, readGap, SettledPlace, type Gap } from "./matrix-place"
import { inviteDecision } from "./matrix-invites"
import { matrixHtml } from "./matrix-html"
import { matrixPlain } from "./matrix-plain"
import { hierarchyNext, RoomSync, spaceChildren, type MatrixRoomsPort } from "./matrix-rooms"
import { MatrixRoomUpgrades } from "./matrix-room-upgrades"
import { MatrixSeals } from "./matrix-sealed"
import { MEGOLM, record } from "./matrix-sealed-policy"

// Relay mode: this container is transport only. Accepted messages go to
// the vibeterm-channels relay on the host, which prompts a Vibeterm coordinator session,
// and that session's answers come back through the relay's outbox. No agent
// runs here, and BaseConnector refuses to create one.
const RELAY_SOCKET = process.env.RELAY_SOCKET || ""
/** The pauses before a request is made again; the last one repeats while the relay or the homeserver is away. */
const RETRY_DELAYS_MS = [1_000, 3_000, 10_000, 30_000, 60_000]
/** For how long after it was written a message is passed on, and tried to be. */
const MESSAGE_LIFETIME_MS = config.matrix.maxMessageAgeHours * 60 * 60_000
/** Without a place, how long before the first start a message may have been written to count as new. */
const FIRST_START_SLACK_MS = 60_000
/** For how long a room's messages wait for older ones that the homeserver does not give. */
const GAP_LIFETIME_MS = 15 * 60_000
/** How many messages may wait, in all rooms together. With more, no sync is asked for, and the homeserver keeps the rest. */
const MAX_UNDERWAY = 1_000
const RELAY_OUTBOX_WAIT_MS = 8_000
/** How long a message waits, each time it is tried, for the typing transitions before it to reach the relay. */
const TYPING_FENCE_MS = 2_000
/** The wait before a typing transition the relay did not take is sent again. */
const TYPING_RETRY_MS = 1_000
const TYPING_TIMEOUT_MS = 30_000
const TYPING_REFRESH_MS = 20_000
/** How often the relay's room registry is read again; invites and membership events also trigger it. */
const ROOM_SYNC_MS = 30_000
/** How long a stop takes at most, whatever is in hand. launchd kills a service 20 s after it told it to stop. */
const STOP_WAIT_MS = 10_000
/** What the owner reads when a message may have reached the relay, or not. */
const UNKNOWN = "⚠ An error came up here, so I can't tell whether this was passed on. Please check before you write it again."
const refusedText = (reason: string) => `⚠ This was refused, so nothing of it was passed on: ${reason}`
/** What a line's session cannot be given, by message type. */
const LINE_ATTACHMENTS: Record<string, string> = {
  "m.image": "Pictures", "m.video": "Videos", "m.file": "Files", "m.location": "Locations",
}

// =============================================================================
// Session Type
// =============================================================================

interface RoomSession extends BaseSession {
  /** Track the last event ID sent in each thread for m.in_reply_to fallback */
  lastEventIds: Map<string, string>
}

// =============================================================================
// Matrix Connector
// =============================================================================

/** The author of a message deleted it before the relay had it. */
class TakenBack extends Error {}

/** A relay item with nothing to ask of the homeserver, now or later. */
class NothingToSend extends Error {}
class TitleGuardRefused extends Error {
  constructor() {
    super("no current sealed-room proof for an encrypted title post")
  }
}

interface EditSend {
  readonly deadline: AbortSignal
  submitted: boolean
}

function sentAt(event: any): number {
  return event.origin_server_ts
}

function sentEventId(response: { event_id?: unknown } | null | undefined): string {
  const eventId = response?.event_id
  if (typeof eventId !== "string" || !eventId) throw new Error("the homeserver answered without an event id")
  return eventId
}

/** What the owner reads about messages and reactions that came too late to be passed on. */
function leftOutText(events: readonly any[]): string {
  const reactions = events.filter((event) => event.type === "m.reaction").length
  const count = [[events.length - reactions, "message"], [reactions, "reaction"]] as const
  const what = count.filter(([many]) => many > 0).map(([many, name]) => `${many} ${name}${many === 1 ? "" : "s"}`).join(" and ")
  const times = events.map(sentAt)
  const [first, last] = [localTime(Math.min(...times)), localTime(Math.max(...times))]
  return `⚠ ${what}, written ${first}${last === first ? "" : ` to ${last}`}, reached me too late or waited too long, and ${events.length === 1 ? "was" : "were"} not passed on. Please write again only what is still open.`
}

/** A time as the owner reads it, such as "Dec 28, 5:31 AM". */
function localTime(ms: number): string {
  const zone = { timeZone: config.responseTimeZone }
  const date = new Intl.DateTimeFormat("en-US", { ...zone, month: "short", day: "numeric" }).format(ms)
  const time = new Intl.DateTimeFormat("en-US", { ...zone, hour: "numeric", minute: "2-digit" }).format(ms)
  return `${date}, ${time}`.replaceAll("\u202f", " ")
}

export class MatrixConnector extends BaseConnector<RoomSession> {
  private matrix: MatrixClient | null = null
  /** The same client in relay mode, which skips no sync and tells of what one left out. */
  private syncs: CatchingUpClient | null = null
  private readonly encryptedRelations = new EncryptedRelations()
  private threadIsolation: boolean
  private readonly relay: RelayClient | null = RELAY_SOCKET ? new RelayClient(RELAY_SOCKET) : null
  /** Aborted when the connector stops. */
  private readonly ending = new AbortController()
  private readonly ended = new Promise<false>((resolve) => this.ending.signal.addEventListener("abort", () => resolve(false), { once: true }))
  private typingRooms = new Map<string, number>()
  private typingForwarder: TypingForwarder | null = null
  /** This run of the connector, named in its typing reports and its polls: the relay tells runs apart by it. */
  private readonly runId = crypto.randomUUID()
  private readonly startedMs = Date.now()
  /** When the last sync that was processed had been asked for: every event the homeserver had by then has reached its handler. */
  private syncAskedMs: number | undefined
  /** Events whose handler is not done, so the relay may not have them; `done` is false for one left for the next start; `typing` is what came before one that has to wait its turn. */
  private readonly underway = new Map<object, { sentMs: number; done: Promise<boolean>; typing?: TypingFence }>()
  private maxUnderway = MAX_UNDERWAY
  /** What was deleted while something waits: who deleted it, and which event. */
  private readonly takenBack = new Set<string>()
  /** Whether all of them so far are done, as soon as that is known. */
  private allSoFar: Promise<boolean> = Promise.resolve(true)
  /** Relay mode: the last of them in each room, which the next one there waits for. */
  private readonly lastInRoom = new Map<string, Promise<boolean>>()
  /** Without a place, what was written before this is not passed on. */
  private firstStartMs = 0
  /** What came too late to be passed on, by room, until the room hears of it. */
  private readonly leftOut = new Map<string, any[]>()
  /** The lines about it that are not posted yet; `false` for one left for the next start. */
  private readonly leftOutLines = new Set<Promise<boolean>>()
  /** The relay's posts being sent right now. */
  private posting: Promise<boolean | void> = Promise.resolve()
  private retryDelaysMs = RETRY_DELAYS_MS
  private readonly homeserver = HOMESERVER
  private readonly outboxProbeTimeoutMs: number = 10_000
  private readonly outboxProbeMaxPauseMs: number = 15_000
  private readonly outboxRecoveryMaxWaitMs: number = 600_000
  private outboxHomeserverAway = false
  private roomSync: RoomSync | null = null
  private seals: MatrixSeals | null = null
  /** The wait before a message that could not be decrypted is tried once more: its key may have come late. */
  private decryptAgainMs = 10_000
  private roomSyncTimer: ReturnType<typeof setInterval> | null = null

  constructor() {
    super({
      connector: "matrix",
      trigger: TRIGGER,
      botName: BOT_NAME,
      rateLimitSeconds: RATE_LIMIT_SECONDS,
      sessionRetentionDays: SESSION_RETENTION_DAYS,
      allowedUsers: ALLOWED_USERS,
      allowedChannels: ALLOWED_ROOMS,
    })
    this.threadIsolation = THREAD_ISOLATION
  }

  protected override logError(message: string, ...args: unknown[]): void {
    super.logError(message, ...args.map(forLog))
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async start(): Promise<void> {
    if (!HOMESERVER) {
      console.error("Error: matrix.homeserver in chat-bridge.json or MATRIX_HOMESERVER must be set")
      process.exit(1)
    }
    if (!ACCESS_TOKEN && !PASSWORD) {
      console.error("Error: Either MATRIX_ACCESS_TOKEN or MATRIX_PASSWORD must be set")
      console.error("Password-based login will save the token for future use.")
      process.exit(1)
    }

    this.log("Starting...")
    console.log(`  Homeserver: ${HOMESERVER}`)
    console.log(`  User: ${USER_ID}`)
    console.log(`  Storage: ${STORAGE_PATH}`)
    console.log(`  E2EE: enabled (Rust crypto with SQLite)`)
    this.logStartup()
    console.log(`  Thread isolation: ${this.threadIsolation ? "on (per-thread sessions)" : "off (per-room sessions)"}`)
    if (this.relay) {
      console.log(`  Backend: vibeterm-channels relay at ${RELAY_SOCKET} (transport only; no agent runs in this container)`)
    } else {
      await this.cleanupSessions()
    }

    fs.mkdirSync(STORAGE_PATH, { recursive: true })
    this.lockStorage()
    fs.mkdirSync(CRYPTO_STORAGE_PATH, { recursive: true })

    // Before the sign-in, whose request holds the password.
    LogService.setLogger(sdkLogger())
    LogService.setLevel(LogLevel.INFO)
    LogService.muteModule("Metrics")

    let accessToken = await this.getOrCreateAccessToken()
    if (!accessToken) {
      console.error("Error: Could not obtain access token")
      process.exit(1)
    }

    const cryptoStorage = new RustSdkCryptoStorageProvider(CRYPTO_STORAGE_PATH)
    if (this.relay) {
      const place = new SettledPlace(STATE_STORAGE_PATH, () => this.handledSoFar())
      if (place.firstStartMs !== undefined) this.firstStartMs = place.firstStartMs - FIRST_START_SLACK_MS
      this.syncs = new CatchingUpClient(HOMESERVER, accessToken, place, cryptoStorage)
      this.syncs.roomForMore = () => this.roomForMore()
      this.syncs.gapFound = (roomId, gap) => this.gapFound(roomId, gap)
      this.syncs.unprocessed = (roomId, events) => {
        void this.track(roomId, { event_id: "a sync's messages", origin_server_ts: this.syncAskedMs ?? 0 }, () => this.handleMissed(roomId, events))
        for (const event of events) this.noteRedaction(roomId, event)
      }
    }
    const matrix = this.syncs ?? new TypingAwareClient(HOMESERVER, accessToken, new SimpleFsStorageProvider(STATE_STORAGE_PATH), cryptoStorage)
    this.matrix = matrix
    const botUserId = await matrix.getUserId()
    if (this.syncs) {
      const upgrades = new MatrixRoomUpgrades({
        bot: botUserId,
        now: () => performance.now(),
        configuredRooms: ALLOWED_ROOMS,
        managed: (roomId) => this.roomSync?.managed(roomId) === true,
        write: async (roomId, type, content) => { await matrix.sendStateEvent(roomId, type, "", content) },
        log: (line) => this.log(line),
      })
      this.seals = this.syncs.seals = new MatrixSeals({
        bot: botUserId, owners: ALLOWED_USERS, rooms: ALLOWED_ROOMS,
        read: (roomId, timeoutMs) => timeoutMs === undefined ? matrix.getRoomState(roomId)
          : matrix.doRequest("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state`, null, null, timeoutMs),
        upgrade: upgrades,
        wall: Date.now,
        mono: () => performance.now(),
        log: (line) => this.log(`[ROOMS] ${line}`),
      })
    }
    if (this.relay) this.observeTyping(matrix, this.relay, botUserId)
    this.matrix.on("room.invite", (roomId: string, event: unknown) => this.handleInvite(roomId, event, botUserId))

    this.matrix.on("room.failed_decryption", (roomId: string, event: any, error: Error) => {
      this.log(`[CRYPTO] Failed to decrypt in ${roomId}: ${errorSummary(error)}`)
      const againMs = Date.now() + this.decryptAgainMs
      void this.track(roomId, event, () => this.handleUndecryptable(roomId, event, againMs))
    })

    this.matrix.on("room.encrypted_event", (_roomId: string, event: any) => this.encryptedRelations.remember(event))
    this.matrix.on("room.message", (roomId: string, received: any) => {
      const event = this.encryptedRelations.restore(received)
      return this.track(roomId, event, () => this.handleRoomMessage(roomId, event))
    })
    if (this.relay) this.roomSync = this.startRoomSync(matrix, this.relay, botUserId)
    // Reactions answer the relay's question posts; only relay mode has any.
    this.matrix.on("room.event", (roomId: string, received: any) => {
      if (received?.type === "m.room.member") void this.roomSync?.memberEvent(roomId, received)
      this.noteRedaction(roomId, received)
      if (!this.relay || received?.type !== "m.reaction") return
      const event = this.encryptedRelations.restore(received)
      void this.track(roomId, event, () => this.handleReaction(roomId, event))
    })
    this.matrix.on("room.leave", (roomId: string) => void this.roomSync?.left(roomId))
    await this.matrix.start()

    if (this.relay) {
      await this.logRelayHealth()
      void this.runRelayOutbox()
      const roomSync = this.roomSync
      if (roomSync) {
        await roomSync.sync()
        this.roomSyncTimer = setInterval(() => void roomSync.sync(), ROOM_SYNC_MS)
      }
    } else {
      this.startSessionExpiryLoop()
    }
    this.log("Started! Listening for messages...")
  }

  async stop(): Promise<void> {
    this.log("Stopping...")
    this.ending.abort()
    if (this.roomSyncTimer) clearInterval(this.roomSyncTimer)
    this.matrix?.stop()
    // What takes longer than this comes again: a message to the next start, a post from the relay.
    await Promise.race([
      Promise.allSettled([this.handledSoFar(), this.posting, this.updateTyping([]), this.disconnectAllSessions()]),
      Bun.sleep(STOP_WAIT_MS),
    ])
    this.log("Stopped.")
  }

  private get stopping(): boolean {
    return this.ending.signal.aborted
  }

  async sendMessage(roomId: string, rawText: string): Promise<void> {
    try {
      const text = this.safeOutboundText(rawText)
      if (FORMAT_HTML) {
        const html = matrixHtml(text)
        await this.matrix!.sendMessage(roomId, {
          msgtype: "m.text",
          body: matrixPlain(text),
          format: "org.matrix.custom.html",
          formatted_body: html,
        })
      } else {
        await this.matrix!.sendText(roomId, text)
      }
    } catch (err) {
      this.logError(`Failed to send message to ${roomId}:`, err)
    }
  }

  /**
   * Send a reply, respecting threadIsolation config.
   * When true: send as thread reply with m.relates_to.
   * When false: send plain message to room.
   * Returns the event ID of the sent message (for tracking lastEventId).
   */
  private async sendReply(context: MatrixEventContext, rawText: string): Promise<string | null> {
    try {
      const text = this.safeOutboundText(rawText)
      if (this.threadIsolation) {
        const session = this.sessionManager.get(context.sessionId)
        const lastEventId = session?.lastEventIds.get(context.replyThreadRootId) || context.replyThreadRootId
        const relation = buildThreadRelation(context.replyThreadRootId, lastEventId)

        let content: any
        if (FORMAT_HTML) {
          const html = matrixHtml(text)
          content = {
            msgtype: "m.text",
            body: matrixPlain(text),
            format: "org.matrix.custom.html",
            formatted_body: html,
            "m.relates_to": relation,
          }
        } else {
          content = {
            msgtype: "m.text",
            body: text,
            "m.relates_to": relation,
          }
        }

        const eventId = await this.matrix!.sendMessage(context.roomId, content)
        // Track for next m.in_reply_to
        if (session && eventId) {
          session.lastEventIds.set(context.replyThreadRootId, eventId)
        }
        return eventId
      } else {
        await this.sendMessage(context.roomId, text)
        return null
      }
    } catch (err) {
      this.logError(`Failed to send reply to ${context.roomId}:`, err)
      return null
    }
  }

  /**
   * Send a notice (for tool activity), respecting thread isolation.
   */
  private async sendNoticeReply(context: MatrixEventContext, rawText: string): Promise<void> {
    try {
      const text = this.safeOutboundText(rawText)
      if (this.threadIsolation) {
        const session = this.sessionManager.get(context.sessionId)
        const lastEventId = session?.lastEventIds.get(context.replyThreadRootId) || context.replyThreadRootId
        const relation = buildThreadRelation(context.replyThreadRootId, lastEventId)

        const eventId = await this.matrix!.sendMessage(context.roomId, {
          msgtype: "m.notice",
          body: text,
          "m.relates_to": relation,
        })
        if (session && eventId) {
          session.lastEventIds.set(context.replyThreadRootId, eventId)
        }
      } else {
        await this.matrix!.sendNotice(context.roomId, text)
      }
    } catch (err) {
      this.logError(`Failed to send notice to ${context.roomId}:`, err)
    }
  }

  private async createToolActivityMessage(context: MatrixEventContext, text: string): Promise<string | null> {
    if (!this.matrix) return null
    const content: Record<string, unknown> = {
      msgtype: "m.notice",
      body: this.safeOutboundText(`> ${text}`),
    }
    if (this.threadIsolation) {
      const session = this.sessionManager.get(context.sessionId)
      const lastEventId = session?.lastEventIds.get(context.replyThreadRootId) || context.replyThreadRootId
      content["m.relates_to"] = buildThreadRelation(context.replyThreadRootId, lastEventId)
    }
    const eventId = await this.matrix.sendMessage(context.roomId, content)
    const session = this.sessionManager.get(context.sessionId)
    if (this.threadIsolation && session && eventId) {
      session.lastEventIds.set(context.replyThreadRootId, eventId)
    }
    return eventId || null
  }

  private async updateToolActivityMessage(context: MatrixEventContext, eventId: string, text: string): Promise<void> {
    if (!this.matrix) return
    const body = this.safeOutboundText(`> ${text}`)
    await this.matrix.sendMessage(context.roomId, {
      msgtype: "m.notice",
      body: `* ${body}`,
      "m.new_content": {
        msgtype: "m.notice",
        body,
      },
      "m.relates_to": {
        rel_type: "m.replace",
        event_id: eventId,
      },
    })
  }

  // ---------------------------------------------------------------------------
  // Authentication
  // ---------------------------------------------------------------------------

  /**
   * Two processes on one device's key store break its encryption, and both
   * would answer, so a second one ends here. The lock lasts as long as this
   * process.
   */
  private lockStorage(): void {
    const lock = tryExclusiveLock(fs.openSync(path.join(STORAGE_PATH, "lock"), "w", 0o600))
    if (lock === "acquired") return
    console.error(`Error: ${STORAGE_PATH} ${lock === "held" ? "is in use by another Matrix connector" : "cannot be locked"}`)
    process.exit(1)
  }

  private async getOrCreateAccessToken(): Promise<string | null> {
    let savedToken = ""
    try {
      if (fs.existsSync(TOKEN_FILE_PATH)) {
        savedToken = fs.readFileSync(TOKEN_FILE_PATH, "utf-8").trim()
      }
    } catch (err) {
      this.logError("Failed to read saved Matrix access token:", err)
      throw err
    }

    return resolveMatrixAccessToken({
      explicitToken: ACCESS_TOKEN || "",
      savedToken,
      passwordConfigured: Boolean(PASSWORD),
      expectedUserId: USER_ID || "",
    }, {
      validateToken: async (token) => {
        const client = new MatrixClient(HOMESERVER, token)
        const whoami = await client.getWhoAmI()
        return { userId: whoami.user_id }
      },
      loginWithPassword: () => this.loginWithPassword(),
      saveToken: (token) => this.saveAccessToken(token),
      log: (message) => this.log(message),
    })
  }

  private saveAccessToken(accessToken: string): void {
    writePrivateFileAtomically(TOKEN_FILE_PATH, accessToken)
  }

  private async loginWithPassword(): Promise<string | null> {
    this.log("Logging in with password...")
    try {
      const auth = new MatrixAuth(HOMESERVER)
      const username = USER_ID!.split(":")[0].replace("@", "")
      const client = await auth.passwordLogin(username, PASSWORD!, "OpenCode Chat Bridge")
      const accessToken = client.accessToken
      this.log("Password login successful")
      return accessToken
    } catch (err) {
      this.logError("Password login failed:", err)
      return null
    }
  }

  // ---------------------------------------------------------------------------
  // Event handling
  // ---------------------------------------------------------------------------

  /**
   * Log an inbound message without writing its body to stdout by default.
   * This connector decrypts an E2EE room to work, so printing the body would
   * put in the process log exactly what the room's encryption keeps off the
   * wire. Every inbound handler routes through here.
   */
  private logInbound(label: string, sender: string, sessionId: string, text: string): void {
    const detail = LOG_INBOUND_MESSAGES ? text : `${text.length} chars`
    this.log(`[${label}] ${sender} in ${sessionId}: ${detail}`)
  }

  private async handleRoomMessage(roomId: string, event: any): Promise<void> {
    const message = new MessageEvent(event)

    const audio = this.relay ? matrixAudio(event) : null
    if (audio) return await this.handleVoiceMessage(roomId, event, audio)
    await this.relayRoomsRead(roomId, sentAt(event))
    if (this.everyMessageCounts(roomId)) return await this.handleLineMessage(roomId, event)
    if (message.messageType !== "m.text") return

    if (!this.isChannelAllowed(roomId)) return
    if (IGNORE_ROOMS.has(roomId)) {
      this.log(`[IGNORED] Message from ignored room: ${roomId}`)
      return
    }

    const myUserId = await this.matrix!.getUserId()
    if (message.sender === myUserId) return
    if (!this.isUserAllowed(message.sender)) return

    const replyToEventId = extractReplyToEventId(event)
    const body = (messageText(event) ?? "").trim()
    if (!body) return

    // Deduplicate events (Matrix sync replays)
    if (this.isDuplicateEvent(event.event_id || `${roomId}:${Date.now()}`)) return

    const threadRootEventId = extractThreadRootId(event)

    const context = normalizeMatrixEventContext({
      roomId,
      sender: message.sender,
      text: body,
      eventId: event.event_id,
      threadRootEventId,
    }, this.threadIsolation)

    // Touch session activity
    const existingSession = this.sessionManager.get(context.sessionId)
    if (existingSession) existingSession.lastActivity = new Date()

    // Check if this is a DM
    const members = await this.patiently(`Reading who is in ${roomId}`, sentAt(event) + MESSAGE_LIFETIME_MS, () => this.matrix!.getJoinedRoomMembers(roomId))
    const isDM = members.length === 2

    // Extract query
    let query = ""
    let implicit = false
    const botNameQuery = extractBotNameQuery(body, BOT_NAME)
    if (body.startsWith(TRIGGER + " ")) {
      query = body.slice(TRIGGER.length + 1).trim()
    } else if (body.startsWith(TRIGGER)) {
      query = body.slice(TRIGGER.length).trim()
    } else if (body.includes(myUserId)) {
      query = body.replace(myUserId, "").trim()
    } else if (botNameQuery !== null) {
      query = botNameQuery
    } else if (this.relay !== null && !threadRootEventId && isShortIdAnswer(body)) {
      // `Q5 2`: an answer to the relay post numbered 5, in a DM or not.
      query = body
      implicit = true
      this.logInbound("QID", message.sender, context.sessionId, body)
    } else if (isDM) {
      query = body
    } else if (this.relay !== null && replyToEventId) {
      // A reply to some message, untriggered: the relay answers it only when
      // it replies to a question or permission the relay posted.
      query = body
      implicit = true
      this.logInbound("REPLY", message.sender, context.sessionId, body)
    } else if (this.threadIsolation && shouldHandleThreadReply({
      enabled: config.matrix.respondToThreadReplies,
      text: body,
      threadRootEventId,
      trigger: TRIGGER,
      botUserId: myUserId,
    }) && (this.relay !== null || this.sessionManager.has(context.sessionId))) {
      // Implicit thread follow-up. In relay mode the relay knows which
      // threads it serves; there is no local session to ask.
      query = body
      implicit = true
      this.logInbound("THREAD", message.sender, context.sessionId, body)
    } else {
      return
    }

    query = query.replace(/^[:\s]+/, "").trim()
    if (!query) return

    if (this.relay) {
      if (!implicit) this.logInbound("MSG", message.sender, context.sessionId, body)
      await this.forwardToRelay(context, event, query, implicit)
      return
    }

    // Before anything that could start a turn or be rate limited: a permission
    // reply answers the turn already waiting, it does not open a new one.
    const permissionReply = async (text: string) => { await this.sendReply(context, text) }
    if (await this.handlePermissionReply(context.sessionId, message.sender, query, permissionReply)) return

    this.logInbound("MSG", message.sender, context.sessionId, body)

    await this.stopMirrorForUserActivity(context.sessionId, query, async (text) => {
      await this.sendNoticeReply(context, text)
    })

    // Handle commands
    if (query.startsWith("/")) {
      const cmdName = query.slice(1).split(" ")[0].toLowerCase()
      const bridgeCommands = ["status", "clear", "reset", "help", "h", "p", "projects", "s", "sessions", "m", "mirror", "r", "reload", "d", "detach"]
      if (bridgeCommands.includes(cmdName)) {
        const openCodeCommands = existingSession?.client.availableCommands || []
        await this.handleCommand(context.sessionId, query, async (text) => {
          await this.sendNoticeReply(context, text)
        }, { openCodeCommands })
        return
      }

      this.logInbound("CMD", message.sender, context.sessionId, query)
      if (!this.checkRateLimit(message.sender)) return
      await this.processQuery(context, query)
      return
    }

    if (!this.checkRateLimit(message.sender)) return
    await this.processQuery(context, query)
  }

  /**
   * After a start, messages arrive before the relay's rooms have been read.
   * One from a room nobody configured waits for them here, since it would be
   * dropped as a stranger's otherwise, but only until it is too old. One from
   * before the start waits as if it came with the start: only a room that is
   * known can hear what came too late.
   */
  private async relayRoomsRead(roomId: string, sentMs: number): Promise<void> {
    if (super.isChannelAllowedQuietly(roomId) || !this.roomSync) return
    const untilMs = Math.max(sentMs, this.startedMs) + MESSAGE_LIFETIME_MS
    const late = Promise.withResolvers<"late">()
    // A longer timer than that would go off at once.
    const timer = setTimeout(() => late.resolve("late"), Math.min(untilMs + 1 - Date.now(), 2 ** 31 - 1))
    const read = await Promise.race([this.roomSync.loaded.then(() => true), this.ended, late.promise])
    clearTimeout(timer)
    if (read === "late") throw new TooLate()
    if (!read) throw new LeftForNextStart()
  }

  /**
   * A line is a room for the owner and one session (`lines.ts` of the relay),
   * and a shared room one for the owner, guests and a session
   * (`shared-rooms.ts` there). Every message of theirs goes to that session as
   * written, with no trigger, and one that cannot go says so.
   */
  private everyMessageCounts(roomId: string): boolean {
    return this.roomSync?.isLine(roomId) === true || this.roomSync?.isShared(roomId) === true
  }

  /** Whether the sender is heard in this room: an allowlisted user, or a guest of this very room. Another one is logged. */
  private isHeard(roomId: string, sender: string): boolean {
    return this.roomSync?.isGuest(roomId, sender) === true || this.isUserAllowed(sender)
  }

  private isHeardQuietly(roomId: string, sender: string): boolean {
    return this.roomSync?.isGuest(roomId, sender) === true || this.isUserAllowedQuietly(sender)
  }

  private async handleLineMessage(roomId: string, event: any): Promise<void> {
    if (event.sender === await this.matrix!.getUserId() || !this.isHeard(roomId, event.sender)) return
    if (typeof event.event_id !== "string" || this.isDuplicateEvent(event.event_id)) return
    const text = messageText(event) ?? ""
    const context = this.contextOf(roomId, event)
    if (text.trim()) {
      this.logInbound("LINE", event.sender, context.sessionId, text)
      await this.forwardToRelay(context, event, text, false)
      return
    }
    const attachment = LINE_ATTACHMENTS[event.content?.msgtype]
    if (attachment) await this.notDelivered(context, event, `⚠ ${attachment} don't reach the session, only text and voice messages do. Nothing of this message was passed on.`)
  }

  private contextOf(roomId: string, event: any): MatrixEventContext {
    return normalizeMatrixEventContext(
      { roomId, sender: event.sender, eventId: event.event_id, threadRootEventId: extractThreadRootId(event) }, this.threadIsolation)
  }

  /** A message or reaction in cleartext. */
  private async handleOpened(roomId: string, event: any): Promise<void> {
    if (event.type === "m.room.message") await this.handleRoomMessage(roomId, event)
    if (event.type === "m.reaction") await this.handleReaction(roomId, event)
  }

  private async decrypt(roomId: string, event: any): Promise<any> {
    return this.encryptedRelations.restore((await this.matrix!.crypto.decryptRoomEvent(new EncryptedRoomEvent(event), roomId)).raw)
  }

  /** Handles events the library did not hand out, one after the other. */
  private async handleMissed(roomId: string, events: readonly any[]): Promise<void> {
    const againMs = Date.now() + this.decryptAgainMs
    for (const event of events) {
      if (!this.isUserAllowedQuietly(event?.sender) && !this.roomSync?.mayBeGuest(roomId, event?.sender)) continue
      if (!["m.room.encrypted", "m.room.message", "m.reaction"].includes(event.type)) continue
      await this.attempt(roomId, event, async () => {
        // Who the guests are is not known until then.
        if (!this.isUserAllowedQuietly(event.sender)) await this.relayRoomsRead(roomId, sentAt(event))
        if (!this.isHeardQuietly(roomId, event.sender)) return
        if (event.type !== "m.room.encrypted") return await this.handleOpened(roomId, event)
        this.encryptedRelations.remember(event)
        const opened = await this.decrypt(roomId, event).catch((err) => this.log(`[CRYPTO] Failed to decrypt in ${roomId}: ${errorSummary(err)}`))
        await (opened ? this.handleOpened(roomId, opened) : this.handleUndecryptable(roomId, event, againMs))
      })
    }
  }

  /** Has what a sync left out of a room handed over before the events the sync has. Only this room waits for it. */
  private gapFound(roomId: string, gap: Gap): void {
    const sinceMs = this.syncAskedMs
    const foundMs = Date.now()
    const { handedOut } = this.syncs!
    void this.track(roomId, { event_id: "older messages", origin_server_ts: sinceMs ?? 0 }, async () => {
      // The keys to these messages come with the same sync. One that failed comes again, and its gap with it.
      if (!(await handedOut)) return
      await this.relayRoomsRead(roomId, foundMs)
      if (!this.isChannelAllowedQuietly(roomId) || IGNORE_ROOMS.has(roomId)) return
      const untilMs = Date.now() + GAP_LIFETIME_MS
      const { events, whole } = await readGap(this.matrix!, roomId, gap, (request) => this.patiently(`Reading older messages of ${roomId}`, untilMs, request))
      await this.handleMissed(roomId, events)
      if (whole) return
      this.logError(`Not all older messages of ${roomId} could be read, only ${events.length}`)
      const since = sinceMs === undefined ? "while I was off" : `after ${localTime(sinceMs)}`
      const next = events[0] ?? gap.next
      await this.tell(roomId, `gap-${gap.from ?? gap.to}`, `⚠ I could not read everything that was written here ${since}${next ? ` and before ${localTime(sentAt(next))}` : ""}, so some of it was not passed on. If something in it is still open, please write it again.`, { few: true })
    })
  }

  /** In a line or a shared room, a message that cannot be decrypted is tried once more, and then its author is told. */
  private async handleUndecryptable(roomId: string, event: any, againMs: number): Promise<void> {
    // A deleted message has no ciphertext left.
    if (typeof event?.content?.ciphertext !== "string") return
    await this.relayRoomsRead(roomId, sentAt(event))
    if (!this.everyMessageCounts(roomId) || event.sender === await this.matrix!.getUserId() || !this.isHeard(roomId, event.sender)) return
    if (this.tooLate(roomId, event)) return
    await pause(Math.max(0, againMs - Date.now()), this.ending.signal)
    if (this.stopping) throw new LeftForNextStart()
    let opened: any
    try {
      opened = await this.decrypt(roomId, event)
    } catch (err) {
      this.logError(`[CRYPTO] ${event.event_id} still not decrypted: ${errorSummary(err)}`)
      await this.notDelivered(this.contextOf(roomId, event), event, "⚠ I could not decrypt this message, so the session did not get it. Send it again.")
      return
    }
    await this.handleOpened(roomId, opened)
  }

  /**
   * Tells whoever wrote something that it went nowhere: a notice in its
   * thread. In a line or a shared room it is an ordinary message, so that it rings, and a Reply
   * instead of a new thread, so that it shows in the room itself. A connector
   * that is stopping gives nothing up: the next start tries again.
   */
  private async notDelivered(context: MatrixEventContext, event: unknown, text: string): Promise<void> {
    if (this.stopping) throw new LeftForNextStart()
    await this.tell(context.roomId, `failed-${context.eventId}`, text, { relation: this.relationTo(context, event) })
  }

  /** Where a line about an event belongs: in its thread, or in a Reply when it can begin none, as an edit or a reaction. */
  private relationTo(context: MatrixEventContext, event: unknown): object | undefined {
    if (context.threadRootEventId) return buildThreadRelation(context.threadRootEventId, context.eventId)
    const about = extractReaction(event)?.targetEventId || extractReplacedEventId(event)
    if (about || this.everyMessageCounts(context.roomId)) return { "m.in_reply_to": { event_id: about || context.eventId } }
    return this.threadIsolation ? buildThreadRelation(context.eventId, context.eventId) : undefined
  }

  /**
   * Posts a line of the connector's own as soon as the homeserver takes it. However often one `id` is tried, it is one
   * line. `few`: it is about many messages and may not hold up the next ones, so it gets six tries in all.
   */
  private async tell(roomId: string, id: string, text: string, { relation, few }: { relation?: object; few?: boolean } = {}): Promise<void> {
    const msgtype = this.everyMessageCounts(roomId) ? "m.text" : "m.notice"
    try {
      await this.patiently(`Telling ${roomId}`, Date.now() + MESSAGE_LIFETIME_MS, () => this.sendLine(roomId, id, msgtype, text, relation), { few })
    } catch (err) {
      if (err instanceof LeftForNextStart) throw err
      this.logError(`Nobody in ${roomId} was told: ${text}`)
    }
  }

  private sendLine(roomId: string, id: string, msgtype: "m.text" | "m.notice", text: string, relation?: object): Promise<string> {
    const content = { msgtype, body: this.safeOutboundText(text), ...(relation ? { "m.relates_to": relation } : {}) }
    return this.sendRelayEvent({ roomId, txnId: id }, "m.room.message", content)
  }

  /** Makes a request until it goes through; see `Patience`. */
  private patiently<T>(what: string, untilMs: number, request: () => Promise<T>, more: Pick<Patience, "before" | "few" | "waiting"> = {}): Promise<T> {
    return patiently(request, {
      ...more, delaysMs: this.retryDelaysMs, untilMs, ending: this.ending.signal, failed: (summary) => this.logError(`${what} failed: ${summary}`),
    })
  }

  /** An allowlisted user's invite is accepted; any other is declined. A sync brings an invite once, so a busy homeserver is asked again. */
  private async handleInvite(roomId: string, event: unknown, botUserId: string): Promise<void> {
    const decision = inviteDecision(event, botUserId, (userId) => this.isUserAllowedQuietly(userId))
    try {
      if (decision.join) {
        await this.patiently(`[INVITE] joining ${roomId}`, Date.now() + MESSAGE_LIFETIME_MS, () => this.matrix!.joinRoom(roomId))
        this.log(`[INVITE] joined ${roomId}`)
        if (!super.isChannelAllowedQuietly(roomId)) await this.roomSync?.invited(roomId, decision.inviter)
      } else {
        await this.patiently(`[INVITE] declining ${roomId}`, Date.now() + MESSAGE_LIFETIME_MS, () => this.matrix!.leaveRoom(roomId))
        this.log(`[INVITE] declined ${roomId}: ${decision.reason}`)
      }
    } catch (err) {
      this.logError(`[INVITE] ${decision.join ? "join" : "decline"} of ${roomId} failed: ${errorSummary(err)}`)
    }
  }

  /** A configured room, or a room of the relay's registry. */
  protected override isChannelAllowedQuietly(channelId: string): boolean {
    return super.isChannelAllowedQuietly(channelId) || this.roomSync?.allows(channelId) === true
  }

  /** The relay's room registry, done with this client. */
  private startRoomSync(matrix: MatrixClient, relay: RelayClient, botUserId: string): RoomSync {
    const port: MatrixRoomsPort = {
      joinedRooms: () => matrix.getJoinedRooms(),
      createRoom: async (options) => {
        const response: unknown = await matrix.doRequest("POST", "/_matrix/client/v3/createRoom", null, options)
        const roomId = typeof response === "object" && response !== null && "room_id" in response ? response.room_id : undefined
        if (typeof roomId !== "string" || !roomId) throw new Error("the homeserver answered createRoom without a room id")
        return roomId
      },
      stateEvent: async (roomId, type, stateKey) => {
        try {
          const content: unknown = await matrix.getRoomStateEvent(roomId, type, stateKey)
          return typeof content === "object" && content !== null && !Array.isArray(content) ? { ...content } : null
        } catch (err) {
          if (typeof err === "object" && err !== null && "statusCode" in err && err.statusCode === 404) return null
          throw err
        }
      },
      creator: async (roomId) => {
        const state: unknown = await matrix.getRoomState(roomId)
        const create: unknown = Array.isArray(state) ? state.find((event) => event?.type === "m.room.create") : undefined
        return typeof create === "object" && create !== null && "sender" in create && typeof create.sender === "string" ? create.sender : null
      },
      sendState: async (roomId, type, stateKey, content) => {
        await matrix.sendStateEvent(roomId, type, stateKey, content)
      },
      accountData: async (type) => {
        const content: unknown = await matrix.getSafeAccountData(type, {})
        return typeof content === "object" && content !== null && !Array.isArray(content) ? { ...content } : {}
      },
      setAccountData: async (type, content) => {
        await matrix.setAccountData(type, content)
      },
      leave: async (roomId) => {
        await matrix.leaveRoom(roomId)
      },
      notice: async (roomId, text) => {
        await matrix.sendNotice(roomId, this.safeOutboundText(text))
      },
      hierarchy: async (spaceId) => {
        const pages: unknown[] = []
        let from = ""
        // A few pages at most: a Space here holds tens of rooms.
        for (let page = 0; page < 5; page++) {
          const query: Record<string, string> = { max_depth: "1", limit: "100", ...(from ? { from } : {}) }
          const response: unknown = await matrix.doRequest("GET", `/_matrix/client/v1/rooms/${encodeURIComponent(spaceId)}/hierarchy`, query)
          pages.push(response)
          from = hierarchyNext(response)
          if (!from) break
        }
        return spaceChildren(spaceId, pages)
      },
      join: async (roomId, via) => {
        await matrix.joinRoom(roomId, via)
      },
      invite: async (roomId, userId) => {
        await matrix.inviteUser(userId, roomId)
      },
    }
    return new RoomSync({
      matrix: port,
      relay: {
        rooms: () => relay.rooms("matrix", botUserId),
        created: (requestId, roomId) => relay.roomCreated({ route: "matrix", requestId, roomId }),
        member: (roomId, user, membership) => relay.roomMember({ route: "matrix", roomId, user, membership }),
        claim: (roomId, inviter, name, encrypted, source) => relay.roomClaim({ route: "matrix", roomId, inviter, name, encrypted, source }),
        gone: (roomId) => relay.roomGone({ route: "matrix", roomId }),
      },
      botUserId,
      log: (line) => this.log(line),
      now: Date.now,
      allowedRoom: (roomId) => this.typingForwarder?.watch(roomId),
      registryRooms: (rooms, space) => this.seals?.targets(rooms, space),
    })
  }

  // ---------------------------------------------------------------------------
  // Relay mode
  // ---------------------------------------------------------------------------

  /**
   * Received typing goes to the relay for activity time, owner only, in
   * allowlisted rooms; the bot itself never counts.
   */
  private observeTyping(matrix: TypingAwareClient, relay: RelayClient, botUserId: string): void {
    let lastError = ""
    const forwarder = new TypingForwarder({
      stream: this.runId,
      botUserId,
      rooms: ALLOWED_ROOMS,
      users: ALLOWED_USERS,
      allowed: (roomId, sender) => this.isChannelAllowedQuietly(roomId) && this.isUserAllowedQuietly(sender),
      send: async (request: TypingRequest) => {
        await relay.typing(request)
        lastError = ""
      },
      failed: (error) => {
        const message = errorSummary(error)
        if (message !== lastError) this.logError(`[RELAY] typing not forwarded: ${message}`)
        lastError = message
      },
      pause: () => Bun.sleep(TYPING_RETRY_MS),
      now: Date.now,
    })
    forwarder.start()
    this.typingForwarder = forwarder
    matrix.syncObserver = {
      typing: (sets) => forwarder.sync(sets),
      failed: (error) => this.logError(`[RELAY] received typing dropped: ${error instanceof Error ? error.name : typeof error}`),
      synced: (askedMs) => { this.syncAskedMs = askedMs },
    }
  }

  /**
   * Keeps an event in hand until its handler is done. One left for the next start stays, so no place behind it is stored.
   *
   * In relay mode a room's events are handled one after the other, so that "no, don't" never gets ahead of what it takes
   * back: not while an earlier message has to be sent again, and not in the batch that waited while the connector was
   * off. An agent's turn has no such order, because it may wait for the message that answers it.
   */
  private track(roomId: string, event: any, handle: () => Promise<void>): Promise<boolean> {
    const before = this.relay ? this.lastInRoom.get(roomId) : undefined
    const done: Promise<boolean> = this.inTurn(before, () => this.attempt(roomId, event, handle)).then((settled) => {
      if (!settled) return false
      this.underway.delete(event)
      if (this.underway.size === 0) this.takenBack.clear()
      if (this.lastInRoom.get(roomId) === done) this.lastInRoom.delete(roomId)
      return true
    })
    this.underway.set(event, { sentMs: sentAt(event), done, typing: before && this.typingForwarder?.fence(roomId, event.sender) })
    if (this.relay) this.lastInRoom.set(roomId, done)
    const soFar = this.allSoFar
    this.allSoFar = done.then(async (settled) => await soFar && settled)
    return done
  }

  /** Remembers a deletion for what waits; it does not wait its own turn, which would come too late. */
  private noteRedaction(roomId: string, event: any): void {
    if (event?.type !== "m.room.redaction" || this.underway.size === 0) return
    if (!this.isUserAllowedQuietly(event.sender) && !this.roomSync?.mayBeGuest(roomId, event.sender)) return
    // Where it stands depends on the room's version.
    const eventId = event.redacts ?? event.content?.redacts
    if (typeof eventId === "string") this.takenBack.add(`${event.sender} ${eventId}`)
  }

  /** Whether its author deleted this event, or the one it edits. */
  private isTakenBack(event: any): boolean {
    return [event.event_id, extractReplacedEventId(event)].some((eventId) => eventId && this.takenBack.has(`${event.sender} ${eventId}`))
  }

  /** Waits until fewer messages wait than may, so that a relay that is away for long costs no more memory than that. */
  private async roomForMore(): Promise<void> {
    if (this.underway.size < this.maxUnderway) return
    this.logError(`${this.underway.size} messages wait, so no more are asked for until some are done`)
    while (this.underway.size >= this.maxUnderway && !this.stopping) {
      await Promise.race([this.ended, ...Array.from(this.underway.values(), ({ done }) => done)])
    }
  }

  /** Whether `work` is done, once `before` is, and not left for the next start. */
  private async inTurn(before: Promise<boolean> | undefined, work: () => Promise<void>): Promise<boolean> {
    if (before && !(await before)) return false
    try {
      await work()
    } catch (err) {
      if (err instanceof LeftForNextStart) return false
      this.logError("Failed to deal with an event:", err)
    }
    return true
  }

  /** Handles an event. One that fails would fail again on every start, so it is passed over, and whoever wrote it is told. */
  private async attempt(roomId: string, event: any, handle: () => Promise<void>): Promise<void> {
    try {
      if (this.isTakenBack(event)) throw new TakenBack()
      await handle()
    } catch (err) {
      if (err instanceof LeftForNextStart) throw err
      if (err instanceof TakenBack) return this.log(`${event.event_id} was deleted before the relay had it`)
      if (err instanceof TooLate) this.log(`${event.event_id} got too old`)
      else this.logError(`Failed to handle ${event.event_id}:`, err)
      if (!this.relay || !this.isChannelAllowedQuietly(roomId) || !this.isHeardQuietly(roomId, event.sender)) return
      if (err instanceof TooLate && this.tooLate(roomId, event)) return
      await this.notDelivered(this.contextOf(roomId, event), event, failureKind(err) === "refused" ? refusedText(errorSummary(err)) : UNKNOWN)
    }
  }

  /**
   * Whether an event is too old to be passed on, as after the connector was off for days: what it asks for may be settled
   * long since. The room hears how much that was, in one line behind everything that came with it.
   */
  private tooLate(roomId: string, event: any): boolean {
    const [sentMs, oldestMs] = [sentAt(event), Date.now() - MESSAGE_LIFETIME_MS]
    if (sentMs >= Math.max(oldestMs, this.firstStartMs)) return false
    // A start without a place finds each room's last events, however old they are.
    if (sentMs < this.firstStartMs - MESSAGE_LIFETIME_MS) return true
    const events = this.leftOut.get(roomId)
    if (events) events.push(event)
    else {
      this.leftOut.set(roomId, [event])
      const line = this.tellLeftOut(roomId)
      this.leftOutLines.add(line)
      void line.then((told) => told && this.leftOutLines.delete(line))
    }
    return true
  }

  private async tellLeftOut(roomId: string): Promise<boolean> {
    await this.syncs?.handedOut
    if (!(await (this.lastInRoom.get(roomId) ?? true))) return false
    const events = this.leftOut.get(roomId)!
    this.leftOut.delete(roomId)
    return await this.inTurn(undefined, () => this.tell(roomId, `late-${events.at(-1).event_id}`, leftOutText(events), { few: true }))
  }

  /** Whether everything handed out so far is done, as soon as that is known. */
  private async handledSoFar(): Promise<boolean> {
    return await this.allSoFar && (await Promise.all(this.leftOutLines)).every(Boolean)
  }

  /** Everything written or typed before this is dealt with: the relay has it, or will not get it. Undefined until the first sync. */
  private syncedMs(): number | undefined {
    if (this.syncAskedMs === undefined) return undefined
    return Math.min(this.syncAskedMs, this.typingForwarder?.oldestMs() ?? Infinity, ...Array.from(this.underway.values(), ({ sentMs }) => sentMs))
  }

  private async logRelayHealth(): Promise<void> {
    try {
      const health = await this.relay!.health()
      const routes = (health.routes ?? {}) as Record<string, { enabled?: boolean; sessionID?: string }>
      const route = routes["matrix"]
      this.log(`[RELAY] reachable; matrix route ${route?.enabled ? `-> ${route.sessionID}` : "is not enabled there"}`)
    } catch (err) {
      this.logError(`[RELAY] not reachable yet: ${errorSummary(err)}`)
    }
  }

  /** A reaction on a relay post: forwarded as an answer to it; the relay ignores one on anything else. */
  private async handleReaction(roomId: string, event: any): Promise<void> {
    const reaction = extractReaction(event)
    if (!reaction) return
    await this.relayRoomsRead(roomId, sentAt(event))
    // Nobody asks anything in a shared room, so a reaction there answers nothing.
    if (!this.isChannelAllowed(roomId) || this.roomSync?.isShared(roomId)) return
    const myUserId = await this.matrix!.getUserId()
    if (event.sender === myUserId || !this.isUserAllowed(event.sender)) return
    if (typeof event.event_id !== "string" || this.isDuplicateEvent(event.event_id)) return
    const context = normalizeMatrixEventContext({ roomId, sender: event.sender, text: reaction.key, eventId: event.event_id }, this.threadIsolation)
    this.log(`[REACTION] ${event.sender} in ${roomId}: ${reaction.key.length} chars`)
    await this.forwardToRelay(context, event, reaction.key, true, { reaction: true, replyToEventId: reaction.targetEventId })
  }

  /** A voice note of the owner's, or a guest's in their room: downloaded, decrypted in an encrypted room, and handed to the relay to transcribe. */
  private async handleVoiceMessage(roomId: string, event: any, audio: MatrixAudio): Promise<void> {
    await this.relayRoomsRead(roomId, sentAt(event))
    if (!this.isChannelAllowed(roomId) || IGNORE_ROOMS.has(roomId)) return
    const myUserId = await this.matrix!.getUserId()
    if (event.sender === myUserId || !this.isHeard(roomId, event.sender)) return
    if (typeof event.event_id !== "string" || this.isDuplicateEvent(event.event_id)) return
    if (this.tooLate(roomId, event)) return
    const context = normalizeMatrixEventContext({
      roomId,
      sender: event.sender,
      eventId: event.event_id,
      threadRootEventId: extractThreadRootId(event),
    }, this.threadIsolation)
    this.log(`[VOICE] ${event.sender} in ${roomId}: ${audio.voice ? "voice message" : "audio"}, ${audio.mimeType}, ${audio.source.kind}`)
    const client = this.matrix!
    const media: MatrixMediaClient = {
      downloadContent: (mxc) => client.downloadContent(mxc),
      decryptMedia: (file) => {
        if (!client.crypto) throw new Error("this client has no E2EE device to decrypt with")
        return client.crypto.decryptMedia(file)
      },
    }
    const untilMs = sentAt(event) + MESSAGE_LIFETIME_MS
    const download = () => this.patiently(`Downloading ${event.event_id}`, untilMs, () => downloadMatrixAudio(media, audio.source))
    const warn = async (text: string) => {
      if (Date.now() > untilMs) throw new TooLate()
      await this.notDelivered(context, event, text)
    }
    const bytes = await fetchVoiceAudio({ log: (line) => this.log(line), warn }, audio.declaredBytes, download)
    if (bytes) await this.handOver(context, event, () => this.relay!.voice(matrixVoiceRequest(context, event, audio, sentAt(event)), bytes))
  }

  private async forwardToRelay(context: MatrixEventContext, event: any, query: string, implicit: boolean, extra: Partial<InboundRequest> = {}): Promise<void> {
    if (this.tooLate(context.roomId, event)) return
    const request = relayInboundRequest(context, event, query, implicit, sentAt(event))
    Object.assign(request, extra)
    const typing = this.underway.get(event)?.typing ?? this.typingForwarder?.fence(context.roomId, context.sender)
    if (typing?.watermark) request.typingWatermark = typing.watermark
    await this.handOver(context, event, () => this.relay!.inbound(request), typing)
  }

  /**
   * Gives something to the relay until it has it, or until it is too old. The relay takes a prompt only once, by its event
   * id, so another try after a lost answer is no second prompt.
   */
  private async handOver(context: MatrixEventContext, event: any, give: () => Promise<InboundResponse>, typing?: TypingFence): Promise<void> {
    let mayHaveArrived = false
    const attempt = () => give().catch((err) => {
      if (err instanceof RelayError && err.mayHaveArrived) mayHaveArrived = true
      throw err
    })
    const waiting = async () => {
      const text = "⏳ The relay can't be reached right now. This and whatever you write after it waits here and goes on by itself, so there is no need to write it again."
      await this.sendLine(context.roomId, `waiting-${context.eventId}`, "m.notice", text, this.relationTo(context, event))
        .catch((err) => this.logError(`Nobody in ${context.roomId} was told about the wait:`, err))
    }
    let result: InboundResponse
    try {
      result = await this.patiently(`[RELAY] handing over [${context.sessionId}]`, sentAt(event) + MESSAGE_LIFETIME_MS, attempt, {
        waiting,
        before: async () => {
          await typing?.passed(TYPING_FENCE_MS)
          if (this.isTakenBack(event)) throw new TakenBack()
        },
      })
    } catch (err) {
      if (err instanceof LeftForNextStart || !mayHaveArrived) throw err
      this.logError(`[RELAY] nobody knows whether ${context.eventId} was taken:`, err)
      return await this.notDelivered(context, event, err instanceof TakenBack ? "⚠ You deleted a message that may have been passed on just before." : UNKNOWN)
    }
    const detail = [result.relayId, result.reason].filter(Boolean).join(": ")
    this.log(`[RELAY] ${result.state}${detail ? ` ${detail}` : ""} [${context.sessionId}]`)
    if (result.state === "rejected") await this.notDelivered(context, event, mayHaveArrived ? UNKNOWN : refusedText(result.reason || "the relay gave no reason"))
  }

  private async runRelayOutbox(): Promise<void> {
    let lastError = ""
    while (!this.stopping) {
      try {
        await this.seals?.waitForReads()
        if (this.stopping) return
        const batch = await this.relay!.outbox("matrix", RELAY_OUTBOX_WAIT_MS, {
          reactions: true, redactions: true, edits: true, stream: this.runId, syncedMs: this.syncedMs(), sealed: this.seals?.advertised(),
        })
        if (lastError) {
          this.log("[RELAY] outbox reachable again")
          lastError = ""
        }
        await this.updateTyping(batch.typingRooms)
        const posting = this.deliverRelayItems(batch.items)
        this.posting = posting
        if (await posting) await this.waitForOutboxHomeserver()
      } catch (err) {
        const message = errorSummary(err)
        if (message !== lastError) this.logError(`[RELAY] outbox unavailable: ${message}`)
        lastError = message
        await Bun.sleep(5_000)
      }
    }
  }

  private async waitForOutboxHomeserver(): Promise<void> {
    const versionsUrl = `${this.homeserver.replace(/\/+$/, "")}/_matrix/client/versions`
    const waiting = AbortSignal.any([this.ending.signal, AbortSignal.timeout(this.outboxRecoveryMaxWaitMs)])
    let delayMs = Math.min(1_000, this.outboxProbeMaxPauseMs)
    while (!waiting.aborted) {
      const finished = new AbortController()
      const timeoutMs = this.outboxProbeTimeoutMs
      const signal = AbortSignal.any([waiting, finished.signal, AbortSignal.timeout(timeoutMs)])
      try {
        const answered = await Promise.race([
          fetch(versionsUrl, { credentials: "omit", redirect: "manual", signal })
            .then((response) => {
              void response.body?.cancel().catch(() => {})
              return response.status === 429 || failureKind({ statusCode: response.status }) !== "away"
            }).catch(() => false),
          pause(timeoutMs, signal),
        ])
        if (answered && !signal.aborted) return
      } finally {
        finished.abort()
      }
      await pause(delayMs, waiting)
      delayMs = Math.min(delayMs * 2, this.outboxProbeMaxPauseMs)
    }
  }

  /** Finish already-claimed work during shutdown unless Matrix is away. */
  private async deliverRelayItems(items: readonly OutboxItem[]): Promise<boolean> {
    for (const [index, item] of items.entries()) {
      if (!await this.deliverRelayItem(item)) continue
      for (const rest of items.slice(index + 1)) {
        await this.relay!.nack(rest.outboxId, "Matrix homeserver unavailable; not sent", false)
          .catch((err) => this.logError(`[RELAY] nack of ${rest.outboxId} failed:`, err))
      }
      return true
    }
    return false
  }

  private async deliverRelayItem(item: OutboxItem): Promise<boolean> {
    let chatEventId: string
    const deadline = item.kind === "edit" ? AbortSignal.timeout(10_000) : undefined
    const edit: EditSend | undefined = deadline ? { deadline, submitted: false } : undefined
    const timedOut = Promise.withResolvers<never>()
    const expire = () => timedOut.reject(item.titles === true && !edit?.submitted ? new TitleGuardRefused() : deadline?.reason)
    deadline?.addEventListener("abort", expire, { once: true })
    const send = this.sendRelayItem(item, edit)
    try {
      chatEventId = await (deadline ? Promise.race([send, timedOut.promise]) : send)
    } catch (err) {
      const status = statusOf(err)
      // A 4xx other than rate limiting is a refusal that a retry cannot fix.
      // Anything else may have landed; the relay offers it again under the
      // same transaction id, which the homeserver deduplicates.
      const definite = err instanceof NothingToSend || (status !== undefined && status >= 400 && status < 500 && status !== 429)
      const away = !(err instanceof RelayError) && status !== 429 && failureKind(err) === "away"
      const message = errorSummary(err)
      if (away) {
        if (!this.outboxHomeserverAway) this.logError(`[RELAY] Matrix homeserver unavailable; pausing outbox claims after ${item.outboxId}: ${message}`)
        this.outboxHomeserverAway = true
      } else {
        this.logError(`[RELAY] post ${item.outboxId} failed${definite ? " (refused)" : ""}: ${message}`)
      }
      const nack = (err instanceof TitleGuardRefused
        ? this.relay!.nack(item.outboxId, message, false, "title-guard")
        : this.relay!.nack(item.outboxId, message, definite))
        .catch((nackErr) => this.logError(`[RELAY] nack of ${item.outboxId} failed:`, nackErr))
      if (!deadline?.aborted) await nack
      // Giving up waiting doesn't call the request back, so the homeserver may still take it.
      else void send.then((late) => this.confirmRelayItem(item, late), () => {})
      return away
    } finally {
      deadline?.removeEventListener("abort", expire)
    }
    if (this.outboxHomeserverAway) {
      this.outboxHomeserverAway = false
      this.log("[RELAY] Matrix homeserver reachable again; outbox post succeeded")
    }
    await this.confirmRelayItem(item, chatEventId)
    if (item.kind === "reaction" && item.redacts) await this.redactRelayReaction(item, item.redacts)
    return false
  }

  private async confirmRelayItem(item: OutboxItem, chatEventId: string): Promise<void> {
    this.log(`[RELAY] posted ${item.outboxId} as ${chatEventId}`)
    await this.relay!.ack(item.outboxId, chatEventId)
      .catch((ackErr) => this.logError(`[RELAY] ack of ${item.outboxId} failed; it will be offered again under the same transaction id:`, ackErr))
  }

  /**
   * The status reaction this one replaces. Best effort: a failure leaves both
   * emoji on the message, which is cosmetic; the relay never offers it again.
   */
  private async redactRelayReaction(item: OutboxItem, eventId: string): Promise<void> {
    try {
      await this.redact(item.roomId, eventId, `${item.txnId}-redact`)
    } catch (err) {
      this.logError(`[RELAY] could not remove the earlier status reaction for ${item.outboxId}: ${errorSummary(err)}`)
    }
  }

  private async redact(roomId: string, eventId: string, txnId: string): Promise<string> {
    const path = `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/redact/${encodeURIComponent(eventId)}/${encodeURIComponent(txnId)}`
    return sentEventId(await this.matrix!.doRequest("PUT", path, null, {}))
  }

  /**
   * matrix-bot-sdk's `sendEvent`, but with the relay's transaction id. The
   * homeserver deduplicates a repeated id per access token, so posting an item
   * again after a lost acknowledgement returns the first event; the SDK mints a
   * fresh id on every call, which would make that retry a second message.
   */
  private async sendRelayItem(item: OutboxItem, edit?: EditSend): Promise<string> {
    if (item.titles === true && (item.kind === "reaction" || item.kind === "redaction")) throw new TitleGuardRefused()
    // In cleartext, as Element sends its own reactions: the emoji is a status, never chat content.
    if (item.kind === "reaction") return this.sendRelayEvent(item, "m.reaction", relayReactionContent(item), false)
    if (item.kind === "redaction") {
      if (!item.redacts) throw new NothingToSend("it names no reaction to take back")
      return this.redact(item.roomId, item.redacts, item.txnId)
    }
    const text = this.safeOutboundText(item.text)
    const content: Record<string, unknown> = { msgtype: item.kind === "notice" ? "m.notice" : "m.text", body: matrixPlain(text) }
    if (FORMAT_HTML) {
      content.format = "org.matrix.custom.html"
      // A relay post keeps its line breaks: a question's header, text and options are separate lines.
      content.formatted_body = matrixHtml(text, { breaks: true })
    }
    if (item.kind === "edit") {
      if (!item.replyToEventId) throw new NothingToSend("it names no post to change")
      return this.sendRelayEvent(item, "m.room.message", {
        // Shown only by a client that knows no edits. With the whole text here too, a long question would pass the 64 KB a homeserver takes for one event.
        msgtype: content.msgtype,
        body: "* (changed)",
        "m.new_content": content,
        "m.relates_to": { rel_type: "m.replace", event_id: item.replyToEventId },
      }, true, edit)
    }
    if (item.threadRootId) {
      content["m.relates_to"] = buildThreadRelation(item.threadRootId, item.replyToEventId || item.threadRootId)
    } else if (item.replyToEventId) {
      // Top-level, answering one message: a rich reply, where the owner replied.
      content["m.relates_to"] = { "m.in_reply_to": { event_id: item.replyToEventId } }
    }
    return this.sendRelayEvent(item, "m.room.message", content)
  }

  /** One event under the item's transaction id, encrypted in an encrypted room unless `encrypt` is false. */
  private async sendRelayEvent(item: Pick<OutboxItem, "roomId" | "txnId" | "titles">, type: string, content: Record<string, unknown>, encrypt = true, edit?: EditSend): Promise<string> {
    const matrix = this.matrix!
    const guard = item.titles === true ? this.seals?.beforeEncryption(item.roomId) : undefined
    let eventType = type
    let payload: unknown = content
    if (encrypt && await matrix.crypto?.isRoomEncrypted(item.roomId)) {
      payload = await matrix.crypto.encryptRoomEvent(item.roomId, eventType, content)
      eventType = "m.room.encrypted"
    }
    const path = `/_matrix/client/v3/rooms/${encodeURIComponent(item.roomId)}/send/` +
      `${encodeURIComponent(eventType)}/${encodeURIComponent(item.txnId)}`
    if (item.titles === true) {
      if (!guard || eventType !== "m.room.encrypted" || !record(payload) || payload.algorithm !== MEGOLM ||
          typeof payload.ciphertext !== "string" || !payload.ciphertext || !await guard.readCurrent(edit?.deadline) ||
          !guard.stillSealed() || edit?.deadline.aborted) throw new TitleGuardRefused()
    } else {
      edit?.deadline.throwIfAborted()
    }
    if (edit) edit.submitted = true
    return sentEventId(await matrix.doRequest("PUT", path, null, payload))
  }

  private async updateTyping(rooms: string[]): Promise<void> {
    if (!this.matrix) return
    const now = Date.now()
    const next = new Map<string, number>()
    for (const room of rooms.filter((r) => this.isChannelAllowedQuietly(r))) {
      const refreshedAt = this.typingRooms.get(room)
      if (refreshedAt !== undefined && now - refreshedAt < TYPING_REFRESH_MS) {
        next.set(room, refreshedAt)
        continue
      }
      await this.matrix.setTyping(room, true, TYPING_TIMEOUT_MS)
        .catch((err) => this.logError(`[RELAY] typing on in ${room} failed:`, err))
      next.set(room, now)
    }
    for (const room of this.typingRooms.keys()) {
      if (next.has(room)) continue
      await this.matrix.setTyping(room, false)
        .catch((err) => this.logError(`[RELAY] typing off in ${room} failed:`, err))
    }
    this.typingRooms = next
  }

  // ---------------------------------------------------------------------------
  // Query processing
  // ---------------------------------------------------------------------------

  private async processQuery(context: MatrixEventContext, query: string): Promise<void> {
    if (this.isQueryActive(context.sessionId)) {
      await this.sendReply(context, "A request is already running. Please wait for it to finish.")
      return
    }

    let activeClient: ACPClient | null = null
    const activeQuery = this.markQueryActive(context.sessionId, () => activeClient?.cancel())
    const startTime = Date.now()
    const initialSession = await this.getOrCreateSession(
      context.sessionId,
      (client) => this.createSession(client),
    )
    if (!initialSession) {
      try {
        await this.sendReply(context, "Sorry, I couldn't connect to the AI service.")
      } finally {
        this.markQueryDone(context.sessionId, activeQuery)
      }
      return
    }
    activeClient = initialSession.client

    const runAttempt = async (session: RoomSession) => {
      const client = session.client
      activeClient = client
      let responseBuffer = ""
      let chunkCount = 0
      let toolResultsBuffer = ""
      let toolCallCount = 0
      let hadToolActivity = false
      let imageCount = 0
      const sentToolOutputs = new Set<string>()
      const toolActivity = new ToolActivityController(config.toolMessages, {
        create: (text) => this.createToolActivityMessage(context, text),
        update: (eventId, text) => this.updateToolActivityMessage(context, eventId, text),
        onError: (error) => this.logError("Failed to update tool activity:", error),
      }, {
        sendEvent: (message) => this.sendNoticeReply(context, `> ${message}`),
        onToolStart: () => {
          hadToolActivity = true
          toolCallCount++
        },
      })

      const chunkHandler = (chunk: string) => {
        chunkCount++
        responseBuffer += chunk
      }
      client.on("chunk", chunkHandler)

      const updateHandler = async (update: any) => {
        if (update.type === "tool_result" && update.toolResult) {
          hadToolActivity = true
          toolResultsBuffer += update.toolResult

          const toolName = update.toolName || ""
          if (!shouldShowToolOutput(toolName, config.toolMessages)) {
            this.log(`[RESULT] Skipping ${toolName} result (not in toolMessages.showOutputFor)`)
            return
          }

          const maxLen = 2000
          const result = update.toolResult.length > maxLen
            ? update.toolResult.slice(0, maxLen) + "\n... (truncated)"
            : update.toolResult
          const trimmed = result.trim()
          if (!trimmed) return

          const contentHash = trimmed.slice(0, 100)
          if (sentToolOutputs.has(contentHash)) return
          sentToolOutputs.add(contentHash)
          try {
            await this.sendReply(context, trimmed)
          } catch (err) {
            this.log(`[RESULT] Error sending: ${err}`)
          }
        }

        if (update.type === "tool_output_delta" && update.partialOutput) {
          hadToolActivity = true
          const toolName = update.toolName || ""
          if (shouldShowToolOutput(toolName, config.toolMessages)) {
            const output = update.partialOutput.trim()
            if (output) {
              const contentHash = output.slice(0, 100)
              if (!sentToolOutputs.has(contentHash)) {
                sentToolOutputs.add(contentHash)
                await this.sendReply(context, output)
                this.log(`[STREAM] Sent ${toolName} output (${output.length} chars)`)
              }
            }
          }
        }
      }
      client.on("update", updateHandler)

      const imageHandler = async (image: ImageContent) => {
        imageCount++
        this.log(`Received image: ${image.mimeType}`)
        await this.sendImageFromBase64(context, image)
      }
      client.on("image", imageHandler)

      const permissionHandler = async (event: { permission: string; path: string | null; message: string }) => {
        hadToolActivity = true
        this.log(`[PERMISSION] Rejected: ${event.permission}${event.path ? ` (${event.path})` : ""}`)
        await this.sendNoticeReply(context, `> ${event.message}`)
      }
      client.on("permission_rejected", permissionHandler)

      // context.sessionId is this connector's session key -- room:threadRoot
      // under thread isolation, bare room without it. The reply interception in
      // handleRoomMessage resolves the same expression, so the broker's
      // wrong-thread check compares two ids from one namespace.
      const permissionRequestHandler = async (request: PermissionRequest) => {
        hadToolActivity = true
        await this.presentPermissionRequest(
          context.sessionId,
          request,
          client,
          async (text) => { await this.sendReply(context, text) },
        )
      }
      client.on("permission_requested", permissionRequestHandler)
      client.on("activity", toolActivity.handleActivity)
      client.on("tool_activity", toolActivity.handleRevision)

      try {
        const acpResponse = await client.prompt(query)
        return {
          acpResponse,
          responseBuffer,
          chunkCount,
          toolCallCount,
          hadToolActivity,
          imageCount,
          toolResultsBuffer,
        }
      } finally {
        await toolActivity.flush()
        client.off("activity", toolActivity.handleActivity)
        client.off("tool_activity", toolActivity.handleRevision)
        client.off("chunk", chunkHandler)
        client.off("update", updateHandler)
        client.off("image", imageHandler)
        client.off("permission_rejected", permissionHandler)
        client.off("permission_requested", permissionRequestHandler)
      }
    }

    try {
      let session = initialSession
      session.messageCount++
      session.inputChars += query.length
      session.lastEventIds.set(context.replyThreadRootId, context.eventId)

      let attempt = await runAttempt(session)
      let cleanResponse = cleanACPResponse(attempt.responseBuffer)
      let diagnostic = diagnoseEmptyResponse(attempt.acpResponse, attempt.responseBuffer, cleanResponse)

      if (diagnostic?.source === "bridge-capture-lost") {
        this.log(
          `[ACP] Captured response recovery source=${diagnostic.source} ` +
          `acpChars=${diagnostic.acpChars} bridgeChars=${diagnostic.bridgeChars} ` +
          `cleanChars=${diagnostic.cleanChars} chunks=${attempt.chunkCount} [${context.sessionId}]`,
        )
        attempt.responseBuffer = attempt.acpResponse
        cleanResponse = cleanACPResponse(attempt.responseBuffer)
        diagnostic = diagnoseEmptyResponse(attempt.acpResponse, attempt.responseBuffer, cleanResponse)
      }

      if (diagnostic) {
        this.log(
          `[ACP] Empty response attempt=1 source=${diagnostic.source} ` +
          `acpChars=${diagnostic.acpChars} bridgeChars=${diagnostic.bridgeChars} ` +
          `cleanChars=${diagnostic.cleanChars} chunks=${attempt.chunkCount} ` +
          `tools=${attempt.toolCallCount} toolActivity=${attempt.hadToolActivity} ` +
          `images=${attempt.imageCount} [${context.sessionId}]`,
        )

        if (!attempt.hadToolActivity && attempt.imageCount === 0) {
          this.log(`[ACP] Retrying once with a fresh client/session [${context.sessionId}]`)
          const retrySession = await this.recreateACPSession(
            context.sessionId,
            (client) => this.createSession(client),
          )
          if (!retrySession) throw new Error("Failed to create a fresh ACP session for retry")
          session = retrySession
          session.messageCount++
          session.inputChars += query.length
          session.lastEventIds.set(context.replyThreadRootId, context.eventId)
          attempt = await runAttempt(session)
          cleanResponse = cleanACPResponse(attempt.responseBuffer)
          diagnostic = diagnoseEmptyResponse(attempt.acpResponse, attempt.responseBuffer, cleanResponse)

          if (diagnostic?.source === "bridge-capture-lost") {
            this.log(
              `[ACP] Captured response recovery attempt=2 source=${diagnostic.source} ` +
              `acpChars=${diagnostic.acpChars} bridgeChars=${diagnostic.bridgeChars} ` +
              `cleanChars=${diagnostic.cleanChars} chunks=${attempt.chunkCount} [${context.sessionId}]`,
            )
            attempt.responseBuffer = attempt.acpResponse
            cleanResponse = cleanACPResponse(attempt.responseBuffer)
            diagnostic = diagnoseEmptyResponse(attempt.acpResponse, attempt.responseBuffer, cleanResponse)
          }

          if (diagnostic) {
            this.log(
              `[ACP] Empty response attempt=2 source=${diagnostic.source} ` +
              `acpChars=${diagnostic.acpChars} bridgeChars=${diagnostic.bridgeChars} ` +
              `cleanChars=${diagnostic.cleanChars} chunks=${attempt.chunkCount} ` +
              `tools=${attempt.toolCallCount} toolActivity=${attempt.hadToolActivity} ` +
              `images=${attempt.imageCount} [${context.sessionId}]`,
            )
          }
        }
      }

      if (diagnostic) {
        const elapsed = ((Date.now() - startTime) / 1000).toFixed(1)
        this.log(
          `[FAIL] ${elapsed}s empty ACP response source=${diagnostic.source} ` +
          `acpChars=${diagnostic.acpChars} bridgeChars=${diagnostic.bridgeChars} ` +
          `cleanChars=${diagnostic.cleanChars} [${context.sessionId}]`,
        )
        await this.sendReply(
          context,
          "Sorry, the ACP backend completed without returning a usable response. Please try again.",
        )
        return
      }

      await this.uploadDetectedFiles(context, attempt.toolResultsBuffer, attempt.responseBuffer)

      session.outputChars += cleanResponse.length
      await this.sendReply(context, presentACPResponse(cleanResponse, "fresh"))

      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1)
      const tools = attempt.toolCallCount > 0
        ? `, ${attempt.toolCallCount} tool${attempt.toolCallCount > 1 ? "s" : ""}`
        : ""
      this.log(`[DONE] ${elapsed}s (${cleanResponse.length} chars${tools}) [${context.sessionId}]`)
    } catch (err) {
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1)
      this.logError(`[FAIL] ${elapsed}s [${context.sessionId}]:`, err)
      await this.sendReply(context, "Sorry, something went wrong processing your request.")
    } finally {
      const session = this.sessionManager.get(context.sessionId)
      if (session) session.lastActivity = new Date()
      this.markQueryDone(context.sessionId, activeQuery)
    }
  }

  protected createManagedSession(client: ACPClient): RoomSession {
    return this.createSession(client)
  }

  private createSession(client: ACPClient): RoomSession {
    return {
      ...this.createBaseSession(client),
      lastEventIds: new Map(),
    }
  }

  // ---------------------------------------------------------------------------
  // Image sending (thread-aware)
  // ---------------------------------------------------------------------------

  /**
   * Upload files whose paths were named in tool results or in the model's own
   * text.
   *
   * The bridge itself opens these paths, so the agent's tool permissions never
   * see the read: naming a path that happens to exist is enough to move the
   * file. `toolMessages` does not constrain it either -- the buffers are
   * filled before the show/hide decision, which only suppresses printing.
   */
  private async uploadDetectedFiles(
    context: MatrixEventContext,
    toolResultsBuffer: string,
    responseBuffer: string,
  ): Promise<void> {
    if (!AUTO_UPLOAD_FILES) return

    const uploaded = new Set<string>()
    for (const imagePath of [...extractImagePaths(toolResultsBuffer), ...extractImagePaths(responseBuffer)]) {
      if (uploaded.has(imagePath)) continue
      if (!fs.existsSync(imagePath)) continue
      uploaded.add(imagePath)
      this.log(`Uploading image: ${imagePath}`)
      await this.sendImageFromFile(context, imagePath)
    }
  }

  private async sendImageFromBase64(context: MatrixEventContext, image: ImageContent): Promise<void> {
    if (!AUTO_UPLOAD_FILES) return

    try {
      const buffer = Buffer.from(image.data, "base64")
      const mxcUrl = await this.matrix!.uploadContent(buffer, image.mimeType, image.alt || "image.png")

      const content: any = {
        msgtype: "m.image",
        body: this.safeOutboundText(image.alt || "Image"),
        url: mxcUrl,
        info: { mimetype: image.mimeType, size: buffer.length },
      }

      if (this.threadIsolation) {
        const session = this.sessionManager.get(context.sessionId)
        const lastEventId = session?.lastEventIds.get(context.replyThreadRootId) || context.replyThreadRootId
        content["m.relates_to"] = buildThreadRelation(context.replyThreadRootId, lastEventId)
      }

      const eventId = await this.matrix!.sendMessage(context.roomId, content)
      if (this.threadIsolation) {
        const session = this.sessionManager.get(context.sessionId)
        if (session && eventId) {
          session.lastEventIds.set(context.replyThreadRootId, eventId)
        }
      }

      this.log(`Sent image to ${context.roomId}: ${mxcUrl}`)
    } catch (err) {
      this.logError(`Failed to send image to ${context.roomId}:`, err)
      await this.sendReply(context, `[Image: ${image.alt || "Unable to display"}]`)
    }
  }

  private async sendImageFromFile(context: MatrixEventContext, filePath: string): Promise<void> {
    // Both senders check the flag themselves, so every path to uploadContent
    // is covered no matter which call site reaches it.
    if (!AUTO_UPLOAD_FILES) return

    try {
      if (!fs.existsSync(filePath)) {
        this.logError(`Image file not found: ${filePath}`)
        return
      }

      const buffer = fs.readFileSync(filePath)
      const fileName = path.basename(filePath)
      const mxcUrl = await this.matrix!.uploadContent(buffer, "image/png", fileName)

      const content: any = {
        msgtype: "m.image",
        body: this.safeOutboundText(fileName),
        url: mxcUrl,
        info: { mimetype: "image/png", size: buffer.length },
      }

      if (this.threadIsolation) {
        const session = this.sessionManager.get(context.sessionId)
        const lastEventId = session?.lastEventIds.get(context.replyThreadRootId) || context.replyThreadRootId
        content["m.relates_to"] = buildThreadRelation(context.replyThreadRootId, lastEventId)
      }

      const eventId = await this.matrix!.sendMessage(context.roomId, content)
      if (this.threadIsolation) {
        const session = this.sessionManager.get(context.sessionId)
        if (session && eventId) {
          session.lastEventIds.set(context.replyThreadRootId, eventId)
        }
      }

      this.log(`Sent image from file to ${context.roomId}: ${mxcUrl}`)
    } catch (err) {
      this.logError(`Failed to send image from file to ${context.roomId}:`, err)
    }
  }
}

// =============================================================================
// Main
// =============================================================================

async function main() {
  const connector = new MatrixConnector()
  process.on("SIGINT", async () => { await connector.stop(); process.exit(0) })
  process.on("SIGTERM", async () => { await connector.stop(); process.exit(0) })
  await connector.start()
}

if (import.meta.main) {
  // Bun would print the whole reason, and a raw HTTP answer holds its request with the bot's login.
  const fatal = (err: unknown) => {
    console.error("Fatal error:", forLog(err))
    process.exit(1)
  }
  process.on("unhandledRejection", fatal)
  main().catch(fatal)
}
