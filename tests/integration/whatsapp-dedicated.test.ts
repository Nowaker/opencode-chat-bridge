/**
 * The four WhatsApp scripts as processes of their own, on the real Baileys. WhatsApp, the phones and the relay are local
 * stand-ins; nothing here reaches the network.
 */
import { expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DEFAULT_CONNECTION_CONFIG } from "baileys"
import type { BinaryNode, proto } from "baileys"
import type { InboundRequest, OutboxItem } from "../../src/relay/types"
import { fakeWhatsApp, Log } from "../support/fake-whatsapp"
import type { Group } from "../support/fake-whatsapp"

const owner = { pn: "15550001111", lid: "19991110000" }
const member = { pn: "15550001112", lid: "19991110001" }
const guest = { pn: "15550100199", lid: "19991110003" }
const outsider = "19991110002@lid"
const ai: Group = { id: "12000000001@g.us", subject: "Vibeterm AI", members: [owner] }
const family: Group = { id: "12000000002@g.us", subject: "Family notes", members: [owner, member] }
const BUILT_IN_REVISION = DEFAULT_CONNECTION_CONFIG.version[2]
const NEWEST_REVISION = 1_999_999_999
const root = new URL("../../", import.meta.url).pathname

/** The relay's end of the connector's socket: it takes every post, and hands out the answers a test offers. */
function fakeRelay(directory: string) {
  mkdirSync(directory, { mode: 0o700 })
  const posts = new Log<InboundRequest>()
  const settled = new Log<string>()
  let offered: OutboxItem[] = []
  let waiting = Promise.withResolvers<void>()
  const server = Bun.serve({
    unix: join(directory, "relay.sock"),
    async fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname === "/v1/outbox") {
        const gone = new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve(), { once: true }))
        while (offered.length === 0 && !request.signal.aborted) await Promise.race([waiting.promise, gone])
        if (request.signal.aborted) return new Response()
        const items = offered
        offered = []
        waiting = Promise.withResolvers()
        return Response.json({ items, typingRooms: [] })
      }
      const body = await request.json()
      if (pathname === "/v1/inbound") posts.add(body)
      else settled.add(`${pathname.split("/").at(-1)} ${body.outboxId}`)
      return Response.json({ state: "accepted" })
    },
  })
  chmodSync(join(directory, "relay.sock"), 0o600)
  return {
    posts, settled,
    answer({ roomId, eventId, replyBy }: InboundRequest, text: string): void {
      offered.push({ outboxId: `obx_${eventId}`, txnId: "", roomId, replyToEventId: eventId, threadRootId: eventId, text, kind: "reply", replyBy })
      waiting.resolve()
    },
    stop: () => server.stop(true),
  }
}

