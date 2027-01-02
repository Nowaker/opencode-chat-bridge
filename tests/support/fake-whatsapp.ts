/**
 * A local stand-in for WhatsApp's server and the phones behind it, complete enough to run the real Baileys library
 * against: the encrypted login, linking by code or QR, key, device and group lookups, and messages that are really
 * encrypted and decrypted on both sides, in groups and between two people. It serves one linked device for each account,
 * and keeps what a device has not confirmed until it is back.
 */
import { createCipheriv, createHmac, randomBytes } from "node:crypto"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  addTransactionCapability, aesDecryptCTR, aesDecryptGCM, aesEncryptCTR, aesEncryptGCM, Curve, decodeBinaryNode, DEFAULT_CONNECTION_CONFIG,
  derivePairingCodeKey, encodeBigEndian, encodeBinaryNode, encodeWAMessage, generateSignalPubKey, getAllBinaryNodeChildren, getBinaryNodeChild,
  getBinaryNodeChildBuffer, getBinaryNodeChildren, getMediaKeys, hkdf, hmacSign, KEY_BUNDLE_TYPE, NOISE_MODE, NOISE_WA_HEADER, proto,
  S_WHATSAPP_NET, sha256, unpadRandomMax16, useMultiFileAuthState, WA_ADV_ACCOUNT_SIG_PREFIX, xmppPreKey, xmppSignedPreKey,
} from "baileys"
import type { AuthenticationState, BinaryNode, SignalRepositoryWithLIDStore, SocketConfig } from "baileys"

const silent: SocketConfig["logger"] = { level: "silent", child: () => silent, trace() {}, debug() {}, info() {}, warn() {}, error() {} }
const NOTHING = Buffer.alloc(0)

export type Person = { readonly pn: string; readonly lid: string }
export type Group = { readonly id: string; readonly subject: string; members: Person[]; ephemeral?: number }
/** What a phone shows: `chat` is the group, or the other person's number. */
export type Read = { readonly chat: string; readonly from: Person | undefined; readonly id: string; readonly message: proto.IMessage }

/** A list that can be waited on. */
export class Log<T> {
  readonly all: T[] = []
  private readonly waiting = new Set<() => void>()

  add(item: T): void {
    this.all.push(item)
    for (const look of this.waiting) look()
  }

  /** The first item that matches, already there or still to come. The limit only names what never came, also on a busy machine. */
  async first(matches: (item: T) => boolean, timeoutMs = 50_000): Promise<T> {
    const found = Promise.withResolvers<T>()
    const look = (): void => {
      const item = this.all.find(matches)
      if (item !== undefined) found.resolve(item)
    }
    const timer = setTimeout(() => found.reject(new Error(`nothing matched ${matches} in ${timeoutMs} ms`)), timeoutMs)
    this.waiting.add(look)
    look()
    try {
      return await found.promise
    } finally {
      clearTimeout(timer)
      this.waiting.delete(look)
    }
  }
}

function required(node: BinaryNode | undefined, tag: string): Buffer {
  const content = getBinaryNodeChildBuffer(node, tag)
  if (!content) throw new Error(`stanza without ${tag}`)
  return Buffer.from(content)
}

function keyId(node: BinaryNode | undefined): number {
  return required(node, "id").readUIntBE(0, 3)
}

/** The server's side of the handshake that Baileys' noise handler starts. */
function answerHandshake(clientEphemeral: Uint8Array) {
  const keyIv = (counter: number): Buffer => {
    const iv = Buffer.alloc(12)
    iv.writeUInt32BE(counter, 8)
    return iv
  }
  const mode: Buffer = Buffer.from(NOISE_MODE)
  let hash = mode
  let salt = mode
  let key = mode
  let counter = 0
  const authenticate = (data: Uint8Array): void => { hash = sha256(Buffer.concat([hash, data])) }
  const derive = (secret: Uint8Array): [Buffer, Buffer] => {
    const derived = Buffer.from(hkdf(secret, 64, { salt, info: "" }))
    return [derived.subarray(0, 32), derived.subarray(32)]
  }
  authenticate(NOISE_WA_HEADER)
  authenticate(clientEphemeral)
  return {
    authenticate,
    mix(secret: Uint8Array): void {
      ;[salt, key] = derive(secret)
      counter = 0
    },
    encrypt(plain: Uint8Array): Buffer {
      const sealed = aesEncryptGCM(plain, key, keyIv(counter++), hash)
      authenticate(sealed)
      return sealed
    },
    decrypt(sealed: Uint8Array): Buffer {
      const plain = aesDecryptGCM(sealed, key, keyIv(counter++), hash)
      authenticate(sealed)
      return plain
    },
    finish() {
      const [fromClient, toClient] = derive(NOTHING)
      let received = 0
      let sent = 0
      return {
        open: (sealed: Uint8Array): Buffer => aesDecryptGCM(sealed, fromClient, keyIv(received++), NOTHING),
        seal: (plain: Uint8Array): Buffer => aesEncryptGCM(plain, toClient, keyIv(sent++), NOTHING),
      }
    },
  }
}

