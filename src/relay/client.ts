/**
 * The connector's side of the relay socket.
 */

import type {
  InboundRequest,
  InboundResponse,
  InboundState,
  NackRequest,
  OutboxResponse,
  RelayRoute,
  RoomClaimRequest,
  RoomClaimResponse,
  RoomCreatedRequest,
  RoomGoneRequest,
  RoomMemberRequest,
  RoomsResponse,
  TypingRequest,
  UncertainRequest,
  VoiceRequest,
} from "./types"

/** What the relay answers, with HTTP 200, to anything it is given while it ends. It took nothing; the one that starts next will. */
const STOPPING = "relay is stopping"

/** What Bun says when nobody listens on the socket. */
const NOBODY_THERE = new Set<unknown>(["ECONNREFUSED", "ENOENT"])

/**
 * `status` is absent when the relay gave no answer, or was about to end. `mayHaveArrived`: whether it may have taken what
 * it was given all the same.
 */
export class RelayError extends Error {
  constructor(message: string, readonly status?: number, readonly mayHaveArrived = status !== undefined && status >= 500 && status !== 503) {
    super(message)
    this.name = "RelayError"
  }

  /** A 4xx will be refused again; anything else may succeed on a retry. */
  get retryable(): boolean {
    return this.status === undefined || this.status < 400 || this.status >= 500
  }
}

const INBOUND_STATES = new Set<unknown>(["accepted", "duplicate", "ignored", "rejected"] satisfies InboundState[])

/** What the relay says became of a message, unless its answer says nothing of the kind. */
function readable(path: string, answer: InboundResponse | null): InboundResponse {
  if (!INBOUND_STATES.has(answer?.state) || answer === null) throw new RelayError(`relay ${path}: an answer that cannot be read`, 200, true)
  return answer
}

export class RelayClient {
  constructor(private readonly socketPath: string, private readonly fetchImpl: typeof fetch = fetch) {}

  private call<T>(method: "GET" | "POST", path: string, body: unknown, timeoutMs: number): Promise<T> {
    return this.send(method, path, body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, timeoutMs)
  }

  private async send<T>(method: "GET" | "POST", path: string, init: { headers?: Record<string, string>; body?: string | FormData }, timeoutMs: number): Promise<T> {
    let response: Response
    try {
      response = await this.fetchImpl(`http://relay${path}`, {
        method,
        unix: this.socketPath,
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      } as RequestInit)
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined
      throw new RelayError(`relay ${path}: ${error instanceof Error ? error.message : String(error)}`, undefined, !NOBODY_THERE.has(code))
    }
    const payload = (await response.json().catch(() => null)) as T & { error?: string; state?: string; reason?: string }
    if (!response.ok) {
      throw new RelayError(`relay ${path}: HTTP ${response.status}${payload?.error ? ` ${payload.error}` : ""}`, response.status)
    }
    if (payload?.state === "rejected" && payload.reason === STOPPING) throw new RelayError(`relay ${path}: ${STOPPING}`)
    return payload
  }

  async inbound(request: InboundRequest): Promise<InboundResponse> {
    return readable("/v1/inbound", await this.call<InboundResponse | null>("POST", "/v1/inbound", request, 15_000))
  }

  /** A voice note: the relay answers once it has the audio, and transcribes it afterwards. */
  async voice(request: VoiceRequest, audio: Uint8Array<ArrayBuffer>): Promise<InboundResponse> {
    const form = new FormData()
    form.set("meta", JSON.stringify(request))
    form.set("audio", new Blob([audio], { type: request.mimeType }), "voice")
    return readable("/v1/voice", await this.send<InboundResponse | null>("POST", "/v1/voice", { body: form }, 60_000))
  }

  /**
   * `reactions`, `redactions`, `edits`: this connector handles `reaction`, `redaction` or `edit` items; without it the relay never offers them.
   * `stream`: this run of the connector, as in its typing reports.
   * `syncedMs`: the relay has everything that was sent or typed before it; left out until the connector has synced.
   * `maxPresentationChars`: maximum presented text length, excluding any prefix the connector adds.
   */
  outbox(
    route: RelayRoute, waitMs: number, options: { reactions?: boolean; redactions?: boolean; edits?: boolean; stream?: string; syncedMs?: number; sealed?: readonly string[]; maxPresentationChars?: number } = {},
  ): Promise<OutboxResponse> {
    const query = new URLSearchParams({ route, waitMs: String(waitMs) })
    if (options.reactions) query.set("reactions", "1")
    if (options.redactions) query.set("redactions", "1")
    if (options.edits) query.set("edits", "1")
    if (options.stream !== undefined) query.set("stream", options.stream)
    if (options.syncedMs !== undefined) query.set("syncedMs", String(options.syncedMs))
    if (options.maxPresentationChars !== undefined) query.set("maxPresentationChars", String(options.maxPresentationChars))
    for (const roomId of options.sealed ?? []) query.append("sealed", roomId)
    return this.call("GET", `/v1/outbox?${query}`, undefined, waitMs + 15_000)
  }

  async ack(outboxId: string, chatEventId: string): Promise<void> {
    await this.call("POST", "/v1/outbox/ack", { outboxId, chatEventId }, 15_000)
  }

  async nack(outboxId: string, error: string, definite: boolean, beforeSend?: NackRequest["beforeSend"], refusal: Pick<NackRequest, "refusalReason" | "retryAt"> = {}): Promise<void> {
    await this.call("POST", "/v1/outbox/nack", { outboxId, error, definite, beforeSend, ...refusal } satisfies NackRequest, 15_000)
  }

  async markUncertain(outboxId: string, chatEventId: string): Promise<void> {
    await this.call("POST", "/v1/outbox/uncertain", { outboxId, reason: "provider submission unconfirmed", chatEventId } satisfies UncertainRequest, 15_000)
  }

  async typing(request: TypingRequest): Promise<void> {
    await this.call("POST", "/v1/typing", request, 5_000)
  }

  /** `bot`: this connector can serve shared rooms, and that is the bot no guest list may name. An older relay ignores it. */
  rooms(route: RelayRoute, bot?: string): Promise<RoomsResponse> {
    const shared = bot === undefined ? "" : `&shared=1&bot=${encodeURIComponent(bot)}`
    return this.call("GET", `/v1/rooms?route=${route}${shared}`, undefined, 10_000)
  }

  async roomCreated(request: RoomCreatedRequest): Promise<void> {
    await this.call("POST", "/v1/rooms/created", request, 10_000)
  }

  async roomMember(request: RoomMemberRequest): Promise<void> {
    await this.call("POST", "/v1/rooms/member", request, 10_000)
  }

  roomClaim(request: RoomClaimRequest): Promise<RoomClaimResponse> {
    return this.call("POST", "/v1/rooms/claim", request, 15_000)
  }

  async roomGone(request: RoomGoneRequest): Promise<void> {
    await this.call("POST", "/v1/rooms/gone", request, 10_000)
  }

  health(): Promise<Record<string, unknown>> {
    return this.call("GET", "/v1/health", undefined, 10_000)
  }
}
