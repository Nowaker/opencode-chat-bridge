# Configuration Reference

This document describes all configuration options for opencode-chat-bridge.

## Quick Setup

1. Copy `chat-bridge.json.example` to `chat-bridge.json` and edit local bridge settings
2. Create `opencode.json` with the `chat-bridge` agent
3. Run `bun src/cli.ts`

`chat-bridge.json` is intentionally ignored by git. Keep deployment-specific connector settings, local paths, and credentials there. Commit safe defaults or examples to `chat-bridge.json.example` instead.

## ACP backend

The bridge can launch any ACP v1 stdio agent. Configure the executable, argument vector, stable backend identity, and optional workspace profile in `chat-bridge.json`:

```json
{
  "sessionStorePath": "./.opencode/chat-sessions.json",
  "acp": {
    "command": "/usr/local/bin/ferrum",
    "args": ["acp"],
    "backendId": "ferrum",
    "profileDir": "./profiles/ferrum-chat"
  }
}
```

Each connector/thread receives a deterministic working directory. The profile is copied into that directory before the ACP process starts, so it can provide backend-specific policy, instructions, and skills. The bridge persists `sessionId`, canonical `cwd`, and `backendId` in `sessionStorePath`; it resumes matching sessions after restart and deletes the mapping and backend session on `/clear`.

`backendId` must change when the configured backend or its incompatible session format changes. ACP processes inherit the bridge environment; keep credentials outside profiles and the session store.

#### Pinning the workspace

`acp.sessionCwd` pins every bridge-started session to one existing directory instead of a generated per-thread workspace:

```json
{
  "acp": {
    "sessionCwd": "/home/you/projects/your-project"
  }
}
```

Default is `""`, which keeps upstream's generated workspaces.

**Trade-off.** opencode derives a project identity by hashing the working directory. Generated workspaces keep bot sessions out of your own session lists and keep threads from colliding; pinned sessions share one project identity and appear in that project's session list. In exchange the agent runs inside a real project and inherits its `AGENTS.md`.

A pinned directory is treated as yours, not as bridge state: the bridge never copies config or profile files into it, and session expiry never deletes it. A pinned directory that does not exist is an error rather than something to create.

### Ferrum backend notes

