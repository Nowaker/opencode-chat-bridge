import type { BaileysEventMap, Contact, GroupMetadata, WAMessage } from "baileys"
import type { InboundRequest } from "../relay/types"
import { DEFAULT_AI_PREFIX, WHATSAPP_MAX_MESSAGE_LENGTH } from "../whatsapp-format"
import { canonicalAccountJid } from "./dedicated-config"
import type { AllowedPerson, DedicatedConfig, FamilyConfig } from "./dedicated-config"

export const REPLY_WINDOW_MS = 600_000
const MAX_INBOUND_LENGTH = 32_000
export type Upsert = BaileysEventMap["messages.upsert"]

export type AiScope = Pick<DedicatedConfig, "ownerJid" | "aiGroupJid" | "people">
export type BoundOwner = ReadonlySet<string>
export type LiveScope = {
  readonly route: AiScope
  readonly owner: BoundOwner
  readonly liveSince: number
}

export type AiParent = {
  readonly eventId: string
  readonly groupJid: string
  readonly participantJid: string
  readonly postedAt: number
  readonly replyBy: number
  readonly quotedText: string
}

export function providerMessageId(value: unknown): value is string {
  return typeof value === "string" && value === value.trim() && /^[A-Za-z0-9_-]{1,128}$/.test(value)
}

export function contactAliases(contact: Contact): BoundOwner | undefined {
  const primary = canonicalAccountJid(contact.id)
  const lid = canonicalAccountJid(contact.lid)
  const pn = canonicalAccountJid(contact.phoneNumber)
  if (!primary || (contact.lid !== undefined && !lid?.endsWith("@lid")) ||
      (contact.phoneNumber !== undefined && !pn?.endsWith("@s.whatsapp.net"))) return
  const other = primary.endsWith("@lid") ? lid : pn
  if (other && other !== primary) return
  return new Set([primary, ...(lid ? [lid] : []), ...(pn ? [pn] : [])])
}

export function personForParticipant(people: AiScope["people"], owner: BoundOwner, participant: string): AllowedPerson | undefined {
  return people?.find(({ jids }) => jids.includes(participant) && !jids.some((jid) => owner.has(jid)))
}

/** Alias authority comes only from bound socket identity, never the incoming stanza. */
export function bindOwner(user: Contact | undefined, ownerJid: string): BoundOwner | undefined {
  const aliases = user && contactAliases(user)
  return aliases?.has(ownerJid) ? aliases : undefined
}

export function familyRosterMatches(metadata: GroupMetadata, family: FamilyConfig, owner: BoundOwner): boolean {
  if (metadata.id !== family.groupJid || metadata.isCommunity || metadata.isCommunityAnnounce ||
      metadata.size !== 2 || metadata.participants.length !== 2 || owner.has(family.memberJid)) return false
  const aliases = metadata.participants.map(contactAliases)
  const [left, right] = aliases
  if (!left || !right || [...left].some((jid) => right.has(jid))) return false
  const claimsOwner = (member: BoundOwner): boolean => [...member].some((jid) => owner.has(jid))
  const isOwner = (member: BoundOwner): boolean => claimsOwner(member) &&
    [...member].every((jid) => ![...owner].some((known) => known.split("@")[1] === jid.split("@")[1]) || owner.has(jid))
  return (isOwner(left) && !claimsOwner(right) && right.has(family.memberJid)) ||
    (isOwner(right) && !claimsOwner(left) && left.has(family.memberJid))
}

/** Every id the members of a group go by. */
export function memberJids(metadata: GroupMetadata): ReadonlySet<string> {
  return new Set(metadata.participants.flatMap((participant) => [...contactAliases(participant) ?? []]))
}

/** The one member who is not the owner, by phone number where WhatsApp gives it. */
export function otherMember(metadata: GroupMetadata, owner: BoundOwner): string | undefined {
  const others = metadata.participants.filter((participant) => ![...contactAliases(participant) ?? []].some((jid) => owner.has(jid)))
  const [other] = others
  if (other && others.length === 1) return canonicalAccountJid(other.phoneNumber) ?? canonicalAccountJid(other.id)
}

