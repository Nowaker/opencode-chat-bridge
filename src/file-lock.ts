import { dlopen, read } from "bun:ffi"

const darwin = process.platform === "darwin"
const libc = darwin ? "/usr/lib/libSystem.B.dylib" : "libc.so.6"
const { flock } = dlopen(libc, { flock: { args: ["i32", "i32"], returns: "i32" } }).symbols
const errnoLocation = darwin
  ? dlopen(libc, { __error: { args: [], returns: "ptr" } }).symbols.__error
  : dlopen(libc, { __errno_location: { args: [], returns: "ptr" } }).symbols.__errno_location

const LOCK_EX = 2
const LOCK_NB = 4
const EWOULDBLOCK = darwin ? 35 : 11

/** flock(2) through libc, because macOS has no flock(1). Closing the descriptor releases it. */
export function tryExclusiveLock(fd: number): "acquired" | "held" | "failed" {
  if (flock(fd, LOCK_EX | LOCK_NB) === 0) return "acquired"
  const errno = errnoLocation()
  return errno !== null && read.i32(errno, 0) === EWOULDBLOCK ? "held" : "failed"
}