type Bundle = Parameters<SignalRepositoryWithLIDStore["injectE2ESession"]>[0]["session"]

function readBundle(node: BinaryNode): { readonly bundle: Bundle; readonly preKeys: NonNullable<Bundle["preKey"]>[] } {
  const signed = getBinaryNodeChild(node, "skey")
  const preKeys = getBinaryNodeChildren(getBinaryNodeChild(node, "list"), "key").map((item) => ({
    keyId: keyId(item), publicKey: generateSignalPubKey(required(item, "value")),
  }))
  return {
    preKeys,
    bundle: {
      registrationId: required(node, "registration").readUInt32BE(),
      identityKey: generateSignalPubKey(required(node, "identity")),
      signedPreKey: { keyId: keyId(signed), publicKey: generateSignalPubKey(required(signed, "value")), signature: required(signed, "signature") },
      preKey: { keyId: 0, publicKey: Buffer.alloc(33) },
    },
  }
}

/** Who a message goes to: a group, or the other person. */
type Chat = { readonly group: string } | { readonly to: Person }

/** One person's phone: it holds its own keys, writes and reads what reaches it. */
class Phone {
  readonly read = new Log<Read>()
  private nextPreKey = 1
  private readonly posts = new Map<string, { readonly chat: Chat; readonly message: proto.IMessage }>()

  private constructor(readonly person: Person, readonly state: AuthenticationState, private repository: SignalRepositoryWithLIDStore) {}

  static async create(person: Person, directory: string): Promise<Phone> {
    const { state } = await useMultiFileAuthState(join(directory, person.lid))
    const keys = addTransactionCapability(state.keys, silent, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
    return new Phone(person, state, DEFAULT_CONNECTION_CONFIG.makeSignalRepository({ creds: state.creds, keys }, silent))
  }

  get jid(): string { return `${this.person.lid}@lid` }
  get number(): string { return `${this.person.pn}@s.whatsapp.net` }

  async bundleNodes(): Promise<BinaryNode[]> {
    const { registrationId, signedIdentityKey, signedPreKey } = this.state.creds
    const id = this.nextPreKey++
    const pair = Curve.generateKeyPair()
    await this.state.keys.set({ "pre-key": { [id]: pair } })
    return [
      { tag: "registration", attrs: {}, content: encodeBigEndian(registrationId) }, { tag: "type", attrs: {}, content: KEY_BUNDLE_TYPE },
      { tag: "identity", attrs: {}, content: signedIdentityKey.public }, xmppPreKey(pair, id), xmppSignedPreKey(signedPreKey),
    ]
  }

  private async sealed(device: string, message: proto.IMessage, more: Record<string, string> = {}): Promise<BinaryNode> {
    const { type, ciphertext } = await this.repository.encryptMessage({ jid: device, data: encodeWAMessage(message) })
    return { tag: "enc", attrs: { v: "2", type, ...more }, content: ciphertext }
  }

  /** What a device of the writer's own account gets is wrapped, and says who the message went to. */
  private addressed(device: string, chat: Chat, message: proto.IMessage): proto.IMessage {
    const own = device.startsWith(`${this.person.lid}:`)
    return own && "to" in chat ? { deviceSentMessage: { destinationJid: `${chat.to.pn}@s.whatsapp.net`, message } } : message
  }

  /** `withKey`: bring the sender key along, as a phone does the first time it posts to a new device. */
  async encrypt(device: string, chat: Chat, id: string, message: proto.IMessage, withKey: boolean): Promise<BinaryNode[]> {
    this.posts.set(id, { chat, message })
    // Without the key: for a device this phone no longer has the right session with.
    if ("to" in chat) return [withKey ? await this.sealed(device, this.addressed(device, chat, message)) : { tag: "enc", attrs: { v: "2", type: "msg" }, content: Buffer.alloc(64, 1) }]
    const { group } = chat
    const { ciphertext, senderKeyDistributionMessage } = await this.repository.encryptGroupMessage({ group, meId: this.jid, data: encodeWAMessage(message) })
    const enc: BinaryNode = { tag: "enc", attrs: { v: "2", type: "skmsg" }, content: ciphertext }
    if (!withKey) return [enc]
    return [await this.sealed(device, { senderKeyDistributionMessage: { groupId: group, axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage } }), enc]
  }

  /** The same message again, for the one device that could not read it. */
  async encryptAgain(device: string, id: string, count: string): Promise<{ readonly chat: Chat; readonly content: BinaryNode[] }> {
    const post = this.posts.get(id)
    if (!post) throw new Error(`no message ${id} to repeat`)
    const { chat, message } = post
    if ("to" in chat) return { chat, content: [await this.sealed(device, this.addressed(device, chat, message), { count })] }
    const key = await this.repository.getSenderKeyDistributionMessage({ group: chat.group, meId: this.jid })
    return { chat, content: [await this.sealed(device, { ...message, senderKeyDistributionMessage: { groupId: chat.group, axolotlSenderKeyDistributionMessage: key } }, { count })] }
  }

  async openSession(device: string, session: Bundle): Promise<void> {
    if (!(await this.repository.validateSession(device)).exists) await this.repository.injectE2ESession({ jid: device, session })
  }

  /** What others encrypted for this phone can no longer be read, as after a reinstall. */
  async loseKeys(): Promise<void> {
    await this.state.keys.clear?.()
  }

  private async open(author: string, group: string, enc: BinaryNode): Promise<proto.IMessage> {
    const { content, attrs: { type } } = enc
    if (!(content instanceof Uint8Array)) throw new Error("nothing encrypted")
    const plain = type === "skmsg" ? await this.repository.decryptGroupMessage({ group, authorJid: author, msg: content })
      : await this.repository.decryptMessage({ jid: author, type: type === "pkmsg" ? "pkmsg" : "msg", ciphertext: content })
    const message = proto.Message.decode(unpadRandomMax16(plain))
    const { senderKeyDistributionMessage: item, ...rest } = message.deviceSentMessage?.message ?? message
    if (item) await this.repository.processSenderKeyDistributionMessage({ item, authorJid: author })
    return rest
  }

  /** What a device sent. False when the phone can't decrypt it, and then asks for it again. */
  async receive(author: string, from: Person, chat: string, node: BinaryNode): Promise<boolean> {
    const mine = getBinaryNodeChild(getBinaryNodeChildren(getBinaryNodeChild(node, "participants"), "to").find(({ attrs }) => attrs.jid === this.jid || attrs.jid === this.number), "enc")
    const body = getBinaryNodeChild(node, "enc")
    if (!mine && !body) throw new Error("message without a body")
    try {
      const own = mine && await this.open(author, chat, mine)
      this.read.add({ chat, from, id: node.attrs.id ?? "", message: body ? await this.open(author, chat, body) : own ?? {} })
      return true
    } catch (error) {
      if (!(error instanceof Error)) throw error
      return false
    }
  }
}

type Connection = { readonly send: (node: BinaryNode) => void; readonly terminate: () => void }
type Link = { readonly registration: proto.IClientPayload; readonly send: Connection["send"]; ephemeral?: { public: Buffer; private: Buffer }; companion?: { wrapped: Buffer; number: string } }

/** One person's account: the phone, and the device that is linked to it. */
class Account {
  readonly device: { readonly pn: string; readonly lid: string; readonly number: number }
  connection: Connection | undefined
  uploaded: ReturnType<typeof readBundle> | undefined
  /** Whose LID the server names for this number. */
  lid: string
  /** What the device has not confirmed, in order. */
  readonly waiting = new Map<string, BinaryNode>()

