import { lstatSync, readdirSync, rmSync, utimesSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { downloadContentFromMessage } from "baileys"
import { ensurePrivateDir, writePrivateText } from "../otp/private-files"
import type { InboundRequest } from "../relay/types"
import { closeCode } from "./dedicated-provider"
import { MAX_PICTURE_BYTES, PICTURE_ENDINGS } from "./dedicated-scope"
import type { PictureSource } from "./dedicated-scope"

const KEEP_MS = 7 * 24 * 60 * 60_000
/** The notes written after it wait meanwhile, because they may be about it. */
const FETCH_MS = 30_000

export type Picture = NonNullable<InboundRequest["picture"]>
type Download = (source: PictureSource, signal: AbortSignal) => Promise<AsyncIterable<Uint8Array>>

/** Baileys takes it from WhatsApp's own servers only, whatever the message says, and checks that it is whole. */
const fromWhatsApp: Download = ({ mediaKey, url, directPath }, signal) =>
  downloadContentFromMessage({ mediaKey: Buffer.from(mediaKey, "base64"), url, directPath }, "image", { options: { signal } })

/** The pictures of the notes group, as files for the session that gets the note. */
export class Pictures {
  private readonly directory: string

  constructor(stateDir: string, private readonly download: Download = fromWhatsApp, private readonly pauseMs = 3_000) {
    this.directory = join(stateDir, "pictures")
  }

  /** Saves the picture of this message. "failed" too when `signal` ends it. */
  async fetch(eventId: string, source: PictureSource, now: number, signal: AbortSignal): Promise<Picture | "too-big" | "failed"> {
    const limit = AbortSignal.any([signal, AbortSignal.timeout(FETCH_MS)])
    while (!limit.aborted) {
      try {
        const content = await this.read(source, limit)
        return content === "too-big" ? content : this.save(`${eventId}.${PICTURE_ENDINGS[source.mimeType]}`, content, source.mimeType, now)
      } catch (error) {
        const code = closeCode(error)
        // WhatsApp no longer has it, or it isn't what was sent. Anything else can be the line.
        if (code !== undefined && code >= 400 && code < 500) return "failed"
        await sleep(this.pauseMs, undefined, { signal: limit }).catch(() => {})
      }
    }
    return "failed"
  }

  private async read(source: PictureSource, signal: AbortSignal): Promise<Buffer | "too-big"> {
    const chunks: Uint8Array[] = []
    let bytes = 0
    for await (const chunk of await this.download(source, signal)) {
      bytes += chunk.length
      if (bytes > MAX_PICTURE_BYTES) return "too-big"
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  }

  private save(name: string, content: Buffer, mimeType: string, now: number): Picture {
    ensurePrivateDir(this.directory)
    const path = join(this.directory, name)
    writePrivateText(path, content)
    utimesSync(path, now / 1_000, now / 1_000)
    return { path, mimeType, bytes: content.length, keptUntil: now + KEEP_MS }
  }

  /** Deletes what was saved a week ago, also by an earlier run. */
  forget(now: number): void {
    if (!lstatSync(this.directory, { throwIfNoEntry: false })?.isDirectory()) return
    for (const name of readdirSync(this.directory)) {
      const path = join(this.directory, name)
      const stat = lstatSync(path)
      if (stat.isFile() && stat.mtimeMs <= now - KEEP_MS) rmSync(path)
    }
  }
}
