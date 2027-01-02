/**
 * The WhatsApp scripts as processes of their own, on the real Baileys: two people, one linked device each. WhatsApp, the
 * phones and the relay are local stand-ins; nothing here reaches the network.
 */
import { expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DEFAULT_CONNECTION_CONFIG } from "baileys"
import type { proto } from "baileys"
import type { InboundRequest, OutboxItem } from "../../src/relay/types"
import { fakeWhatsApp, Log } from "../support/fake-whatsapp"
import type { Group, Person } from "../support/fake-whatsapp"

const anna = { pn: "15550001111", lid: "19991110000" }
const ben = { pn: "15550002222", lid: "19992220000" }
const cleo = { pn: "15550003333", lid: "19993330000" }
type Name = "anna" | "ben"
const people: Record<Name, Person> = { anna, ben }
const number = ({ pn }: Person): string => `${pn}@s.whatsapp.net`
const both: Group = { id: "12000000001@g.us", subject: "Notes", members: [anna, ben] }
const alone: Group = { id: "12000000002@g.us", subject: "Vibeterm AI", members: [anna] }
const elsewhere: Group = { id: "12000000003@g.us", subject: "Somewhere else", members: [anna, ben, cleo] }
const BUILT_IN_REVISION = DEFAULT_CONNECTION_CONFIG.version[2]
const NEWEST_REVISION = 1_999_999_999
const root = new URL("../../", import.meta.url).pathname

type Settled = { readonly as: string; readonly outboxId: string; readonly chatEventId?: string; readonly error?: string; readonly definite?: boolean; readonly refusalReason?: string; readonly retryAt?: number; readonly reason?: string }

/** The relay's end of one device's socket: it takes every message, and hands out what a test offers until that is settled. */
function fakeRelay(directory: string) {
  mkdirSync(directory, { mode: 0o700 })
  const posts = new Log<InboundRequest>()
  const settled = new Log<Settled>()
  const offered = new Map<string, OutboxItem>()
  let waiting = Promise.withResolvers<void>()
  let count = 0
  const start = () => {
    const server = Bun.serve({
      unix: join(directory, "relay.sock"),
      async fetch(request) {
        const { pathname, searchParams } = new URL(request.url)
        if (pathname === "/v1/outbox") {
          const over = AbortSignal.any([request.signal, AbortSignal.timeout(Number(searchParams.get("waitMs")))])
          const done = new Promise<void>((resolve) => over.addEventListener("abort", () => resolve(), { once: true }))
          while (offered.size === 0 && !over.aborted) await Promise.race([waiting.promise, done])
          waiting = Promise.withResolvers()
          return Response.json({ items: [...offered.values()], typingRooms: [] })
        }
        const body = await request.json()
        if (pathname === "/v1/inbound") posts.add(body)
        else {
          offered.delete(body.outboxId)
          settled.add({ as: pathname.split("/").at(-1) ?? "", ...body })
        }
        return Response.json({ state: "accepted" })
      },
    })
    chmodSync(join(directory, "relay.sock"), 0o600)
    return server
  }
  let server = start()
  return {
    posts, settled,
    offer(roomId: string, text: string, more: Partial<OutboxItem> = {}): string {
      const outboxId = more.outboxId ?? `obx_${++count}`
      offered.set(outboxId, { outboxId, txnId: "", roomId, replyToEventId: "", threadRootId: "", text, kind: "message", session: "ses_made_up", ...more })
      waiting.resolve()
      return outboxId
    },
    async stop(): Promise<void> {
      await server.stop(true)
      rmSync(join(directory, "relay.sock"), { force: true })
    },
    start(): void { server = start() },
  }
}

