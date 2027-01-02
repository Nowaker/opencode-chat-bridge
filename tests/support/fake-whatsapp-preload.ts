/** Point a script under test at the stand-in started by fake-whatsapp.ts: `bun --preload`. */
import { DEFAULT_CONNECTION_CONFIG } from "baileys"

const { FAKE_WHATSAPP_URL: url, FAKE_WHATSAPP_ROOT_KEY: rootKey, FAKE_WHATSAPP_REVISION: revision, FAKE_WHATSAPP_MEDIA: media } = process.env
if (!url || !rootKey || !revision || !media) throw new Error("fake WhatsApp is not running")
Object.assign(DEFAULT_CONNECTION_CONFIG, { waWebSocketUrl: url, noiseCertificateRoot: { publicKey: Buffer.from(rootKey, "hex") } })

const realFetch = globalThis.fetch
globalThis.fetch = Object.assign(
  async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    const target = input instanceof Request ? input.url : String(input)
    if (target === "https://web.whatsapp.com/sw.js") return new Response(`{"client_revision":${revision}}`)
    // The servers that keep the pictures.
    if (target.startsWith("https://mmg.whatsapp.net/")) return realFetch(new URL(new URL(target).pathname, media), init)
    if (!init || !("unix" in init)) throw new Error(`unexpected request to ${target}`)
    return realFetch(input, init)
  },
  { preconnect: realFetch.preconnect },
)