/** A runtime folder and the real tools to use it with. */
async function emptyBridge(grant = false) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "wab-"))
  const other = { pn: "15550100198", lid: "19991110002" }
  const aiGroup = grant ? { ...ai, subject: "Example AI group", members: [owner, guest, other] } : ai
  const notes = grant ? { ...family, subject: "Example notes", members: [owner, guest] } : family
  if (grant) writeFileSync(join(directory, "whatsapp-people.json"), JSON.stringify([{ name: "Alex", phone: guest.pn }]), { mode: 0o600 })
  const whatsapp = await fakeWhatsApp(owner, grant ? [guest, other] : [member], [aiGroup, notes], { revision: NEWEST_REVISION })
  const relay = fakeRelay(join(directory, "whatsapp-relay"))
  const running = new Set<Bun.Subprocess>()
  const command = (script: string, ...args: string[]): string[] =>
    [process.execPath, "--no-env-file", "--preload", join(root, "tests/support/fake-whatsapp-preload.ts"), join(root, "scripts", script), ...args]
  const env = { PATH: process.env.PATH, HOME: directory, TERM: "xterm-256color", ...whatsapp.environment }
  function track<Child extends Bun.Subprocess>(child: Child): Child {
    running.add(child)
    return child
  }

  return {
    whatsapp, relay, aiGroup, other,
    /** What the owner does: type the number into the tool and its code into the phone. Returns once the tool has said this. */
    async link(outcome: string): Promise<number> {
      let screen = ""
      const drawn = new Log<string>()
      const linking = track(Bun.spawn(command("pair-whatsapp.ts", "--auth-dir", join(directory, "whatsapp-linked-auth")), {
        env, terminal: { cols: 100, rows: 40, data: (_terminal, data) => drawn.add(screen += Buffer.from(data).toString()) },
      }))
      await drawn.first((text) => text.includes("phone number"))
      linking.terminal?.write(`${owner.pn}\r`)
      const code = /([A-Z0-9]{4})-([A-Z0-9]{4})/.exec(await drawn.first((text) => /[A-Z0-9]{4}-[A-Z0-9]{4}/.test(text)))
      await whatsapp.typeCode(`${code?.[1]}${code?.[2]}`)
      await drawn.first((text) => text.includes(outcome))
      expect(screen).not.toContain(owner.pn)
      return linking.exited
    },
    async configure() {
      const setup = track(Bun.spawn(command("whatsapp-configure.ts", "--dir", directory, "--ai-group", aiGroup.subject, "--family-group", notes.subject), { env, stderr: "inherit" }))
      return { exit: await setup.exited, output: await new Response(setup.stdout).text() }
    },
    /** What the device sent to a chat, in order. */
    sent: (): BinaryNode["attrs"][] => whatsapp.received.all.filter(({ tag }) => tag === "message").map(({ attrs }) => attrs),
    async connect() {
      const child = track(Bun.spawn(command("whatsapp-dedicated.ts", "--config", join(directory, "whatsapp-dedicated.json")), { env, stderr: "inherit" }))
      const status = new Log<string>()
      const printed = child.stdout.pipeThrough(new TextDecoderStream()).pipeTo(new WritableStream({
        write(lines) { for (const line of lines.trim().split("\n")) status.add(line.replace("whatsapp-dedicated ", "")) },
      }))
      return { status, exited: printed.then(() => child.exited), stop: () => child.kill("SIGTERM"), online: (times = 1) => status.first(() => status.all.filter((line) => line === "online").length === times) }
    },
    async note(key: string, text: string) {
      const child = track(Bun.spawn(command("whatsapp-notify.ts", "--socket", join(directory, "whatsapp-notify", "notify.sock"), "--idempotency-key", key), { env, stdin: new Blob([text]), stderr: "inherit" }))
      return { exit: await child.exited, status: JSON.parse(await new Response(child.stdout).text()).status }
    },
    async [Symbol.asyncDispose]() {
      for (const child of running) child.kill("SIGKILL")
      await Promise.all([...running].map(({ exited }) => exited))
      await relay.stop()
      await whatsapp.stop()
      rmSync(directory, { recursive: true })
    },
  }
}

/** One whose device is linked and set up. */
async function linkedBridge(refusal: (login: proto.IClientPayload) => string | undefined = () => undefined) {
  const bridge = await emptyBridge()
  bridge.whatsapp.refuseLogins(refusal)
  expect(await bridge.link("Linked and verified")).toBe(0)
  expect(await bridge.configure()).toEqual({ exit: 0, output: expect.stringContaining("Family group \"Family notes\": you and one other person.") })
  return bridge
}

const text = (message: { extendedTextMessage?: { text?: string | null } | null }): string | null | undefined => message.extendedTextMessage?.text

test("an allowed member alone gets a prompt and one quoted reply, with retries scoped to its readers", async () => {
  await using bridge = await emptyBridge(true)
  expect(await bridge.link("Linked and verified")).toBe(0)
  expect((await bridge.configure()).exit).toBe(0)
  const { whatsapp, relay, aiGroup, other } = bridge
  const connector = await bridge.connect()
  await connector.online()

  const command = "!oc hello"
  await whatsapp.post(other, aiGroup, { conversation: command }, { id: "UNLISTED" })
  await whatsapp.post(guest, family, { conversation: command }, { id: "WRONG-GROUP" })
  await whatsapp.post(guest, aiGroup, { extendedTextMessage: { text: command, contextInfo: { stanzaId: "FIRST", quotedMessage: { conversation: "old" } } } }, { id: "QUOTED" })
  await whatsapp.post(guest, aiGroup, { extendedTextMessage: { text: command, contextInfo: { isForwarded: true } } }, { id: "FORWARDED" })
  await whatsapp.post(guest, aiGroup, { conversation: "hello" }, { id: "NO-COMMAND" })
  await whatsapp.post(guest, aiGroup, { conversation: command }, { id: "MIXED-IDENTITY", withKey: false, attrs: { participant_pn: `${other.pn}@s.whatsapp.net` } })
  await whatsapp.post(guest, aiGroup, { conversation: command }, { id: "GUEST" })
  const post = await relay.posts.first(({ eventId }) => eventId === "GUEST", 5_000)
  expect(post).toMatchObject({ roomId: aiGroup.id, sender: `${guest.pn}@s.whatsapp.net`, text: "hello" })
  await whatsapp.post(guest, aiGroup, { conversation: command }, { id: "GUEST" })
  const guestPhone = whatsapp.phoneOf(guest)
  await guestPhone.loseKeys()
  await whatsapp.phoneOf(other).loseKeys()
  relay.answer(post, "hello back")
  const reply = await guestPhone.read.first(({ message }) => text(message) === "[AI] hello back", 10_000)
  expect(reply.message.extendedTextMessage?.contextInfo).toMatchObject({ stanzaId: "GUEST", participant: `${guest.lid}@lid`, quotedMessage: { conversation: command } })
  expect(await relay.settled.first(() => true)).toBe("ack obx_GUEST")

  await whatsapp.post(owner, aiGroup, { conversation: "!oc owner question" }, { id: "OWNER-POST" })
  const ownerPost = await relay.posts.first(({ eventId }) => eventId === "OWNER-POST")
  await guestPhone.loseKeys()
  await whatsapp.phoneOf(other).loseKeys()
  relay.answer(ownerPost, "owner answer")
  const ownerReply = await guestPhone.read.first(({ message }) => text(message) === "[AI] owner answer", 10_000)
  expect(ownerReply.message.extendedTextMessage?.contextInfo).toMatchObject({ stanzaId: "OWNER-POST", participant: `${owner.lid}@lid` })
  expect(await relay.settled.first((line) => line === "ack obx_OWNER-POST")).toBe("ack obx_OWNER-POST")

  connector.stop()
  expect(await connector.exited).toBe(0)
  expect(relay.posts.all.map(({ eventId }) => eventId)).toEqual(["GUEST", "OWNER-POST"])
  expect(bridge.sent().map(({ id, participant }) => ({ id, participant: participant ?? "group" }))).toEqual([
    { id: reply.id, participant: "group" }, { id: reply.id, participant: guestPhone.jid },
    { id: ownerReply.id, participant: "group" }, { id: ownerReply.id, participant: guestPhone.jid },
  ])
  expect(connector.status.all.join("\n")).not.toMatch(/Alex|\d{5,}|@/)
}, 60_000)