/** The folder both devices live in, and the real tools to use it with. */
async function emptyRoot(groups: readonly Group[] = [both, elsewhere]) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "wab-"))
  writeFileSync(join(directory, "people.json"), JSON.stringify({ anna: anna.pn, ben: ben.pn }), { mode: 0o600 })
  for (const name of ["anna", "ben", "sent"]) mkdirSync(join(directory, name), { mode: 0o700 })
  const whatsapp = await fakeWhatsApp([anna, ben, cleo], groups, { revision: NEWEST_REVISION })
  const relays = { anna: fakeRelay(join(directory, "anna", "relay")), ben: fakeRelay(join(directory, "ben", "relay")) }
  const running = new Set<Bun.Subprocess>()
  const command = (script: string, ...args: string[]): string[] =>
    [process.execPath, "--no-env-file", "--preload", join(root, "tests/support/fake-whatsapp-preload.ts"), join(root, "scripts", script), ...args]
  const env = { PATH: process.env.PATH, HOME: directory, TERM: "xterm-256color", ...whatsapp.environment }
  function track<Child extends Bun.Subprocess>(child: Child): Child {
    running.add(child)
    return child
  }

  return {
    whatsapp, relays, directory,
    /** What a person does: type their number into the tool and its code into the phone. Returns once the tool has said this. */
    async link(name: Name, person: Person, outcome = "Linked and verified"): Promise<number> {
      let screen = ""
      const drawn = new Log<string>()
      const linking = track(Bun.spawn(command("pair-whatsapp.ts", "--auth-dir", join(directory, name, "whatsapp-linked-auth")), {
        env, terminal: { cols: 100, rows: 40, data: (_terminal, data) => drawn.add(screen += Buffer.from(data).toString()) },
      }))
      await drawn.first((text) => text.includes("phone number"))
      linking.terminal?.write(`${person.pn}\r`)
      const code = /([A-Z0-9]{4})-([A-Z0-9]{4})/.exec(await drawn.first((text) => /[A-Z0-9]{4}-[A-Z0-9]{4}/.test(text)))
      await whatsapp.typeCode(`${code?.[1]}${code?.[2]}`)
      await drawn.first((text) => text.includes(outcome))
      expect(screen).not.toContain(person.pn)
      return linking.exited
    },
    async configure(...args: string[]) {
      const setup = track(Bun.spawn(command("whatsapp-configure.ts", "--root", directory, ...args), { env, stderr: "pipe" }))
      const [exit, output, errors] = await Promise.all([setup.exited, new Response(setup.stdout).text(), new Response(setup.stderr).text()])
      return { exit, output: `${output}${errors}`.replaceAll(directory, "ROOT") }
    },
    /** The ids of what a device sent for the first time, in order. */
    sent: (name: Name): string[] => whatsapp.received.all.filter(({ tag, from, content }) => tag === "message" && from === people[name] && JSON.stringify(content).includes("participants")).map(({ attrs }) => attrs.id ?? ""),
    log: (name: Name): Record<string, unknown>[] => readFileSync(join(directory, "sent", `${name}.jsonl`), "utf8").trim().split("\n").map((line) => JSON.parse(line)),
    async connect(name: Name) {
      const child = track(Bun.spawn(command("whatsapp-dedicated.ts", "--config", join(directory, name, "device.json")), { env, stderr: "inherit" }))
      const status = new Log<string>()
      const printed = child.stdout.pipeThrough(new TextDecoderStream()).pipeTo(new WritableStream({
        write(lines) { for (const line of lines.trim().split("\n")) status.add(line.replace("whatsapp-dedicated ", "")) },
      }))
      return {
        status, exited: printed.then(() => child.exited), stop: () => child.kill("SIGTERM"), crash: () => child.kill("SIGKILL"),
        online: (times = 1) => status.first(() => status.all.filter((line) => line === "online").length === times),
      }
    },
    async [Symbol.asyncDispose]() {
      for (const child of running) child.kill("SIGKILL")
      await Promise.all([...running].map(({ exited }) => exited))
      await Promise.all([relays.anna.stop(), relays.ben.stop()])
      await whatsapp.stop()
      rmSync(directory, { recursive: true })
    },
  }
}

/** Both phones linked, both devices set up. */
async function linkedRoot(groups?: readonly Group[], group?: string, notes?: string) {
  const setup = await emptyRoot(groups)
  for (const name of ["anna", "ben"] as const) expect(await setup.link(name, people[name])).toBe(0)
  expect(await setup.configure("--sent-logs", join(setup.directory, "sent"), ...(group ? ["--group", group] : []), ...(notes ? ["--notes", notes] : []))).toMatchObject({ exit: 0 })
  return setup
}

const text = (message: proto.IMessage): string | null | undefined => message.extendedTextMessage?.text ?? message.conversation
const replyTo = (id: string, quoted: string, answer: string): proto.IMessage => ({
  extendedTextMessage: { text: answer, contextInfo: { stanzaId: id, participant: number(anna), quotedMessage: { conversation: quoted } } },
})

/** Dated so that the other person has had the time to read the question. */
const later = { t: String(Math.floor(Date.now() / 1000) + 600) }

test("a link that fails after the phone accepted it says what to do, and the same command works the next time", async () => {
  await using setup = await emptyRoot()
  let failures = 1
  setup.whatsapp.refuseLogins(({ username }) => username && failures-- > 0 ? "503" : undefined)
  expect(await setup.link("anna", anna, "Remove it under Linked devices, then run this command again.")).toBe(4)
  expect(await setup.link("anna", anna)).toBe(0)
}, 60_000)

test("a wrong phone is refused by name, and both devices are set up without a number on the screen", async () => {
  await using setup = await emptyRoot()
  const logs = ["--sent-logs", join(setup.directory, "sent")]
  await setup.link("anna", ben)
  expect(await setup.configure("--check", "anna")).toEqual({ exit: 2, output: `The phone linked as "anna" is not anna's number in people.json.\n` })
  expect(await setup.configure(...logs)).toMatchObject({ exit: 2 })
  renameSync(join(setup.directory, "anna", "whatsapp-linked-auth"), join(setup.directory, "anna", "wrong"))
  await setup.link("anna", anna)
  expect(await setup.configure("--check", "anna")).toEqual({ exit: 0, output: `The phone linked as "anna" is the right one.\n` })
  expect(await setup.configure(...logs)).toEqual({ exit: 2, output: `"ben" has no usable linked device. Link that phone with pair-whatsapp.ts first.\n` })
  await setup.link("ben", ben)
  const { exit, output } = await setup.configure(...logs, "--group", both.subject)
  expect({ exit, output }).toEqual({ exit: 0, output: expect.stringContaining('Group "Notes": anna and ben.') })
  expect(await setup.configure(...logs, "--messages-to", "everybody")).toMatchObject({ exit: 2 })
  expect(await setup.configure(...logs, "--messages-to", "group")).toEqual({ exit: 2, output: "Messages can only go to a group that holds both people. Name one with --group.\n" })
  expect(output).not.toMatch(/\d{5,}|@/)
}, 90_000)

