#!/usr/bin/env bun
import { writeSync } from "node:fs"
import { parseArgs } from "node:util"
import { DedicatedRefusal } from "../src/whatsapp/dedicated-config"
import { silenceDedicatedConsole } from "../src/whatsapp/dedicated-console"

const SENT_LOGS = "/srv/whatsapp-sent"
const USAGE = `Usage: bun --no-env-file scripts/whatsapp-configure.ts --root DIR [--group NAME] [--notes NAME]
                                                          [--messages-to private|group] [--sent-logs DIR]
       bun --no-env-file scripts/whatsapp-configure.ts --root DIR --check PERSON
  DIR/people.json (mode 0600) names the two people: {"anna": "49...", "ben": "49..."}. Each has a folder DIR/PERSON
  with the device linked to their account in DIR/PERSON/whatsapp-linked-auth.
  Writes DIR/PERSON/device.json for whatsapp-dedicated.ts and for the relay. Stop both connectors first.
  --group      A group that holds exactly these two people, or one of them alone. Looked up by its exact name, which is
               the only thing this connects to WhatsApp for. A message that arrives meanwhile is not passed on.
  --notes      A group that holds one of the two people alone. All that person writes there goes to the AI, without !oc, and
               only its answers go there. Looked up in the same way. Without this there is no notes group.
  --messages-to  Where messages nobody asked for go: the private chat (private, the default), or the group, if both
               people are in it.
  --sent-logs  Folder for the log of sent messages (${SENT_LOGS}).
  --check      Only say whether the phone linked as PERSON is theirs. Neither connects nor writes.
  Sends nothing, and prints names and member counts, never a number or an id.
Exit status: 0 saved or right; 1 no connection, try again; 2 refused; 3 a device is logged out.
`

const UNREADABLE = "The setup could not be finished. Try again.\n"

async function main(): Promise<number> {
  let values: { root?: string; group?: string; notes?: string; "messages-to"?: string; "sent-logs"?: string; check?: string; help?: boolean }
  try {
    ;({ values } = parseArgs({ options: {
      root: { type: "string" }, group: { type: "string" }, notes: { type: "string" }, "messages-to": { type: "string" }, "sent-logs": { type: "string" }, check: { type: "string" }, help: { type: "boolean" },
    } }))
  } catch (error) {
    writeSync(2, `${error instanceof Error ? error.message : "Invalid arguments."}\n${USAGE}`)
    return 2
  }
  if (values.help) {
    writeSync(1, USAGE)
    return 0
  }
  const { root, group, notes, check, "messages-to": messagesTo = "private", "sent-logs": sentLogs = SENT_LOGS } = values
  if (!root || group?.trim() === "" || notes?.trim() === "" || (messagesTo !== "private" && messagesTo !== "group") ||
      (check !== undefined && [group, notes, values["messages-to"], values["sent-logs"]].some((value) => value !== undefined))) {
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
  const { checkLogin, configureDevices, SetupRefusal } = await import("../src/whatsapp/dedicated-setup")
  try {
    writeSync(1, `${check === undefined ? (await configureDevices(root, { group, notes, messagesTo, sentLogs })).join("\n") : await checkLogin(root, check)}\n`)
    return 0
  } catch (error) {
    if (error instanceof SetupRefusal) {
      writeSync(2, `${error.message}\n`)
      return error.status
    }
    if (error instanceof DedicatedRefusal) {
      writeSync(2, "DIR or the folder for the log can't be used: both paths must be absolute, without symbolic links and short enough for a socket.\n")
      return 2
    }
    writeSync(2, UNREADABLE)
    return 1
  }
}

process.exit(await main())