/** Baileys merges what came along with a post into it: the first post after linking, for one, brings its sender key. */
const NOT_CONTENT = new Set(["messageContextInfo", "senderKeyDistributionMessage", "fastRatchetKeySenderKeyDistributionMessage"])

function plainText(message: WAMessage["message"]): string | undefined {
  if (!message) return
  const contentKeys = Object.keys(message).filter((key) => !NOT_CONTENT.has(key))
  if (contentKeys.length !== 1) return
  // A group with disappearing messages wraps every post.
  if (contentKeys[0] === "ephemeralMessage") return plainText(message.ephemeralMessage?.message)
  if (contentKeys[0] === "conversation" && typeof message.conversation === "string") return message.conversation
  if (contentKeys[0] !== "extendedTextMessage") return
  // Only what the owner typed: a link preview's title and description come from the web page.
  const extended = message.extendedTextMessage
  if (!extended || typeof extended.text !== "string") return
  const context = extended.contextInfo
  if (context && (context.isForwarded || context.forwardingScore || context.quotedMessage || context.stanzaId ||
      context.participant || context.remoteJid || context.externalAdReply || context.forwardedNewsletterMessageInfo)) return
  return extended.text
}

function postedMillis(timestamp: WAMessage["messageTimestamp"]): number | undefined {
  const seconds = typeof timestamp === "number" ? timestamp : timestamp?.toNumber()
  if (seconds !== undefined && Number.isSafeInteger(seconds * 1000) && Number.isInteger(seconds)) return seconds * 1000
}

type AiCommand = { readonly inbound: InboundRequest; readonly parent: AiParent }
type PostObservation = { readonly eventId: string; readonly command?: AiCommand }

export function observeLivePost(
  message: WAMessage,
  scope: LiveScope,
  now: number,
): PostObservation | undefined {
  const { key } = message
  const { aiGroupJid, ownerJid } = scope.route
  if (key.remoteJid !== aiGroupJid || !providerMessageId(key.id)) return
  const participantJid = canonicalAccountJid(key.participant)
  const alternative = canonicalAccountJid(key.participantAlt)
  if (!participantJid || (key.participantAlt != null && !alternative)) return
  let sender: string
  if (key.fromMe === true) {
    if (!scope.owner.has(participantJid) || (alternative && !scope.owner.has(alternative))) return
    sender = ownerJid
  } else {
    const person = key.fromMe === false ? personForParticipant(scope.route.people, scope.owner, participantJid) : undefined
    if (!person || (alternative && !person.jids.includes(alternative))) return
    sender = person.jids[0]
  }
  const postedAt = postedMillis(message.messageTimestamp)
  if (postedAt === undefined || postedAt < scope.liveSince || postedAt > now || now - postedAt >= REPLY_WINDOW_MS) return
  const quotedText = plainText(message.message)
  const eventId = key.id
  if (!quotedText || quotedText.trimStart().startsWith(DEFAULT_AI_PREFIX) || !/^!oc\s/u.test(quotedText)) return { eventId }
  const text = quotedText.slice(3).trim()
  if (!text || text.length > MAX_INBOUND_LENGTH || text.includes("\0")) return { eventId }
  const replyBy = postedAt + REPLY_WINDOW_MS
  return {
    eventId,
    command: {
      inbound: { route: "whatsapp", eventId, roomId: aiGroupJid, threadRootId: "", sender, postedAt, text, implicit: false, replyBy },
      parent: Object.freeze({ eventId, groupJid: aiGroupJid, participantJid, postedAt, replyBy, quotedText }),
    },
  }
}

export function oneAiMessage(value: string): string | undefined {
  const normalized = value.trim()
  const content = normalized.startsWith(DEFAULT_AI_PREFIX) ? normalized.slice(DEFAULT_AI_PREFIX.length).trimStart() : normalized
  if (!content || content === DEFAULT_AI_PREFIX.trim() || content.includes("\0")) return
  const body = content.slice(0, WHATSAPP_MAX_MESSAGE_LENGTH - DEFAULT_AI_PREFIX.length).replace(/[\uD800-\uDBFF]$/, "")
  if (body) return `${DEFAULT_AI_PREFIX}${body}`
}