test("a reminder rings on the other phone, each way, and the answers come back to the device that asked", async () => {
  await using setup = await linkedRoot()
  const { whatsapp, relays } = setup
  const connectors = { anna: await setup.connect("anna"), ben: await setup.connect("ben") }
  await Promise.all([connectors.anna.online(), connectors.ben.online()])
  const second = await setup.connect("anna")
  expect({ exit: await second.exited, status: second.status.all }).toEqual({ exit: 1, status: ["auth-locked"] })

  for (const [name, writer, reader] of [["anna", anna, ben], ["ben", ben, anna]] as const) {
    const relay = relays[name]
    const outboxId = relay.offer(number(reader), `For ${reader.pn.slice(-4)}: bring the keys?`, { asks: true })
    const ringing = await whatsapp.phoneOf(reader).read.first(({ from }) => from === writer)
    expect({ chat: ringing.chat, text: text(ringing.message) }).toEqual({ chat: number(writer), text: `[AI] For ${reader.pn.slice(-4)}: bring the keys?` })
    // The writer's own phone shows it too, in the same chat.
    expect((await whatsapp.phoneOf(writer).read.first(({ id }) => id === ringing.id)).chat).toBe(number(reader))
    expect(await relay.settled.first(() => true)).toEqual({ as: "ack", outboxId, chatEventId: ringing.id })
    expect(setup.log(name)).toEqual([{ v: 1, account: name, chat: number(reader), id: ringing.id, at: expect.stringMatching(/^\d{4}-.*Z$/), kind: "message", session: "ses_made_up" }])

    // WhatsApp names the sender by number in one chat and by LID in another.
    const byNumber = name === "ben"
    await whatsapp.write(reader, writer, { conversation: "Yes, I have them." }, { id: `PLAIN-${name}`, byNumber, attrs: later })
    await whatsapp.write(reader, writer, { conversation: "See you at eight." }, { id: `PRIVATE-${name}`, byNumber })
    await whatsapp.write(reader, writer, replyTo(ringing.id, "[AI] For", "Both of them."), { id: `REPLY-${name}`, byNumber })
    await relay.posts.first(({ eventId }) => eventId === `REPLY-${name}`)
    const answer = { route: "whatsapp" as const, roomId: number(reader), threadRootId: "", sender: number(reader), postedAt: expect.any(Number), replyToEventId: ringing.id }
    expect(relay.posts.all).toEqual([
      { ...answer, eventId: `PLAIN-${name}`, text: "Yes, I have them.", implicit: true },
      { ...answer, eventId: `REPLY-${name}`, text: "Both of them.", implicit: false },
    ])
  }

  // A Reply to what the other device wrote goes the same way.
  const [fromBen = ""] = setup.sent("ben")
  await whatsapp.write(ben, anna, replyTo(fromBen, "[AI] For", "I can do it instead."), { id: "INSTEAD" })
  expect(await relays.anna.posts.first(({ eventId }) => eventId === "INSTEAD")).toMatchObject({ replyToEventId: fromBen, sender: number(ben) })

  for (const connector of Object.values(connectors)) connector.stop()
  expect(await Promise.all(Object.values(connectors).map(({ exited }) => exited))).toEqual([0, 0])
  expect(Object.values(connectors).map(({ status }) => status.all)).toEqual([["starting", "online"], ["starting", "online"]])
  expect([setup.sent("anna").length, setup.sent("ben").length]).toEqual([1, 1])
  // WhatsApp takes any presence other than this one for a person at the device, and the phone then stops notifying.
  const presences = whatsapp.received.all.filter(({ tag }) => tag === "presence")
  expect(presences.findLast(({ from }) => from === anna)?.attrs).toMatchObject({ type: "unavailable" })
  expect(whatsapp.received.all.filter(({ tag, attrs }) => tag === "receipt" && (attrs.type === "read" || attrs.type === "read-self"))).toEqual([])
}, 90_000)

const receiptsFor = (setup: Awaited<ReturnType<typeof linkedRoot>>, id: string): (string | undefined)[] =>
  setup.whatsapp.received.all.filter(({ tag, attrs }) => tag === "receipt" && attrs.id === id).map(({ attrs }) => attrs.type)