[Ferrum](https://codeberg.org/ominiverdi/ferrum) is a small Rust-native Linux coding agent. It can be used directly as an ACP v1 stdio backend:

```bash
ferrum acp
```

Ferrum is useful for chat bot deployments because it starts quickly, has low runtime overhead, persists durable JSONL sessions, and has explicit tool policy. The bridge has been validated with Ferrum for executable/argument selection, per-thread workspaces, text and thought streaming, command discovery, cancellation, process restart, session resume/delete, and restrictive workspace policy.

A typical Ferrum chat profile keeps broad local authority off by default and exposes specific capabilities through MCP:

```toml
mcp_enabled = true

[tools]
deny = ["write", "edit", "bash", "wait"]
writable_roots = ["."]

[[mcp.servers]]
name = "search"
command = "/usr/local/bin/search-mcp"
args = []
enabled = true
```

Useful Ferrum features for this setup:

- `AGENTS.md` context loading and Agent Skills-style instruction packages
- configurable providers, models, thinking, safety, and context budget
- OpenAI-compatible providers and ChatGPT/Codex OAuth
- bounded native tools for file access, search, editing, and shell execution
- allow/deny tool exposure policy
- stdio MCP client support with namespaced tools
- project-local `.ferrum/config.toml` restrictions for tools, roots, skills, MCP access, safety, and tool-round limits

Ferrum is not a sandbox: an allowed tool or MCP server runs with the Unix permissions of the Ferrum process. Its safety model is still meaningful. Native tools and shell execution are bounded and policy-checked; writable roots and safety tiers limit mutation; MCP servers get a filtered environment, explicit env allowlists, bounded protocol frames/schema/output, stderr withholding from model-visible errors, sanitized tool-name collision checks, transport quarantine on framing failure, and Linux process-tree cleanup through delegated cgroup-v2 when available.

For production chat bots, configure only trusted MCP commands, pass only required environment variables, keep credentials outside copied profiles and session stores, and prefer narrow MCP tools over enabling general shell access.

## Standalone ACP response timestamps

Set the top-level `responseTimeZone` in `chat-bridge.json` (for example, `"America/Chicago"`), or set `ACP_RESPONSE_TIME_ZONE` in the connector process environment. The environment variable takes precedence. Use an IANA time zone name such as `Europe/Warsaw` or `UTC`, not a numeric offset. Omit both to use the connector process's time zone; an empty override also uses that zone. An invalid value logs a warning and falls back to the process zone. The chosen zone is shared by everyone served by the connector; the bridge does not know or promise to match any receiver's time zone.

On Slack, Matrix, Discord, WhatsApp, Telegram, Mattermost and web, standalone ACP replies show recognized timestamps in that zone with the UTC original or equivalent in parentheses, for example `23:57 CST (05:57Z)`. The connector uses the UTC date of the fresh send for bare `Z` times. History previews and mirror updates have no message creation date, so they keep bare times unchanged and convert explicitly dated instants. A date is shown when the converted instant falls on a different local day than the send. Tool output and relay-mode messages are not changed by this setting.

Timestamp presentation leaves times inside a complete JSON object or array, and inside Markdown code, as written. Formatting runs before platform chunking and before ACP history previews are flattened and clipped.

If localization pushes a preview past its overall limit (6,000 characters for history, 4,000 for mirrors) but the unlocalized preview fits, the bridge sends the full unlocalized preview. If the unlocalized preview also exceeds that limit, clipping still applies. A localized line that would be clipped uses the original time text instead.

Discord keeps the original text of a line if localization alone would push it past Discord's 2,000-character limit. Other lines in the reply remain localized.

The web widget streams original chunks and applies the display text only when the answer is complete. Browser-local history stores and reopens the original text: the browser has no ACP presentation context when it reopens a local snapshot. Native browser selection and copy use the visible text, including any localized times shown in the live answer.

## Relay mode

`RELAY_SOCKET` in a connector's environment switches it from running its own ACP agent to forwarding each authenticated message to the relay over that Unix socket (fork deviation 10). The Matrix and Slack connectors support it. In relay mode the connector starts no `opencode acp`, the container entrypoint installs no opencode, and the bridge-local commands, session picker and chat permission replies are not used: the receiving session's own approvals apply.

The relay itself is not part of this fork. It runs on the host as `vibeterm-channels` in [opencode-tools](https://gitlab.com/Nowaker/opencode-tools) (`_lib/vibeterm-channels/`), which documents its config file, delivery, the WhatsApp route and the attention feed. The wire types the connectors share with it are `src/relay/types.ts`, kept identical to its `_lib/vibeterm-channels/types.ts`.

What a connector does in relay mode:

- Authenticates the sender as always (stable-id room or channel and user allowlists, its own echo rejected, Matrix room encryption) and forwards the message with the trigger or mention removed. The relay checks both allowlists again.
- Forwards an untriggered reply inside a thread too, marked `implicit`; the relay answers it only in a thread it serves, which includes the thread of an attention post, where a reply answers that question or permission.
- Drains the relay's outbox and posts each item: a `reply` or an `attention` post as an ordinary message, a `notice` as a Matrix `m.notice`. Matrix sends each under the relay's transaction id, which the homeserver deduplicates; Slack has no such id, so a Slack post that may have gone out is never offered twice.
- Uses the message's own id as the event id: the Matrix event id, or the Slack message `ts`, so the relay's reply thread is a real thread on the platform.
- On Matrix, passes on nothing that was written more than `matrix.maxMessageAgeHours` (default `24`) ago. After a longer break it would carry out requests that may be settled long since. The room gets one line about them: how many messages and reactions, and from when to when, in `responseTimeZone`. A connector without a saved place passes on nothing that was written before its first start.
- On Matrix, uses a 15-second idle `/sync` wait in relay mode. Titles require full state read since startup or the last relevant state change or limited timeline, and a fully processed sync whose request started no more than 45 seconds ago on both the wall and monotonic clocks. Unaffected rooms keep that proof while the next sync is being processed, but new reads do not publish proof until processing finishes. Request or processing failure, including a sync passed on without the SDK, invalidates all saved proof; a wall-clock regression also invalidates it. A pending or failed read is not proof. Before an outbox poll, the connector waits up to one second total for state reads in progress. Ordinary posts do not require a sealed room. See [fork deviation 10](FORK_DEVIATIONS.md#10-relay-mode-a-connector-hands-its-chat-to-a-host-session) for the full sealed-room policy.
- Hands the owner's voice notes over for transcription on the host (`POST /v1/voice`, `src/relay/voice.ts`): Matrix `m.audio`, Element's voice messages included, downloaded and, in an encrypted room, decrypted with the connector's own E2EE device (`connectors/matrix-media.ts`); Slack audio clips and shared audio files, downloaded with the bot token (`connectors/slack-media.ts`), which needs the `files:read` scope. Only an allowlisted sender's audio in an allowlisted room is downloaded, and nothing over 20 MiB. A note cannot carry the trigger, so a top-level note or a Reply is forwarded as a prompt, and a note in a thread is `implicit`. A download or hand-over that fails gets a line in the note's thread. The relay transcribes it with whisper.cpp; see its README, "Voice notes".


## OTP broker

`ai-bridge-otp` (fork deviation 11) receives login codes from the SMS Forward app and hands each one to the session that asked for it. It is a host process of its own, separate from the relay:

```bash
bun src/otp/main.ts --state-dir ~/ai-bridge-runtime/bridge/otp --listen 127.0.0.1:4791
```

| Flag | Meaning |
|---|---|
| `--state-dir` | Required, a 0700 directory. Holds `otp.sqlite` and, by default, the files below. |
| `--listen` | Required. The webhook's address, loopback only (`127.0.0.1` or `::1`). |
| `--key-file` | The shared HMAC key, a 0600 file. Default `<state-dir>/webhook-signing-key`. Read at startup: to rotate it, replace the file, provision the phone and restart. |
| `--profiles` | Service profiles, a 0600 file. Default `<state-dir>/profiles.json`. Read on every `request`. |
| `--socket` | The CLI's Unix socket, made 0600. Default `<state-dir>/broker.sock`. |
| `--login-codes-switch PATH` | Optional path to the owner's Bun entry point, `vibeterm-opencode-client/bin/vt-stop-login-codes` in the Vibeterm checkout. Without it, no switch checks or control routes run. |

The database is opened with an exclusive lock, so a second broker on the same state directory refuses to start.

### Login codes switch

With the switch configured, `POST /v1/login-codes/state` takes `{"version":1,"ts_ms":…}`. `POST /v1/login-codes/stop` also requires `stop_id` (UUID). Both use the event signature and 300-second window, but no `Idempotency-Key`. They return `{state,since,by,alreadyOut,unconfirmed}`. `alreadyOut` counts codes given out in the 30 seconds before the stop, which cannot be called back; `null` means the switch could not say. Reusing a stop ID does not stop codes again. If the command fails, the broker still stops texted codes and returns 503; other login codes may still be on.

The broker runs the script with its own Bun: `--status --json` to read, `--json --id UUID --from "SMS Forward"` to stop. The switch adds the machine name to that label. `off` and `stopping` cancel open requests and erase held codes, including previously claimed codes. New deliveries are acknowledged without keeping a code. `unknown` leaves the last broker decision intact across restarts. A stop the switch reported ends with the next reading that says `on`, whatever its `since`: when a stop the service has already cleared is repeated late, the switch can call it a new one until the service recognizes it. Cancelled requests stay cancelled. While stopped, `request`, `resend`, `wait` and `claim` exit 7; text `status` shows the stop, while `status --json` keeps its request array.

If the command failed for the phone's stop, the switch may never have heard of it, so texted codes stay stopped although the switch says `on`. That ends when the switch answers a repeat of the same stop, which SMS Forward sends until it gets HTTP 200, or when the owner stops login codes elsewhere and turns them back on. A repeat that fails after the switch has answered the stop once changes nothing.

### The webhook

`POST /v1/events` receives deliveries. Without the optional switch routes, all other paths return 404. The SMS Forward app signs the raw body:

- Header `X-SmsForward-Signature: t=<ts_ms>,v1=<hex>`, where `<hex>` is the lowercase HMAC-SHA256 of the body bytes keyed with the key file's text.
- Header `Idempotency-Key: <delivery_id>`.
- The body is at most 16 KiB.

| Body field | Meaning |
|---|---|
| `version` | `1` |
| `ts_ms` | The send attempt's time on the phone, equal to the header's `t` and within 300 s of the desktop clock |
| `delivery_id` | A UUID, the same on every retry: the dedup key |
| `captured_at_ms` | The source's own time: an SMS's service-centre (PDU) time, or a notification's message time |
| `age_ms` | Optional. The phone's measure of the event's age at this attempt |
| `source.kind` | `sms` or `notification` |
| `source.number`, `source.name` | Sender address and display name |
| `source.package` | Required for a notification |
| `source.time_basis` | Optional. Which clock `captured_at_ms` came from; shown in receipts, never used for matching |
| `body`, `label` | The text, and the forwarding rule's label |
| `redirect_id`, `event_id` | The app's rule id and its legacy local event id |
| `test` | Optional. `true` marks a synthetic event, which can only match a `--test` request |

Answers, which never echo the source, body, label or a code:

| Status | Body | Meaning |
|---|---|---|
| 200 | `{"status":"stored","receipt_id":"rct_..."}` | Committed before the answer |
| 200 | `{"status":"duplicate","receipt_id":"rct_..."}` | Already stored with the same immutable fields. Nothing changes but a counter |
| 409 | `{"status":"conflict"}` | The same `delivery_id` with different immutable fields |
| 400, 413 | `{"status":"invalid","error":"<field>"}` | A field, the JSON, or the size is wrong |
| 401 | `{"status":"bad_signature"}`, `{"status":"stale_signature"}` | Wrong MAC, or `t` not the body's `ts_ms`; or more than 300 s away |
| 500 | `{"status":"error"}` | Not stored. The phone retries |

The immutable fields hashed for a duplicate are `version`, `redirect_id`, `event_id`, `delivery_id`, `captured_at_ms`, `source.kind`, `source.number`, `source.name`, `source.package`, `body`, `label` and `test`. `ts_ms` and `age_ms` change on every attempt, and `age_ms` disappears after a phone reboot.

### Service profiles

A request for a service inherits that service's hints from `profiles.json`. A flag on `request` replaces the profile's value for the same hint.

```json
{ "spruce": { "senders": ["<private>"], "bodyPattern": "Spruce" } }
```

| Key | Meaning |
|---|---|
| `senders` | Sender addresses. Compared without whitespace, dashes, dots or brackets, and lowercased |
| `bodyPattern` | A JavaScript regular expression, matched case-insensitively |
| `packages` | Android packages, for notifications |
| `codePattern` | A JavaScript regular expression, default `\b\d{4,8}\b`. Its first capture group is the code when it has one. A body with two different matches has no code |

A profile names the sender a provider's codes come from, so write it without printing that sender:

```bash
bun src/otp/profiles.ts --profiles <state-dir>/profiles.json --service spruce \
  --senders-from <private.json> --pointer /candidates/0/sender --body-pattern Spruce
```

It reads the sender at the JSON pointer inside the process, refuses a source file that is not private, and prints only counts.

### The CLI

`src/otp/cli.ts`, installed on PATH as `ai-bridge-otp`. It finds the broker through `--socket` or `AI_BRIDGE_OTP_SOCKET`. Its session is `--session`, or `VIBETERM_SESSION_ID` by default.

| Command | Result | Exit |
|---|---|---|
| `request --service S --account A [--challenge C] [--window 10m] [--sender X]... [--body-pattern RE] [--package P]... [--code-pattern RE] [--test] [--supersede]` | `request_id=...` and `expires_at=...` | 0; 5 `busy`, with the holder's request id, session and expiry; 1 without hints |
| `resend ID` | `not_before=...` | 0 |
| `wait ID [--timeout 10m] [--out PATH]` | `matched PATH`, writing `OTP_CODE=<code>` to PATH (0600; default `$XDG_RUNTIME_DIR/ai-bridge-otp/ID.env`) | 0 matched, 2 expired or timed out, 3 ambiguous, 4 cancelled |
| `claim ID [--out PATH]` | The same, without waiting | As `wait`, plus 6 `pending` |
| `cancel ID` | `cancelled ID`; after a claim, `rejected ID` | 0 |
| `status [ID] [--json]` | States, ids, times and counts | 0 |
| `receipts [--since 1h] [--json]` | Per delivery: `delivery_id`, receipt id, stored time, `ts_ms`, `captured_at_ms`, `capture_desktop_ms`, computed age, duplicates, state and the requests it was tested against | 0 |

Any other failure exits 1. A request is open for its window: 10 minutes by default, 30 at most. `--supersede` cancels a conflicting request only when it belongs to the same session.

To use it:
- Register before triggering the provider's challenge, and `resend` before re-triggering it. A code captured before `request`, or before the latest `resend`, never counts.
- Report a code the provider rejected with `cancel` (recorded as `rejected`, and the code deleted), then make a new request.
- A repeated `claim` by the requesting session returns the same code until it is deleted. Another session's claim exits 1.

Read the OTP_CODE file with the browser tool's `secrets: {path: PATH, keys: ["OTP_CODE"]}`, or `source PATH` inside the one script that uses it. Never `cat`, `echo` or read it.

### Matching and retention

- An event is decided when it arrives, against the requests open then. It is eligible for a request when all of these hold:
  - its `test` flag equals the request's;
  - every hint the request has matches;
  - exactly one code can be read from it;
  - its capture time on the desktop clock lies between the request's `not_before` and its expiry.
- Capture time:
  - For an SMS, its service-centre time, never later than its arrival.
  - For a notification, the earlier of its message time and its arrival minus its age.
  - The age is `age_ms`, or `max(0, ts_ms - captured_at_ms)` without it.
  - A source time more than 300 s after arrival is a `clock_anomaly` and matches nothing.
- Outcomes:
  - Eligible for exactly one open request: `matched`.
  - Eligible for two or more: `ambiguous`, and given to none.
  - Its hints fit an open request but it was captured before that request's `not_before`: `stale`.
  - Otherwise `unmatched`, with the reason (`no_request`, `hints:<which>`, `no_code`, `clock_anomaly`).
- A claim answers `ambiguous` when any candidate since the latest `resend` was ambiguous, or when two distinct codes arrived. Copies of the same code count once.
- Retention:
  - The event's content (number, name, body, label, package) is never written.
  - A matched code is deleted an hour after its request is claimed or closed.
  - Deliveries and closed requests are deleted after 7 days. A closed request drops its hints at once.
  - The broker purges every minute, then checkpoints the WAL. With `secure_delete`, a deleted code leaves no copy in free pages or old log frames.

## Session picker

The project/session picker is disabled by default because it exposes saved ACP working directories, session titles, and optional recent history previews.

Enable it explicitly:

```json
{
  "sessionPicker": {
    "enabled": true,
    "connectors": ["whatsapp"],
    "mirrorIntervalSeconds": 60
  }
}
```

Commands when enabled:

```text
/p, /p <n>      list/select saved working directories
/s, /s <n>      list/select saved sessions interactively
/m, /m <n>      stop/start read-only mirror mode
/r              reload current selected session
/d              detach without deleting the backend session
```

`connectors` limits where the picker is available. If empty, all connectors may use it. Keep it disabled for shared rooms unless the session paths and history are safe to expose there.

## opencode.json (OpenCode backend)

The `opencode.json` file defines the secure OpenCode agent configuration:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "default_agent": "chat-bridge",
  "agent": {
    "chat-bridge": {
      "description": "Secure chat assistant",
      "mode": "primary",
      "prompt": "You are a helpful assistant. You can search the web and check time.",
      "permission": {
        "read": "deny",
        "edit": "deny",
        "bash": "deny",
        "glob": "deny",
        "grep": "deny",
        "task": "deny",
        "todowrite": "deny",
        "todoread": "deny",
        "webfetch": "deny",
        "codesearch": "deny",
        "question": "allow",
        "time_*": "allow",
        "weather_*": "allow",
        "web-search_*": "allow"
      }
    }
  }
}
```

### Key Settings

| Setting | Description |
|---------|-------------|
| `default_agent` | Agent used by default for new sessions |
| `agent.*.mode` | `"primary"` for main agents, `"subagent"` for helpers |
| `agent.*.prompt` | System prompt for the agent |
| `agent.*.permission` | Tool permissions (allow/deny/ask) |

## Permission Configuration

### Permission Actions

| Action | Behavior |
|--------|----------|
| `"allow"` | Tool executes immediately |
| `"deny"` | Tool blocked, error returned to LLM |
| `"ask"` | Requires user confirmation |

For chat bots, use `"allow"` or `"deny"`. The `"ask"` action requires interactive confirmation.

### Tool Names

Built-in tools:
- `read` - Read files
- `edit` - Edit files
- `bash` - Execute commands
- `glob` - Find files
- `grep` - Search file contents
- `task` - Spawn subagents
- `todowrite` - Write todos
- `todoread` - Read todos
- `webfetch` - Fetch URLs
- `codesearch` - Search code
- `question` - Ask user questions

### MCP Tool Permissions

MCP tools use the pattern `<server>_<tool>`:

```json
{
  "permission": {
    "time_*": "allow",
    "weather_*": "allow",
    "web-search_*": "allow"
  }
}
```

**Wildcard matching:** `*` matches any characters, so `weather_*` allows all weather tools.

### Available MCP Servers

Check installed MCP servers:

```bash
opencode mcp list
```

Common servers:

| Server | Tools |
|--------|-------|
| `time` | `time_get_current_time`, `time_convert_time` |
| `weather` | `weather_get_weather`, `weather_get_forecast`, `weather_search_location` |
| `web-search` | `web-search_full-web-search`, `web-search_get-web-search-summaries`, `web-search_get-single-web-page-content` |
| `chrome-devtools` | Browser automation (deny for chat bots) |

Any MCP server can be used. Check available servers with `opencode mcp list`.

### Disabling MCP Servers Locally

Your global OpenCode config (`~/.config/opencode/opencode.json`) may have MCP servers enabled that you don't want the chat bot to use. You can disable them in your local project config.

**Problem:** Global config has `chrome-devtools` enabled, but you don't want the chat bot to use it.

**Solution:** Add an `mcp` section to your project's `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "model": "anthropic/claude-sonnet-4-5",
  "default_agent": "chat-bridge",
  
  "mcp": {
    "chrome-devtools": {
      "enabled": false
    }
  },
  
  "agent": {
    "chat-bridge": {
      ...
    }
  }
}
```

**How it works:**
- Local config **overrides** global config
- You only need to specify `"enabled": false"` - not the full server definition
- Other MCP servers (time, weather, web-search) remain enabled from global config

**Important:** Disabling the MCP server prevents tools from being loaded. But the model may still "think" it has access if tools were visible in a previous session. For complete blocking, combine with permission denials:

```json
{
  "mcp": {
    "chrome-devtools": { "enabled": false }
  },
  
  "agent": {
    "chat-bridge": {
      "permission": {
        "chrome-devtools_*": "deny"
      }
    }
  }
}
```

The wildcard `chrome-devtools_*` denies ALL tools from that MCP server.

### Disabling a Whole MCP Server vs Single Functions

There are two ways to block MCP tools:

#### Method 1: Disable the Entire MCP Server

Use the `mcp` section to prevent the server from loading at all:

```json
{
  "mcp": {
    "chrome-devtools": {
      "enabled": false
    }
  }
}
```

This completely disables ALL tools from that server. The tools won't be loaded or visible to the model.

#### Method 2: Deny Individual Functions

Use the `permission` section to block specific tools while keeping others:

```json
{
  "agent": {
    "chat-bridge": {
      "permission": {
        "weather_set_default_location": "deny"
      }
    }
  }
}
```

This allows most weather tools but blocks the one that saves state.

#### Method 3: Wildcard Deny All Functions from an MCP

Use `*` to deny all tools from a server without disabling it:

```json
{
  "agent": {
    "chat-bridge": {
      "permission": {
        "chrome-devtools_*": "deny"
      }
    }
  }
}
```

#### Comparison

| Goal | Method | Config |
|------|--------|--------|
| Block entire MCP server | MCP disable | `"mcp": { "server": { "enabled": false } }` |
| Block all tools from MCP | Wildcard deny | `"permission": { "server_*": "deny" }` |
| Block one specific tool | Single deny | `"permission": { "server_tool": "deny" }` |
| Allow one tool, block rest | Selective | `"server_*": "deny"` + `"server_tool": "allow"` |

#### Example: Allow Only Some web-search Tools

```json
{
  "permission": {
    "web-search_*": "deny",
    "web-search_get-web-search-summaries": "allow"
  }
}
```

This denies all web-search tools by default, then explicitly allows only the lightweight summary search.

### Why Both MCP Disable AND Permission Deny?

| Method | What it does |
|--------|--------------|
| `mcp.enabled: false` | Server not loaded, tools don't appear |
| `permission: deny` | Tools blocked at execution time |

Using both provides defense in depth:
1. MCP disable prevents tools from loading
2. Permission deny blocks execution if tools somehow load
3. The model won't list capabilities it can't use



## Skills

Skills are custom instruction sets that the AI can load via the `skill` tool.
They provide domain-specific context, formatting preferences, or personas.

### Creating Skills

Skills live in `.opencode/skills/<name>/SKILL.md`:

```
.opencode/
  skills/
    weather/
      SKILL.md
    assistant/
      SKILL.md
```

**Example skill** (`.opencode/skills/weather/SKILL.md`):

```markdown
# Weather Skill

When reporting weather, always include:
- Temperature in Celsius
- Wind speed and direction
- Humidity percentage

Format as a markdown table for chat readability.
```

### Enabling Skills

1. Add `skill: allow` to agent permissions in `opencode.json`:

```json
{
  "agent": {
    "chat-bridge": {
      "permission": {
        "skill": "allow"
      }
    }
  }
}
```

2. The bridge automatically symlinks `.opencode/` to session directories

3. Users can invoke skills via chat:
```
!oc /weather    # Loads the weather skill
```

### Skills vs Commands vs Tools

| Type | Location | Purpose |
|------|----------|---------|
| **Skills** | `.opencode/skills/` | Instructions loaded by AI via `skill` tool |
| **Commands** | `.opencode/commands/` | Prompts invoked with `/name`, shown in /help |
| **Tools** | `.opencode/tools/` | Code the AI can execute |

### Notes

- Skills are local config - don't commit secrets to git
- The `.opencode/` directory is gitignored by default
- Skills require both `skill: allow` permission and the symlink setup

## Tool Messages

`toolMessages` controls which tool activity the bridge returns to the chat
channel. Tool authorization remains part of the ACP backend security profile;
these settings affect presentation only.

```json
{
  "toolMessages": {
    "mode": "events",
    "showArguments": false,
    "showOutputFor": ["bash"],
    "maxTraceEntries": 20
  }
}
```

- `mode` selects the tool-call presentation:
  - `off` hides tool calls.
  - `events` sends one immutable message per call and is the default.
  - `status` maintains one editable message with the current tool and totals.
  - `trace` maintains one editable cumulative tool-call ledger.
- `showCalls` is a legacy compatibility switch and is no longer needed in new
  configurations. If present, `false` always resolves to `mode: "off"`.
- `showArguments` allows argument values into call notices at all. Which values
  is then decided by `summaries` below; `false` empties the field allowlist.
  Arguments can contain local paths, queries, URLs, or other sensitive input,
  so the default is `false`.
- `showOutputFor` lists tool-name substrings whose raw output may be returned to
  chat. In this fork it is necessary but **not sufficient**:
  `safeOutput.allowRawToolOutput` must also be true, and defaults to false.
  With both set, `["*"]` returns output from every tool and an empty list
  suppresses all direct tool output. This setting is independent from `mode`;
  `mode: "off"` can still forward selected output.
- `maxTraceEntries` bounds each `trace` message. Longer traces continue in
  additional editable messages without discarding earlier calls.
- `summaries` decides what a tool call looks like in chat. Both allowlists
  default to empty, which reveals tool names and no argument values at all.

```json
{
  "toolMessages": {
    "showArguments": true,
    "summaries": {
      "allowedTools": ["vibeterm_*", "session_*", "task", "todowrite", "read"],
      "allowedFields": ["session", "title", "status", "description", "filePath"],
      "maxFieldLength": 120,
      "unlistedTools": "name"
    }
  }
}
```

- `summaries.allowedTools` selects which tools may show arguments. An entry
  matches exactly, or as a `prefix*` glob so a whole family such as
  `vibeterm_*` can be named at once. A `*` anywhere but the final character is
  not a wildcard.
- `summaries.allowedFields` selects which argument names may be rendered. Every
  other field is dropped, so an argument nobody anticipated cannot reach chat.
  Arrays and objects collapse to `[n items]` / `{n fields}`: an allowlisted
  field name says the field is safe to mention, not that everything nested
  inside it is safe to publish.
- `summaries.maxFieldLength` bounds each rendered value.
- `summaries.unlistedTools` is `name` (emit `ran <tool>`) or `hide` (say
  nothing) for tools outside `allowedTools`.

The ACP-supplied tool description is deliberately unused, because it is built by
joining raw argument values. Summaries are derived from the arguments
themselves so the allowlists apply. See
[Fork deviations](FORK_DEVIATIONS.md#4-tool-activity-is-summarized-against-allowlists).

The mode is global across WhatsApp, Telegram, Slack, Discord, Mattermost,
Matrix, and Web. Editable modes correlate progressive ACP updates by tool-call
ID. If a message can no longer be edited, the bridge continues in a replacement
message. The CLI retains event-style output.

For an editable audit trail with arguments:

```json
{
  "toolMessages": {
    "mode": "trace",
    "showArguments": true,
    "showOutputFor": [],
    "maxTraceEntries": 20
  }
}
```

For example, to show individual tool calls and output from Bash and time MCP
tools:

```json
{
  "toolMessages": {
    "mode": "events",
    "showArguments": false,
    "showOutputFor": ["bash", "mcp__time"]
  }
}
```

To show only the agent's final response:

```json
{
  "toolMessages": {
    "mode": "off",
    "showArguments": false,
    "showOutputFor": []
  }
}
```

## Verbose Error Messages

`verboseErrors` controls whether operational error messages surfaced to chat
users include the underlying backend error detail. It currently applies to
ACP session listing, loading, and reload errors (the catch blocks that used
to return a fixed friendly string).

```json
{
  "verboseErrors": false
}
```

- `verboseErrors: false` (default) keeps the existing friendly UX. Users see
  only the generic message such as `Could not list saved ACP sessions.`;
  the underlying error is still written to the bridge logs.
- `verboseErrors: true` appends the backend error detail on a new line, for
  example `Could not list saved ACP sessions.\nbackend unreachable`. Whitespace
  in the detail is collapsed, empty details are dropped, and the detail is
  bounded to 500 characters so ACP/backend errors cannot exceed connector
  message limits (e.g. Discord's 2000-character cap).

> **Security warning.** Backend error messages may expose internal paths,
> endpoints, hostnames, stack-trace fragments, or other sensitive operational
> details to anyone in the chat room. Only enable `verboseErrors` in trusted
> environments (private DMs, locked-down channels) and never in shared public
> channels where untrusted users can read the bot's replies. The detail is
> bounded but not redacted.

## Matrix HTML Formatting

By default, bot responses are sent as plain text. When `formatHtml` is enabled,
the Matrix connector converts markdown responses to HTML before sending, using
the Matrix `formatted_body` field. Matrix clients render the HTML while plain
text clients (IRC bridges, etc.) see the unformatted fallback.

### Enable in chat-bridge.json

```json
{
  "matrix": {
    "formatHtml": true
  }
}
```

### What it does

| With `formatHtml: false` (default) | With `formatHtml: true` |
|-------------------------------------|-------------------------|
| `sendText()` - plain text only | `sendMessage()` with `format: org.matrix.custom.html` |
| Markdown syntax visible as raw text | Bold, lists, links and code rendered natively |
| Works on all clients equally | HTML for Matrix, plain text fallback for others |

Element X shows no tables, images or checkboxes in a message. A table is therefore sent as a list with one entry per row, an image as a link and a checkbox as ☑ or ☐. Text that looks like an HTML tag stays text, except `<br>`.

### When to use it

- Enable when your primary audience uses Matrix/Element clients
- Leave disabled for IRC-bridged rooms or plain text environments
- The plain text `body` is always included as a fallback

## CLI Options

```bash
# Interactive mode
bun src/cli.ts

# Single prompt
bun src/cli.ts "What time is it?"
```

### Interactive Commands

| Command | Description |
|---------|-------------|
| `exit` | Exit the CLI |
| `quit` | Exit the CLI |

## Agent Configuration

### Multiple Agents

Define multiple agents for different purposes:

```json
{
  "agent": {
    "chat-bridge": {
      "description": "Secure chat assistant",
      "mode": "primary",
      "permission": {
        "read": "deny",
        "bash": "deny"
      }
    },
    "researcher": {
      "description": "Deep research mode",
      "mode": "primary",
      "permission": {
        "web-search_*": "allow"
      }
    },
    "coder": {
      "description": "Code-focused assistant",
      "mode": "primary",
      "permission": {
        "read": "allow",
        "glob": "allow",
        "grep": "allow",
        "edit": "deny"
      }
    }
  }
}
```

### Agent Settings

| Setting | Description | Default |
|---------|-------------|---------|
| `mode` | `"primary"` or `"subagent"` | `"all"` |
| `description` | Human-readable description | - |
| `prompt` | System prompt | OpenCode default |
| `model` | LLM model override | Config default |
| `temperature` | Response randomness | Model default |
| `permission` | Tool permissions | Config default |

## Model Configuration

### Default Model

**IMPORTANT:** You MUST set the `model` field in `opencode.json`. Without it, OpenCode defaults to `opencode/big-pickle` (a free but less capable model).

Set in `opencode.json`:

```json
{
  "model": "anthropic/claude-sonnet-4-5"
}
```

### Per-Agent Model

Override for specific agents:

```json
{
  "agent": {
    "fast-helper": {
      "model": "anthropic/claude-haiku-4-5",
      "permission": { "read": "deny" }
    }
  }
}
```

### Available Models

Check available models:

```bash
opencode model list
```

Common models:
- `anthropic/claude-sonnet-4-*` - Good balance
- `anthropic/claude-opus-4-*` - Most capable
- `anthropic/claude-haiku-4-*` - Fastest
- `openai/gpt-4o` - OpenAI
- `google/gemini-*` - Google

## Environment Variables

### Trigger Prefix

The trigger prefix can be set globally in `chat-bridge.json` or overridden per connector via environment variables:

| Env var | Connector | Fallback |
|---------|-----------|----------|
| `SLACK_TRIGGER` | Slack | `chat-bridge.json` trigger |
| `DISCORD_TRIGGER` | Discord | `chat-bridge.json` trigger |
| `MATRIX_TRIGGER` | Matrix | `chat-bridge.json` trigger |
| `MATTERMOST_TRIGGER` | Mattermost | `chat-bridge.json` trigger |
| `WHATSAPP_TRIGGER` | WhatsApp | `chat-bridge.json` trigger |
| `WEB_TRIGGER` | Web | `chat-bridge.json` trigger |

This lets you run multiple connectors with different triggers from the same config.

### Other Variables

```bash
# OpenCode configuration
OPENCODE_MODEL="anthropic/claude-sonnet-4-20250514"
OPENCODE_CONFIG="/path/to/opencode.json"

# For chat connectors
MATRIX_ACCESS_TOKEN="syt_..."
DISCORD_TOKEN="..."
```

### User Allowlists

Each chat connector restricts access to a connector-specific list of user IDs.

**This fork fails closed: an empty or missing allowlist denies every sender.** Upstream treats an empty list as "no restriction"; that is inverted here, so a half-configured bridge stays silent instead of answering everyone who can reach it. Startup logging prints `(none -- every sender is denied)` so a silent bridge is distinguishable from a broken one. See [Fork deviations](FORK_DEVIATIONS.md#1-allowlists-fail-closed).

For WhatsApp, `allowedUsers` filters non-owner senders; the linked WhatsApp account itself is always exempt from the *user* allowlist, but never from the *group* allowlist below.

These IDs are platform-native identifiers, not always human-friendly usernames or phone numbers. For example, Slack uses member IDs like `U01ABC123`, while WhatsApp may use a sender ID shown in connector logs.

WhatsApp also supports personal linked-account mode:

```json
{
  "whatsapp": {
    "respondToOthers": false
  }
}
```

When `respondToOthers` is `false`, only messages sent by the linked WhatsApp account can trigger the bot. Messages from other people are ignored even if they use the trigger. WhatsApp self-chat plain text is always accepted as a prompt from the owner; other chats still require the configured trigger.

For WhatsApp personal deployments, prefer `whatsapp.respondToOthers: false` over `allowedUsers`; WhatsApp sender IDs may be LID-style identifiers rather than phone numbers and can be hard to map to contacts.

In `chat-bridge.json`:

```json
{
  "slack": { "allowedUsers": ["U01ABC123", "U02DEF456"] },
  "whatsapp": { "allowedUsers": ["34600111222"] },
  "matrix": { "allowedUsers": ["@alice:matrix.org"] },
  "discord": { "allowedUsers": ["123456789012345678"] },
  "mattermost": { "allowedUsers": ["user-id-1"] }
}
```

Environment variable overrides:

| Env var | Connector |
|---------|-----------|
| `SLACK_ALLOWED_USERS` | Slack |
| `WHATSAPP_ALLOWED_USERS` | WhatsApp |
| `WHATSAPP_RESPOND_TO_OTHERS` | WhatsApp owner-only mode (`false` = ignore other people) |
| `MATRIX_ALLOWED_USERS` | Matrix |
| `DISCORD_ALLOWED_USERS` | Discord |
| `MATTERMOST_ALLOWED_USERS` | Mattermost |

Breaking change: WhatsApp now uses `allowedUsers` / `WHATSAPP_ALLOWED_USERS`. The older `allowedNumbers` / `WHATSAPP_ALLOWED_NUMBERS` names were removed.

### Channel Allowlists

Alongside the user allowlist, each connector restricts which chats it may read or write. **This is also fail-closed: an empty or missing list denies every chat.**

```json
{
  "slack": { "allowedChannels": ["C0EXAMPLE01"] },
  "matrix": { "allowedRooms": ["!example:matrix.example.net"] },
  "whatsapp": { "allowedGroups": ["120363000000000000@g.us"] }
}
```

Values are **stable platform IDs**, never display names, which any participant can change:

| Platform | Setting | ID shape | Where to find it |
|---|---|---|---|
| Slack | `slack.allowedChannels` | `C...` | Channel details, or the last path segment of the channel URL |
| Matrix | `matrix.allowedRooms` | `!room:server` | Room settings > Advanced > Internal room ID |
| WhatsApp | `whatsapp.allowedGroups` | `...@g.us` | Connector logs on an inbound message from that group |

Matching is exact -- never prefix or substring -- so a lookalike ID cannot slip through. The two gates are independent: passing the user check does not imply the channel check.

Environment variable overrides:

| Env var | Connector |
|---------|-----------|
| `SLACK_ALLOWED_CHANNELS` | Slack |
| `MATRIX_ALLOWED_ROOMS` | Matrix |
| `WHATSAPP_ALLOWED_GROUPS` | WhatsApp |

Enforcement sits at each connector's inbound edge, before deduplication and before any session is created, so a message from a non-allowlisted chat allocates no ACP process.

### Safe Output

`safeOutput` governs what may leave the bridge regardless of presentation settings.

```json
{
  "safeOutput": {
    "redactSecrets": true,
    "allowRawToolOutput": false
  }
}
```

- `redactSecrets` (default `true`) masks credential shapes -- provider tokens, JWTs, private key blocks, `Bearer` headers, URL userinfo, and `NAME=value` where the name announces a secret. It is a backstop behind the allowlists, not a replacement for them: a tool summary is already redacted field by field, but the final assistant answer is model-authored text no allowlist has inspected.

  Applied at each connector's send chokepoint on **WhatsApp, Matrix and Slack**, so it covers final answers, tool notices, errors, permission prompts and captions alike. **Discord, Mattermost, Telegram and Web send their own text unredacted** -- tool summaries are still safe there, but their final answers are not. Inbound text is never redacted.
- `allowRawToolOutput` (default `false`) is a second gate in front of `toolMessages.showOutputFor`. Both must be true before a whole raw tool result is forwarded verbatim. Raw results are unbounded and cannot be filtered per field, so upstream's behaviour requires opting back in.

### Permissions

```json
{
  "permissions": {
    "interactive": true,
    "timeoutSeconds": 180
  }
}
```

- `interactive` (default `true`) holds an incoming `session/request_permission` open and posts it to the originating thread for a decision. When `false` the bridge keeps upstream's behaviour of rejecting immediately.
- `timeoutSeconds` (default `180`) bounds how long a request is held. **The agent is blocked for this entire window**, so keep it short. On expiry the request is answered with its reject option and the channel is told.

A reply is accepted only when it names the request's correlation token, comes from an allowlisted stable sender ID, arrives in the same thread the request was posted to, and lands inside the window. The decision must be an option's 1-based number or its exact ID or name; ambiguous text such as "yes" or "sure, go ahead" is refused explicitly. See [Fork deviations](FORK_DEVIATIONS.md#8-permissions-round-trip-to-chat).

Presenting a held request is wired per connector. **WhatsApp, Matrix and Slack** post it and accept a reply. **Discord, Mattermost, Telegram and Web** do not: with `interactive: true` their requests are denied automatically once the window plus a grace margin has passed, so the turn ends with a refusal instead of stalling. Set `interactive: false` on those deployments to get the immediate refusal instead of a delayed one.

Answer in the thread that asked. Each connector treats its own session key as the thread: the chat on WhatsApp, `roomId:threadRootEventId` on Matrix, `channelId:threadTs` on Slack. A reply in a different thread is never an approval.

Interactive **questions** (opencode's `question` tool and Vibeterm's `vibeterm_async_question`) are **not reachable over ACP at all** and no setting enables them. See [Fork deviations](FORK_DEVIATIONS.md#interactive-questions-over-acp).

### Per-connector output boundary

```json
{
  "whatsapp": { "autoUploadFiles": false, "logInboundMessages": false, "aiPrefix": "[AI] " },
  "slack":    { "autoUploadFiles": false, "logInboundMessages": false },
  "matrix":   { "autoUploadFiles": false, "logInboundMessages": false }
}
```

- `autoUploadFiles` (default `false`) controls whether file paths found in tool results *or in the model's own prose* are read from disk and uploaded to the chat. Upstream does this unconditionally, independently of `toolMessages`, so turning tool messages off does not disable it there.

  **On Matrix the key is wider, deliberately and asymmetrically:** it also covers image bytes the agent emits inline, which on WhatsApp it does not. So an image an approved `read` returned reaches a WhatsApp chat and not a Matrix room, with the same setting. That is a decision rather than a gap -- bytes an approved read puts in the model's context can leave in any shape the model picks, so guarding the one emitter that sends them as a *file* changes their form rather than whether they go, and the approval of the read is the real gate. Do not "align" the connectors in either direction without asking: adding the guard to WhatsApp closes nothing, and removing Matrix's guard is a loosening.

  **Nothing else stops an upload.** Denying tools in `opencode.json` does not, because when the model merely names a path the *bridge* opens the file and no tool call happens. `safeOutput.allowRawToolOutput: false` does not, because the buffers those paths are scraped from are filled before the show/hide decision, which only suppresses printing. Measured, not assumed -- see [Fork deviations](FORK_DEVIATIONS.md#7-file-upload-and-message-logging-are-opt-in).
- `logInboundMessages` (default `false`) controls whether inbound message bodies are written to stdout. With it off, the connector logs the sender, the session and a character count only -- enough to diagnose routing without putting correspondence in `docker logs`. On Matrix this matters most: the connector decrypts an E2EE room to work, so logging the body puts into the process log exactly what the room's encryption keeps off the wire.

These keys exist only where the connector reads them, and setting one on a connector that does not read it does nothing. **Discord, Mattermost, Telegram and Web declare neither key: they upload scraped paths unconditionally, and all but Web also log inbound bodies.** See [Fork deviations](FORK_DEVIATIONS.md#7-file-upload-and-message-logging-are-opt-in) for the per-connector table.

- `aiPrefix` (WhatsApp only, default `"[AI] "`) is the marker prepended to every outbound text, including every chunk of a split message, at a single send boundary. The bridge sends as the owner's own account, so the marker is the only thing separating its messages from theirs. Chunking subtracts the prefix from the per-chunk budget, so a longer marker still cannot push a chunk over WhatsApp's limit.

  **A blank value is refused** and falls back to the default with a `[CONFIG]` warning. The same string is the fallback echo test, and every string starts with `""`, so an empty marker would classify every inbound message as the bridge's own echo and the connector would answer nothing at all -- silently, with nothing in the log to explain it.

  It is standardisation rather than a security control: the bridge runs as the same uid as everything else that can reach the account. Its job is to tell a human reading the chat which lines the bridge wrote.

## Example Configurations

### Minimal (CLI Only)

```json
{
  "$schema": "https://opencode.ai/config.json",
  "default_agent": "chat-bridge",
  "agent": {
    "chat-bridge": {
      "mode": "primary",
      "permission": {
        "read": "deny",
        "edit": "deny",
        "bash": "deny",
        "time_*": "allow",
        "web-search_*": "allow"
      }
    }
  }
}
```

### Full Production

```json
{
  "$schema": "https://opencode.ai/config.json",
  "model": "anthropic/claude-sonnet-4-5",
  "default_agent": "chat-bridge",
  
  "mcp": {
    "chrome-devtools": { "enabled": false },
    "antigravity-img": { "enabled": false }
  },
  
  "agent": {
    "chat-bridge": {
      "description": "Secure chat assistant",
      "mode": "primary",
      "prompt": "You are a helpful assistant in a chat interface.\n\nYOUR CAPABILITIES (only these):\n1) Web search and fetching web pages\n2) Time and timezone queries\n3) Document library access\n\nYOU DO NOT HAVE:\n- Browser automation or Chrome DevTools\n- Image generation\n- Filesystem access\n- Code execution\n\nDo NOT mention capabilities you don't have.",
      "permission": {
        "read": "deny",
        "edit": "deny",
        "bash": "deny",
        "glob": "deny",
        "grep": "deny",
        "task": "deny",
        "todowrite": "deny",
        "todoread": "deny",
        "webfetch": "deny",
        "codesearch": "deny",
        "question": "allow",
        
        "chrome-devtools_*": "deny",
        "generate_image": "deny",
        "image_quota": "deny",
        
        "time_*": "allow",
        "weather_*": "allow",
        "web-search_*": "allow"
      }
    }
  }
}
```

This configuration allows time, weather, and web-search MCP tools while denying all filesystem and dangerous tools.

## Session Management

Bot sessions are stored **outside the project git repo** to prevent them from cluttering your OpenCode session list.

**Why outside the git repo?** OpenCode uses the git root to create a unique project hash. If session directories are inside the repo, all bot sessions end up in the same project hash as your dev sessions. By storing them outside (in `~/.cache/`), OpenCode assigns them to the `global` project instead, keeping them completely separate from your development sessions.

### Session Storage Location

**Default:** `~/.cache/opencode-chat-bridge/sessions/<connector>/<channel-id>/`

**Override:** Set `SESSION_BASE_DIR` environment variable:
```bash
SESSION_BASE_DIR=/path/to/sessions
```

### Session Directory Structure

```
~/.cache/opencode-chat-bridge/sessions/
  slack/
    C0ABC123_1710000000_111/  # Slack thread session (channel:threadTs)
    C0ABC123_1710000000_222/  # Another thread in same channel
  matrix/
    _room1_server.org/  # Matrix room session (special chars sanitized)
  mattermost/
    abc123def456/  # Mattermost channel session
  whatsapp/
    1234567890/   # WhatsApp chat session
```

### Session Cleanup

Sessions are cleaned up in two ways:

**1. Startup cleanup (days-based):**
Old on-disk session directories are deleted when a connector starts.

```bash
# .env
SESSION_RETENTION_DAYS=7  # Default: 7 days
```

**2. Runtime expiry (minutes-based):**
A background sweep expires inactive in-memory sessions, removes their persisted
ACP mappings, and deletes their on-disk cache.

```bash
# .env
SESSION_RETENTION_MINS=30  # Default: 30 for Slack, unset for others
```

Sessions with active in-flight queries are never evicted. Both mechanisms coexist -- startup cleanup handles long-dead sessions, runtime expiry handles sessions that go stale while the bot is running.

### Session Commands

Users can manage their sessions via chat:

**Slack:**
- `!oc /status` - Show session info and directory location
- `!oc /clear` or `!oc /reset` - Clear session history
- `!oc /help` - Show available commands

**Matrix:**
- `!oc /status` - Show session info
- `!oc /clear` or `!oc /reset` - Clear session history
- `!oc /help` - Show available commands

**Mattermost:**
- `!oc /status` - Show session info
- `!oc /clear` or `!oc /reset` - Clear session history
- `!oc /help` - Show available commands

**WhatsApp:**
- `!oc /status` - Show session info
- `!oc /clear` or `!oc /reset` - Clear session history
- `!oc /help` - Show available commands

### Session Continuity

Each conversation thread maintains its own session. Users can reference previous messages as long as:
1. The session hasn't been manually cleared (`/clear`)
2. The session hasn't expired due to `SESSION_RETENTION_MINS` inactivity
3. The session is less than `SESSION_RETENTION_DAYS` old (on-disk cleanup at startup)
4. The connector hasn't been restarted (in-memory sessions are lost on restart)

For Slack specifically, sessions are per-thread. Other connectors use per-channel/room sessions.

### Debugging Sessions

To inspect a session directory:

```bash
ls -la ~/.cache/opencode-chat-bridge/sessions/slack/C0ABC123/
```

OpenCode stores session data in `~/.local/share/opencode/storage/session/<project-hash>/`. Since bot sessions are outside any git repo, they go to the `global` project (`~/.local/share/opencode/storage/session/global/`) instead of your dev project's hash.

To view session files for a specific bot session:

```bash
cd ~/.cache/opencode-chat-bridge/sessions/slack/C0ABC123
opencode session list
```

This won't pollute your main project session list since it's a different "project" (directory outside git).

## Troubleshooting

### "Agent not found"

Ensure `default_agent` matches an agent name:

```json
{
  "default_agent": "chat-bridge",
  "agent": {
    "chat-bridge": { ... }
  }
}
```

### "Tool blocked"

Check permission configuration. Tool calls are blocked if:
- Tool is set to `"deny"`
- Tool not explicitly allowed and no default `"*": "allow"`

### "No response"

1. Check OpenCode is installed: `opencode --version`
2. Check `opencode.json` exists in working directory
3. Check for errors in output

### "Wrong model being used" / "Big Pickle"

If the bot uses `opencode/big-pickle` instead of your intended model:

1. Add `"model": "anthropic/claude-sonnet-4-5"` to `opencode.json`
2. Without the `model` field, OpenCode defaults to free models
3. Verify with: `opencode models` to list available models

### "Images not displaying in Matrix"

If MCP tool images aren't showing in Matrix chat:

1. Tool results contain image path markers (e.g., `[DOCLIBRARY_IMAGE]...[/DOCLIBRARY_IMAGE]`)
2. These come in tool_result events, not in response text chunks
3. The Matrix connector captures tool results via `update` events
4. Check logs for `[IMAGE]` messages
