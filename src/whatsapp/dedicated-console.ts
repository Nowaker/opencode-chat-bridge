/** libsignal logs whole key-bearing session objects directly to console, bypassing Baileys' logger. */
export function silenceDedicatedConsole(): void {
  const discard = (): void => {}
  for (const key of [...Object.getOwnPropertyNames(console), ...Object.getOwnPropertyNames(Object.getPrototypeOf(console))]) {
    if (key === "constructor" || typeof Reflect.get(console, key) !== "function") continue
    Object.defineProperty(console, key, { value: discard, writable: false, configurable: false })
  }
}
