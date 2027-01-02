import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { closeSync, constants } from "node:fs"
import { join } from "node:path"
import { openPrivateFile } from "./dedicated-config"

export type ReplyDisposition = { readonly kind: "confirmed"; readonly providerId: string } | { readonly kind: "refused" } | { readonly kind: "uncertain" }
type PriorAttempt = { readonly outbox: string; readonly disposition: Exclude<ReplyDisposition, { kind: "refused" }> }
type AttemptRow = { readonly outbox: string; readonly providerId: string | null }

function hash(...fields: string[]): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex")
}

/**
 * One answer per post, across restarts. A reservation without a provider ID stands for an unknown outcome, because a crash
 * can come after WhatsApp took the message and before it said so. Only a send that is known not to have left gives it back.
 */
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
    return { outbox: row.outbox, disposition: row.providerId === null ? { kind: "uncertain" } : { kind: "confirmed", providerId: row.providerId } }
  }

  reserve(group: string, eventId: string, outboxFingerprint: string): boolean {
    return this.database.run("INSERT OR IGNORE INTO attempts (parent, outbox) VALUES (?, ?)", [hash(group, eventId), outboxFingerprint]).changes === 1
  }

  confirm(group: string, eventId: string, providerId: string): void {
    this.database.run("UPDATE attempts SET provider_id = ? WHERE parent = ?", [providerId, hash(group, eventId)])
  }

  release(group: string, eventId: string): void {
    this.database.run("DELETE FROM attempts WHERE parent = ? AND provider_id IS NULL", [hash(group, eventId)])
  }

  [Symbol.dispose](): void {
    this.database.close()
  }
}
