# Fork deviations

This fork exists to run a personal bridge against private accounts. Upstream
is built to serve a chat room: it answers whoever can reach it, and its
defaults are chosen so a new operator sees the bot work. Those are reasonable
defaults for that purpose and the wrong ones here, where the bridge shares an
identity with its owner and sits in chats carrying their own correspondence.

Every deviation below changes a default or a behaviour that upstream chose
deliberately. Each one states what upstream does, what this fork does, and why
the change is worth the cost.

Branched from upstream `6535cc5` (v0.7.1).

## 1. Allowlists fail closed

**Upstream:** `isUserAllowed()` returns `true` when the allowlist is empty, so
an unconfigured deployment answers everyone. There is no channel-level gate at
all: a connector with credentials serves every chat it can see. Matrix declares
an `ignoreRooms` list that the Matrix connector never reads.

**This fork:** `isAllowedId()` is the single membership test and denies when the
allowlist is absent or empty. A channel allowlist sits alongside the user
allowlist, surfaced per platform as `slack.allowedChannels`,
`matrix.allowedRooms` and `whatsapp.allowedGroups`.

**Why:** a half-configured personal bridge that answers everyone is the hazard
this fork exists to remove. Failing closed makes the failure mode "the bridge
is silent", which is visible and harmless, rather than "the bridge is serving
strangers", which is neither.

**Cost:** a deployment that upgrades into this fork without adding allowlists
stops responding. Startup logging says `(none -- every channel is denied)`
rather than printing nothing, so a silent bridge is distinguishable from a
broken one.

**Notes:** matching is exact, never prefix or substring, and values are stable
platform IDs (`C...`, `!room:server`, `...@g.us`). Display names are never
matched: they are attacker-settable on all three platforms. The two gates are
independent, so passing the user check does not imply the channel check.

## 2. WhatsApp marks every outbound text, with a configurable marker

**Upstream:** prefixes `<botName>: `, and when a reply is long enough to split,
only the first chunk is prefixed. Tool notices use a different `<botName>: > `
shape. Each send site formats its own text.

**This fork:** every outbound text passes through one send boundary that
applies `whatsapp.aiPrefix` -- answers and each of their chunks, tool notices,
errors, permission prompts, captions. The default is `[AI] `.

**Why:** the bridge sends as the owner's own WhatsApp account. In a group, a
message from the bridge and a message from the human are the same sender, so
the marker is the only thing distinguishing them. A marker that holds for the
first chunk of a long answer and not the rest does not do that job.

**Notes:** this is enforced at a choke point rather than requested of the
model. An instruction to an LLM is not an enforcement mechanism. Chunking
subtracts the prefix from the per-chunk budget rather than adding it
afterwards, so prefixing can never push a chunk over WhatsApp's limit --
including a marker longer than the default.

**It is standardisation, not a security control.** The bridge runs as the same
uid as everything else that can reach the account, so anything inside it could
send unmarked. The marker's job is to tell a human reading the chat which lines
the bridge wrote, and it does that job.

**A blank marker is refused, and the reason is not tidiness.** The same string
is `looksLikeBridgeEcho`'s test, and every string starts with `""`, so an empty
marker classifies every inbound message as the bridge's own echo -- the
connector would then answer nothing at all, silently, with no error and no log
line explaining it. `normalizeWhatsApp` in `src/config.ts` warns and falls back
to the default for a value that is absent, non-string or whitespace-only.

**The marker is read per call, not captured at import.** A module-level
constant cannot be exercised by a test that reloads the config, which is this
suite's own pattern (`clearConfigCache()` then `loadConfig(path)`). Consumers
call `aiPrefix()`; `DEFAULT_AI_PREFIX` is exported for callers that want the
shipped value rather than the configured one.

## 3. WhatsApp echo rejection is identity-based

**Upstream:** ignores inbound text starting with `<botName>:`.

**This fork:** ignores messages whose IDs this process emitted, falling back to
the `[AI] ` marker only for `fromMe` messages that predate a restart.

**Why:** the string test is both too weak and too strong. Another participant
can send text starting with the marker, and the human's own messages must keep
working -- `fromMe` is true for both the bridge and the owner. Neither test
consults a display name.

## 4. Tool activity is summarized against allowlists

**Upstream:** renders the ACP-supplied `description`, which is built by joining
raw argument values, and forwards whole raw tool results for any tool matching
`toolMessages.showOutputFor`.

**This fork:** chat receives a structured summary. `summaries.allowedTools`
selects which tools may show arguments at all; `summaries.allowedFields`
selects which argument names may be rendered; values are collapsed, bounded by
`maxFieldLength`, and arrays and objects render as `[n items]` / `{n fields}`.
A tool outside the allowlist is reduced to `ran <tool>` or hidden.

**Why:** anything the model passes to any tool otherwise reaches the channel --
a command line, a URL with an embedded token, a prompt body. An allowlisted
field name says the field is safe to mention, not that everything nested inside
it is safe to publish.

**Notes:** the ACP `description` is now deliberately unused, because it is
derived from the same raw arguments the allowlist exists to withhold.
`showArguments: false` is honoured by emptying the field allowlist rather than
by skipping the summarizer, so there is exactly one path from a tool call to
chat text. Both allowlists default to empty, which reveals tool names and no
argument values.

