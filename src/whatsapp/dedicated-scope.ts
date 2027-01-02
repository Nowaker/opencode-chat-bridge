import { normalizeMessageContent, proto } from "baileys"
import type { Contact, GroupMetadata, WAMessage } from "baileys"
import { isRecord } from "../otp/guards"
import { DEFAULT_AI_PREFIX, WHATSAPP_MAX_MESSAGE_LENGTH } from "../whatsapp-format"
import { canonicalAccountJid, groupOf } from "./dedicated-config"
import type { DedicatedConfig, DeviceGroup } from "./dedicated-config"

/** Every id one account goes by: its number and its LID. */
export type Aliases = ReadonlySet<string>
export type DeviceChats = Pick<DedicatedConfig, "personJid" | "personLid" | "group" | "notes">

export function providerMessageId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value)
}

function contactAliases(contact: Contact): Aliases | undefined {
  const primary = canonicalAccountJid(contact.id)
  const lid = canonicalAccountJid(contact.lid)
  const pn = canonicalAccountJid(contact.phoneNumber)
  if (!primary || (contact.lid !== undefined && !lid?.endsWith("@lid")) ||
      (contact.phoneNumber !== undefined && !pn?.endsWith("@s.whatsapp.net"))) return
  const other = primary.endsWith("@lid") ? lid : pn
  if (other && other !== primary) return
  return new Set([primary, ...(lid ? [lid] : []), ...(pn ? [pn] : [])])
}

/** Alias authority comes only from bound socket identity, never the incoming stanza. */
export function bindOwner(user: Contact | undefined, ownerJid: string): Aliases | undefined {
  const aliases = user && contactAliases(user)
  return aliases?.has(ownerJid) ? aliases : undefined
}

export function personAliases({ personJid, personLid }: Pick<DeviceChats, "personJid" | "personLid">): Aliases {
  return new Set([personJid, personLid])
}

/**
 * Whether an ordinary group holds all of these accounts and nobody else. WhatsApp can list one account twice, under a
 * number that is no longer active and under its LID.
 */
export function holdsExactly(metadata: GroupMetadata, accounts: readonly Aliases[]): boolean {
  const { participants, size } = metadata
  if (metadata.isCommunity || metadata.isCommunityAnnounce || (size ?? participants.length) > participants.length) return false
  const found = participants.map((participant) => {
    const aliases = contactAliases(participant)
    return aliases && accounts.find((account) => [...aliases].every((jid) => account.has(jid)))
  })
  return !found.includes(undefined) && accounts.every((account) => found.includes(account))
}

/** Who has to be in the group, and nobody else. */
export function groupMembers({ reads }: DeviceGroup, owner: Aliases, person: Aliases): readonly Aliases[] {
  return reads === "account" ? [owner] : [owner, person]
}

type Content = NonNullable<ReturnType<typeof normalizeMessageContent>>
const TYPES_WITHOUT_TEXT: Partial<Record<keyof Content, string>> = {
  imageMessage: "picture", videoMessage: "video", ptvMessage: "video message", stickerMessage: "sticker", lottieStickerMessage: "sticker",
  albumMessage: "album", documentMessage: "file", contactMessage: "contact", contactsArrayMessage: "contacts", locationMessage: "location",
  liveLocationMessage: "live location", eventMessage: "event", pollCreationMessage: "poll", pollCreationMessageV2: "poll", pollCreationMessageV3: "poll",
}
/** What comes along with a message: the first one in a group, for example, brings its sender's key. */
const NOT_CONTENT = new Set(["messageContextInfo", "senderKeyDistributionMessage", "fastRatchetKeySenderKeyDistributionMessage"])
/** What WhatsApp sends as a message and nobody wrote: an edit or deletion, a vote, a pin. */
const NOT_WRITTEN = new Set<keyof Content>([
  "protocolMessage", "reactionMessage", "encReactionMessage", "pollUpdateMessage", "pinInChatMessage", "keepInChatMessage",
  "encEventResponseMessage", "secretEncryptedMessage", "call",
])

type Written = {
  /** What the person typed, if anything, also below a picture. */
  readonly typed: string
  /** What came with it or in its place and isn't passed on. */
  readonly other: string | undefined
  readonly context: proto.IContextInfo | undefined
}

function withheld(name: string, seconds?: unknown): string {
  const length = typeof seconds === "number" && seconds > 0 ? `, ${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}` : ""
  return `(${name}${length}; its content isn't passed on)`
}

/** What is passed on as a picture, and the ending its file gets. WhatsApp sends nearly every one as a JPEG. */
export const PICTURE_ENDINGS: Readonly<Record<string, string>> = {
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/heic": "heic", "image/heif": "heif",
}
export const MAX_PICTURE_BYTES = 10 * 1024 * 1024
/** Where WhatsApp has a picture, and the key only its message holds. */
export type PictureSource = { readonly url?: string; readonly directPath?: string; readonly mediaKey: string; readonly mimeType: string }