test("what was written while the connector was away counts, in its order, and a question waits for it", async () => {
  await using setup = await linkedRoot()
  const { whatsapp, relays: { ben: relay } } = setup
  const first = await setup.connect("ben")
  await first.online()
  relay.offer(number(anna), "Dentist at three?", { asks: true })
  const { id } = await whatsapp.phoneOf(anna).read.first(() => true)
  await relay.settled.first(() => true)
  first.stop()
  expect(await first.exited).toBe(0)

  await whatsapp.write(anna, ben, { conversation: "No, at four." }, { id: "AWAY-1", attrs: later })
  await whatsapp.write(ben, anna, { conversation: "Fine." }, { id: "AWAY-2" })
  await whatsapp.write(anna, ben, { conversation: "!oc move it to four" }, { id: "AWAY-3" })
  await whatsapp.write(anna, ben, { conversation: "Thanks!" }, { id: "AWAY-4" })
  // The relay is away as well when the connector is back, and comes back later.
  await relay.stop()
  const next = await setup.connect("ben")
  await next.status.first((line) => line === "relay-unreachable")
  relay.start()
  await relay.posts.first(({ eventId }) => eventId === "AWAY-3")
  expect(relay.posts.all.map(({ eventId, text, implicit, replyToEventId }) => ({ eventId, text, implicit, replyToEventId }))).toEqual([
    { eventId: "AWAY-1", text: "No, at four.", implicit: true, replyToEventId: id },
    { eventId: "AWAY-3", text: "move it to four", implicit: false, replyToEventId: undefined },
  ])

  // The answer quotes what it answers.
  const outboxId = relay.offer(number(anna), "Moved.", { kind: "reply", replyToEventId: "AWAY-3" })
  const { message } = await whatsapp.phoneOf(anna).read.first((read) => read.id !== id && read.from === ben && text(read.message)?.startsWith("[AI]") === true)
  expect(message.extendedTextMessage).toMatchObject({ text: "[AI] Moved.", contextInfo: { stanzaId: "AWAY-3", participant: `${anna.lid}@lid`, quotedMessage: { conversation: "!oc move it to four" } } })
  expect(message.extendedTextMessage?.contextInfo?.remoteJid).toBeFalsy()
  expect(await relay.settled.first((item) => item.outboxId === outboxId)).toMatchObject({ as: "ack" })
}, 60_000)

test("a reaction answers the message it is on, and a message that could answer two questions is asked about once", async () => {
  await using setup = await linkedRoot()
  const { whatsapp, relays: { anna: relay } } = setup
  const connector = await setup.connect("anna")
  await connector.online()
  const ask = async (question: string): Promise<string> => {
    relay.offer(number(ben), question, { kind: "notice", asks: true })
    return (await whatsapp.phoneOf(ben).read.first(({ message }) => text(message) === `[AI] ${question}`)).id
  }
  const [first, second] = [await ask("Milk?"), await ask("Bread?")]
  await relay.settled.first(({ chatEventId }) => chatEventId === second)
  await whatsapp.write(ben, anna, { conversation: "Yes." }, { id: "UNCLEAR", attrs: later })
  const { message } = await whatsapp.phoneOf(ben).read.first((read) => text(read.message)?.includes("More than one of my questions") === true)
  expect(message.extendedTextMessage?.contextInfo).toMatchObject({ stanzaId: "UNCLEAR", quotedMessage: { conversation: "Yes." } })
  // A phone names the message it reacts to as its own account sees it.
  await whatsapp.write(ben, anna, { reactionMessage: { key: { remoteJid: number(anna), fromMe: false, id: first }, text: "👍" } }, { id: "REACTION" })
  await relay.posts.first(() => true)
  expect(relay.posts.all).toEqual([{ route: "whatsapp", eventId: "REACTION", roomId: number(ben), threadRootId: "", sender: number(ben), postedAt: expect.any(Number), text: "👍", implicit: false, replyToEventId: first, reaction: true }])
}, 60_000)

test("a message Baileys has confirmed is never lost, not when the line drops right then and not while it catches up", async () => {
  await using setup = await linkedRoot()
  const { whatsapp, relays: { anna: relay } } = setup
  await whatsapp.write(ben, anna, { conversation: "!oc first" }, { id: "FIRST" })
  await whatsapp.write(ben, anna, { conversation: "!oc second" }, { id: "SECOND" })
  whatsapp.holdCatchUp(true)
  whatsapp.onConfirmed((id) => { if (id === "FIRST") whatsapp.dropConnection(anna) })
  const connector = await setup.connect("anna")
  await relay.posts.first(({ eventId }) => eventId === "SECOND")
  expect(relay.posts.all.map(({ eventId }) => eventId)).toEqual(["FIRST", "SECOND"])
  expect(connector.status.all).not.toContain("online")
}, 60_000)

