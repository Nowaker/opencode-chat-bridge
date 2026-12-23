/**
 * A local stand-in for WhatsApp's server and the phones behind it, complete enough to run the real Baileys library
 * against: the encrypted login, linking by code or QR, key, device and group lookups, and group messages that are
 * really encrypted and decrypted on both sides.
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  addTransactionCapability, aesDecryptCTR, aesDecryptGCM, aesEncryptCTR, aesEncryptGCM, Curve, decodeBinaryNode, DEFAULT_CONNECTION_CONFIG,
  derivePairingCodeKey, encodeBigEndian, encodeBinaryNode, encodeWAMessage, generateSignalPubKey, getAllBinaryNodeChildren, getBinaryNodeChild,
  getBinaryNodeChildBuffer, getBinaryNodeChildren, hkdf, hmacSign, KEY_BUNDLE_TYPE, NOISE_MODE, NOISE_WA_HEADER, proto,
  S_WHATSAPP_NET, sha256, unpadRandomMax16, useMultiFileAuthState, WA_ADV_ACCOUNT_SIG_PREFIX, xmppPreKey, xmppSignedPreKey,
} from "baileys"
import type { AuthenticationState, BinaryNode, SignalRepositoryWithLIDStore, SocketConfig } from "baileys"

const silent: SocketConfig["logger"] = { level: "silent", child: () => silent, trace() {}, debug() {}, info() {}, warn() {}, error() {} }
const NOTHING = Buffer.alloc(0)

export type Person = { readonly pn: string; readonly lid: string }
export type Group = { readonly id: string; readonly subject: string; members: Person[]; ephemeral?: number }
export type Read = { readonly group: string; readonly id: string; readonly message: proto.IMessage }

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

/** One person's phone: it holds its own keys, posts to groups and reads what reaches it. */
class Phone {
  readonly read = new Log<Read>()
  private nextPreKey = 1
  private readonly posts = new Map<string, { readonly group: string; readonly message: proto.IMessage }>()

  private constructor(readonly person: Person, readonly state: AuthenticationState, private repository: SignalRepositoryWithLIDStore) {}