## 5. Raw tool output requires a second opt-in

**Upstream:** `showOutputFor` alone forwards raw results.

**This fork:** `safeOutput.allowRawToolOutput` must also be true. It defaults
to false.

**Why:** raw results are unbounded, unsummarized, and cannot be filtered per
field. `showOutputFor` is a presentation preference; publishing whole tool
results is a disclosure decision.

## 6. Credential shapes are masked

**Upstream:** no redaction.

**This fork:** `safeOutput.redactSecrets` masks provider tokens, JWTs, private
key blocks, `Bearer` headers, URL userinfo, and `NAME=value` where the name
announces a secret. It runs inside summarized field values and again over the
assembled message at each connector's own send chokepoint.

**Why:** a backstop behind the allowlists, not a replacement for them. A value
that is legitimately allowlisted still must not carry a token out. A tool
summary is redacted field by field, but the final assistant answer is
model-authored text that no allowlist has inspected, so the outbound edge needs
its own pass.

**Notes:**

- Redaction is idempotent, because the same text is redacted more than once on
  its way out -- `sendReply` on a non-thread Matrix room passes through
  `sendMessage`, which redacts again.
- It is applied at the chokepoint every outbound path already funnels through,
  not at the call sites that reach it, so a new send site cannot reintroduce
  the gap: `emitText`/`editText` on WhatsApp, `sendReply` plus the notice and
  tool-activity helpers on Matrix, `sendReply` plus the tool-activity and
  upload helpers on Slack.
- **Connectors below honour the flag:** WhatsApp, Matrix, Slack. Discord,
  Mattermost, Telegram and Web send their own text unredacted -- they predate
  this fork's controls and are not wired. Tool *summaries* are still safe
  everywhere, because `summarizeToolCall` redacts each field centrally.
- Inbound text is never redacted. The model needs what the human actually
  typed, and the flag governs what leaves the bridge, not what enters it.

## 7. File upload and message logging are opt-in

**Upstream:** scrapes file paths out of tool results *and* out of the model's
own prose, reads them from disk and uploads them. Writes inbound message bodies
to stdout. Neither is affected by `toolMessages`.

**This fork:** `autoUploadFiles` and `logInboundMessages` on WhatsApp, Slack
and Matrix. All default false.

**Why:** the upload path means any path the model can name is sufficient to
exfiltrate a file, and turning tool messages off does not disable it, so
suppressing tool messages alone is not an output boundary. The log path puts
the owner's own correspondence in the bridge log. On Matrix the connector must
decrypt an E2EE room to work at all, so logging the body puts into the process
log exactly what the room's encryption keeps off the wire.

**Why the upload path is not constrained by tool permissions.** This is the
part most likely to be misjudged, so it is stated explicitly rather than left
to inference. Measured on Matrix under `toolMessages.mode: "off"`,
`showOutputFor: []` and `safeOutput.allowRawToolOutput: false`, with an agent
policy denying `edit`, `write`, `bash`, `task`, `webfetch` and `websearch`,
all three upload routes still fired:

1. The model **names a path in its own answer**. No tool call occurs, so the
   agent's permission system is never consulted -- the *bridge* opens the file
   with `fs.readFileSync`. Denying every tool does not close this.
2. A path arrives **inside a tool result**. `allowRawToolOutput: false` does
   not close this either: the buffer the path is scraped from is appended to
   *before* the show/hide branch, and that branch only suppresses printing.
   The connector logs `[RESULT] Skipping read result` and then uploads the
   file named in the result it just declined to show.
3. The agent **emits image bytes inline**, which are relayed as-is.

So on Matrix, which is where this was measured, `autoUploadFiles` is the only
thing that stops any of the three. Nothing in the agent policy, and nothing in
`toolMessages` or `safeOutput`, substitutes for it.

**That sentence does not generalise to route 3, and the limit matters.** The
key covers routes 1 and 2 everywhere it is declared, but route 3 only on
Matrix: WhatsApp's inline relay consults no flag at all, and Slack has no
inline relay to consult one. So on WhatsApp the only control on route 3 is the
`read` permission that produced the bytes - a real gate while `read` is `ask`,
and none at all if `read` is ever granted silently or for a whole directory.
The table below is the per-connector version of this.

**Notes:**

- With logging off, each connector still records the sender, the session and a
  character count, which is what routing bugs are actually diagnosed from.
- Each connector funnels every inbound handler through one `logInbound()`
  helper rather than gating each call site, so a handler added later cannot
  quietly start printing bodies.
- `autoUploadFiles` covers a **wider** set on Matrix than elsewhere: scraped
  paths *and* inline agent image bytes. On WhatsApp and Slack it covers
    scraped paths only, and WhatsApp's inline relay is ungated. Slack has no
    inline relay at all. This divergence is deliberate -- Matrix is the deployed
    connector and the one where a room is expected to be private -- and is
    recorded at the key's declaration too.
  - **Aligning WhatsApp was decided, and the answer is no.** It is settled
    rather than open: bytes an approved `read` puts in the model's context can
    leave in any shape the model chooses -- described, transcribed, re-encoded,
    or invented outright -- so guarding the one emitter that sends them *as a
    file* changes their form on the way out rather than whether they go. The
    approval of the read is the real boundary, and it is the operator's to give.
    An implementation that closes WhatsApp's inline relay exists and is
    deliberately unmerged on `feat/whatsapp-upload-gate`, with its tests, so the
    measurement survives the decision. Do not align the connectors in either
    direction without reopening this: adding the guard to WhatsApp closes
    nothing, and removing Matrix's guard is a loosening.
