/**
 * Unit tests for Matrix thread context helpers
 */

import { describe, test, expect } from "bun:test"
import {
  extractThreadRootId,
  extractBotNameQuery,
  resolveThreadRoot,
  buildMatrixSessionId,
  normalizeMatrixEventContext,
  buildThreadRelation,
  shouldHandleThreadReply,
  EncryptedRelations,
  extractReplyToEventId,
  extractReplacedEventId,
  relayInboundRequest,
  relayReactionContent,
  stripReplyFallback,
  extractReaction,
  isShortIdAnswer,
} from "../../connectors/matrix-thread-helpers"

// =============================================================================
// extractThreadRootId
// =============================================================================

describe("extractThreadRootId", () => {
  test("extracts thread root from m.thread relation", () => {
    const event = {
      content: {
        "m.relates_to": {
          rel_type: "m.thread",
          event_id: "$root123",
        },
      },
    }
    expect(extractThreadRootId(event)).toBe("$root123")
  })

  test("returns empty for non-threaded events", () => {
    const event = { content: { body: "hello" } }
    expect(extractThreadRootId(event)).toBe("")
  })

  test("returns empty for m.annotation relations", () => {
    const event = {
      content: {
        "m.relates_to": {
          rel_type: "m.annotation",
          event_id: "$some_event",
          key: "thumbsup",
        },
      },
    }
    expect(extractThreadRootId(event)).toBe("")
  })

  test("returns empty for missing content", () => {
    expect(extractThreadRootId({})).toBe("")
    expect(extractThreadRootId(null)).toBe("")
    expect(extractThreadRootId(undefined)).toBe("")
  })
})

// =============================================================================
// extractBotNameQuery
// =============================================================================

describe("extractBotNameQuery", () => {
  test("uses the configured bot name", () => {
    expect(extractBotNameQuery("opencode: summarize this", "opencode")).toBe("summarize this")
    expect(extractBotNameQuery("@OpenCode explain", "opencode")).toBe("explain")
  })

  test("escapes bot names implicitly by avoiding dynamic regular expressions", () => {
    expect(extractBotNameQuery("agent[1]: run", "agent[1]")).toBe("run")
  })

  test("does not match the old hardcoded name or partial words", () => {
    expect(extractBotNameQuery("bot: summarize this", "opencode")).toBeNull()
    expect(extractBotNameQuery("opencodeish: summarize this", "opencode")).toBeNull()
  })

  test("requires a non-empty configured name and a separator", () => {
    expect(extractBotNameQuery("opencode: summarize this", "")).toBeNull()
    expect(extractBotNameQuery("opencode", "opencode")).toBeNull()
  })
})

// =============================================================================
// resolveThreadRoot
// =============================================================================

describe("resolveThreadRoot", () => {
  test("uses eventId when no thread root", () => {
    expect(resolveThreadRoot("", "$event456")).toBe("$event456")
  })

  test("uses thread root when present", () => {
    expect(resolveThreadRoot("$root123", "$event456")).toBe("$root123")
  })
})

// =============================================================================
// buildMatrixSessionId
// =============================================================================

describe("buildMatrixSessionId", () => {
  test("returns room:threadRoot when isolation is on", () => {
    expect(buildMatrixSessionId("!room:server", "$root1", true)).toBe("!room:server:$root1")
  })

  test("returns plain room when isolation is off", () => {
    expect(buildMatrixSessionId("!room:server", "$root1", false)).toBe("!room:server")
  })

  test("two threads in same room get different IDs when on", () => {
    const id1 = buildMatrixSessionId("!room:server", "$root1", true)
    const id2 = buildMatrixSessionId("!room:server", "$root2", true)
    expect(id1).not.toBe(id2)
  })

  test("two threads in same room get same ID when off", () => {
    const id1 = buildMatrixSessionId("!room:server", "$root1", false)
    const id2 = buildMatrixSessionId("!room:server", "$root2", false)
    expect(id1).toBe(id2)
  })
})

// =============================================================================
// normalizeMatrixEventContext
// =============================================================================