test("a link that fails after the phone accepted it says what to do, and the same command works the next time", async () => {
  await using bridge = await emptyBridge()
  let failures = 1
  bridge.whatsapp.refuseLogins(({ username }) => username && failures-- > 0 ? "503" : undefined)
  expect(await bridge.link("Remove it under Linked devices, then run this command again.")).toBe(4)
  expect(await bridge.link("Linked and verified")).toBe(0)
}, 60_000)

test("a freshly linked device answers the owner's first post once, in place, and stays offline", async () => {
  await using bridge = await linkedBridge()
  const { whatsapp, relay } = bridge
  const connector = await bridge.connect()
  await connector.online()
  const second = await bridge.connect()
  expect({ exit: await second.exited, status: second.status.all }).toEqual({ exit: 1, status: ["auth-locked"] })

  await whatsapp.post(owner, ai, { conversation: "!oc how are you" }, { id: "FIRST" })
  const post = await relay.posts.first(() => true)
  expect(post).toMatchObject({ route: "whatsapp", roomId: ai.id, eventId: "FIRST", sender: `${owner.pn}@s.whatsapp.net`, text: "how are you" })

  relay.answer(post, "all fine")
  const { group, message } = await whatsapp.owner.read.first(() => true)
  expect(group).toBe(ai.id)
  expect(message.extendedTextMessage).toMatchObject({ text: "[AI] all fine", contextInfo: { stanzaId: "FIRST", participant: `${owner.lid}@lid`, quotedMessage: { conversation: "!oc how are you" } } })
  expect(await relay.settled.first(() => true)).toBe("ack obx_FIRST")

  connector.stop()
  expect(await connector.exited).toBe(0)
  expect(bridge.sent().map(({ to }) => to)).toEqual([ai.id])
  // WhatsApp takes any presence other than this one for a person at the device, and the phone then stops notifying.
  expect(whatsapp.received.all.findLast(({ tag }) => tag === "presence")?.attrs).toMatchObject({ type: "unavailable" })
}, 60_000)

test("what can't be decrypted is asked for again, by either side", async () => {
  await using bridge = await linkedBridge()
  const { whatsapp, relay } = bridge
  const connector = await bridge.connect()
  await connector.online()
  await whatsapp.post(owner, ai, { conversation: "!oc first" }, { id: "NO-KEY", withKey: false })
  await connector.status.first((line) => line === "post-unreadable")
  relay.answer(await relay.posts.first(({ eventId }) => eventId === "NO-KEY"), "read the second time")
  await whatsapp.owner.read.first(({ message }) => text(message) === "[AI] read the second time")

  await whatsapp.owner.loseKeys()
  await whatsapp.post(owner, ai, { conversation: "!oc second" }, { id: "NEW-PHONE" })
  relay.answer(await relay.posts.first(({ eventId }) => eventId === "NEW-PHONE"), "for the new phone")
  await whatsapp.owner.read.first(({ message }) => text(message) === "[AI] for the new phone")
  const [first, second, again] = bridge.sent()
  expect(first?.participant).toBeUndefined()
  expect(again).toMatchObject({ id: second?.id, to: ai.id, participant: whatsapp.owner.jid })
}, 60_000)