  constructor(readonly person: Person, readonly phone: Phone) {
    this.device = { number: 4, pn: `${person.pn}:4@s.whatsapp.net`, lid: `${person.lid}:4@lid` }
    this.lid = person.lid
  }

  deliver(node: BinaryNode): void {
    this.waiting.set(`${node.tag} ${node.attrs.id}`, node)
    this.connection?.send(node)
  }
}

const user = (jid: string): string => jid.split("@")[0]?.split(":")[0] ?? ""
const now = (): string => String(Math.floor(Date.now() / 1000))

export async function fakeWhatsApp(people: readonly Person[], groups: readonly Group[], options: { readonly revision?: number } = {}) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "fake-wa-")))
  const accounts: Account[] = []
  for (const person of people) accounts.push(new Account(person, await Phone.create(person, directory)))
  const accountBy = (id: string): Account | undefined => accounts.find(({ person }) => [person.pn, person.lid].includes(user(id)))
  const accountOf = ({ lid }: Person): Account => {
    const account = accountBy(lid)
    if (!account) throw new Error("no such account")
    return account
  }

  const [root, intermediate, identity] = [Curve.generateKeyPair(), Curve.generateKeyPair(), Curve.generateKeyPair()]
  const certify = (signer: Uint8Array, details: proto.CertChain.NoiseCertificate.IDetails) => {
    const body = proto.CertChain.NoiseCertificate.Details.encode(details).finish()
    return { details: body, signature: Curve.sign(signer, body) }
  }
  const certificates = proto.CertChain.encode({
    intermediate: certify(root.private, { serial: 1, issuerSerial: 0, key: intermediate.public }),
    leaf: certify(intermediate.private, { serial: 2, issuerSerial: 1, key: identity.public }),
  }).finish()

  /** Everything the devices sent. `from`: whose device. */
  const received = new Log<BinaryNode & { readonly from: Person | undefined }>()
  const logins: proto.IClientPayload[] = []
  const failing = new Set<string>()
  let linking: Link | undefined
  let refusal: (login: proto.IClientPayload) => string | undefined = () => undefined
  let catchUpHeld = false
  let onReceipt: ((id: string) => void) | undefined
  let phonesConfirm = false
  let answerMessage: (node: BinaryNode) => Record<string, string> | "nothing" = () => ({})

  function groupNode({ id, subject, members, ephemeral }: Group): BinaryNode {
    const content: BinaryNode[] = members.map(({ pn, lid }) => ({ tag: "participant", attrs: { jid: `${lid}@lid`, phone_number: `${pn}@s.whatsapp.net` } }))
    if (ephemeral) content.push({ tag: "ephemeral", attrs: { expiration: String(ephemeral) } })
    return { tag: "group", attrs: { id: id.split("@")[0] ?? "", subject, addressing_mode: "lid", size: String(members.length), creation: "1700000000", s_t: "1700000000" }, content }
  }

  async function keysFor(jid: string): Promise<BinaryNode> {
    const account = accountBy(jid)
    if (account && !jid.includes(":")) return { tag: "user", attrs: { jid }, content: await account.phone.bundleNodes() }
    const preKey = account?.uploaded?.preKeys.shift()
    if (!account?.uploaded || !jid.includes(`:${account.device.number}@`) || !preKey) throw new Error("keys requested for an unknown device")
    const { registrationId, identityKey, signedPreKey } = account.uploaded.bundle
    const part = (tag: string, id: number, value: Uint8Array, more: BinaryNode[] = []): BinaryNode =>
      ({ tag, attrs: {}, content: [{ tag: "id", attrs: {}, content: encodeBigEndian(id, 3) }, { tag: "value", attrs: {}, content: value.slice(1) }, ...more] })
    return { tag: "user", attrs: { jid }, content: [
      { tag: "registration", attrs: {}, content: encodeBigEndian(registrationId) }, { tag: "identity", attrs: {}, content: identityKey.slice(1) },
      part("key", preKey.keyId, preKey.publicKey),
      part("skey", signedPreKey.keyId, signedPreKey.publicKey, [{ tag: "signature", attrs: {}, content: signedPreKey.signature }]),
    ] }
  }

  async function openSession(phone: Phone, { device }: Account): Promise<void> {
    const node = await keysFor(device.lid)
    const { bundle } = readBundle(node)
    const preKey = getBinaryNodeChild(node, "key")
    await phone.openSession(device.lid, { ...bundle, preKey: { keyId: keyId(preKey), publicKey: generateSignalPubKey(required(preKey, "value")) } })
  }

  /** A phone reads what a new device sends only if the account signed for that device. */
  function checkSignedDevice(node: BinaryNode, { phone, uploaded }: Account): void {
    const { details, accountSignature } = proto.ADVSignedDeviceIdentity.decode(required(node, "device-identity"))
    if (!details || !accountSignature || !uploaded || !Curve.verify(phone.state.creds.signedIdentityKey.public,
      Buffer.concat([WA_ADV_ACCOUNT_SIG_PREFIX, details, uploaded.bundle.identityKey.slice(1)]), accountSignature)) throw new Error("the account never signed for this device")
  }

  async function askAgain(phone: Phone, sender: Account, to: string, id: string): Promise<void> {
    const [registration, ...keys] = await phone.bundleNodes()
    const inGroup = to.endsWith("@g.us")
    sender.connection?.send({ tag: "receipt", attrs: {
      id, type: "retry", t: "1700000000", from: inGroup ? to : phone.jid,
      ...(inGroup ? { participant: phone.jid } : phone === sender.phone ? { recipient: to } : {}),
    }, content: [
      { tag: "retry", attrs: { count: "1", id, t: "1700000000", v: "1" } }, ...(registration ? [registration] : []), { tag: "keys", attrs: {}, content: keys },
    ] })
  }

  async function answer(node: BinaryNode, account: Account | undefined): Promise<BinaryNode[]> {
    const [child] = getAllBinaryNodeChildren(node)
    const query = `${node.attrs.xmlns} ${child?.tag}`
    if (failing.has(query)) return [{ tag: "error", attrs: { code: "500", text: "internal-server-error" } }]
    switch (query) {
      case "encrypt count": return [{ tag: "count", attrs: { value: String(account?.uploaded?.preKeys.length ?? 0) } }]
      case "encrypt registration": if (account) account.uploaded = readBundle(node); return []
      case "encrypt digest": return [{ tag: "digest", attrs: {} }]
      case "encrypt key": return [{ tag: "list", attrs: {}, content: await Promise.all(getBinaryNodeChildren(child, "user").map(({ attrs }) => keysFor(attrs.jid ?? ""))) }]
      case "w:m media_conn": return [{ tag: "media_conn", attrs: { auth: "fake", ttl: "3600" }, content: [{ tag: "host", attrs: { hostname: "127.0.0.1" } }] }]
      case "w:g2 participating": return [{ tag: "groups", attrs: {}, content: groups.filter(({ members }) => account && members.includes(account.person)).map(groupNode) }]
      case "w:g2 query": {
        const group = groups.find(({ id }) => id === node.attrs.to)
        return group ? [groupNode(group)] : [{ tag: "error", attrs: { code: "404", text: "item-not-found" } }]
      }
      case "usync usync": {
        const users = getBinaryNodeChildren(getBinaryNodeChild(child, "list"), "user").map(({ attrs: { jid = "" } }): BinaryNode => {
          const known = accountBy(jid)
          const ids = known?.uploaded ? [0, known.device.number] : [0]
          return { tag: "user", attrs: { jid }, content: [
            { tag: "devices", attrs: {}, content: [
              { tag: "device-list", attrs: {}, content: ids.map((id) => ({ tag: "device", attrs: { id: String(id), "key-index": "1" } })) },
            ] },
            ...(known ? [{ tag: "lid", attrs: { val: `${known.lid}@lid` } }] : []),
          ] }
        })
        return [{ tag: "usync", attrs: {}, content: [{ tag: "list", attrs: {}, content: users }] }]
      }
      default: return []
    }
  }

  /** What the phone does once the person has typed the code: agree on a secret with the new device, through the server. */
  async function finishCodeLink(iq: BinaryNode, link: Link): Promise<void> {
    const [stage] = getAllBinaryNodeChildren(iq)
    const bundle = required(stage, "link_code_pairing_wrapped_key_bundle")
    const companionIdentity = required(stage, "companion_identity_public")
    const account = accountBy(link.companion?.number ?? "")
    if (!link.ephemeral || !link.companion || !account) throw new Error("the code was never typed")
    const { signedIdentityKey } = account.phone.state.creds
    const shared = Curve.sharedKey(link.ephemeral.private, link.companion.wrapped)
    const bundleKey = hkdf(shared, 32, { salt: bundle.subarray(0, 32), info: "link_code_pairing_key_bundle_encryption_key" })
    const random = aesDecryptGCM(bundle.subarray(44), bundleKey, bundle.subarray(32, 44), NOTHING).subarray(64, 96)
    const secret = hkdf(Buffer.concat([shared, Curve.sharedKey(signedIdentityKey.private, companionIdentity), random]), 32, { info: "adv_secret" })
    acceptDevice(account, Buffer.from(secret), companionIdentity, link.send)
  }

  function acceptDevice({ phone, device }: Account, advSecret: Buffer, deviceIdentity: Uint8Array, send: Connection["send"]): void {
    const { signedIdentityKey } = phone.state.creds
    const details = proto.ADVDeviceIdentity.encode({ rawId: 1, timestamp: 1, keyIndex: 1 }).finish()
    const signed = proto.ADVSignedDeviceIdentity.encode({
      details, accountSignatureKey: signedIdentityKey.public,
      accountSignature: Curve.sign(signedIdentityKey.private, Buffer.concat([WA_ADV_ACCOUNT_SIG_PREFIX, details, deviceIdentity])),
    }).finish()
    send({ tag: "iq", attrs: { id: "pair-success", type: "set", from: S_WHATSAPP_NET }, content: [{ tag: "pair-success", attrs: {}, content: [
      { tag: "device-identity", attrs: {}, content: proto.ADVSignedDeviceIdentityHMAC.encode({ details: signed, hmac: hmacSign(signed, advSecret) }).finish() },
      { tag: "device", attrs: { jid: device.pn, lid: device.lid } }, { tag: "platform", attrs: { name: "android" } },
    ] }] })
  }

  /** A device's message, on its way to the phones and to the other account's device. */
  async function carry(node: BinaryNode, sender: Account): Promise<void> {
    const { to = "", id = "", participant, recipient } = node.attrs
    const verdict = answerMessage(node)
    if (verdict !== "nothing") sender.connection?.send({ tag: "ack", attrs: { class: "message", id, from: to, t: now(), ...verdict } })
    if (verdict !== "nothing" && verdict.error !== undefined) return
    if (JSON.stringify(node).includes(`"type":"pkmsg"`)) checkSignedDevice(node, sender)
    const group = groups.find((known) => known.id === to)
    // A message that was asked for again names the one it is for. One to the sender's own phone says whose chat it is in.
    const only = participant ?? (getBinaryNodeChild(node, "participants") ? undefined : to)
    const readers = (group ? group.members.map(accountOf) : [sender, accountBy(recipient ?? to)]).filter((account) => account !== undefined)
    for (const { phone } of readers) {
      if (only !== undefined && !group && accountBy(only)?.phone !== phone) continue
      if (participant !== undefined && accountBy(participant)?.phone !== phone) continue
      const peer = accountBy(recipient ?? to)
      const chat = group ? group.id : phone === sender.phone ? peer?.phone.number ?? "" : sender.phone.number
      if (!(await phone.receive(sender.device.lid, sender.person, chat, node))) await askAgain(phone, sender, group ? group.id : peer?.phone.jid ?? "", id)
      else if (phonesConfirm && phone !== sender.phone) {
        sender.deliver({ tag: "receipt", attrs: { id, t: now(), from: group ? group.id : phone.jid, ...(group ? { participant: phone.jid } : {}) } })
      }
    }
    // The other account's device gets its own copy.
    const body = getBinaryNodeChildren(node, "enc")
    for (const account of readers) {
      const copy = getBinaryNodeChildren(getBinaryNodeChild(node, "participants"), "to").find(({ attrs }) => attrs.jid === account.device.lid || attrs.jid === account.device.pn)
      if (account === sender || (!copy && !group) || participant !== undefined || only !== undefined) continue
      const address: Record<string, string> = group ? { from: group.id, participant: sender.device.lid, participant_pn: sender.phone.number, addressing_mode: "lid" }
        : { from: sender.device.pn, sender_lid: sender.phone.jid }
      const identityNode = getBinaryNodeChild(node, "device-identity")
      account.deliver({ tag: "message", attrs: { ...address, id, type: "text", t: now(), notify: "Someone" },
        content: [...getBinaryNodeChildren(copy, "enc"), ...body, ...(identityNode ? [identityNode] : [])] })
    }
  }

  async function handle(node: BinaryNode, { send, terminate }: Connection, account: Account | undefined): Promise<void> {
    received.add(Object.assign(node, { from: account?.person }))
    if ((node.tag === "receipt" || node.tag === "ack") && account) {
      account.waiting.delete(`${node.tag === "ack" ? node.attrs.class : "message"} ${node.attrs.id}`)
      onReceipt?.(node.attrs.id ?? "")
    }
    if (node.tag === "message" && account) await carry(node, account)
    if (node.tag === "receipt" && node.attrs.type === "retry" && account) {
      const author = accountBy(node.attrs.participant ?? node.attrs.to ?? "")
      // The other account's device can repeat nothing here; its message counts as gone.
      if (author) {
        await openSession(author.phone, account)
        const id = node.attrs.id ?? ""
        const { chat, content } = await author.phone.encryptAgain(account.device.lid, id, getBinaryNodeChild(node, "retry")?.attrs.count ?? "1")
        account.deliver(stanza(author.phone, account, chat, id, content, {}))
      }
    }
    if (node.tag !== "iq") return
    if (node.attrs.type === "result" && node.attrs.id === "pair-success") {
      send({ tag: "stream:error", attrs: { code: "515" } })
      return terminate()
    }
    if (node.attrs.type === "result") return
    const [child] = getAllBinaryNodeChildren(node)
    const content = await answer(node, account)
    if (child?.tag === "link_code_companion_reg" && child.attrs.stage === "companion_hello" && linking) {
      linking.companion = { wrapped: required(child, "link_code_pairing_wrapped_companion_ephemeral_pub"), number: child.attrs.jid ?? "" }
      content.push({ tag: "link_code_companion_reg", attrs: {}, content: [{ tag: "link_code_pairing_ref", attrs: {}, content: Buffer.from("ref") }] })
    }
    send({ tag: "iq", attrs: { id: node.attrs.id ?? "", type: "result", from: node.attrs.to ?? "" }, content })
    if (child?.attrs.stage === "companion_finish" && linking) await finishCodeLink(node, linking)
  }

  /** The account that logged in, if it was let in. */
  function greet(payload: proto.IClientPayload, current: Connection): Account | undefined {
    logins.push(payload)
    const { send, terminate } = current
    const reason = refusal(payload)
    if (reason !== undefined) {
      send({ tag: "failure", attrs: { reason, location: "fake" } })
      terminate()
      return
    }
    if (!payload.username) {
      linking = { registration: payload, send }
      const refs = Array.from({ length: 6 }, (_, index): BinaryNode => ({ tag: "ref", attrs: {}, content: Buffer.from(`ref-${index}`) }))
      send({ tag: "iq", attrs: { id: "pair-device", type: "set", from: S_WHATSAPP_NET }, content: [{ tag: "pair-device", attrs: {}, content: refs }] })
      return
    }
    const account = accountBy(String(payload.username))
    if (!account) throw new Error("login of an unknown account")
    account.connection = current
    send({ tag: "success", attrs: { t: now(), lid: account.device.lid } })
    const missed = [...account.waiting.values()]
    for (const [index, node] of missed.entries()) send({ ...node, attrs: { ...node.attrs, offline: String(index) } })
    if (!catchUpHeld) send({ tag: "ib", attrs: { from: S_WHATSAPP_NET }, content: [{ tag: "offline", attrs: { count: String(missed.length) } }] })
    return account
  }

  /** What the server makes of a phone's message for one device. */
  function stanza(author: Phone, reader: Account, chat: Chat, id: string, content: BinaryNode[], more: Record<string, string>, byNumber = false): BinaryNode {
    const { jid: lid, number: pn } = author
    const common = { id, type: "text", t: now(), notify: "Someone" }
    if ("group" in chat) return { tag: "message", attrs: { ...common, from: chat.group, participant: lid, participant_pn: pn, addressing_mode: "lid", ...more }, content }
    const own: Record<string, string> = reader.phone === author ? { recipient: byNumber ? `${chat.to.pn}@s.whatsapp.net` : `${chat.to.lid}@lid` } : {}
    return { tag: "message", attrs: { ...common, ...(byNumber ? { from: pn, sender_lid: lid } : { from: lid, sender_pn: pn }), ...own, ...more }, content }
  }

  /** The encrypted pictures, by their path. */
  const pictures = new Map<string, Uint8Array<ArrayBuffer>>()
  const fetched = new Log<string>()
  let answerPicture: (path: string) => Promise<Response> | undefined = () => undefined

  const server = Bun.serve<{ receive: (data: Buffer) => void; closed: () => void }>({
    port: 0, hostname: "127.0.0.1",
    fetch(request, self) {
      const { pathname } = new URL(request.url)
      if (pathname !== "/ws/chat") {
        fetched.add(pathname)
        const picture = pictures.get(pathname)
        return answerPicture(pathname) ?? new Response(picture ?? null, { status: picture ? 200 : 404 })
      }
      return self.upgrade(request, { data: { receive() {}, closed() {} } }) ? undefined : new Response(null, { status: 400 })
    },
    websocket: {
      open(ws) {
        let pending = NOTHING
        let started = false
        let account: Account | undefined
        let handshake: ReturnType<typeof answerHandshake> | undefined
        let transport: ReturnType<ReturnType<typeof answerHandshake>["finish"]> | undefined
        const ephemeral = Curve.generateKeyPair()
        const write = (data: Uint8Array): void => { ws.sendBinary(Buffer.concat([encodeBigEndian(data.length, 3), data])) }
        const current: Connection = {
          send: (node) => { if (transport && ws.readyState === 1) write(transport.seal(encodeBinaryNode(node))) },
          terminate: () => ws.close(),
        }
        async function frame(data: Buffer): Promise<void> {
          if (transport) return handle(await decodeBinaryNode(transport.open(data)), current, account)
          const { clientHello, clientFinish } = proto.HandshakeMessage.decode(data)
          if (clientHello?.ephemeral) {
            handshake = answerHandshake(clientHello.ephemeral)
            handshake.authenticate(ephemeral.public)
            handshake.mix(Curve.sharedKey(ephemeral.private, clientHello.ephemeral))
            const sealedIdentity = handshake.encrypt(identity.public)
            handshake.mix(Curve.sharedKey(identity.private, clientHello.ephemeral))
            write(proto.HandshakeMessage.encode({ serverHello: { ephemeral: ephemeral.public, static: sealedIdentity, payload: handshake.encrypt(certificates) } }).finish())
          } else if (clientFinish?.static && clientFinish.payload && handshake) {
            handshake.mix(Curve.sharedKey(ephemeral.private, handshake.decrypt(clientFinish.static)))
            const payload = proto.ClientPayload.decode(handshake.decrypt(clientFinish.payload))
            transport = handshake.finish()
            account = greet(payload, current)
          }
        }
        let working: Promise<void> = Promise.resolve()
        ws.data.receive = (data) => {
          working = working.then(async () => {
            pending = Buffer.concat([pending, data])
            if (!started) {
              pending = pending.subarray(NOISE_WA_HEADER.length)
              started = true
            }
            while (pending.length >= 3 && pending.length >= pending.readUIntBE(0, 3) + 3) {
              const size = pending.readUIntBE(0, 3)
              const next = Buffer.from(pending.subarray(3, size + 3))
              pending = pending.subarray(size + 3)
              await frame(next)
            }
          })
        }
        ws.data.closed = () => { if (account?.connection === current) account.connection = undefined }
      },
      message(ws, data) { ws.data.receive(Buffer.from(data)) },
      close(ws) { ws.data.closed() },
    },
  })

  type How = { readonly id: string; readonly withKey?: boolean; readonly byNumber?: boolean; readonly attrs?: Record<string, string> }
  return {
    received, logins, failing, fetched,
    /** What a phone's message says of a picture it has just uploaded. */
    async picture(content: Uint8Array, more: proto.Message.IImageMessage = {}): Promise<proto.IMessage> {
      const mediaKey = randomBytes(32)
      const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, "image")
      if (!macKey) throw new Error("no key for the picture")
      const cipher = createCipheriv("aes-256-cbc", cipherKey, iv)
      const sealed = Buffer.concat([cipher.update(content), cipher.final()])
      const directPath = `/v/picture-${pictures.size + 1}`
      pictures.set(directPath, new Uint8Array(Buffer.concat([sealed, createHmac("sha256", macKey).update(iv).update(sealed).digest().subarray(0, 10)])))
      return { imageMessage: { mimetype: "image/jpeg", mediaKey, directPath, url: `https://mmg.whatsapp.net${directPath}`, fileLength: content.length, ...more } }
    },
    /** Answer the request for a picture otherwise. */
    answerPictures(rule: typeof answerPicture): void { answerPicture = rule },
    phoneOf: (person: Person): Phone => accountOf(person).phone,
    environment: {
      FAKE_WHATSAPP_URL: `ws://127.0.0.1:${server.port}/ws/chat`, FAKE_WHATSAPP_ROOT_KEY: Buffer.from(root.public).toString("hex"),
      FAKE_WHATSAPP_MEDIA: `http://127.0.0.1:${server.port}`, FAKE_WHATSAPP_REVISION: String(options.revision ?? 1_060_000_000),
    },
    /**
     * A person writes on their phone, to a group or to the other person. It reaches every linked device that can see the
     * chat, the writer's own included, at once or when that device is back.
     */
    async write(author: Person, to: Group | Person, message: proto.IMessage, { id, withKey = true, byNumber = false, attrs = {} }: How): Promise<void> {
      const { phone } = accountOf(author)
      const chat: Chat = "members" in to ? { group: to.id } : { to }
      const readers = ("members" in to ? to.members : [author, to]).map(accountOf).filter(({ uploaded }) => uploaded)
      for (const reader of readers) {
        if (withKey) await openSession(phone, reader)
        reader.deliver(stanza(phone, reader, chat, id, await phone.encrypt(reader.device.lid, chat, id, message, withKey), attrs, byNumber))
      }
    },
    /** Anything else the server may send to a person's device. */
    send(person: Person, node: BinaryNode): void {
      const { connection } = accountOf(person)
      if (!connection) throw new Error("the device is not connected")
      connection.send(node)
    },
    /** Answer a login with this failure code. */
    refuseLogins(rule: typeof refusal): void { refusal = rule },
    /** Answer a device's message with these attributes too, or not at all. With an `error` it goes no further. */
    answerMessages(rule: typeof answerMessage): void { answerMessage = rule },
    /** Whether a phone tells the sending device that it has a message, at once or when that device is back. */
    confirmDeliveries(on: boolean): void { phonesConfirm = on },
    /** A person's number now belongs to this account. */
    giveNumberTo(person: Person, lid: string): void { accountOf(person).lid = lid },
    /** A device that logs in gets what it missed, but never hears that this was all. */
    holdCatchUp(held: boolean): void { catchUpHeld = held },
    /** Called the moment a device confirms a message, which then never comes again. */
    onConfirmed(rule: typeof onReceipt): void { onReceipt = rule },
    dropConnection(person: Person): void { accountOf(person).connection?.terminate() },
    /** The person types the code the new device shows into their phone. */
    async typeCode(code: string): Promise<void> {
      const account = accountBy(linking?.companion?.number ?? "")
      if (!linking?.companion || !account) throw new Error("no device asked for a code")
      const { wrapped } = linking.companion
      const ephemeral = await aesDecryptCTR(wrapped.subarray(48, 80), await derivePairingCodeKey(code, wrapped.subarray(0, 32)), wrapped.subarray(32, 48))
      linking.companion = { ...linking.companion, wrapped: ephemeral }
      linking.ephemeral = Curve.generateKeyPair() as { public: Buffer; private: Buffer }
      const salt = Buffer.alloc(32, 7)
      const iv = Buffer.alloc(16, 9)
      const sealed = aesEncryptCTR(linking.ephemeral.public, await derivePairingCodeKey(code, salt), iv)
      linking.send({ tag: "notification", attrs: { id: "code-typed", from: S_WHATSAPP_NET, type: "link_code_companion_reg", t: "1700000000" }, content: [
        { tag: "link_code_companion_reg", attrs: { stage: "primary_hello" }, content: [
          { tag: "link_code_pairing_wrapped_primary_ephemeral_pub", attrs: {}, content: Buffer.concat([salt, iv, sealed]) },
          { tag: "primary_identity_pub", attrs: {}, content: account.phone.state.creds.signedIdentityKey.public },
          { tag: "link_code_pairing_ref", attrs: {}, content: Buffer.from("ref") },
        ] },
      ] })
    },
    /** The person scans the QR code: it carries the device's identity and the secret that proves the phone accepted it. */
    scan(person: Person, qr: string): void {
      const [, , identityKey, secret] = qr.split("#")[1]?.split(",") ?? []
      if (!linking || !identityKey || !secret) throw new Error("not a linking code")
      acceptDevice(accountOf(person), Buffer.from(secret, "base64"), Buffer.from(identityKey, "base64"), linking.send)
    },
    async stop(): Promise<void> {
      await server.stop(true)
      rmSync(directory, { recursive: true, force: true })
    },
  }
}
