import { DisconnectReason } from "baileys"
import type { AuthenticationState, ConnectionState, SignalKeyStore, WAVersion } from "baileys"
import { isRecord } from "../src/otp/guards"
import { closeCode } from "../src/whatsapp/dedicated-provider"
import { linkedOwner, PairingError } from "./pair-whatsapp-store"

type PairingMethod = { readonly kind: "phone"; readonly number: string } | { readonly kind: "qr" }
export type PairingDisplay =
  | { readonly kind: "waiting" | "reconnecting" | "verifying" }
  | { readonly kind: "code" | "qr"; readonly value: string }

export interface PairingSocket {
  readonly ev: {
    on(event: "connection.update", listener: (update: Partial<ConnectionState>) => void): void
    off(event: "connection.update", listener: (update: Partial<ConnectionState>) => void): void
  }
  requestPairingCode(number: string): Promise<string>
  end(error: undefined): Promise<void>
}

type Attempt = {
  readonly socket: PairingSocket
  readonly method: PairingMethod | undefined
  readonly authenticated: () => boolean
  readonly show: (display: PairingDisplay) => void
  readonly signal: AbortSignal
}

/** How an attempt ends that did not fail. "outdated": WhatsApp no longer takes the version it announced. */
type Outcome = "open" | "restart" | "outdated"

function runAttempt({ socket, method, authenticated, show, signal }: Attempt): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    let active = true
    let requested = false
    let newLogin = false
    function finish(result: Outcome | PairingError): void {
      if (!active) return
      active = false
      socket.ev.off("connection.update", update)
      signal.removeEventListener("abort", abort)
      if (result instanceof PairingError) reject(result)
      else resolve(result)
    }
    function abort(): void {
      finish(signal.reason instanceof PairingError ? signal.reason : new PairingError(124, "Pairing timed out."))
    }
    function update(event: Partial<ConnectionState>): void {
      try {
        if (event.connection === "close") {
          const status = closeCode(event.lastDisconnect?.error)
          if (status === DisconnectReason.restartRequired && authenticated()) finish("restart")
          else if (status === 405) finish("outdated")
          else if (status === DisconnectReason.loggedOut) finish(new PairingError(4, "WhatsApp rejected or logged out the socket."))
          else finish(new PairingError(4, `WhatsApp disconnected before enrollment could be verified${status === undefined ? "" : ` (code ${status})`}.`))
        } else if (event.connection === "open") {
          if (authenticated()) finish("open")
          else finish(new PairingError(4, "Socket opened without a verified linked-device identity."))
        } else if (event.isNewLogin) {
          newLogin = true
          show({ kind: "verifying" })
        } else if (event.qr && !newLogin && method) {
          if (method.kind === "qr") show({ kind: "qr", value: event.qr })
          else if (!requested) {
            // The first upstream QR means the registration handshake is ready. Do not show it in phone mode.
            requested = true
            void socket.requestPairingCode(method.number).then((value) => {
              if (!active || newLogin) return
              if (!/^[A-Z0-9]{8}$/.test(value)) throw new PairingError(4, "WhatsApp returned no usable pairing code.")
              show({ kind: "code", value })
            }).catch((error: unknown) => {
              const code = isRecord(error) && typeof error.data === "number" ? ` (code ${error.data})` : ""
              finish(new PairingError(4, `Phone-code request failed${code}. The --qr option uses a separate attempt.`))
            })
          }
        } else if (event.qr && !method) {
          finish(new PairingError(4, "WhatsApp requested new enrollment after the linked device restarted."))
        }
      } catch { // no-excuse-ok: catch - never expose a provider error or challenge value
        finish(new PairingError(4, "Pairing update could not be processed."))
      }
    }
    socket.ev.on("connection.update", update)
    signal.addEventListener("abort", abort, { once: true })
    if (signal.aborted) abort()
  })
}

export function trackKeyWrites(keys: SignalKeyStore, controller: AbortController) {
  const pending = new Set<Promise<void>>()
  let sealed = false
  const tracked: SignalKeyStore = {
    get: keys.get,
    async set(data) {
      if (sealed) throw new PairingError(5, "Auth writes were closed before a late key update.")
      const write = Promise.resolve().then(() => keys.set(data))
      pending.add(write)
      try {
        await write
      } catch { // no-excuse-ok: catch - storage failures abort even if Baileys handles the rejection
        const failure = new PairingError(5, "Baileys could not save authentication keys.")
        controller.abort(failure)
        throw failure
      } finally {
        pending.delete(write)
      }
    },
  }
  return {
    keys: tracked,
    async seal() {
      sealed = true
      await Promise.allSettled(pending)
    },
  }
}

export async function enroll(options: {
  readonly auth: AuthenticationState
  readonly method: PairingMethod
  readonly connect: (auth: AuthenticationState, version?: WAVersion) => PairingSocket
  readonly newestVersion: () => Promise<WAVersion | undefined>
  readonly show: (display: PairingDisplay) => void
  readonly signal: AbortSignal
}): Promise<void> {
  const { auth, method, connect, newestVersion, show, signal } = options
  let version: WAVersion | undefined
  const authenticated = () => {
    const owner = linkedOwner(auth.creds)
    return owner !== undefined && (method.kind === "qr" || owner === `${method.number}@s.whatsapp.net`)
  }
  const attempt = async (selected?: PairingMethod) => {
    signal.throwIfAborted()
    const socket = connect(auth, version)
    try {
      return await runAttempt({ socket, method: selected, authenticated, show, signal })
    } finally {
      try { show({ kind: "verifying" }) }
      finally { await socket.end(undefined) }
    }
  }
  let outcome = await attempt(method)
  if (outcome === "outdated") {
    version = await newestVersion()
    if (version) outcome = await attempt(method)
  }
  if (outcome === "outdated") throw new PairingError(4, "WhatsApp refused this client as too old (code 405). Baileys needs an update.")
  if (outcome === "restart") {
    show({ kind: "reconnecting" })
    if (await attempt() !== "open") throw new PairingError(4, "WhatsApp did not accept the new linked device after its restart.")
  }
  signal.throwIfAborted()
}
