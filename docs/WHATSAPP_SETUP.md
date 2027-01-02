# WhatsApp Setup Guide

This guide walks you through setting up the WhatsApp connector for OpenCode Chat Bridge.

There are two ways to use WhatsApp here. The connector described first answers on one linked account with a local agent. To let sessions on a host write to two people and get their answers, go to [Two people, one linked device each](#two-people-one-linked-device-each).

## Overview

The WhatsApp connector uses [Baileys](https://github.com/WhiskeySockets/Baileys), a WebSocket-based library that connects directly to WhatsApp's servers. No browser or Puppeteer is required.

**How it works:**
1. On first run, a QR code appears in your terminal
2. Scan it with WhatsApp (Settings > Linked Devices > Link a Device)
3. The session is saved locally for automatic reconnection

## Step 1: Install Dependencies

The connector uses these packages (already in package.json):

```bash
bun install
```

Key dependencies:
- `baileys` - WhatsApp Web API
- `qrcode-terminal` - Displays QR code in terminal

## Step 2: Configure Environment (Optional)

The WhatsApp connector works with minimal configuration. Optionally add to `.env`:

```bash
# Message prefix to trigger bot (default: !oc)
WHATSAPP_TRIGGER=!oc

# Restrict bot to specific WhatsApp sender IDs (comma-separated, optional)
# Leave empty to respond to everyone who messages
# Check the connector logs for the [MSG] sender ID; recent WhatsApp accounts may use LID values, not phone numbers.
WHATSAPP_ALLOWED_USERS=1234567890,999888777666

# Personal linked-account mode: false means only your own WhatsApp messages trigger the bot.
# Other people's messages are ignored even if they use the trigger.
WHATSAPP_RESPOND_TO_OTHERS=false
```

## Step 3: Run the Connector

```bash
bun connectors/whatsapp.ts
```

On first run, you'll see:

```
Starting WhatsApp connector...
  Trigger: !oc
  Bot name: OpenCode Bot
  Auth folder: /path/to/.whatsapp-auth
  Allowed users: ALL (no filter)

Scan this QR code with WhatsApp:
▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄
█ ▄▄▄▄▄ █ ▀▀██▀█ ▄▄▄▄▄ █
...
```

## Step 4: Link WhatsApp

1. Open WhatsApp on your phone
2. Go to **Settings** > **Linked Devices**
3. Tap **Link a Device**
4. Scan the QR code shown in the terminal

Once linked, you'll see:

```
WhatsApp connected!
Bot user: 1234567890
```

## Step 5: Test the Bot

Send a message to the linked WhatsApp number:

```
!oc hello
!oc what time is it?
!oc search for map projections
```

If you message yourself in WhatsApp using the linked account's self-chat, plain text is treated as a bot prompt without the trigger:

```
what time is it?
search for map projections
```

Plain messages in other chats still require the trigger.

## Usage

### Trigger Prefix

Messages must start with the trigger (default: `!oc`):

```
!oc what time is it in Tokyo?
!oc search the web for climate change
!oc show me page 50 of usgs_snyder
```

### Commands

| Command | Description |
|---------|-------------|
| `!oc /help` | Show available commands |
| `!oc /status` | Show session info |
| `!oc /clear` | Reset conversation session |

### Restricting Access

For a personal linked-account bridge, disable responses to other people:

```json
{
  "whatsapp": {
    "respondToOthers": false
  }
}
```

or:

```bash
WHATSAPP_RESPOND_TO_OTHERS=false
```

When `respondToOthers` is `false`, only messages sent by the linked WhatsApp account can trigger the bot. Self-chat plain text still works without the trigger; owner messages in other chats still need the trigger. Other people's messages are ignored even if they use the trigger.

For WhatsApp, prefer `respondToOthers: false` for personal access control. WhatsApp Web/Baileys does not always expose stable, human-friendly phone numbers for senders. Depending on WhatsApp addressing mode, messages may appear with LID-style identifiers instead of telephone numbers. These IDs can be hard to map to contacts, so maintaining a manual allowlist is usually impractical.

`WHATSAPP_ALLOWED_USERS` is still available for advanced deployments where connector-native sender IDs are acceptable.

To limit which non-owner senders can use the bot by sender ID, set allowed users:

```bash
# .env
# Use the sender ID shown in connector logs after [MSG]. It may be a LID rather than a phone number.
WHATSAPP_ALLOWED_USERS=1234567890,999888777666
```

WhatsApp matches connector-native sender IDs for non-owner messages. The linked WhatsApp account is always allowed. In many direct chats the sender ID looks like a phone-like number without the `+` prefix, but some accounts use a different LID-based identifier. If unsure, check the connector logs after the sender sends a message and use the ID shown in `[MSG]` lines.

Breaking change: older builds used `WHATSAPP_ALLOWED_NUMBERS`. That name has been removed in favor of the cross-connector `*_ALLOWED_USERS` pattern.

## Session Persistence

The connector saves authentication data to `.whatsapp-auth/` directory. This allows automatic reconnection without scanning the QR code again.

**Important:** Keep this directory secure - it contains your WhatsApp session keys.

The `.whatsapp-auth/` directory is already in `.gitignore` to prevent accidental commits.

## Running as a Service

For production, run the connector in the background:

```bash
# Using nohup
nohup bun connectors/whatsapp.ts > logs/whatsapp.log 2>&1 &

# Or with systemd (create a service file)
# Or with pm2
pm2 start "bun connectors/whatsapp.ts" --name whatsapp-bot
```

## Troubleshooting

### QR Code Not Appearing

If the QR code doesn't display properly:
1. Make sure your terminal supports Unicode
2. Try a different terminal emulator
3. Check the logs for errors

### "Connection Closed" / Disconnected

WhatsApp may disconnect the session if:
- The phone's internet connection is unstable
- You manually unlink the device from WhatsApp
- The session token expires (rare)

To fix:
1. Delete the `.whatsapp-auth/` directory
2. Restart the connector
3. Scan the QR code again

### Bot Not Responding

1. Check that the connector is running and shows "WhatsApp connected!"
2. Verify the message starts with the trigger (`!oc`)
3. If using `WHATSAPP_ALLOWED_USERS`, verify your sender ID from the `[MSG]` log prefix is in the list
4. Check the logs for errors

### Rate Limiting

The connector has built-in rate limiting (default: 5 seconds between messages per user). This prevents abuse and API throttling.

## Security Notes

- **Keep `.whatsapp-auth/` secure** - it contains session keys
- **Never commit `.whatsapp-auth/` to git** - it's in `.gitignore` by default
- Use `WHATSAPP_ALLOWED_USERS` to restrict access in production
- The linked WhatsApp account should be a dedicated number, not your personal account
- Review the [Security documentation](SECURITY.md) for permission model details

## Limitations

- **No group support** - Currently responds only to direct messages
- **Text only input** - Voice messages and images from users are not processed
- **Document output** - The bot can send PDF, CSV, XLSX and other documents as file attachments via `[DOCLIBRARY_DOC]` markers
- **Single account** - One WhatsApp account per connector instance

## Architecture

```
WhatsApp App
    ↓ (WebSocket)
Baileys Library
    ↓
WhatsApp Connector (connectors/whatsapp.ts)
    ↓ (ACP Protocol)
OpenCode
    ↓
AI Response
    ↓
WhatsApp (via Baileys)
```

The connector maintains one ACP session per chat, allowing conversation continuity.

## Two people, one linked device each

Each of two people links one device to their own account. The AI writes to a person from the other person's account, because a message from your own account doesn't ring. The names below are examples; choose your own, in lower case. A host relay has to run next to the connectors (see [FORK_DEVIATIONS.md](FORK_DEVIATIONS.md), section 10), and section 12 there says what the devices read and send.

### 1. Name the two people

```bash
umask 077
mkdir -p ~/whatsapp/anna ~/whatsapp/ben
```

Write `~/whatsapp/people.json` with mode 0600. The numbers have the country code and only digits:

```json
{ "anna": "15550001111", "ben": "15550002222" }
```

### 2. Link each phone

Run this in a terminal of your own, not in tmux and not through an agent. It asks for the number and shows a code for WhatsApp > Linked devices > Link a device > Link with phone number instead.

```bash
bun --no-env-file scripts/pair-whatsapp.ts --auth-dir ~/whatsapp/anna/whatsapp-linked-auth
bun --no-env-file scripts/whatsapp-configure.ts --root ~/whatsapp --check anna
```

Then the same for the other person. `--check` doesn't connect and prints only names. If it says that the phone is not that person's, remove the device on that phone under Linked devices, move `whatsapp-linked-auth` away and link again. If linking fails after the phone has accepted the device, remove it there too and run the same command again.

`whatsapp-linked-auth` is as good as the account itself. Keep it out of backups others can read.

### 3. Set both devices up

```bash
bun --no-env-file scripts/whatsapp-configure.ts --root ~/whatsapp [--group "Group name"] [--notes "Group name"] [--messages-to private|group] [--sent-logs DIR]
```

This writes `device.json` for each person, for the connector and the relay. Each device learns the other person's number from the other login. Stop both connectors before you run it again.

- `--group` adds one group, by its exact name. It must hold exactly the two people, and both devices use it, or one of them alone, and only their device does. This connects to WhatsApp for a moment; a message that arrives just then is not passed on.
- `--notes` adds a notes group, by its exact name: a group that holds one of the two people alone, other than the one named with `--group`. All that this person writes there goes to the AI, without `!oc`. Give it again at every run; without it there is no notes group.
- `--sent-logs` is the folder for the log of sent messages, `/srv/whatsapp-sent` unless you name another. Make it yourself: the connector creates the file but never the folder, and sends nothing while the folder is missing.
- Messages nobody asked for go to the private chat. `--messages-to group` sends them to the group instead, if both people are in it. Give it again at every run.

Exit status: 0 saved, 1 no connection, 2 refused, 3 a device is logged out.

A connector from before the notes group refuses a `device.json` that names one, and a relay from before it turns every note down, which is then lost. So update both before you use `--notes`, and run the setup without it before you go back to an older version.

### 4. Run one connector for each person

```bash
bun --no-env-file scripts/whatsapp-dedicated.ts --config ~/whatsapp/anna/device.json
```

Exit status: 0 stopped, 1 worth another run, 2 refused, 3 the phone has removed the device. A service must not restart it after 2 or 3. A stop can take up to 30 seconds.

It prints fixed words and never an id or a text. `online` means that the device is logged in and has received everything that waited for it. The others:

| Output | Meaning |
|---|---|
| `relay-unreachable` | The relay doesn't answer. Messages for it wait on disk, up to a day. |
| `inbound-expired` | One of them waited for a day and was given up. |
| `inbound-not-taken` | The relay refused one. |
| `send-uncertain` | WhatsApp didn't say whether it took a message. It isn't sent again. |
| `send-refused` | WhatsApp refused a message. |
| `recipient-unconfirmed` | WhatsApp didn't say who the number or the group leads to, so nothing was sent. The relay offers the message again. |
| `chat-unavailable` | The number belongs to another account now, or the group doesn't hold exactly the expected people. Nothing is sent there; run the setup again. |
| `not-sent` | The line dropped before a message left. The relay offers it again. |
| `send-limit` | A message waits because of the limits. |
| `account-restricted` | WhatsApp has restricted this account (code 463). Messages wait for 24 hours. |
| `sent-log-error` | The log of sent messages can't be written, so nothing is sent. |
| `outbox-error`, `relay-settlement-error` | A request to the relay failed. It is made again. |
| `auth-locked` | Another process uses this login. |

After `recipient-unconfirmed`, `not-sent` or `sent-log-error` the device sends nothing for 5 seconds, and twice as long each time it happens again, up to 10 minutes. It still reads meanwhile, but the relay shows it as away.

If the connector is killed or the machine loses power in the moment a message arrives, that message can be lost, although WhatsApp shows it as delivered.
