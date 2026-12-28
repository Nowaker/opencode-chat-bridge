/**
 * The phone's signed delivery and optional switch routes on a loopback port, reached from the
 * tailnet only through Caddy (contract section 1). Verification runs in the
 * contract's order, and no response or log line carries the source, body,
 * label or a code.
 */

import type { Broker } from "./broker"
import { parseEvent, UUID } from "./event"
import { isRecord, isSafeInt } from "./guards"
import { MAX_SIGNATURE_SKEW_MS, parseSignatureHeader, SIGNATURE_HEADER, signatureMatches } from "./signature"

export const MAX_EVENT_BYTES = 16 * 1024

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

export function webhookHandler(broker: Broker, key: string, now: () => number = Date.now, log: (line: string) => void = console.log) {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    const control = broker.codesSwitch && (url.pathname === "/v1/login-codes/state" || url.pathname === "/v1/login-codes/stop")
    const kind = control ? "login codes command" : "event"
    const invalid = (field: string, status = 400) => {
      log(`[OTP] ${kind} refused: invalid ${field}`)
      return json(control ? { error: `invalid ${field}` } : { status: "invalid", error: field }, status)
    }
    const refused = (status: "bad_signature" | "stale_signature") => {
      log(`[OTP] ${kind} refused: ${status}`)
      return json(control ? { error: status } : { status }, 401)
    }

    if (request.method !== "POST" || (!control && url.pathname !== "/v1/events")) return json(control ? { error: "not found" } : { status: "not_found" }, 404)

    // 1. The raw body, at most 16 KiB.
    if (Number(request.headers.get("content-length") ?? "0") > MAX_EVENT_BYTES) return invalid("body", 413)
    let raw: Uint8Array
    try {
      raw = new Uint8Array(await request.arrayBuffer())
    } catch {
      return invalid("body", 413)
    }
    if (raw.byteLength > MAX_EVENT_BYTES) return invalid("body", 413)

    // 2. The HMAC over exactly those bytes, before any parsing.
    const signature = parseSignatureHeader(request.headers.get(SIGNATURE_HEADER))
    if (!signature || !signatureMatches(key, raw, signature)) return refused("bad_signature")

    // 3. The signed `ts_ms` is the header's `t`, and fresh.
    let body: unknown
    try {
      body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw))
    } catch {
      return invalid("json")
    }
    const ts = isRecord(body) ? body.ts_ms : undefined
    if (!isSafeInt(ts)) return invalid("ts_ms")
    if (ts !== signature.t) return refused("bad_signature")
    const arrivalMs = now()
    if (Math.abs(arrivalMs - ts) > MAX_SIGNATURE_SKEW_MS) return refused("stale_signature")

    if (control) {
      if (!isRecord(body) || body.version !== 1) return invalid("version")
      if (ts <= 0) return invalid("ts_ms")
      let stopId: string | undefined
      if (url.pathname === "/v1/login-codes/stop") {
        if (typeof body.stop_id !== "string" || !UUID.test(body.stop_id)) return invalid("stop_id")
        stopId = body.stop_id
      }
      try {
        const result = await broker.refreshCodes(stopId)
        if (!result) return json({ error: "not found" }, 404)
        if (stopId && result.status.state === "unknown") {
          const reason = (result.detail ?? result.reason ?? "unknown failure").replace(/[.!?]+$/, "")
          const codes = broker.codesStopped() ? "Texted codes are stopped, but other login codes" : "Login codes"
          return json({ error: `${codes} may still be on: ${reason}.` }, 503)
        }
        return json(result.status, 200)
      } catch {
        log("[OTP] login codes command could not apply state")
        return json({ error: "Could not apply login codes state" }, 500)
      }
    }

    // 4. The fields, and `Idempotency-Key == delivery_id`.
    const parsed = parseEvent(body)
    if (!parsed.ok) return invalid(parsed.field)
    if (request.headers.get("idempotency-key") !== parsed.event.deliveryId) return invalid("idempotency_key")

    // 5-6. Deduplicate, decide and commit, then answer.
    try {
      if (broker.codesSwitch && broker.hasOpenRequests()) await broker.refreshCodes()
      const outcome = broker.ingest(parsed.event, arrivalMs)
      const event = `delivery=${parsed.event.deliveryId} kind=${parsed.event.kind} test=${parsed.event.test}`
      switch (outcome.status) {
        case "stored":
          log(`[OTP] stored ${outcome.receiptId} ${event} state=${outcome.state}`)
          return json({ status: "stored", receipt_id: outcome.receiptId }, 200)
        case "duplicate":
          log(`[OTP] duplicate ${outcome.receiptId} ${event}`)
          return json({ status: "duplicate", receipt_id: outcome.receiptId }, 200)
        case "conflict":
          log(`[OTP] conflict ${event}`)
          return json({ status: "conflict" }, 409)
      }
    } catch (error) {
      log(`[OTP] event not stored: ${error instanceof Error ? error.message : String(error)}`)
      return json({ status: "error" }, 500)
    }
  }
}

export function startWebhookServer(handler: (request: Request) => Promise<Response>, host: string, port: number) {
  if (host !== "127.0.0.1" && host !== "::1") throw new Error(`the webhook listens on loopback only, not ${host}`)
  return Bun.serve({ hostname: host, port, maxRequestBodySize: 4 * MAX_EVENT_BYTES, fetch: handler })
}
