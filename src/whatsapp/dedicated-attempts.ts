import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { closeSync, constants } from "node:fs"
import { join } from "node:path"
import { openPrivateFile } from "./dedicated-config"

export type ReplyDisposition = { readonly kind: "confirmed"; readonly providerId: string } | { readonly kind: "refused" } | { readonly kind: "uncertain" }
type PriorAttempt = { readonly outbox: string; readonly disposition: ReplyDisposition }
type AttemptRow = { readonly outbox: string; readonly providerId: string | null }

function hash(...fields: string[]): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex")
}

/** A committed reservation is permanent: a crash can occur after WhatsApp accepts but before it returns an ID. */
export class ReplyAttempts {
  private readonly database: Database

  constructor(directory: string) {
    const path = join(directory, "dedicated-replies.sqlite")
    closeSync(openPrivateFile(path, constants.O_CREAT | constants.O_RDWR))
    this.database = new Database(path, { strict: true })
    try {
      this.database.run("PRAGMA journal_mode = DELETE")
      this.database.run("PRAGMA synchronous = EXTRA")
      this.database.run(`CREATE TABLE IF NOT EXISTS attempts (
        parent TEXT PRIMARY KEY NOT NULL,
        outbox TEXT NOT NULL,
        provider_id TEXT
      )`)
    } catch (error) {
      this.database.close()
      throw error
    }
  }

  prior(group: string, eventId: string): PriorAttempt | null {
    const row = this.database.query<AttemptRow, [string]>(
      "SELECT outbox, provider_id AS providerId FROM attempts WHERE parent = ?",
    ).get(hash(group, eventId))
    if (!row) return null
    // NULL reserves an unknown outcome even across a crash; an empty ID records proven non-submission.
    const disposition: ReplyDisposition = row.providerId === null ? { kind: "uncertain" }
      : row.providerId === "" ? { kind: "refused" } : { kind: "confirmed", providerId: row.providerId }
    return { outbox: row.outbox, disposition }
  }

  reserve(group: string, eventId: string, outboxFingerprint: string): boolean {
    return this.database.run("INSERT OR IGNORE INTO attempts (parent, outbox) VALUES (?, ?)", [hash(group, eventId), outboxFingerprint]).changes === 1
  }

  settle(group: string, eventId: string, disposition: Exclude<ReplyDisposition, { kind: "uncertain" }>): void {
    this.database.run("UPDATE attempts SET provider_id = ? WHERE parent = ?", [
      disposition.kind === "confirmed" ? disposition.providerId : "", hash(group, eventId),
    ])
  }

  [Symbol.dispose](): void {
    this.database.close()
  }
}