describe("normalizeMatrixEventContext", () => {
  test("normalizes threaded event with isolation on", () => {
    const ctx = normalizeMatrixEventContext({
      roomId: "!room:server",
      sender: "@user:server",
      text: "follow up",
      eventId: "$event222",
      threadRootEventId: "$root111",
    }, true)

    expect(ctx.sessionId).toBe("!room:server:$root111")
    expect(ctx.replyThreadRootId).toBe("$root111")
    expect(ctx.dedupeId).toBe("$event222")
  })

  test("top-level message uses eventId as thread root", () => {
    const ctx = normalizeMatrixEventContext({
      roomId: "!room:server",
      eventId: "$event333",
    }, true)

    expect(ctx.sessionId).toBe("!room:server:$event333")
    expect(ctx.replyThreadRootId).toBe("$event333")
  })

  test("uses room as session ID when isolation is off", () => {
    const ctx = normalizeMatrixEventContext({
      roomId: "!room:server",
      eventId: "$event444",
      threadRootEventId: "$root111",
    }, false)

    expect(ctx.sessionId).toBe("!room:server")
  })

  test("handles missing optional fields", () => {
    const ctx = normalizeMatrixEventContext({
      roomId: "!room:server",
      eventId: "$event555",
    }, true)

    expect(ctx.sender).toBe("unknown")
    expect(ctx.text).toBe("")
    expect(ctx.threadRootEventId).toBe("")
  })
})

// =============================================================================
// buildThreadRelation
// =============================================================================

describe("buildThreadRelation", () => {
  test("builds correct m.thread relation", () => {
    const relation = buildThreadRelation("$root123", "$last456")
    expect(relation).toEqual({
      rel_type: "m.thread",
      event_id: "$root123",
      is_falling_back: true,
      "m.in_reply_to": {
        event_id: "$last456",
      },
    })
  })
})

// =============================================================================
// shouldHandleThreadReply
// =============================================================================

describe("shouldHandleThreadReply", () => {
  test("accepts plain thread replies", () => {
    expect(shouldHandleThreadReply({
      text: "continue this",
      threadRootEventId: "$root123",
      trigger: "!oc",
      botUserId: "@bot:server",
    })).toBe(true)
  })

  test("rejects plain thread replies when implicit follow-ups are disabled", () => {
    expect(shouldHandleThreadReply({
      enabled: false,
      text: "continue this",
      threadRootEventId: "$root123",
      trigger: "!oc",
      botUserId: "@bot:server",
    })).toBe(false)
  })

  test("rejects non-thread messages", () => {
    expect(shouldHandleThreadReply({
      text: "hello",
      threadRootEventId: "",
      trigger: "!oc",
      botUserId: "@bot:server",
    })).toBe(false)
  })

  test("rejects trigger-prefixed messages", () => {
    expect(shouldHandleThreadReply({
      text: "!oc query",
      threadRootEventId: "$root123",
      trigger: "!oc",
      botUserId: "@bot:server",
    })).toBe(false)
  })

  test("rejects messages mentioning bot", () => {
    expect(shouldHandleThreadReply({
      text: "hey @bot:server what do you think",
      threadRootEventId: "$root123",
      trigger: "!oc",
      botUserId: "@bot:server",
    })).toBe(false)
  })

  test("rejects empty text", () => {
    expect(shouldHandleThreadReply({
      text: "",
      threadRootEventId: "$root123",
      trigger: "!oc",
      botUserId: "@bot:server",
    })).toBe(false)
  })
})

// =============================================================================
// EncryptedRelations
// =============================================================================

describe("EncryptedRelations", () => {
  const encrypted = {
    event_id: "$reply",
    type: "m.room.encrypted",
    content: { algorithm: "m.megolm.v1.aes-sha2", ciphertext: "x", "m.relates_to": { rel_type: "m.thread", event_id: "$root" } },
  }
  // What matrix-bot-sdk's decryptRoomEvent hands on: the raw event with only the decrypted content.
  const decrypted = { event_id: "$reply", type: "m.room.message", content: { msgtype: "m.text", body: "2" } }

  test("puts a thread relation dropped by decryption back, so the reply stays in its thread", () => {
    const relations = new EncryptedRelations()
    relations.remember(encrypted)
    expect(extractThreadRootId(decrypted)).toBe("")
    expect(extractThreadRootId(relations.restore(decrypted))).toBe("$root")
  })

  test("leaves unencrypted events, and a relation the decrypted content kept, alone", () => {
    const relations = new EncryptedRelations()
    expect(relations.restore(decrypted)).toBe(decrypted)
    relations.remember(encrypted)
    const own = { ...decrypted, content: { ...decrypted.content, "m.relates_to": { rel_type: "m.thread", event_id: "$other" } } }
    expect(extractThreadRootId(relations.restore(own))).toBe("$other")
  })

  test("keeps at most its limit of relations", () => {
    const relations = new EncryptedRelations(2)
    for (const id of ["$a", "$b", "$c"]) relations.remember({ ...encrypted, event_id: id })
    expect(extractThreadRootId(relations.restore({ ...decrypted, event_id: "$a" }))).toBe("")
    expect(extractThreadRootId(relations.restore({ ...decrypted, event_id: "$c" }))).toBe("$root")
  })
})

