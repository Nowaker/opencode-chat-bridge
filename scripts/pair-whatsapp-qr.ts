import { createRequire } from "node:module"
import { PairingError } from "./pair-whatsapp-store"

/** What the library draws for two modules, one above the other, and the colours and character that paint them here. */
const paint: Readonly<Record<string, readonly [colours: string, character: string]>> = {
  "█": ["48;5;231", " "],
  " ": ["48;5;16", " "],
  "▀": ["48;5;231;38;5;16", "▄"],
  "▄": ["48;5;16;38;5;231", "▄"],
}

/**
 * The library draws in the text colour only. Terminals that space their lines out then show dark stripes across the code,
 * and a light theme inverts it. Backgrounds fill the whole line, in colours that no theme changes.
 */
export function renderQr(text: string): string {
  const renderer: unknown = createRequire(import.meta.url)("qrcode-terminal")
  if (typeof renderer !== "object" || !renderer || !("generate" in renderer) || typeof renderer.generate !== "function") {
    throw new PairingError(3, "The pinned QR renderer is unavailable.")
  }
  let picture: string | undefined
  renderer.generate(text, { small: true }, (output: string) => { picture = output })
  if (!picture) throw new PairingError(3, "The pinned QR renderer did not render a QR.")
  const [border = "", ...rows] = picture.trimEnd().split("\n")
  const margin = "█".repeat(3)
  const edge = "█".repeat(border.length)
  return [edge, ...rows, edge].map((row) => {
    const painted = `${margin}${row}${margin}`.replace(/(.)\1*/g, (run: string, modules: string) => {
      const [colours, character] = paint[modules]
      return `\x1b[${colours}m${character.repeat(run.length)}`
    })
    return `${painted}\x1b[0m`
  }).join("\n")
}