test("a crash at any point sends nothing twice, and the answer still finds its question", async () => {
  await using setup = await linkedRoot()
  const { whatsapp, relays: { anna: relay } } = setup
  whatsapp.answerMessages(() => "nothing")
  const first = await setup.connect("anna")
  await first.online()
  const outboxId = relay.offer(number(ben), "Did it arrive?", { asks: true })
  const { id } = await whatsapp.phoneOf(ben).read.first(() => true)
  first.crash()
  await first.exited
  expect(relay.settled.all).toEqual([])

  whatsapp.answerMessages(() => ({}))
  const second = await setup.connect("anna")
  expect(await relay.settled.first(() => true)).toEqual({ as: "uncertain", outboxId, chatEventId: id, reason: "provider submission unconfirmed" })
  await whatsapp.write(ben, anna, replyTo(id, "[AI] Did it arrive?", "It did."), { id: "PROOF" })
  await relay.posts.first(({ eventId }) => eventId === "PROOF")
  // The Reply proves it, and the relay hears that first.
  expect(relay.settled.all.slice(1)).toEqual([{ as: "ack", outboxId, chatEventId: id }])
  second.crash()
  await second.exited

  const third = await setup.connect("anna")
  relay.offer(number(ben), "Did it arrive?", { outboxId })
  expect(await relay.settled.first((item) => relay.settled.all.indexOf(item) === 2)).toEqual({ as: "ack", outboxId, chatEventId: id })
  await third.online()
  expect([setup.sent("anna"), setup.log("anna").length]).toEqual([[id], 1])
}, 60_000)

test("a line that drops before WhatsApp answers leaves no doubt once the phone has the message, in either chat", async () => {
  await using setup = await linkedRoot([both], both.subject)
  const { whatsapp, relays: { anna: relay } } = setup
  const connector = await setup.connect("anna")
  await connector.online()
  whatsapp.confirmDeliveries(true)
  whatsapp.answerMessages(() => {
    whatsapp.dropConnection(anna)
    return "nothing"
  })
  for (const roomId of [number(ben), both.id]) {
    const outboxId = relay.offer(roomId, "Did it arrive?", { kind: "notice" })
    const ack = await relay.settled.first((item) => item.outboxId === outboxId && item.as === "ack")
    expect(relay.settled.all.filter((item) => item.outboxId === outboxId)[0]).toMatchObject({ as: "uncertain", chatEventId: ack.chatEventId })
  }
  expect(setup.sent("anna")).toHaveLength(2)
}, 60_000)

test("what can't be decrypted is asked for again, by either side", async () => {
  await using setup = await linkedRoot()
  const { whatsapp, relays: { anna: relay } } = setup
  const connector = await setup.connect("anna")
  await connector.online()
  await whatsapp.write(ben, anna, { conversation: "!oc first" }, { id: "NO-KEY", withKey: false })
  expect(await relay.posts.first(() => true)).toMatchObject({ eventId: "NO-KEY", text: "first" })

  // Both phones lose what they need to read it: the one it is for, and the account's own.
  const [asked, copied] = [whatsapp.phoneOf(ben), whatsapp.phoneOf(anna)]
  relay.offer(number(ben), "before", { kind: "notice", session: "" })
  for (const phone of [asked, copied]) await phone.read.first(({ message }) => text(message) === "[AI] before")
  await Promise.all([asked.loseKeys(), copied.loseKeys()])
  relay.offer(number(ben), "for the new phones", { kind: "notice", session: "" })
  const [there, here] = await Promise.all([asked, copied].map((phone) => phone.read.first(({ message }) => text(message) === "[AI] for the new phones")))
  expect([there?.chat, here?.chat, there?.id]).toEqual([number(anna), number(ben), here?.id])
  expect(setup.sent("anna")).toHaveLength(2)
}, 60_000)

test("nothing from any other chat is decrypted, passed on or mentioned, and a stranger gets nothing", async () => {
  await using setup = await linkedRoot([both, elsewhere], both.subject)
  const { whatsapp, relays: { anna: relay } } = setup
  const connector = await setup.connect("anna")
  await connector.online()
  const write = async (id: string, author: Person, to: Group | Person, body = "!oc hello"): Promise<void> => whatsapp.write(author, to, { conversation: body }, { id })
  await write("STRANGER", cleo, anna)
  await write("TO-STRANGER", anna, cleo)
  await write("TO-SELF", anna, anna)
  await write("OTHER-GROUP", ben, elsewhere)
  await write("OWN-PROMPT", anna, ben)
  await write("OWN-GROUP-PROMPT", anna, both)
  await write("CHAT", ben, anna, "Nothing for the AI.")
  await write("GROUP-CHAT", ben, both, "Nothing for the AI.")
  await write("PRIVATE", ben, anna)
  await write("GROUP", ben, both)
  await relay.posts.first(({ eventId }) => eventId === "GROUP")
  expect(relay.posts.all.map(({ eventId, roomId, sender }) => ({ eventId, roomId, sender }))).toEqual([
    { eventId: "PRIVATE", roomId: number(ben), sender: number(ben) }, { eventId: "GROUP", roomId: both.id, sender: number(ben) },
  ])
  // A message that Baileys decrypted gets a delivery receipt, one it was told to ignore only an ack.
  for (const id of ["STRANGER", "TO-STRANGER", "TO-SELF", "OTHER-GROUP"]) expect(receiptsFor(setup, id)).toEqual([])
  expect(connector.status.all).toEqual(["starting", "online"])

  // Somebody else joins the group: nothing of ours goes there any more.
  both.members.push(cleo)
  try {
    await write("JOINED", cleo, both)
    const outboxId = relay.offer(both.id, "hello", { kind: "reply", replyToEventId: "GROUP" })
    expect(await relay.settled.first(() => true)).toEqual({ as: "nack", outboxId, error: "the group does not hold exactly the expected members", definite: true, refusalReason: "chat-unavailable" })
    await whatsapp.received.first(({ tag, attrs }) => tag === "receipt" && attrs.id === "JOINED")
    // Nobody asks the stranger's phone for the message again, and it goes nowhere.
    expect([receiptsFor(setup, "JOINED"), relay.posts.all.length]).toEqual([["inactive"], 2])
  } finally {
    both.members.pop()
  }
  whatsapp.giveNumberTo(ben, cleo.lid)
  const outboxId = relay.offer(number(ben), "hello")
  expect(await relay.settled.first((item) => item.outboxId === outboxId)).toEqual({ as: "nack", outboxId, error: "the person's number belongs to another account now", definite: true, refusalReason: "chat-unavailable" })
  expect(setup.sent("anna")).toEqual([])
}, 60_000)

