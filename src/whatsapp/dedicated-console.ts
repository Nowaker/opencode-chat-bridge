/** Baileys and what it depends on write some errors straight to the console, past its logger, private data included. */
export function silenceDedicatedConsole(): void {
  const discard = (): void => {}
  for (const key of [...Object.getOwnPropertyNames(console), ...Object.getOwnPropertyNames(Object.getPrototypeOf(console))]) {
    if (key === "constructor" || typeof Reflect.get(console, key) !== "function") continue
    Object.defineProperty(console, key, { value: discard, writable: false, configurable: false })
  }
}