// =============================================================================
// Rich replies
// =============================================================================

describe("rich replies", () => {
  test("a reply names the event it answers; a thread's fallback reply names none", () => {
    expect(extractReplyToEventId({ content: { "m.relates_to": { "m.in_reply_to": { event_id: "$post" } } } })).toBe("$post")
    expect(extractReplyToEventId({ content: { "m.relates_to": { rel_type: "m.thread", event_id: "$root", is_falling_back: true, "m.in_reply_to": { event_id: "$last" } } } })).toBe("")
    expect(extractReplyToEventId({ content: { "m.relates_to": { rel_type: "m.thread", event_id: "$root", "m.in_reply_to": { event_id: "$quoted" } } } })).toBe("$quoted")
    expect(extractReplyToEventId({ content: { body: "2" } })).toBe("")
  })

  test("the relay request names the event a reply answers and the event an edit edits", () => {
    const context = normalizeMatrixEventContext({ roomId: "!r:x", sender: "@o:x", text: "hi", eventId: "$edit", threadRootEventId: "" }, true)
    const edit = { event_id: "$edit", origin_server_ts: 5, content: { body: "* hi", "m.new_content": { body: "hi" }, "m.relates_to": { rel_type: "m.replace", event_id: "$orig" } } }
    expect(relayInboundRequest(context, edit, "* hi", false, 99)).toEqual({
      route: "matrix", eventId: "$edit", roomId: "!r:x", threadRootId: "", sender: "@o:x", postedAt: 5, text: "* hi", implicit: false, originalEventId: "$orig",
    })
    const reply = { event_id: "$edit", content: { body: "2", "m.relates_to": { "m.in_reply_to": { event_id: "$post" } } } }
    const request = relayInboundRequest(context, reply, "2", true, 99)
    expect(request).toMatchObject({ postedAt: 99, replyToEventId: "$post", implicit: true })
    expect("originalEventId" in request).toBe(false)
  })

  test("an edit names the event it replaces; nothing else does", () => {
    expect(extractReplacedEventId({ content: { "m.relates_to": { rel_type: "m.replace", event_id: "$orig" } } })).toBe("$orig")
    expect(extractReplacedEventId({ content: { "m.relates_to": { rel_type: "m.thread", event_id: "$root" } } })).toBe("")
    expect(extractReplacedEventId({ content: { body: "2" } })).toBe("")
  })

  test("the quoted fallback older clients prepend is dropped", () => {
    expect(stripReplyFallback("> <@bot:example.org> Q: deploy?\n> 1. Now\n\n2")).toBe("2")
    expect(stripReplyFallback("2")).toBe("2")
    expect(stripReplyFallback(">not a fallback")).toBe(">not a fallback")
    expect(stripReplyFallback("> * <@bot:example.org> waves\n\nhi")).toBe("hi")
    expect(stripReplyFallback("> a quote of my own\n\nyes")).toBe("> a quote of my own\n\nyes")
  })
})

// =============================================================================
// Reactions and short-number answers
// =============================================================================

describe("reactions and Q-number answers", () => {
  test("a reaction names its target and key; anything else is none", () => {
    const reaction = { type: "m.reaction", content: { "m.relates_to": { rel_type: "m.annotation", event_id: "$post", key: "2️⃣" } } }
    expect(extractReaction(reaction)).toEqual({ targetEventId: "$post", key: "2️⃣" })
    expect(extractReaction({ ...reaction, type: "m.room.message" })).toBeNull()
    expect(extractReaction({ type: "m.reaction", content: {} })).toBeNull()
  })

  test("Q5, q12: and Q1042 count, however long the number is; a word starting with q does not", () => {
    expect(isShortIdAnswer("Q5 2")).toBe(true)
    expect(isShortIdAnswer("q12: a, after lunch")).toBe(true)
    expect(isShortIdAnswer("Q1042 2")).toBe(true)
    expect(isShortIdAnswer("Q5")).toBe(true)
    expect(isShortIdAnswer("Q5th")).toBe(false)
    expect(isShortIdAnswer("Quick question")).toBe(false)
  })
})

describe("relay status reactions", () => {
  test("a reaction item is an m.annotation on the event it names, keyed by its emoji", () => {
    expect(relayReactionContent({ replyToEventId: "$prompt", text: "⏳" })).toEqual({
      "m.relates_to": { rel_type: "m.annotation", event_id: "$prompt", key: "⏳" },
    })
  })
})
