/**
 * What the log, and the relay, may hear of a failed request: its status, a code we know and our own words, in one line.
 *
 * Never what the server wrote. A proxy that answers instead of the homeserver may repeat the whole request, and every
 * request holds the bot's login.
 */
import { RichConsoleLogger, type ILogger } from "matrix-bot-sdk"
import { RelayError } from "../src/relay/client"

const MATRIX_CODES = new Set([
  "M_BAD_JSON", "M_BAD_STATE", "M_DUPLICATE_ANNOTATION", "M_EXCLUSIVE", "M_FORBIDDEN", "M_GUEST_ACCESS_FORBIDDEN", "M_INCOMPATIBLE_ROOM_VERSION",
  "M_INVALID_PARAM", "M_INVALID_ROOM_STATE", "M_LIMIT_EXCEEDED", "M_MISSING_PARAM", "M_MISSING_TOKEN", "M_NOT_FOUND", "M_NOT_JSON", "M_NOT_YET_UPLOADED",
  "M_RESOURCE_LIMIT_EXCEEDED", "M_ROOM_IN_USE", "M_TOO_LARGE", "M_UNABLE_TO_AUTHORISE_JOIN", "M_UNABLE_TO_GRANT_JOIN", "M_UNAUTHORIZED", "M_UNKNOWN",
  "M_UNKNOWN_TOKEN", "M_UNRECOGNIZED", "M_UNSUPPORTED_ROOM_VERSION", "M_USER_DEACTIVATED", "M_USER_LOCKED", "M_USER_SUSPENDED",
])
/** Node's names for a connection that did not come about or broke. */
const NETWORK_CODES = new Set(["EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EPIPE", "ESOCKETTIMEDOUT", "ETIMEDOUT"])

function field(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null && name in value ? Reflect.get(value, name) : undefined
}

/** The HTTP status of a failed request, when there was an answer. */
export function statusOf(error: unknown): number | undefined {
  const status = error instanceof RelayError ? error.status : field(error, "statusCode")
  return typeof status === "number" ? status : undefined
}

function codeOf(error: unknown): string | undefined {
  const [errcode, code] = [field(error, "errcode"), field(error, "code")]
  if (typeof errcode === "string" && MATRIX_CODES.has(errcode)) return errcode
  return typeof code === "string" && NETWORK_CODES.has(code) ? code : undefined
}

export function matrixRequestSummary(error: unknown): string | undefined {
  const status = statusOf(error)
  return [status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599 ? `HTTP ${status}` : undefined, codeOf(error)].filter(Boolean).join(" ") || undefined
}

/**
 * What a failure says about making the same request again.
 *
 * - `away`: whoever was asked is not there right now, or wants to be asked later
 * - `refused`: the answer would be the same again
 * - `failed`: anything else, such as a server error that this very request may cause
 */
export type FailureKind = "away" | "refused" | "failed"

export function failureKind(error: unknown): FailureKind {
  const status = statusOf(error)
  if (status === 429 || (status !== undefined && status > 501 && status < 505)) return "away"
  if (status !== undefined) return status >= 400 && status < 500 ? "refused" : "failed"
  return error instanceof RelayError || codeOf(error) !== undefined ? "away" : "failed"
}

const oneLine = (text: string): string => text.replace(/\s*[\r\n]+\s*/g, " ")

/** What may be said of a failed request, in one line; undefined for any other error, and for what is none. */
function requestSummary(error: unknown): string | undefined {
  // The relay is ours, and is never given the login.
  if (error instanceof RelayError) return oneLine(error.message)
  // The encryption library reads answers itself, and quotes what it could not read behind its own words.
  if (error instanceof Error && field(error, "code") === "GenericFailure") return `encryption: ${error.message.split(/[:"`\n]/, 1)[0]}`
  return matrixRequestSummary(error)
}

/** An error in one line. */
export function errorSummary(error: unknown): string {
  return requestSummary(error) ?? (error instanceof Error ? oneLine(error.message || error.name) : "(answer left out)")
}

/** What the connector's log prints of an argument: a failed request in one line, any other error with its stack, and our own words. */
export function forLog(value: unknown): string {
  if (typeof value === "string") return value
  return requestSummary(value) ?? (value instanceof Error && value.stack ? value.stack : errorSummary(value))
}

/** The one line of matrix-bot-sdk's that has the answer in its own text. */
const SYNC_FAILED = "Error handling sync"

/** matrix-bot-sdk's own log: its words, and what we may say of the rest. */
export function sdkLogger(): ILogger {
  const logger = new RichConsoleLogger()
  const channel = (print: (module: string, ...parts: unknown[]) => void) => (module: string, words: unknown, ...rest: unknown[]) => {
    const said = typeof words !== "string" ? errorSummary(words) : words.startsWith(SYNC_FAILED) ? SYNC_FAILED : oneLine(words)
    print(module, said, ...rest.map(errorSummary))
  }
  return {
    info: channel((...parts) => logger.info(...parts)),
    warn: channel((...parts) => logger.warn(...parts)),
    error: channel((...parts) => logger.error(...parts)),
    debug: channel((...parts) => logger.debug(...parts)),
    trace: channel((...parts) => logger.trace(...parts)),
  }
}