test("a note reaches both members once, only they can ask for it again, and nothing they write there is a prompt", async () => {
  await using bridge = await linkedBridge()
  const { whatsapp, relay } = bridge
  await (await bridge.connect()).online()
  expect(await bridge.note("trial", "The trial ends tomorrow.")).toEqual({ exit: 0, status: "submitted" })
  expect(await bridge.note("trial", "The trial ends tomorrow.")).toEqual({ exit: 0, status: "submitted" })
  const [note] = bridge.sent()
  for (const person of [owner, member]) {
    const { group, message } = await whatsapp.phoneOf(person).read.first(({ id }) => id === note?.id)
    expect({ group, text: text(message) }).toEqual({ group: family.id, text: "[AI] The trial ends tomorrow." })
  }

  for (const participant of [outsider, whatsapp.phoneOf(member).jid]) {
    whatsapp.send({ tag: "receipt", attrs: { id: note?.id ?? "", type: "retry", from: family.id, participant, t: "1700000000" }, content: [
      { tag: "retry", attrs: { count: "1", id: note?.id ?? "", t: "1700000000", v: "1" } },
    ] })
  }
  await whatsapp.received.first(({ tag, attrs }) => tag === "message" && attrs.participant === whatsapp.phoneOf(member).jid)
  expect(bridge.sent().map(({ participant }) => participant ?? "everyone")).toEqual(["everyone", whatsapp.phoneOf(member).jid])

  await whatsapp.post(member, family, { conversation: "!oc from the member" }, { id: "MEMBER" })
  await whatsapp.post(owner, family, { conversation: "!oc from the owner, in the wrong group" }, { id: "WRONG-GROUP" })
  await whatsapp.post(owner, ai, { conversation: "!oc from the owner" }, { id: "RIGHT-GROUP" })
  await relay.posts.first(({ eventId }) => eventId === "RIGHT-GROUP")
  expect(relay.posts.all).toHaveLength(1)
}, 60_000)

test("a post keeps its answer through a dropped connection and a failed request of the library's own", async () => {
  await using bridge = await linkedBridge()
  const { whatsapp, relay } = bridge
  const connector = await bridge.connect()
  await connector.online()
  await whatsapp.post(owner, ai, { conversation: "!oc still there?" }, { id: "BEFORE" })
  const post = await relay.posts.first(() => true)
  whatsapp.dropConnection()
  await connector.online(2)

  whatsapp.failing.add("w:g2 participating")
  whatsapp.send({ tag: "ib", attrs: { from: "s.whatsapp.net" }, content: [{ tag: "dirty", attrs: { type: "groups", timestamp: "1700000000" } }] })
  await whatsapp.received.first(({ tag, attrs, content }) => tag === "iq" && attrs.xmlns === "w:g2" && JSON.stringify(content).includes("participating") && connector.status.all.length === 5)
  relay.answer(post, "yes")
  await whatsapp.owner.read.first(({ message }) => text(message) === "[AI] yes")
  expect(connector.status.all).toEqual(["starting", "online", "closed-428", "reconnecting", "online"])
}, 60_000)

test("linking, setup and connector each replace a version WhatsApp no longer takes; any other refusal and a removed device end the connector", async () => {
  await using bridge = await linkedBridge(({ userAgent }) => userAgent?.appVersion?.tertiary === NEWEST_REVISION ? undefined : "405")
  const { whatsapp } = bridge
  const connector = await bridge.connect()
  await connector.online()
  expect(whatsapp.logins.map(({ userAgent }) => userAgent?.appVersion?.tertiary)).toEqual([
    BUILT_IN_REVISION, NEWEST_REVISION, NEWEST_REVISION, // linking, with the restart WhatsApp asks for
    BUILT_IN_REVISION, NEWEST_REVISION, BUILT_IN_REVISION, NEWEST_REVISION,
  ])
  whatsapp.send({ tag: "stream:error", attrs: { code: "401" }, content: [{ tag: "conflict", attrs: { type: "device_removed" } }] })
  expect({ exit: await connector.exited, status: connector.status.all }).toEqual({ exit: 3, status: ["starting", "closed-405", "online", "closed-401", "device-removed"] })

  whatsapp.refuseLogins(() => "403")
  const refused = await bridge.connect()
  expect({ exit: await refused.exited, status: refused.status.all }).toEqual({ exit: 2, status: ["starting", "closed-403", "refused"] })
}, 60_000)
