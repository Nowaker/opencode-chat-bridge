import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, openSync, readSync, writeSync } from "node:fs"

export type SentLine = {
  readonly chat: string
  readonly id: string
  readonly at: number
  readonly kind: "reply" | "notice" | "message"
  readonly session: string
}

export class SentLogError extends Error {
  constructor() { super("the log of sent messages cannot be written") }
}

/**
 * Which messages on this account the AI wrote, for a program that imports the account's chats and must not take them for
 * the person's own words. It names messages and holds none of their text. Nothing ever shortens or moves the file.
 */
export class SentLog {
  constructor(private readonly path: string, private readonly account: string) {}

  /** On disk when this returns. */
  append({ chat, id, at, kind, session }: SentLine): void {
    try {
      const fd = openSync(this.path, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o640)
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1) throw new SentLogError()
        // The importer reads it through the folder's group, which this process's umask would keep out.
        if ((stat.mode & 0o7777) !== 0o640) fchmodSync(fd, 0o640)
        const last = Buffer.alloc(1)
        // A full disk can have cut the last line short.
        const start = stat.size > 0 && readSync(fd, last, 0, 1, stat.size - 1) === 1 && last.toString() !== "\n" ? "\n" : ""
        const line = Buffer.from(`${start}${JSON.stringify({ v: 1, account: this.account, chat, id, at: new Date(at).toISOString(), kind, session })}\n`)
        if (writeSync(fd, line) !== line.length) throw new SentLogError()
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
    } catch (error) {
      if (error instanceof Error) throw new SentLogError()
      throw error
    }
  }
}