- On Matrix the guard sits inside both functions that call `uploadContent`,
  not at their call sites, so every route is covered by construction and a
  call site added later is covered too.
- Coverage by connector, so the absences read as known rather than accidental.
  Every connector scrapes paths and uploads them; the column says whether
  anything can stop it:

  | Connector | `logInboundMessages` | `autoUploadFiles` |
  |---|---|---|
  | WhatsApp | honoured | honoured (scraped paths; inline relay ungated) |
  | Slack | honoured | honoured (scraped paths; no inline relay) |
  | Matrix | honoured | honoured (scraped paths **and** inline relay) |
  | Discord | not declared -- logs bodies | not declared -- uploads unconditionally |
  | Mattermost | not declared -- logs bodies | not declared -- uploads unconditionally |
  | Telegram | not declared -- logs bodies | not declared -- uploads unconditionally |
  | Web | not declared -- does not log bodies | not declared -- uploads unconditionally |

  Discord, Mattermost, Telegram and Web are disabled in this deployment, which
  is why they are documented rather than fixed. Enabling any of them means
  accepting unconditional uploads and, for the first three, inbound bodies in
  the log. Telegram and Web additionally upload *documents*, not only images.

## 8. Permissions round-trip to chat

**Upstream:** receives `session/request_permission`, keeps the JSON-RPC id long
enough to answer it, and immediately replies `reject`. The human is told
afterwards that something was denied, and nothing behind a permission can ever
run.

**This fork:** the request is held under a short opaque correlation token and
posted with its options numbered. It is settled only by a message that names
that token, comes from an allowlisted stable sender ID, arrives in the thread
the request was posted to, and lands inside the expiry window.

**Why:** a bridge that can only ever deny is not usable for anything gated, and
a bridge that accepts "yes" from anyone in the room is worse than one that
denies.

**Notes:**

- Ambiguous text is never an approval. A decision must be an option's 1-based
  number or its exact id or name. "yes", "ok", "sure, go ahead", a bare token,
  and a message naming two options are all refused explicitly.
- A reply in a different thread is never an approval.
- On expiry the held request is answered with its reject option and the channel
  is told. The agent is blocked on that request, so it must be answered rather
  than abandoned. The same happens on shutdown and when the ACP process exits.
- Tokens avoid `0/O/1/I/L`, and settled tokens stay briefly remembered so a
  late reply is answered with "that request is no longer open" instead of being
  forwarded to the model as a new prompt.
- The rendered prompt carries no raw arguments. The agent-supplied title is
  derived from tool input, so it is redacted and bounded like any other detail.
  Upstream's fallback of stringifying `rawInput` into the denial message is
  removed for the same reason.
- `permissions.interactive` defaults to true in configuration but false in the
  ACP client itself, so a library consumer that never answers cannot leave an
  agent blocked forever.
- The round trip is wired **per connector**, and only WhatsApp, Matrix and Slack
  have it. Holding a request without presenting it is worse than upstream's
  immediate deny -- the agent waits on a reply nobody can send, and on Matrix
  and Slack there is no query timeout to end the turn -- so the ACP client
  denies any request still held well after the configured window. Discord,
  Mattermost, Telegram and Web therefore end the turn with a delayed refusal
  rather than stalling, but cannot approve anything.
- Each connector passes its **own session key** as the thread the request
  belongs to: `chatId` on WhatsApp, `roomId:threadRootEventId` on Matrix,
  `channelId:threadTs` on Slack. The same expression settles the reply, so the
  thread check compares two ids from one namespace. Passing a bare room or
  channel id where the session key is a thread key would either refuse every
  valid reply or accept a cross-thread one.
- Reply interception runs before rate limiting and before anything that can
  start or abort a turn. Below the rate limiter an approval sent inside the
  limit window is silently dropped; below the query path it reaches the model
  as a fresh prompt.

## 9. Session workspaces can be pinned to a real project

**Upstream:** generates a workspace per connector thread, outside any git
repository, and copies `opencode.json` and `AGENTS.md` into it.

**This fork:** `acp.sessionCwd` optionally pins every session to one configured
directory. The default is unchanged.

**Why:** opencode derives a project identity by hashing the working directory.
Upstream's generated directories keep bot sessions out of the operator's own
session lists and keep threads from colliding -- that is the trade-off being
accepted knowingly when pinning is enabled. Pinned sessions do share a project
identity. In exchange the agent runs inside a real project and inherits its
`AGENTS.md`.

**Notes:** a pinned directory is the operator's project, so the bridge never
writes to it and never deletes it. Session expiry removes a generated workspace
recursively; that path returns early when pinned. Config and profile copying is
skipped. A pinned directory that does not exist is an error rather than
something to create. The path is configuration, never a literal in source.

## 10. Relay mode: a connector hands its chat to a host session

