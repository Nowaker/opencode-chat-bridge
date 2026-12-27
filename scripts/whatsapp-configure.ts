#!/usr/bin/env bun
import { writeSync } from "node:fs"
import { parseArgs } from "node:util"
import { DedicatedRefusal } from "../src/whatsapp/dedicated-config"
import { silenceDedicatedConsole } from "../src/whatsapp/dedicated-console"

const USAGE = `Usage: bun --no-env-file scripts/whatsapp-configure.ts --dir PRIVATE_DIR --ai-group NAME [--family-group NAME]
  Reads the group list of the device linked in PRIVATE_DIR/whatsapp-linked-auth once and writes
  PRIVATE_DIR/whatsapp-dedicated.json for whatsapp-dedicated.ts. Group names must match exactly.
  If present, PRIVATE_DIR/whatsapp-people.json (0600) lists named AI group members to allow.
  Stop whatsapp-dedicated.ts first. Sends nothing, and prints names and member counts, never ids.
Exit status: 0 saved; 1 no connection, try again; 2 refused; 3 the device is logged out.
`

const UNREADABLE = "The group list could not be read. Try again.\n"

const REFUSALS: Readonly<Record<DedicatedRefusal["code"], string>> = {
  config: "PRIVATE_DIR has too long a path for the connector's sockets.",
  credentials: "PRIVATE_DIR/whatsapp-linked-auth holds no usable linked device. Link the phone with pair-whatsapp.ts.",
  identity: "The linked device does not belong to the account it was paired with.",
  "auth-locked": "whatsapp-dedicated.ts or pair-whatsapp.ts is using the device. Stop it first.",
  "family-scope": "The family group could not be verified.",
}

async function main(): Promise<number> {
  let values: { dir?: string; "ai-group"?: string; "family-group"?: string; help?: boolean }
  try {
    ;({ values } = parseArgs({ options: {
      dir: { type: "string" }, "ai-group": { type: "string" }, "family-group": { type: "string" }, help: { type: "boolean" },
    } }))
  } catch (error) {
    writeSync(2, `${error instanceof Error ? error.message : "Invalid arguments."}\n${USAGE}`)
    return 2
  }
  if (values.help) {
    writeSync(1, USAGE)
    return 0
  }
  const { dir, "ai-group": aiGroup, "family-group": familyGroup } = values
  if (!dir || !aiGroup?.trim() || familyGroup?.trim() === "") {
    writeSync(2, USAGE)
    return 2
  }
  process.umask(0o077)
  silenceDedicatedConsole()
  // A stray provider error would otherwise be dumped whole, private data included.
  const unexpected = (): never => {
    writeSync(2, UNREADABLE)
    process.exit(1)
  }
  process.once("uncaughtException", unexpected)
  // Requests of Baileys' own may fail as the connection closes. The one that matters here is awaited below.
  process.on("unhandledRejection", () => {})
  const { configureDedicated, SetupRefusal } = await import("../src/whatsapp/dedicated-setup")
  try {
    writeSync(1, `${(await configureDedicated(dir, { aiGroup, familyGroup })).join("\n")}\n`)
    return 0
  } catch (error) {
    const known = error instanceof SetupRefusal ? error.message : error instanceof DedicatedRefusal ? REFUSALS[error.code] : undefined
    writeSync(2, known === undefined ? UNREADABLE : `${known}\n`)
    return error instanceof SetupRefusal ? error.status : known === undefined ? 1 : 2
  }
}

process.exit(await main())
