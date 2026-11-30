import { expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { DiscordConnector } from "../../connectors/discord"
import { clearConfigCache } from "../../src/config"

async function deliverDiscordResponse(source: string): Promise<string[]> {
  const previousZone = process.env.ACP_RESPONSE_TIME_ZONE
  process.env.ACP_RESPONSE_TIME_ZONE = "Asia/Tokyo"
  clearConfigCache()
  try {
    const connector = new DiscordConnector()
    const client = new EventEmitter()
    const session = { client, messageCount: 0, inputChars: 0, outputChars: 0, lastActivity: new Date() }
    Object.assign(client, {
      prompt: async () => {
        client.emit("chunk", source)
      },
    })
    Object.assign(connector, { getOrCreateSession: async () => session })
    const delivered: string[] = []
    const accept = async (text: string) => {
      if (text.length > 2000) throw new RangeError("Discord message exceeds 2000 characters")
      delivered.push(text)
    }

    await Reflect.apply(Reflect.get(connector, "processQuery"), connector, [
      { channelId: "fixture", channel: { send: accept }, reply: accept },
      "show times",
    ])

    return delivered
  } finally {
    if (previousZone === undefined) delete process.env.ACP_RESPONSE_TIME_ZONE
    else process.env.ACP_RESPONSE_TIME_ZONE = previousZone
    clearConfigCache()
  }
}

test("Discord delivers a line that fit before timestamp expansion and keeps a normal localized pair intact", async () => {
  const instant = "2000-01-02T05:57Z"
  const fullLine = "x".repeat(2000 - instant.length - 1) + " " + instant
  const shortLine = `A check at ${instant}.`

  expect(await deliverDiscordResponse(`${fullLine}\n${shortLine}`)).toEqual([
    fullLine,
    `A check at 2000-01-02 14:57 GMT+9 (${instant}).`,
  ])
})

test("Discord delivers leading indented code without formatting its timestamp", async () => {
  const code = "    run --at 2000-01-02T05:57Z"
  const delivered = await deliverDiscordResponse(`${code}\n\nCheck at 2000-01-02T05:57Z.`)

  expect(delivered).toEqual([`${code}\n\nCheck at 2000-01-02 14:57 GMT+9 (2000-01-02T05:57Z).`])
})