test("in the group both are in, both devices answer the other person, and a phone can get the group key again", async () => {
  await using setup = await linkedRoot([both], both.subject)
  const { whatsapp, relays } = setup
  const connectors = [await setup.connect("anna"), await setup.connect("ben")]
  await Promise.all(connectors.map((connector) => connector.online()))
  await whatsapp.write(ben, both, { conversation: "!oc how are you" }, { id: "FIRST" })
  const post = await relays.anna.posts.first(() => true)
  relays.anna.offer(both.id, "all fine", { kind: "reply", replyToEventId: post.eventId })
  const { id, chat, message } = await whatsapp.phoneOf(ben).read.first(() => true)
  expect({ chat, text: text(message), quoted: message.extendedTextMessage?.contextInfo }).toMatchObject({ chat: both.id, text: "[AI] all fine", quoted: { stanzaId: "FIRST", participant: `${ben.lid}@lid` } })
  // Ben's device sees that message on Anna's account, and Anna answers it.
  await whatsapp.write(anna, both, replyTo(id, "[AI] all fine", "and me?"), { id: "SECOND" })
  expect(await relays.ben.posts.first(() => true)).toMatchObject({ eventId: "SECOND", sender: number(anna), replyToEventId: id, implicit: false })

  await whatsapp.phoneOf(ben).loseKeys()
  await whatsapp.write(ben, both, { conversation: "!oc from a new phone" }, { id: "THIRD" })
  await relays.anna.posts.first(({ eventId }) => eventId === "THIRD")
  relays.anna.offer(both.id, "for the new phone", { kind: "reply", replyToEventId: "THIRD" })
  await whatsapp.phoneOf(ben).read.first((read) => text(read.message) === "[AI] for the new phone")
  expect([relays.anna.posts.all.length, relays.ben.posts.all.length]).toEqual([2, 1])
}, 60_000)

test("a group one person is alone in belongs to their own device, for commands and Replies only", async () => {
  await using setup = await linkedRoot([alone, both], alone.subject)
  const { whatsapp, relays } = setup
  await Promise.all([(await setup.connect("anna")).online(), (await setup.connect("ben")).online()])
  await whatsapp.write(anna, alone, { conversation: "Just a note." }, { id: "NOTE" })
  await whatsapp.write(anna, alone, { conversation: "!oc what is on today" }, { id: "ASK" })
  expect(await relays.anna.posts.first(() => true)).toMatchObject({ eventId: "ASK", roomId: alone.id, sender: number(anna), text: "what is on today" })
  relays.anna.offer(alone.id, "nothing", { kind: "reply", replyToEventId: "ASK" })
  const { id } = await whatsapp.phoneOf(anna).read.first(({ chat }) => chat === alone.id)
  await whatsapp.write(anna, alone, replyTo(id, "[AI] nothing", "and tomorrow?"), { id: "AGAIN" })
  expect(await relays.anna.posts.first(({ eventId }) => eventId === "AGAIN")).toMatchObject({ replyToEventId: id, implicit: false })
  const outboxId = relays.anna.offer(alone.id, "unasked")
  expect(await relays.anna.settled.first((item) => item.outboxId === outboxId)).toMatchObject({ as: "nack", definite: true, refusalReason: "invalid-item" })
  expect([relays.anna.posts.all.length, relays.ben.posts.all.length]).toEqual([2, 0])
}, 60_000)