  static async create(person: Person, directory: string): Promise<Phone> {
    const { state } = await useMultiFileAuthState(join(directory, person.lid))
    const keys = addTransactionCapability(state.keys, silent, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
    return new Phone(person, state, DEFAULT_CONNECTION_CONFIG.makeSignalRepository({ creds: state.creds, keys }, silent))
  }

  get jid(): string { return `${this.person.lid}@lid` }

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

  /** `withKey`: bring the sender key along, as a phone does the first time it posts to a new device. */
  async encrypt(device: string, group: string, id: string, message: proto.IMessage, withKey: boolean): Promise<BinaryNode[]> {
    this.posts.set(id, { group, message })
    const { ciphertext, senderKeyDistributionMessage } = await this.repository.encryptGroupMessage({ group, meId: this.jid, data: encodeWAMessage(message) })
    const enc: BinaryNode = { tag: "enc", attrs: { v: "2", type: "skmsg" }, content: ciphertext }
    if (!withKey) return [enc]
    const key = encodeWAMessage({ senderKeyDistributionMessage: { groupId: group, axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage } })
    const sealed = await this.repository.encryptMessage({ jid: device, data: key })
    return [{ tag: "enc", attrs: { v: "2", type: sealed.type }, content: sealed.ciphertext }, enc]
  }

  /** The same post again, for the one device that could not read it. */
  async encryptAgain(device: string, id: string, count: string): Promise<{ readonly group: string; readonly content: BinaryNode[] }> {
    const post = this.posts.get(id)
    if (!post) throw new Error(`no post ${id} to repeat`)
    const key = await this.repository.getSenderKeyDistributionMessage({ group: post.group, meId: this.jid })
    const data = encodeWAMessage({ ...post.message, senderKeyDistributionMessage: { groupId: post.group, axolotlSenderKeyDistributionMessage: key } })
    const { type, ciphertext } = await this.repository.encryptMessage({ jid: device, data })
    return { group: post.group, content: [{ tag: "enc", attrs: { v: "2", type, count }, content: ciphertext }] }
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

  /** False when the phone can't decrypt it, and then asks for it again. */
  async receive(author: string, group: string, node: BinaryNode): Promise<boolean> {
    const key = getBinaryNodeChild(getBinaryNodeChildren(getBinaryNodeChild(node, "participants"), "to").find(({ attrs }) => attrs.jid === this.jid), "enc")
    const body = getBinaryNodeChild(node, "enc")
    if (!body) throw new Error("message without a body")
    try {
      if (key) await this.open(author, group, key)
      this.read.add({ group, id: node.attrs.id ?? "", message: await this.open(author, group, body) })
      return true
    } catch (error) {
      if (!(error instanceof Error)) throw error
      return false
    }
  }
}

type Connection = { readonly send: (node: BinaryNode) => void; readonly terminate: () => void }

export async function fakeWhatsApp(owner: Person, others: readonly Person[], groups: readonly Group[], options: { readonly revision?: number } = {}) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "fake-wa-")))
  const phones = new Map<string, Phone>()
  for (const person of [owner, ...others]) phones.set(`${person.lid}@lid`, await Phone.create(person, directory))
  const phoneOf = (person: Person): Phone => {
    const phone = phones.get(`${person.lid}@lid`)
    if (!phone) throw new Error("no such phone")
    return phone
  }
  const ownerPhone = phoneOf(owner)
  const device = { number: 4, pn: `${owner.pn}:4@s.whatsapp.net`, lid: `${owner.lid}:4@lid` }

  const [root, intermediate, identity] = [Curve.generateKeyPair(), Curve.generateKeyPair(), Curve.generateKeyPair()]
  const certify = (signer: Uint8Array, details: proto.CertChain.NoiseCertificate.IDetails) => {
    const body = proto.CertChain.NoiseCertificate.Details.encode(details).finish()
    return { details: body, signature: Curve.sign(signer, body) }
  }
  const certificates = proto.CertChain.encode({
    intermediate: certify(root.private, { serial: 1, issuerSerial: 0, key: intermediate.public }),
    leaf: certify(intermediate.private, { serial: 2, issuerSerial: 1, key: identity.public }),
  }).finish()

  const received = new Log<BinaryNode>()
  const logins: proto.IClientPayload[] = []
  const failing = new Set<string>()
  let connection: Connection | undefined
  let uploaded: ReturnType<typeof readBundle> | undefined
  let refusal: (login: proto.IClientPayload) => string | undefined = () => undefined
  let linking: { readonly registration: proto.IClientPayload; readonly send: Connection["send"]; ephemeral?: { public: Buffer; private: Buffer }; companion?: { wrapped: Buffer; number: string } } | undefined

  function groupNode({ id, subject, members, ephemeral }: Group): BinaryNode {
    const content: BinaryNode[] = members.map(({ pn, lid }) => ({ tag: "participant", attrs: { jid: `${lid}@lid`, phone_number: `${pn}@s.whatsapp.net` } }))
    if (ephemeral) content.push({ tag: "ephemeral", attrs: { expiration: String(ephemeral) } })
    return { tag: "group", attrs: { id: id.split("@")[0] ?? "", subject, addressing_mode: "lid", size: String(members.length), creation: "1700000000", s_t: "1700000000" }, content }
  }

  async function keysFor(jid: string): Promise<BinaryNode> {
    const phone = phones.get(jid)
    if (phone) return { tag: "user", attrs: { jid }, content: await phone.bundleNodes() }
    const preKey = uploaded?.preKeys.shift()
    if (jid !== device.lid || !uploaded || !preKey) throw new Error("keys requested for an unknown device")
    const { registrationId, identityKey, signedPreKey } = uploaded.bundle
    const part = (tag: string, id: number, value: Uint8Array, more: BinaryNode[] = []): BinaryNode =>
      ({ tag, attrs: {}, content: [{ tag: "id", attrs: {}, content: encodeBigEndian(id, 3) }, { tag: "value", attrs: {}, content: value.slice(1) }, ...more] })
    return { tag: "user", attrs: { jid }, content: [
      { tag: "registration", attrs: {}, content: encodeBigEndian(registrationId) }, { tag: "identity", attrs: {}, content: identityKey.slice(1) },
      part("key", preKey.keyId, preKey.publicKey),
      part("skey", signedPreKey.keyId, signedPreKey.publicKey, [{ tag: "signature", attrs: {}, content: signedPreKey.signature }]),
    ] }
  }

  async function openSession(phone: Phone): Promise<void> {
    const node = await keysFor(device.lid)
    const { bundle } = readBundle(node)
    const preKey = getBinaryNodeChild(node, "key")
    await phone.openSession(device.lid, { ...bundle, preKey: { keyId: keyId(preKey), publicKey: generateSignalPubKey(required(preKey, "value")) } })
  }

  /** A phone reads what a new device sends only if the account signed for that device. */
  function checkSignedDevice(node: BinaryNode): void {
    const { details, accountSignature } = proto.ADVSignedDeviceIdentity.decode(required(node, "device-identity"))
    if (!details || !accountSignature || !uploaded || !Curve.verify(ownerPhone.state.creds.signedIdentityKey.public,
      Buffer.concat([WA_ADV_ACCOUNT_SIG_PREFIX, details, uploaded.bundle.identityKey.slice(1)]), accountSignature)) throw new Error("the account never signed for this device")
  }

  async function askAgain(phone: Phone, group: string, id: string): Promise<BinaryNode> {
    const [registration, ...keys] = await phone.bundleNodes()
    return { tag: "receipt", attrs: { id, type: "retry", from: group, participant: phone.jid, t: "1700000000" }, content: [
      { tag: "retry", attrs: { count: "1", id, t: "1700000000", v: "1" } }, ...(registration ? [registration] : []), { tag: "keys", attrs: {}, content: keys },
    ] }
  }

  async function answer(node: BinaryNode): Promise<BinaryNode[]> {
    const [child] = getAllBinaryNodeChildren(node)
    const query = `${node.attrs.xmlns} ${child?.tag}`
    if (failing.has(query)) return [{ tag: "error", attrs: { code: "500", text: "internal-server-error" } }]
    switch (query) {
      case "encrypt count": return [{ tag: "count", attrs: { value: String(uploaded?.preKeys.length ?? 0) } }]
      case "encrypt registration": uploaded = readBundle(node); return []
      case "encrypt digest": return [{ tag: "digest", attrs: {} }]
      case "encrypt key": return [{ tag: "list", attrs: {}, content: await Promise.all(getBinaryNodeChildren(child, "user").map(({ attrs }) => keysFor(attrs.jid ?? ""))) }]
      case "w:m media_conn": return [{ tag: "media_conn", attrs: { auth: "fake", ttl: "3600" }, content: [{ tag: "host", attrs: { hostname: "127.0.0.1" } }] }]
      case "w:g2 participating": return [{ tag: "groups", attrs: {}, content: groups.map(groupNode) }]
      case "w:g2 query": {
        const group = groups.find(({ id }) => id === node.attrs.to)
        return group ? [groupNode(group)] : [{ tag: "error", attrs: { code: "404", text: "item-not-found" } }]
      }
      case "usync usync": {
        const users = getBinaryNodeChildren(getBinaryNodeChild(child, "list"), "user").map(({ attrs }): BinaryNode => {
          const ids = attrs.jid === ownerPhone.jid ? [0, device.number] : [0]
          return { tag: "user", attrs: { jid: attrs.jid ?? "" }, content: [{ tag: "devices", attrs: {}, content: [
            { tag: "device-list", attrs: {}, content: ids.map((id) => ({ tag: "device", attrs: { id: String(id), "key-index": "1" } })) },
          ] }] }
        })
        return [{ tag: "usync", attrs: {}, content: [{ tag: "list", attrs: {}, content: users }] }]
      }
      default: return []
    }
  }

  /** What the phone does once the person has typed the code: agree on a secret with the new device, through the server. */
  async function finishCodeLink(iq: BinaryNode, link: NonNullable<typeof linking>): Promise<void> {
    const [stage] = getAllBinaryNodeChildren(iq)
    const bundle = required(stage, "link_code_pairing_wrapped_key_bundle")
    const companionIdentity = required(stage, "companion_identity_public")
    if (!link.ephemeral || !link.companion) throw new Error("the code was never typed")
    const { signedIdentityKey } = ownerPhone.state.creds
    const shared = Curve.sharedKey(link.ephemeral.private, link.companion.wrapped)
    const bundleKey = hkdf(shared, 32, { salt: bundle.subarray(0, 32), info: "link_code_pairing_key_bundle_encryption_key" })
    const random = aesDecryptGCM(bundle.subarray(44), bundleKey, bundle.subarray(32, 44), NOTHING).subarray(64, 96)
    const secret = hkdf(Buffer.concat([shared, Curve.sharedKey(signedIdentityKey.private, companionIdentity), random]), 32, { info: "adv_secret" })
    acceptDevice(Buffer.from(secret), companionIdentity, link.send)
  }

  function acceptDevice(advSecret: Buffer, deviceIdentity: Uint8Array, send: Connection["send"]): void {
    const { signedIdentityKey } = ownerPhone.state.creds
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

  async function handle(node: BinaryNode, { send, terminate }: Connection): Promise<void> {
    received.add(node)
    if (node.tag === "message") {
      const { to: group = "", id = "", participant } = node.attrs
      send({ tag: "ack", attrs: { class: "message", id, from: group, t: String(Math.floor(Date.now() / 1000)) } })
      if (JSON.stringify(node).includes(`"type":"pkmsg"`)) checkSignedDevice(node)
      for (const phone of (groups.find((known) => known.id === group)?.members ?? []).map(phoneOf)) {
        if (participant !== undefined && participant !== phone.jid) continue
        if (!(await phone.receive(device.lid, group, node))) send(await askAgain(phone, group, id))
      }
    }
    if (node.tag === "receipt" && node.attrs.type === "retry") {
      const author = phones.get(node.attrs.participant ?? "")
      if (author) {
        await openSession(author)
        const { group, content } = await author.encryptAgain(device.lid, node.attrs.id ?? "", getBinaryNodeChild(node, "retry")?.attrs.count ?? "1")
        deliver(author, group, node.attrs.id ?? "", content)
      }
    }
    if (node.tag !== "iq") return
    if (node.attrs.type === "result" && node.attrs.id === "pair-success") {
      send({ tag: "stream:error", attrs: { code: "515" } })
      return terminate()
    }
    if (node.attrs.type === "result") return
    const [child] = getAllBinaryNodeChildren(node)
    const content = await answer(node)
    if (child?.tag === "link_code_companion_reg" && child.attrs.stage === "companion_hello" && linking) {
      linking.companion = { wrapped: required(child, "link_code_pairing_wrapped_companion_ephemeral_pub"), number: child.attrs.jid ?? "" }
      content.push({ tag: "link_code_companion_reg", attrs: {}, content: [{ tag: "link_code_pairing_ref", attrs: {}, content: Buffer.from("ref") }] })
    }
    send({ tag: "iq", attrs: { id: node.attrs.id ?? "", type: "result", from: node.attrs.to ?? "" }, content })
    if (child?.attrs.stage === "companion_finish" && linking) await finishCodeLink(node, linking)
  }

  function greet(payload: proto.IClientPayload, current: Connection): void {
    logins.push(payload)
    const { send, terminate } = current
    const reason = refusal(payload)
    if (reason !== undefined) {
      send({ tag: "failure", attrs: { reason, location: "fake" } })
      return terminate()
    }
    if (!payload.username) {
      linking = { registration: payload, send }
      const refs = Array.from({ length: 6 }, (_, index): BinaryNode => ({ tag: "ref", attrs: {}, content: Buffer.from(`ref-${index}`) }))
      return send({ tag: "iq", attrs: { id: "pair-device", type: "set", from: S_WHATSAPP_NET }, content: [{ tag: "pair-device", attrs: {}, content: refs }] })
    }
    connection = current
    send({ tag: "success", attrs: { t: String(Math.floor(Date.now() / 1000)), lid: device.lid } })
    send({ tag: "ib", attrs: { from: S_WHATSAPP_NET }, content: [{ tag: "offline", attrs: { count: "0" } }] })
  }

  function deliver(author: Phone, group: string, id: string, content: BinaryNode[], more: Record<string, string> = {}): void {
    if (!connection) throw new Error("the device is not connected")
    connection.send({ tag: "message", attrs: {
      from: group, id, type: "text", t: String(Math.floor(Date.now() / 1000)), participant: author.jid,
      participant_pn: `${author.person.pn}@s.whatsapp.net`, addressing_mode: "lid", notify: "Someone", ...more,
    }, content })
  }

  const server = Bun.serve<{ receive: (data: Buffer) => void; closed: () => void }>({
    port: 0, hostname: "127.0.0.1",
    fetch(request, self) {
      return self.upgrade(request, { data: { receive() {}, closed() {} } }) ? undefined : new Response(null, { status: 400 })
    },
    websocket: {
      open(ws) {
        let pending = NOTHING
        let started = false
        let handshake: ReturnType<typeof answerHandshake> | undefined
        let transport: ReturnType<ReturnType<typeof answerHandshake>["finish"]> | undefined
        const ephemeral = Curve.generateKeyPair()
        const write = (data: Uint8Array): void => { ws.sendBinary(Buffer.concat([encodeBigEndian(data.length, 3), data])) }
        const current: Connection = {
          send: (node) => { if (transport && ws.readyState === 1) write(transport.seal(encodeBinaryNode(node))) },
          terminate: () => ws.close(),
        }
        async function frame(data: Buffer): Promise<void> {
          if (transport) return handle(await decodeBinaryNode(transport.open(data)), current)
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
            greet(payload, current)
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
        ws.data.closed = () => { if (connection === current) connection = undefined }
      },
      message(ws, data) { ws.data.receive(Buffer.from(data)) },
      close(ws) { ws.data.closed() },
    },
  })

  return {
    received, logins, failing, owner: ownerPhone, phoneOf,
    environment: {
      FAKE_WHATSAPP_URL: `ws://127.0.0.1:${server.port}/ws/chat`, FAKE_WHATSAPP_ROOT_KEY: Buffer.from(root.public).toString("hex"),
      FAKE_WHATSAPP_REVISION: String(options.revision ?? 1_060_000_000),
    },
    async post(author: Person, group: Group, message: proto.IMessage, more: { readonly id: string; readonly withKey?: boolean; readonly attrs?: Record<string, string> }): Promise<void> {
      const phone = phoneOf(author)
      if (more.withKey !== false) await openSession(phone)
      deliver(phone, group.id, more.id, await phone.encrypt(device.lid, group.id, more.id, message, more.withKey !== false), more.attrs)
    },
    send(node: BinaryNode): void {
      if (!connection) throw new Error("the device is not connected")
      connection.send(node)
    },
    /** Answer a login with this failure code. */
    refuseLogins(rule: typeof refusal): void { refusal = rule },
    dropConnection(): void { connection?.terminate() },
    /** The person types the code the new device shows into their phone. */
    async typeCode(code: string): Promise<void> {
      if (!linking?.companion) throw new Error("no device asked for a code")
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
          { tag: "primary_identity_pub", attrs: {}, content: ownerPhone.state.creds.signedIdentityKey.public },
          { tag: "link_code_pairing_ref", attrs: {}, content: Buffer.from("ref") },
        ] },
      ] })
    },
    /** The person scans the QR code: it carries the device's identity and the secret that proves the phone accepted it. */
    scan(qr: string): void {
      const [, , identityKey, secret] = qr.split("#")[1]?.split(",") ?? []
      if (!linking || !identityKey || !secret) throw new Error("not a linking code")
      acceptDevice(Buffer.from(secret, "base64"), Buffer.from(identityKey, "base64"), linking.send)
    },
    async stop(): Promise<void> {
      await server.stop(true)
      rmSync(directory, { recursive: true, force: true })
    },
  }
}