const PICTURE = "(picture)"
const TOO_BIG = `(picture; it is larger than ${MAX_PICTURE_BYTES / 1024 / 1024} MB, so it isn't passed on)`

/** A picture in the notes group: what to say of it as long as it isn't here, and where to fetch it. */
function notedPicture({ mimetype, fileLength, mediaKey, url, directPath }: proto.Message.IImageMessage): { readonly other: string; readonly source?: PictureSource } {
  const mimeType = mimetype?.split(";")[0]?.trim().toLowerCase() ?? ""
  if (mimeType && !Object.hasOwn(PICTURE_ENDINGS, mimeType)) return { other: withheld("file") }
  if (Number(fileLength ?? 0) > MAX_PICTURE_BYTES) return { other: TOO_BIG }
  const other = "(picture; it couldn't be fetched)"
  if (!mimeType || !mediaKey?.length || (!url && !directPath)) return { other }
  return { other, source: { mimeType, mediaKey: Buffer.from(mediaKey).toString("base64"), ...(url && { url }), ...(directPath && { directPath }) } }
}

function written(message: WAMessage["message"]): Written | undefined {
  const content = normalizeMessageContent(message)
  const type = content && Object.keys(content).find((key): key is keyof Content => !NOT_CONTENT.has(key))
  if (!content || !type || NOT_WRITTEN.has(type)) return
  if (type === "conversation") return { typed: content.conversation ?? "", other: undefined, context: undefined }
  const body = content[type]
  const context = isRecord(body) && isRecord(body.contextInfo) ? body.contextInfo as proto.IContextInfo : undefined
  // Only what was typed: a link preview's title and description come from the web page.
  if (type === "extendedTextMessage") return { typed: content.extendedTextMessage?.text ?? "", other: undefined, context }
  const name = type === "audioMessage" ? (content.audioMessage?.ptt ? "voice message" : "audio") : TYPES_WITHOUT_TEXT[type] ?? "message of another kind"
  const caption = isRecord(body) && typeof body.caption === "string" ? body.caption : ""
  return { typed: caption, other: withheld(name, isRecord(body) ? body.seconds : undefined), context }
}

/** The relay refuses a text over 32,000 characters. The rest is for the note that this one was cut or forwarded. */
const MAX_INBOUND_LENGTH = 31_900
/** As JSON. The relay refuses a request over 64 KiB, and most scripts take two or three bytes a letter. */
const MAX_INBOUND_BYTES = 60_000

function bounded(text: string): string {
  const clean = text.replaceAll("\0", "").trim()
  const bytes = (value: string): number => Buffer.byteLength(JSON.stringify(value))
  let kept = clean.slice(0, MAX_INBOUND_LENGTH)
  while (bytes(kept) > MAX_INBOUND_BYTES) kept = kept.slice(0, Math.floor(kept.length * Math.min(0.95, MAX_INBOUND_BYTES / bytes(kept))))
  return kept === clean ? clean : `${kept.replace(/[\uD800-\uDBFF]$/, "")}\n(cut here; the whole message has ${clean.length} characters)`
}

/** The start of a message, on one line. */
function excerpt(text: string): string {
  const line = text.replace(/\s+/gu, " ").trim()
  return line.length > 200 ? `${line.slice(0, 200).replace(/[\uD800-\uDBFF]$/, "")}…` : line
}

/** A note as the AI gets it. One that answers an earlier note says which, because nobody else knows that one's id. */
export function noteText({ text, typed, forwarded, reply }: Pick<Extract<Observed, { readonly kind: "message" }>, "text" | "typed" | "forwarded" | "reply">, toAi: boolean): string {
  // Nothing may vanish here, so a trigger alone stays one.
  const said = text || typed.trim()
  const earlier = reply?.quoted && !toAi ? `(in reply to "${excerpt(reply.quoted)}") ` : ""
  return said && `${forwarded ? "(forwarded) " : ""}${earlier.length + said.length > MAX_INBOUND_LENGTH ? "" : earlier}${said}`
}

/** Who wrote where. `participant` is the id the writer had on the wire. */
type Place = { readonly chat: string; readonly writer: "person" | "owner"; readonly participant: string }

type Event = Place & { readonly eventId: string; readonly postedAt: number }
export type Observed =
  | (Event & { readonly kind: "unreadable" })
  | (Event & { readonly kind: "reaction"; readonly emoji: string; readonly target: string })
  /** Another device of this kind wrote it, on the person's or the owner's account. */
  | (Event & { readonly kind: "ai" })
  | (Event & {
    readonly kind: "message"
    readonly typed: string
    /** What the AI gets, without the trigger. Empty when nothing is left. */
    readonly text: string
    readonly command: boolean
    readonly forwarded: boolean
    /** `quoted`: what the other message said, as the writer's phone repeats it. */
    readonly reply: { readonly eventId: string; readonly toAi: boolean; readonly quoted: string } | undefined
    /** Notes group only: a picture to fetch. `text` is what to say when that fails. */
    readonly picture: { readonly source: PictureSource; readonly fetched: string; readonly tooBig: string } | undefined
  })