**Upstream:** every connector spawns its own `opencode acp` child and runs the agent beside the chat client.

**This fork:** with `RELAY_SOCKET` set, the Matrix and Slack connectors run no agent at all. Each still authenticates a message the way it always did (room or channel and sender allowlists, its own echo, the Matrix room's encryption), then forwards it over that Unix socket to the relay and posts whatever the relay hands back. The relay is a separate host process that lives in opencode-tools as `vibeterm-channels` (`_lib/vibeterm-channels/`; it started here in `src/relay/` and moved there on 2026-11-10, leaving this fork the connectors and the shared wire types in `src/relay/types.ts` and `src/relay/client.ts`). It delivers each message to a configured Vibeterm session through vibeterm-api's keyed `prompt_async`, watches that session's transcript, and queues every turn that ends normally for the connector: in the thread of the message it answers, or top-level when it answers none.

**Why:** the owner wanted chat prompts to reach a real session with the host's tools and project instructions, not an agent confined to a container with no tools. Running the agent next to the chat client is exactly what this removes.

**Notes:**

- The dedicated WhatsApp connector advertises `maxPresentationChars` when polling the outbox: its 4000-unit local cap minus the length of its AI prefix. This lets the relay fit links before the connector adds the prefix. Slack and Matrix omit the parameter. Older relays ignore it, and WhatsApp still applies its existing local length cap.
- Nothing is resent blindly. A prompt that may have landed is retried only with the same `Idempotency-Key`, which vibeterm-api reconciles against its own ledger. A reply the connector took but never confirmed is offered again only under the same Matrix transaction id, which the homeserver deduplicates, and only within the relay's configured Matrix resend window (23 hours by default with outage support). After that it is recorded as uncertain and left alone. Slack has no transaction id, so a Slack post that may have gone out is never offered again.
- When a Matrix outbox send fails because the homeserver is unreachable (a recognized connection failure or HTTP 502–504), the connector gives back the failed item and the unsent remainder of its batch with non-definite nacks. It asks the relay for another batch after at most ten minutes, or sooner if a fresh unauthenticated Matrix versions probe receives any HTTP response except 502–504. Probes do not follow redirects, read response bodies, or log failed attempts. Each probe has up to ten seconds, pauses grow up to 15 seconds, and both count toward the ten-minute limit. Shutdown stops the wait immediately. The connector logs the start of the outage once and logs recovery only after a real post succeeds. Matrix rate limiting (429) and relay ACK or nack failures do not pause claims. This changes only the Matrix connector's outbound polling, not the relay protocol or other connectors.
- The relay can also post the attention inbox (every question and permission waiting on the owner) to a room, and a reply in such a post's thread answers it. The connector forwards that reply like any other thread reply; the relay tells the two apart.
- Only Matrix rooms the connector can prove are sealed are eligible for titles. A sealed room uses Megolm, has only the bot and configured owners joined, invited or knocking, restricts history to joined or invited members and does not allow guests or third-party invitations. It is invite-only, or restricted to exactly the relay's Space, itself an invite-only Space with the same membership, guest, invitation and power restrictions. No outsider or default user may reach the invite threshold or the threshold for changing join rules, history, guest access, encryption or power levels. Matrix v12 creators have implicit authority and must all be trusted. Unknown versions, unreadable or ambiguous state, and failed proofs do not qualify.
- New bot-made registry rooms and their Space start with joined history, forbidden guests, and invite power 100. They request room version 11 to retain the explicit bot-and-owner admin list even on servers that default to version 12. In configured and registry rooms whose create event the bot sent, the connector hardens settings that are absent or were set by the bot. It leaves owner-set state and a stricter invite threshold alone and logs real refusals once per run. The Space carries no messages and need not be encrypted.
- Hardening submits one write at a time across all rooms, at least ten seconds between starts. A 429 extends the shared hold by any longer Matrix retry interval; 429s, HTTP 502–504 and recognized network failures do not use up the setting's attempt. The connector retries on its normal refresh cadence with a fresh full state read. An owner power-level change made after that read but before the bot's write can still be overwritten. The hold does not block ordinary sends or invalidate another room's proof, but bot state writes count toward the homeserver's event quota and can delay posts in busy rooms.
- The connector advertises only currently proved rooms (`sealed=ROOM_ID`, repeated). For marked posts (`titles: true`) only, it reads the room's full state again after encryption, with a 2.5-second limit. It applies the same seal policy using the sync-proved Space state when the room depends on it, then rechecks the sync proof and the edit deadline immediately before the `m.room.encrypted` PUT. If the guard refuses, it does not submit text and reports `beforeSend: title-guard`. State can still change between the final read and the send; the homeserver does not enforce the two requests atomically. Transaction IDs do not promise deduplication across different Matrix event types.
- A redaction invalidates a room's proof when it targets a state event used by the seal, or when the target cannot be determined. An ordinary reaction redaction does not invalidate known proof. With only an in-flight read, the connector discards that read rather than guessing whether the redaction touched its state. It logs each changed settled seal verdict once, with a fixed reason or a sanitized request status, never a title or message.
- The journal (`journal.jsonl`) records ids, hashes and lengths, never a message body. A prompt's text waits in a 0600 file only until its delivery settles, and a reply's text is read back from vibeterm-api by message id when it has to be offered again.
- The relay checks the room and sender allowlists again, from the same env-file keys the connector reads.
- Voice notes: the Matrix and Slack connectors download the owner's audio (decrypting it in an encrypted room with the connector's own device) and hand the bytes to the relay over the same socket (`POST /v1/voice`); the relay transcribes them on the host with whisper.cpp and relays the transcript as a typed message. The audio leaves the container only for the socket.
- Typing: the Matrix connector reports when the owner starts and stops typing in an allowed room (`connectors/matrix-typing.ts`, `POST /v1/typing`), so that the relay can count it as time. A typing notice holds no text, only who types where, and the owner's client sends it only while its "Send typing notifications" setting is on. The reports go out one at a time, in order. One that fails is sent again every second for up to ten minutes, unless the relay refuses it for good, and at each try a message waits up to 2 s for the reports before it. Whoever is already typing when the connector starts, or when a room becomes allowed, is reported as `partial`, because nobody saw them begin. The rules for counting are in opencode-tools `_lib/vibeterm-channels/README.md`, "Received typing".
- When the connector asks for posts, it names its run and says up to when everything is dealt with, so that the relay has it or will not get it (`stream` and `syncedMs` on `GET /v1/outbox`): when it asked for the last sync it has finished with, but never later than a message or a typing report it still has to hand over. Before its first sync it sends no `syncedMs`. Reports still waiting when it stops are lost.
- A message posted before the relay registered its session is ignored, and so is an untriggered thread reply in a thread the relay does not serve.
- A line is a Matrix room for the owner and one session, which writes there only on purpose (`line` in the relay's room registry; opencode-tools `_lib/vibeterm-channels/README.md`, "Lines"). The connector creates it encrypted, outside the Space, invites the owners, and lets only them and the bot invite others. Every message of the owner's there is forwarded as written, with no trigger. One that goes nowhere is answered, with an ordinary message that rings instead of a notice: a picture or file, a message the relay did not take, or one this device cannot decrypt after a second try.
- The relay marks posts and messages with the bot's reactions, and can take one back. The connector redacts it and acknowledges with the redaction's event id. It says in its poll that it can (`redactions=1`), because an older one would post such an item as an empty message.
- An open question's post is changed in place when the question reads differently now (`m.replace`), so nobody gets a second post or a notification. The outer text that Matrix wants for clients without edits is only `* (changed)`: a long question would not fit into one event twice. The poll says that the connector can do it (`edits=1`), because an older one would post the changed question again. It waits at most ten seconds for the homeserver to take a change, so that new posts aren't held up, and confirms one that arrives later.
- The HTML of a Matrix message holds only what Element X shows (`connectors/matrix-html.ts`). It drops a tag it has no use for and keeps the text, so the cells of a table ran together and `<name>` vanished from a sentence. A table is sent as a list with one entry per row, an image as a link, the box of a checklist as a character, and whatever looks like a tag stays text, except `<br>`.
- Matrix relay posts (including replacement text) and HTML-enabled ordinary messages have a readable plain-text `body` for notifications and clients that ignore HTML. It removes Markdown styling, keeps list and code text, and shows link addresses beside distinct labels when they fit. It renders from the same redacted source as HTML, never grows the serialized body, and does not change the separate edit marker or sealed-room guard.
- An edit is forwarded as its new text, not as the `* new text` that clients without edits show, and a Reply loses only the quote older clients put before it (`> <@user> ...`), never a quote the owner typed.
- After a start, a message from a room the connector does not know waits until the relay's rooms have been read. Before, everything written in a room the relay had made was dropped if it came while the connector was down.
- The Matrix connector goes on where everything before is dealt with (`connectors/matrix-place.ts`). matrix-bot-sdk stores a sync's position before it processes that sync and never waits for its handlers, so a message still in hand when the connector ended was lost without a trace. Now the position is stored only once the relay has every message before it, or the room was told that one was not passed on. It is written to a new file that is flushed to disk and then replaces the old one, with its folder flushed after the replacement, and a file that cannot be read is set aside.
- After a crash a message can therefore reach the relay twice. The relay knows a repeat by its event id, and an event stays what it was taken as first, a prompt or an answer. An answer it had written down but not yet given when it ended is carried on at its next start. Both need the relay of 2026-12-30 or a newer one.
- Whatever a message needs is asked for until it goes through (`connectors/matrix-patience.ts`). While the relay or the homeserver is away, that lasts until the message is too old, and after about two minutes the room hears that its messages wait and need not be written again. A relay that says it is stopping counts as away. An error gets six tries, also an answer that cannot be read, and a refusal one, also a `rejected` in an ordinary answer. Then the message is passed over, and the room hears that it was refused and why, or that nobody can tell what became of it. What the relay merely ignores stays silent.
- Nothing older than `matrix.maxMessageAgeHours` (24 by default) is passed on. The age is looked at right before each try, so waiting counts too. Without a place, nothing from before the first start is passed on either; the time of that start stands in the place's file until there is a place, so a restart in between does not move it. The room gets one line about what was left out, with how many messages and reactions that were, and from when to when. A message that an earlier try may have brought to the relay is not among them: its own line says that nobody can tell.
- What its author deletes while it waits is not handed over, nor is an edit of it. When an earlier try may have reached the relay, the room hears so.
- At most about 1,000 messages wait, in all rooms together. With more, no sync is asked for until some are done, and the homeserver keeps the rest. Below that limit no room waits for another; once it is reached, all of them do. A message from a room that only the relay's registry names waits for that registry until it is too old, and one from before the connector's start as long as if it came with the start, so that its room can hear that it came too late. After that only the log hears of it, because the connector cannot tell whether the room is one of ours.
- A sync lists only a room's newest ten events. What it leaves out is read in that room's own turn, before the events it lists, and no other room waits. The rest is given up after 15 minutes, at once after a refusal or an answer that leads no further, and after 5,000 events. What was read is passed on, and the room and the log hear which stretch is missing.
- When a Matrix event has no usable `origin_server_ts`, or it is more than five minutes ahead, its age counts from when the sync response or backfill page arrived, not from when the room gets to it or when a retry runs.
- The lines about old messages and gaps get six tries, so they do not hold up what comes next while the homeserver is away. After that only the log has them.
- A sync that matrix-bot-sdk cannot process, or whose answer names no new place, is asked for again; the library itself would go on behind it. After five tries the messages of one it cannot process are given out without the library.
- Known limits of all this:
  - A sync that matrix-bot-sdk gives up in the middle can turn the order of two messages in a room around: one may already be on its way when the sync comes again with the older ones it had left out.
  - A message or reaction whose key comes only with a later sync is not read. In a line it is tried once more after ten seconds, and then the owner hears of it. In any other room only the log does.
  - Without a place, the first sync lists only each room's newest ten events, and nothing asks for more. When the connector ends before its first place is saved, and more than ten messages came to a room by then, the older ones are missed.
  - The age is looked at before a try, not during it. One that began in time can be taken up to 15 seconds late, a voice note up to a minute.
  - Whether an earlier try may have reached the relay is known only until the connector ends. After a restart, such a message can be counted as not passed on.
  - A deletion that a sync left out is read only when its gap's turn comes, so a message that has waited in that room since before the gap is still handed over. That takes more than ten events in the room between two syncs while the relay is away.
- A stop has ten seconds for everything that is in hand, so a service manager must not kill the connector sooner. What is left goes to the next start, and nobody is told that it is lost.
- The Matrix connector hands a room's messages, edits and reactions over one after the other, in the order they were written: each waits until the relay has the one before it or has refused it. Side by side, a "no, don't" could get ahead of what it takes back, mostly in the batch that waited while the connector was off. Below the limit above, no room waits for another. The typing a waiting message names is what came before it, not what is typed meanwhile. Without the relay nothing waits, because an agent's turn may need the message that comes after it.
- `createACPClient` throws in relay mode, so no code path can start an agent in the container, and the entrypoint skips the opencode download.
- The Matrix connector locks its storage directory (`lock` in `MATRIX_STORAGE_PATH`) for as long as it runs, and a second one on the same directory ends before it opens the key store. Two live copies of one device break its encryption, and both would answer. The lock cannot see a copy of the directory elsewhere, so move that directory to another machine rather than copying it.
- The Matrix connector logs a failed request as one line with its status and a code it knows, never with what the server wrote, and tells the relay no more either (`connectors/matrix-errors.ts`). A proxy may repeat a request in its answer, and matrix-bot-sdk logs that answer, throws the raw HTTP answer together with its request when it is not Matrix's JSON, and has an encryption library that quotes what it cannot read. Each of these would put the bot's access token or password into the log. The library's own log goes through the same filter, from before the sign-in.
- The Matrix connector has no default homeserver. Upstream falls back to `https://matrix.org` and has not read the documented `MATRIX_HOMESERVER` since its `1a00949`, so a connector started without its `chat-bridge.json` sent the access token from the environment to matrix.org. Here `matrix.homeserver` in the settings file comes first, then the variable, and a connector with neither ends before it contacts any server.
- The relay's `whatsapp` route can use its native desktop driver (opencode-tools `_lib/vibeterm-channels/whatsapp-native.ts`) or the dedicated connector below. The native driver needs no external connector:
  - It reads the WhatsApp desktop app's event journal through that app's own client module.
  - It answers through the app's reply-only grant: one `[AI] ` reply per fresh owner message, within 10 minutes.
  - It never logs in, pairs or holds a WhatsApp credential.
  - In hold mode an operator releases each message (`vibeterm-channels whatsapp-release`), or the optional native owner's verifier requests release with exit `0` and `verified sN`. Verification is asynchronous after the private hold write, and every normal release check still applies. A validated refusal discards; unavailable or inconclusive results stay held. Notices wait for the safe outcome; only still-held results wake the coordinator. This avoids spending the 10-minute reply window on two agent turns and notices to idle-parked tabs.
  - See opencode-tools `_lib/vibeterm-channels/README.md`, "The WhatsApp route".
- The socket is the privilege boundary: whoever can connect to it prompts a full-tool session as the owner. It sits in a 0700 directory and is itself 0600, so only its user and root reach it, and the one container that needs it gets that directory read-only. A compromised connector can therefore prompt as the owner, which the containerized agent could not; see `SECURITY.md`, "Relay mode".

## 11. OTP broker: a login code goes to the session that asked for it

**Upstream:** has nothing comparable. A code could reach an agent only as chat text.

**This fork:** `ai-bridge-otp` (`src/otp/`) is a host process beside the relay.
- It receives the SMS Forward app's signed webhook on a loopback port, `POST /v1/events`, which Caddy exposes to the tailnet only.
- It serves its CLI over a 0600 Unix socket.
- A session registers a login request with `ai-bridge-otp request` before it triggers the provider's challenge. `wait` or `claim` then writes the matching code to a 0600 file as `OTP_CODE=<code>`.
- No code goes into a prompt, a log line or the CLI's output.

**Why:** the owner wanted two-factor codes to reach the session that requested the login, rather than land in some session as a prompt. They are also stored, so a session can fetch its code by command.

**Notes:**

- It is its own process and user unit, not part of the relay. OTP intake keeps running through relay deploys, and the relay, whose socket can prompt full-tool sessions, gains no network listener.
- The webhook is the app's existing generic one, verified in this order:
  1. An HMAC-SHA256 over the raw body bytes. org.json escapes `/`, so the bytes are verified before parsing.
  2. A signed `ts_ms` within 300 s of the desktop clock.
  3. `Idempotency-Key` equal to the body's `delivery_id`.
- Every answer the phone takes as an ACK is committed to SQLite with `synchronous = FULL` first.
- A repeat of a stored delivery is a duplicate when its immutable fields hash the same, whatever its per-attempt fields (`ts_ms`, `age_ms`) say. It changes nothing but a counter.
- An event is decided once, at arrival. Its capture time is never later than its arrival, and a request's window opens at registration, so only requests already open at arrival can take it.
  - Its content is therefore never stored. Per delivery the database keeps ids, a content hash, times and the decision.
  - A matched event also keeps its extracted code, deleted an hour after its request is claimed or closed.
- A code goes to a request only when that request is the only open one eligible for the event; an event eligible for two goes to neither.
  - Within one request, copies of the same code are one code. Two distinct codes since the latest `resend` make the request ambiguous.
  - Leases refuse, as `busy`, a request that shares a sender, a package or a (service, account) with an open one. That serializes most would-be ambiguity.
- Capture time depends on the event's kind:
  - An SMS uses its service-centre time, so the phone's clock error does not enter.
  - A notification takes the earlier of its message time and its arrival minus its age, so phone clock error can only make it look older.
  - `SECURITY.md`, "OTP Broker", states what this can and cannot prove.
- This is the fork's own code, not proposed upstream.

## 12. WhatsApp for two people, on linked devices of their own

`scripts/whatsapp-dedicated.ts` runs a linked device on Baileys, with no local agent. Two people each have one on their account, and each device serves the OTHER person: what the AI writes to Ben leaves from Anna's account, so that Ben's phone rings, and what Ben answers is an ordinary incoming message there. How to link, set up and run them is in [WHATSAPP_SETUP.md](WHATSAPP_SETUP.md), "Two people, one linked device each". This is the fork's own code, not proposed upstream.

**What a device reads.** Only the private chat with its person and, if they are set up, a pinned group and a notes group. Baileys is told to refuse every other chat before it decrypts anything, the owner's notes to themselves included. What anybody else writes in the group is not decrypted either. In the private chat and the group these messages of the person's go to the relay, and nothing else:

- a message that starts with `!oc`, as a prompt;
- a Reply to an AI message, at any time. An AI message is one this device sent, or one whose quoted text starts with `[AI] `, which is how it knows the other device's;
- a reaction to a message this device sent;
- the next message after a question, if exactly one question of the last 12 hours is open and nobody has written in that chat since, neither the person nor the owner on their own phone. What comes within five seconds of the question was already being typed and doesn't count as an answer. When it could answer several questions, the device asks the person to press Reply on the one they mean.

A message that starts with `[AI] ` comes from the other device. It is never taken for a person's. Of a voice message, a picture or a file, only the kind, the length and the caption are passed on (pictures in the notes group are the exception, see below). A forwarded `!oc` is somebody else's text and is dropped. Everything that is dropped leaves no trace: no file, no log line, no count.

A group can also belong to one person who is alone in it. Then their own device reads it, and only `!oc` and Replies count there.

**The notes group.** A group one person is alone in, where they write notes for the AI. Their own device passes on every message of theirs, with or without `!oc`, and drops none without a word:

- A picture of up to 10 MB is fetched from WhatsApp and saved as `pictures/<message id>` in the device's state folder, readable by its user only. The relay gets the path, the type, the size and when the file is deleted: after seven days, at the next start if the connector was off. The notes written after it wait for it, for up to 30 seconds. One that is larger or can't be fetched is said to be so in round brackets. No other chat's pictures are ever fetched.
- A voice message, a file or anything else becomes a short text in round brackets that says what it was, after the caption if it has one.
- A forwarded message begins with `(forwarded) `, also when it starts with `!oc` or is a forwarded AI message.
- A Reply to an AI message goes on as one. A Reply to an earlier note begins with the start of that note, `(in reply to "...") `, because nobody else knows that note's id.
- Reactions, edits and deletions are not notes, nor is an album apart from its pictures, which are a note each. Neither is a message the device sent there itself: it knows those by their id, and by `[AI] ` should its table be lost.

Only answers and notices go there, never a message nobody asked for, and before each one the device asks WhatsApp whether the person is still alone in it. If somebody has joined, nothing is sent any more. What the newcomer writes is not decrypted, and the owner's own notes still go on. Questions, the limits and the log of sent messages work there as in a group one person is alone in.

**What a device sends.** Only what the relay offers on that device's own socket, only to the person's number or to one of the groups it reads. Before each message it asks WhatsApp who is there: the number must still belong to the same account, because a number can be given to a stranger, and the group must hold exactly the expected people. One message per item, marked `[AI] `, without a link preview.

- **Never twice.** The item's row, with the id the message will have, is on disk before anything can leave. An item that comes again is settled from that row. After a crash or a dropped line in between, it stays "may have arrived" until a phone's receipt or an answer proves that it did; the relay hears that before it gets the answer. Only a message that surely did not leave can go out again.
- **Limits.** Baileys is unofficial and these are the two people's own accounts. At most 6 messages an hour and 20 a day that nobody asked for, a minute apart; at most 30 answers and notices an hour and 100 a day. They are constants, counted from the table on disk. When WhatsApp restricts the account (code 463), no message goes out unasked for 24 hours, and if an answer is refused with that code too, nothing does.
- **The log of sent messages.** One JSON line per message with account, chat, message id, time, kind and session, written and flushed right before the message leaves. Without it nothing is sent. A program that imports the accounts' chats tells by the id which messages the AI wrote. The file holds no text, and nothing may shorten or move it.

**Presence.** The device never marks a message as read and always reports itself as unavailable. Otherwise WhatsApp takes it for a person at a computer, and the phone stops notifying.

**Connection.** Linking, setup and the runner announce the version Baileys was released with. When WhatsApp refuses it (405), each of them tries once more with the version WhatsApp's own web client runs; the runner may do so again after a connection that lasted a minute. The runner logs in again only after that, a dropped line or a server fault. Any other refusal ends it.

**Known limits.**

- Baileys confirms a message to WhatsApp before it hands it over. What was handed over is on disk at once, and an ordinary stop or a dropped line loses nothing, but a process that is killed in that moment, about a tenth of a second, loses the message.
- A phone that can't decrypt a message of ours asks for it again. Only the last 100 messages of the running process can be repeated.
- A message of the person's that stays undecryptable after five tries is lost without a word.
- Two messages can change places when WhatsApp addresses one by number and one by LID, or when one waited while the connector was away and the other comes the moment it is back. The newer one can then be taken for the answer to a question.
- When WhatsApp refuses a message only after the device has stopped waiting for its answer, 25 seconds after sending, the relay doesn't hear of it. Its session keeps reading that the message may have arrived.
- When the owner changes their profile name, Baileys announces the new name in a way that counts as being online. The device reports itself as unavailable again right behind it.
- A message longer than about 30,000 letters, or 20,000 in scripts that take more bytes, is cut, and says so.
- Edits and deletions are not followed, in the notes group neither.

`tests/integration/whatsapp-dedicated.test.ts` runs the real scripts for both people as processes against `tests/support/fake-whatsapp.ts`, a local stand-in for WhatsApp and the phones that encrypts for real. Run it after every Baileys update.

## Not implemented, deliberately

### Reverse session discovery

Publishing a session the operator started by hand so it appears in chat is
**not implemented and will not be**. It was considered and rejected. This note
exists so the absence reads as a decision rather than an oversight; the
bridge-owned session picker (`/p`, `/s`) is a different feature and is not this.

### Interactive questions over ACP

**Questions cannot be answered over ACP. This is a property of the transport,
not a gap in this fork.**

opencode's ACP agent makes exactly three client-bound calls, declared at
`packages/opencode/src/acp/service.ts`:

```ts
type ServiceConnection = Pick<AgentSideConnection, "sessionUpdate"> &
  Partial<Pick<AgentSideConnection, "requestPermission" | "writeTextFile">>
```

`sessionUpdate` is a notification and `writeTextFile` is a file callback, so
`requestPermission` is the only client-bound *request* -- the only place the
agent asks the client something and waits for an answer. Deviation 8 above
implements that one.

The `question` tool does not use it. `Question.Service.ask()` publishes a
`question.asked` event and awaits a deferred; the reply arrives through
opencode's HTTP API (`/question/list`, `/question/reply`, `/question/reject`)
or its own TUI. The ACP event handler in `packages/opencode/src/acp/event.ts`
switches on exactly four event types -- `session.status`, `permission.asked`,
`message.part.updated`, `message.part.delta` -- and `question.asked` is not
among them. The string `question` does not appear anywhere in opencode's `acp`
directory.

Vibeterm's `vibeterm_async_question` is built on the same question
infrastructure and is unavailable for the same reason.

Consequences, stated plainly:

- A question asked by an agent running under this bridge is **not** rendered in
  chat, because the bridge is never told about it.
- No text in chat settles a question. Displaying a question is not answering
  one, and this fork does not pretend otherwise.
- Reaching questions would require polling opencode's HTTP API alongside the
  ACP transport. That is a second control channel into another process's
  session, and it is not built here.
