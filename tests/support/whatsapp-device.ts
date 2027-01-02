/** Two made-up people and the file of the device linked to the first one's account. */
import type { DedicatedConfig } from "../../src/whatsapp/dedicated-config"
import type { OpenWire } from "../../src/whatsapp/dedicated-provider"

export const anna = { jid: "15550001111@s.whatsapp.net", lid: "19991110000@lid" }
export const ben = { jid: "15550002222@s.whatsapp.net", lid: "19992220000@lid" }
export const cleo = { jid: "15550003333@s.whatsapp.net", lid: "19993330000@lid" }
export const groupJid = "12000000001@g.us"
export const notesJid = "12000000002@g.us"

export function deviceConfig(directory: string, more: Partial<DedicatedConfig> = {}): DedicatedConfig {
  return {
    version: 2, account: "anna", ownerJid: anna.jid, person: "ben", personJid: ben.jid, personLid: ben.lid, messagesTo: "private",
    authDir: `${directory}/whatsapp-linked-auth`, stateDir: `${directory}/state`, relaySocketPath: `${directory}/relay/relay.sock`,
    sentLog: `${directory}/sent/anna.jsonl`, ...more,
  }
}

/** Baileys' lock around received messages, for a socket that receives none. */
export const noMessages: ReturnType<OpenWire>["messageMutex"] = {
  mutex: () => { throw new Error("unexpected message") },
  exclusive: async (task) => task(),
}