function place({ key }: WAMessage, owner: Aliases, chats: DeviceChats): Place | undefined {
  const { personJid } = chats
  const person = personAliases(chats)
  const remote = canonicalAccountJid(key.remoteJid)
  if (remote && person.has(remote)) {
    if (key.fromMe) return { chat: personJid, writer: "owner", participant: personJid }
    // The server names the sender's other id too. One that isn't the person's makes the sender somebody else.
    const alternative = canonicalAccountJid(key.remoteJidAlt)
    if (key.remoteJidAlt && (!alternative || !person.has(alternative))) return
    return { chat: personJid, writer: "person", participant: remote }
  }
  const group = key.remoteJid ? groupOf(chats, key.remoteJid) : undefined
  if (!group) return
  const participant = canonicalAccountJid(key.participant)
  const known = [owner, person].find((account) => participant && account.has(participant))
  const alternative = canonicalAccountJid(key.participantAlt)
  if (!participant || !known || (known === owner) !== (key.fromMe === true) || (key.participantAlt && (!alternative || !known.has(alternative)))) return
  return { chat: group.jid, writer: known === owner ? "owner" : "person", participant }
}

/** What a message is, if it was written in one of this device's chats by one of the two people. Anything else is nothing. */
export function observe(message: WAMessage, owner: Aliases, chats: DeviceChats): Observed | undefined {
  const { key, messageTimestamp } = message
  const at = place(message, owner, chats)
  const seconds = typeof messageTimestamp === "number" ? messageTimestamp : messageTimestamp?.toNumber()
  if (!at || !providerMessageId(key.id) || seconds === undefined || !Number.isSafeInteger(seconds) || seconds <= 0) return
  const event = { ...at, eventId: key.id, postedAt: seconds * 1_000 }
  if (message.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT) return { ...event, kind: "unreadable" }
  const reaction = normalizeMessageContent(message.message)?.reactionMessage
  if (reaction) {
    const target = reaction.key?.id
    return reaction.text && providerMessageId(target) ? { ...event, kind: "reaction", emoji: reaction.text, target } : undefined
  }
  const isNote = at.chat === chats.notes?.jid
  const { albumMessage, imageMessage } = isNote ? normalizeMessageContent(message.message) ?? {} : {}
  // An album only announces its pictures, and each of them comes as a message of its own.
  if (albumMessage) return
  // WhatsApp shows these on the phone only.
  const content = key.isViewOnce && !message.message ? { typed: "", other: withheld("view-once message"), context: undefined } : written(message.message)
  if (!content) return
  const { typed, context } = content
  const picture = imageMessage ? notedPicture(imageMessage) : undefined
  const other = picture?.other ?? content.other
  const forwarded = context?.isForwarded === true
  // No AI message is sent as a forwarded one. In the notes group its owner can pass one on as a note.
  if (typed.startsWith(DEFAULT_AI_PREFIX) && !(forwarded && isNote)) return { ...event, kind: "ai" }
  // A reply from elsewhere, for one to somebody's status, names the chat its parent is in.
  const parent = context?.stanzaId && !context.remoteJid && providerMessageId(context.stanzaId) ? context.stanzaId : undefined
  const quoted = parent === undefined ? undefined : written(context?.quotedMessage)
  const command = /^!oc(?:\s|$)/iu.test(typed)
  const textWith = (more: string): string => bounded([command ? typed.slice(3) : typed, more].map((part) => part.trim()).filter(Boolean).join("\n"))
  return {
    ...event, kind: "message", typed: typed || (picture?.source ? PICTURE : other) || "", command, forwarded, text: textWith(other ?? ""),
    picture: picture?.source && { source: picture.source, fetched: textWith("") || PICTURE, tooBig: textWith(TOO_BIG) },
    reply: parent === undefined ? undefined : { eventId: parent, toAi: quoted?.typed.startsWith(DEFAULT_AI_PREFIX) === true, quoted: quoted?.typed || quoted?.other || "" },
  }
}

export const AI_MESSAGE_BODY_LIMIT = WHATSAPP_MAX_MESSAGE_LENGTH - DEFAULT_AI_PREFIX.length

export function oneAiMessage(value: string): string | undefined {
  const normalized = value.trim()
  const content = normalized.startsWith(DEFAULT_AI_PREFIX) ? normalized.slice(DEFAULT_AI_PREFIX.length).trimStart() : normalized
  if (!content || content === DEFAULT_AI_PREFIX.trim() || content.includes("\0")) return
  const body = content.slice(0, AI_MESSAGE_BODY_LIMIT).replace(/[\uD800-\uDBFF]$/, "")
  if (body) return `${DEFAULT_AI_PREFIX}${body}`
}
