import { execFile } from "child_process"
import { existsSync } from "fs"
import { delimiter, dirname, isAbsolute, resolve } from "path"
import { int, isRecord, oneOf, record, ShapeError, strings, text } from "./guards"

const STATES = ["on", "off", "stopping", "unknown"] as const

/** The link the broker was started by. Bun reports the version behind it, which Homebrew removes with the next upgrade while the broker runs on. */
const bun = isAbsolute(process.argv0) ? process.argv0 : process.execPath

function parseStatus(value: unknown) {
  const body = record(value, "status")
  const state = oneOf(body.state, STATES, "state")
  const since = body.since === null ? null : text(body.since, "since")
  if (since !== null) {
    // The switch's wire schema allows minute precision and any number of fractional second digits.
    const ms = Date.parse(since)
    if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?Z$/.test(since)
      || !Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== since.slice(0, 10)) throw new ShapeError("since")
  }
  const by = body.by === null ? null : text(body.by, "by")
  if (by !== null && by.length > 200) throw new ShapeError("by")
  const alreadyOut = body.alreadyOut === null ? null : int(body.alreadyOut, "alreadyOut")
  if (alreadyOut !== null && alreadyOut < 0) throw new ShapeError("alreadyOut")
  return { state, since, by, alreadyOut, unconfirmed: strings(body.unconfirmed, "unconfirmed") }
}

export type CodesStatus = ReturnType<typeof parseStatus>
export type SwitchResult = { status: CodesStatus; reason: string | null; detail?: string }

function unknown(reason: string, detail?: string): SwitchResult {
  return { status: { state: "unknown", since: null, by: null, alreadyOut: null, unconfirmed: [] }, reason, detail }
}

function failureDetail(stdout: string, stderr: string): string | undefined {
  let detail = stderr.split(/\r?\n/).find((line) => line.trim()) ?? ""
  try {
    const value: unknown = JSON.parse(stdout)
    if (isRecord(value) && typeof value.error === "string" && value.error.trim()) detail = value.error
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
  return detail.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").trim().slice(0, 300) || undefined
}

export function codesSwitch(script: string, { readMs = 5000, stopMs = 10000 } = {}) {
  const path = resolve(script)
  return (stopId?: string): Promise<SwitchResult> => {
    if (!existsSync(path)) return Promise.resolve(unknown("not found"))
    return new Promise((done) => {
      const child = execFile(bun, ["--no-env-file", path, ...(stopId ? ["--json", "--id", stopId, "--from", "SMS Forward"] : ["--status", "--json"])], {
        cwd: dirname(path), env: { ...process.env, PATH: [dirname(bun), process.env.PATH].filter(Boolean).join(delimiter) },
        timeout: stopId ? stopMs : readMs, killSignal: "SIGKILL", maxBuffer: 16 * 1024,
      }, (error, stdout, stderr) => {
        if (error) {
          const reason = error.code === "ENOENT" ? "not found" : error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "output too large"
            : error.killed ? "timed out" : typeof error.code === "number" ? `exit ${error.code}` : "could not run"
          done(unknown(reason, stopId ? failureDetail(stdout, stderr) : undefined))
          return
        }
        try {
          const status = parseStatus(JSON.parse(stdout))
          done(status.state === "unknown" ? unknown("reported unknown") : { status, reason: null })
        } catch (error) {
          if (!(error instanceof SyntaxError || error instanceof ShapeError)) throw error
          done(unknown("unusable answer"))
        }
      })
      child.stdin?.end()
    })
  }
}