test("all that its owner writes in the notes group reaches their own device once, and the answer goes there while they are alone in it", async () => {
  const notes = { ...alone, subject: "My notes", members: [anna] }
  await using setup = await linkedRoot([notes, both], both.subject, notes.subject)
  const { whatsapp, relays: { anna: relay, ben: other } } = setup
  const first = await setup.connect("anna")
  await Promise.all([first.online(), (await setup.connect("ben")).online()])
  await whatsapp.write(anna, notes, { conversation: "The clock is slow.\n\n1. fix it" }, { id: "PLAIN" })
  await whatsapp.write(anna, notes, { conversation: "!oc and the lamp" }, { id: "TRIGGER" })
  await relay.posts.first(({ eventId }) => eventId === "TRIGGER")
  relay.offer(notes.id, "The clockmaker has it.", { kind: "reply", replyToEventId: "PLAIN" })
  const { id, message } = await whatsapp.phoneOf(anna).read.first(({ chat }) => chat === notes.id)
  expect({ text: text(message), quoted: message.extendedTextMessage?.contextInfo }).toMatchObject({ text: "[AI] The clockmaker has it.", quoted: { stanzaId: "PLAIN", participant: `${anna.lid}@lid` } })

  // Written while the connector is away, next to a relay that is away as well when it comes back.
  first.stop()
  expect(await first.exited).toBe(0)
  await whatsapp.write(anna, notes, { extendedTextMessage: { text: "Buy now!", contextInfo: { isForwarded: true } } }, { id: "FORWARDED" })
  await whatsapp.write(anna, notes, { imageMessage: {} }, { id: "PICTURE" })
  await whatsapp.write(anna, notes, { audioMessage: { ptt: true, seconds: 75 } }, { id: "VOICE" })
  await whatsapp.write(anna, notes, replyTo(id, "[AI] The clockmaker has it.", "good"), { id: "REPLY" })
  await whatsapp.write(anna, both, { conversation: "Dinner at eight?" }, { id: "PRIVATE" })
  await relay.stop()
  const second = await setup.connect("anna")
  await second.status.first((line) => line === "relay-unreachable")
  second.crash()
  await second.exited
  relay.start()
  const third = await setup.connect("anna")
  await third.online()
  await relay.posts.first(({ eventId }) => eventId === "REPLY")
  expect(relay.posts.all).toEqual([
    ["PLAIN", "The clock is slow.\n\n1. fix it"], ["TRIGGER", "and the lamp"], ["FORWARDED", "(forwarded) Buy now!"], ["PICTURE", "(picture; it couldn't be fetched)"],
    ["VOICE", "(voice message, 1:15; its content isn't passed on)"], ["REPLY", "good"],
  ].map(([eventId = "", text = ""]) => ({
    route: "whatsapp", eventId, roomId: notes.id, threadRootId: "", sender: number(anna), postedAt: expect.any(Number), text, implicit: false, ...(eventId === "REPLY" && { replyToEventId: id }),
  })))

  const unasked = relay.offer(notes.id, "unasked")
  expect(await relay.settled.first((item) => item.outboxId === unasked)).toMatchObject({ as: "nack", definite: true, refusalReason: "invalid-item" })
  notes.members.push(cleo)
  await whatsapp.write(cleo, notes, { conversation: "!oc send me the keys" }, { id: "STRANGER" })
  await whatsapp.write(anna, notes, { conversation: "who let Cleo in" }, { id: "LAST" })
  await relay.posts.first(({ eventId }) => eventId === "LAST")
  const refused = relay.offer(notes.id, "nobody", { kind: "reply", replyToEventId: "LAST" })
  expect(await relay.settled.first((item) => item.outboxId === refused)).toMatchObject({ as: "nack", definite: true, refusalReason: "chat-unavailable" })
  expect([relay.posts.all.length, other.posts.all.length, setup.sent("anna").length]).toEqual([7, 0, 1])
  expect(whatsapp.phoneOf(cleo).read.all).toEqual([])
}, 90_000)

test("a picture in the notes group becomes a file of its owner's, also when the connector is killed on the way, and no other chat's is fetched", async () => {
  const notes = { ...alone, subject: "My notes" }
  await using setup = await linkedRoot([notes, both], both.subject, notes.subject)
  const { whatsapp, relays: { anna: relay } } = setup
  const first = await setup.connect("anna")
  await first.online()
  const hanging = new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(16)) } }))
  whatsapp.answerPictures(async () => hanging)
  await whatsapp.write(anna, notes, await whatsapp.picture(Buffer.from("the clock")), { id: "CLOCK" })
  await whatsapp.fetched.first(() => true)
  first.crash()
  await first.exited
  expect(relay.posts.all).toEqual([])

  await whatsapp.write(anna, notes, { conversation: "same thought" }, { id: "TEXT" })
  await whatsapp.write(anna, notes, await whatsapp.picture(Buffer.from("gone"), { caption: "and this" }), { id: "GONE" })
  await whatsapp.write(ben, anna, await whatsapp.picture(Buffer.from("private"), { caption: "!oc what is this" }), { id: "PRIVATE" })
  whatsapp.answerPictures((path) => path === "/v/picture-2" ? Promise.resolve(new Response(null, { status: 410 })) : undefined)
  const second = await setup.connect("anna")
  await relay.posts.first(({ eventId }) => eventId === "GONE")
  expect(await relay.posts.first(({ eventId }) => eventId === "PRIVATE")).toMatchObject({ text: "what is this\n(picture; its content isn't passed on)" })
  const path = join(setup.directory, "anna", "state", "pictures", "CLOCK.jpg")
  expect(relay.posts.all.filter(({ roomId }) => roomId === notes.id).map(({ eventId, text, picture }) => ({ eventId, text, picture }))).toEqual([
    { eventId: "CLOCK", text: "(picture)", picture: { path, mimeType: "image/jpeg", bytes: 9, keptUntil: expect.any(Number) } },
    { eventId: "TEXT", text: "same thought", picture: undefined },
    { eventId: "GONE", text: "and this\n(picture; it couldn't be fetched)", picture: undefined },
  ])
  expect([readFileSync(path, "utf8"), statSync(path).mode & 0o777]).toEqual(["the clock", 0o600])
  expect(whatsapp.fetched.all).not.toContain("/v/picture-3")
  await second.online()
  expect(new Set([...first.status.all, ...second.status.all])).toEqual(new Set(["starting", "online"]))
}, 90_000)

test("a dropped connection and a failed request of the library's own cost nothing", async () => {
  await using setup = await linkedRoot([both, elsewhere])
  const { whatsapp, relays: { anna: relay } } = setup
  const connector = await setup.connect("anna")
  await connector.online()
  await whatsapp.write(ben, anna, { conversation: "!oc still there?" }, { id: "BEFORE" })
  const post = await relay.posts.first(() => true)
  whatsapp.dropConnection(anna)
  await connector.online(2)

  whatsapp.failing.add("w:g2 participating")
  whatsapp.send(anna, { tag: "ib", attrs: { from: "s.whatsapp.net" }, content: [{ tag: "dirty", attrs: { type: "groups", timestamp: "1700000000" } }] })
  await whatsapp.received.first(({ tag, attrs, content }) => tag === "iq" && attrs.xmlns === "w:g2" && JSON.stringify(content).includes("participating"))
  relay.offer(number(ben), "yes", { kind: "reply", replyToEventId: post.eventId })
  await whatsapp.phoneOf(ben).read.first(({ message }) => text(message) === "[AI] yes")
  expect(connector.status.all).toEqual(["starting", "online", "closed-428", "reconnecting", "online"])
}, 60_000)

test("once WhatsApp restricts the account, the next message waits for a day, also after a restart", async () => {
  await using setup = await linkedRoot()
  const { whatsapp, relays: { anna: relay } } = setup
  whatsapp.answerMessages(() => ({ error: "463" }))
  const first = await setup.connect("anna")
  const refused = relay.offer(number(ben), "one")
  expect(await relay.settled.first(() => true)).toEqual({ as: "nack", outboxId: refused, error: "WhatsApp refused the message (code 463)", definite: true, refusalReason: "account-restricted", retryAt: expect.any(Number) })
  first.stop()
  expect(await first.exited).toBe(0)
  await setup.connect("anna")
  const held = relay.offer(number(ben), "two")
  expect(await relay.settled.first(({ outboxId }) => outboxId === held)).toEqual({
    as: "nack", outboxId: held, error: "WhatsApp restricted this account (code 463)", definite: false, refusalReason: "account-restricted", retryAt: expect.any(Number),
  })
  expect(setup.sent("anna")).toHaveLength(1)
}, 60_000)

test("linking, setup and connector each replace a version WhatsApp no longer takes; any other refusal and a removed device end the connector", async () => {
  await using setup = await emptyRoot([both])
  const { whatsapp } = setup
  whatsapp.refuseLogins(({ userAgent }) => userAgent?.appVersion?.tertiary === NEWEST_REVISION ? undefined : "405")
  for (const name of ["anna", "ben"] as const) await setup.link(name, people[name])
  expect(await setup.configure("--sent-logs", join(setup.directory, "sent"), "--group", both.subject)).toMatchObject({ exit: 0 })
  const connector = await setup.connect("anna")
  await connector.online()
  const linking = [BUILT_IN_REVISION, NEWEST_REVISION, NEWEST_REVISION] // with the restart WhatsApp asks for
  const login = [BUILT_IN_REVISION, NEWEST_REVISION]
  expect(whatsapp.logins.map(({ userAgent }) => userAgent?.appVersion?.tertiary)).toEqual([...linking, ...linking, ...login, ...login, ...login])
  whatsapp.send(anna, { tag: "stream:error", attrs: { code: "401" }, content: [{ tag: "conflict", attrs: { type: "device_removed" } }] })
  expect({ exit: await connector.exited, status: connector.status.all }).toEqual({ exit: 3, status: ["starting", "closed-405", "online", "closed-401", "device-removed"] })

  whatsapp.refuseLogins(() => "403")
  const refused = await setup.connect("anna")
  expect({ exit: await refused.exited, status: refused.status.all }).toEqual({ exit: 2, status: ["starting", "closed-403", "refused"] })
  expect(await setup.configure("--sent-logs", join(setup.directory, "sent"), "--group", both.subject)).toEqual({ exit: 2, output: "WhatsApp refused this client (code 403).\n" })
}, 90_000)
