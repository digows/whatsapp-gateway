<h1 align="center">WhatsApp Gateway for AI Agents</h1>

<p align="center">
  <strong>Give your AI agent a WhatsApp number.</strong><br>
  A self-hosted WhatsApp API in TypeScript: HTTP, signed webhooks and Redis Streams, with ready prompts for Muse, Grok Bot and dots.
</p>

<p align="center">
  <a href="https://github.com/digows/whatsapp-gateway/releases/latest"><img src="https://img.shields.io/github/v/release/digows/whatsapp-gateway?color=0B7A5B" alt="Latest release"></a>
  <a href="https://github.com/digows/whatsapp-gateway/actions/workflows/qualify-and-publish.yml"><img src="https://github.com/digows/whatsapp-gateway/actions/workflows/qualify-and-publish.yml/badge.svg?branch=main" alt="Build status"></a>
  <a href="https://github.com/digows/whatsapp-gateway/pkgs/container/whatsapp-gateway"><img src="https://img.shields.io/badge/image-ghcr.io-0B7A5B" alt="Container image on GHCR"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0B7A5B" alt="License: MIT"></a>
</p>

<p align="center">
  <a href="prompts/README.md">Ready prompts</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="docs/integration.md">Integrate your app</a> ·
  <a href="docs/operations.md">Run in production</a> ·
  <a href="docs/use-cases/gateway-core.md">Exact behavior</a> ·
  <a href="docs/releases">Release notes</a>
</p>

---

The gateway connects one or many WhatsApp numbers and gives your agent a clean API to send, read and react. It takes care of
the session, the pace of the sends and the retries, so that a retry doesn't become a duplicate message. Your side brings the agent, the
model and the rules of the conversation.

It's for people who want their personal agent on WhatsApp, and for developers who build WhatsApp bots and agents with Mastra, Chat SDK or
any language that speaks HTTP.

```mermaid
flowchart LR
    personal["Personal agents<br/>Muse · Grok Bot · dots"]
    coding["Coding agents<br/>Claude Code · Codex · Cursor"]
    app["Your app<br/>Mastra · Chat SDK · any language"]
    gateway(["WhatsApp Gateway"])
    storage[("SQLite or PostgreSQL")]
    whatsapp["WhatsApp"]
    personal -- "HTTP" --> gateway
    coding -- "HTTP" --> gateway
    app <-- "HTTP · webhooks · Redis Streams" --> gateway
    gateway <--> whatsapp
    gateway --- storage
```

## Connect your agent with a ready prompt

Copy the prompt, fill in three values and send it to your agent. It learns to find a contact, send a message after your OK and read a
conversation.

| Your agent | Ready prompt | Needs a public address? |
| --- | --- | --- |
| **Muse**, by Meta | **[Connect Muse to WhatsApp](prompts/muse.md)** | Yes, HTTPS |
| **Grok Bot**, by xAI | **[Connect Grok Bot to WhatsApp](prompts/grok-bot.md)** | Yes, HTTPS |
| **dots**, by OpenAI (ChatGPT) | **[Connect dots to WhatsApp](prompts/dots.md)** | No, it works through your computer |
| **Claude Code, Codex, Cursor, OpenClaw, Hermes Agent** and others | **[Connect any other agent](prompts/other-agents.md)** | No, if it runs on the same computer |
| No gateway yet? | **[Let a coding agent install it](prompts/install.md)** | No |

Read [what to know before you connect an agent](prompts/README.md#before-you-connect-an-agent): the token opens the whole account.

## Quick start

You need Docker, `curl`, `jq`, `openssl` and a phone with WhatsApp. This runs one number with SQLite, reachable only from your computer.

**1. Create the configuration**, with a new token and new identifiers:

```sh
mkdir whatsapp-gateway && cd whatsapp-gateway
export GATEWAY_URL=http://127.0.0.1:8080
export GATEWAY_TOKEN="$(openssl rand -hex 32)"
export WORKSPACE_ID="$(uuidgen | tr 'A-Z' 'a-z')"
export ACCOUNT_ID="$(uuidgen | tr 'A-Z' 'a-z')"

curl -fsSL https://raw.githubusercontent.com/digows/whatsapp-gateway/main/config/operator.example.json \
  | jq '.workspaces[0].workspaceId = env.WORKSPACE_ID
      | .workspaces[0].accounts = [{accountId: env.ACCOUNT_ID}]
      | .principals[0].httpToken = env.GATEWAY_TOKEN
      | .principals[0].grants = [{workspaceId: env.WORKSPACE_ID, accountIds: [env.ACCOUNT_ID]}]
      | .gateway = {initialTypingDelayMs: 30000, pairingTimeoutMs: 300000}' > gateway.json
```

Keep this terminal open: the next steps use these values. `gateway.json` holds the token, so keep it private. The container reads it as user 1000. `initialTypingDelayMs: 30000` keeps the
gateway from showing "typing" to everyone who writes to you, and `pairingTimeoutMs` gives you 5 minutes to scan the QR code.

**2. Start the gateway:**

```sh
IMAGE=ghcr.io/digows/whatsapp-gateway:4.7.0
docker volume create whatsapp-gateway-data
docker run --rm -v whatsapp-gateway-data:/data -v "$PWD/gateway.json:/run/secrets/gateway.json:ro" "$IMAGE" migrate
docker run -d --name whatsapp-gateway --restart unless-stopped --stop-timeout 90 -p 127.0.0.1:8080:8080 \
  -v whatsapp-gateway-data:/data -v "$PWD/gateway.json:/run/secrets/gateway.json:ro" "$IMAGE" serve
curl -fsS "$GATEWAY_URL/health/ready"
```

**3. Connect your number.** Turn the account on, wait a few seconds and save the QR code:

```sh
ACCOUNT="$GATEWAY_URL/v1/accounts/$WORKSPACE_ID/$ACCOUNT_ID"
curl -fsS -X PUT "$ACCOUNT/desired" -H "Authorization: Bearer $GATEWAY_TOKEN" -H 'Content-Type: application/json' \
  -d "{\"apiVersion\":\"1\",\"workspaceId\":\"$WORKSPACE_ID\",\"accountId\":\"$ACCOUNT_ID\",\"expectedRevision\":0,\"enabled\":true}"

curl -fsS "$ACCOUNT" -H "Authorization: Bearer $GATEWAY_TOKEN" | jq -r '.qr // empty' | cut -d, -f2 | base64 --decode > qr.png
```

Open `qr.png` and scan it in WhatsApp, under **Linked devices**. The code changes from time to time: if it no longer works, run the last
command again. Delete `qr.png` afterwards. If the 5 minutes pass, repeat the first command with `expectedRevision` set to the `revision`
that `curl -fsS "$ACCOUNT/desired" -H "Authorization: Bearer $GATEWAY_TOKEN"` shows.

**4. Check that it says `CONNECTED`:**

```sh
curl -fsS "$ACCOUNT" -H "Authorization: Bearer $GATEWAY_TOKEN" | jq '{state, nativeJid}'
```

Now [connect your agent](prompts/README.md) or open the interactive API documentation at <http://127.0.0.1:8080/docs>. For PostgreSQL,
several instances and logs, see [Run and operate](docs/operations.md).

## What it does

| Area | Available now |
| --- | --- |
| Accounts and sessions | Multiple accounts per workspace, QR pairing, saved-auth restoration, restart-required handling, logout cleanup and bounded reconnects |
| Fleet | Embedded elected placement, per-workspace capacity, sticky/least-load assignment, revisioned desired state and fenced recovery |
| Session safety | Exclusive ownership per account, generation checks, stale-callback rejection and shutdown cleanup |
| HTTP | Authenticated commands/queries, scoped lazy media and generated OpenAPI with local interactive docs |
| Redis Streams | Scoped durable command intake/ACK/reclaim, result/event publication after local AOF acknowledgement and generated AsyncAPI |
| Events | Transactional account-scoped CloudEvents for messages and the connected number's group membership, with stable identity, ordered SQL replay and signed webhook delivery |
| Webhooks | SQL per-destination retry queues, HMAC signatures, expiry and separate retention; success work retention defaults to zero |
| Durable commands | Versioned scoped requests, explicit grants, per-account SQL ingress ordering and generation-fenced recovery |
| Durable sends | Per-account ordering, stable caller keys, payload-conflict detection, reserved native IDs and explicit `UNKNOWN` outcomes |
| Contact lookup | Account-scoped registered/unregistered/indeterminate results and authoritative native IDs; no country-specific number rewriting |
| Pacing | Randomized spacing, a rolling rate limit, progressive daily limits, a daily ceiling and inactivity reset |
| Typing | Bounded pre-send presence and a finite incoming-message heartbeat; reply, handset activity and shutdown stop it |
| Rich content | Text, explicit link previews, images, video/GIF/video notes, audio/voice notes, files, stickers, contacts, locations, polls, events and albums |
| Interactions | Reply buttons, image cards, URL buttons, lists, carousels, selection callbacks, reactions, text edits and deletions |
| Message context | Native WhatsApp IDs, quote correlation, mentions and forwarding where supported by the selected format |
| Media | Lazy bounded download/decryption without an object store, plus optional S3-compatible materialization |
| Chat SDK / Mastra | Remote Adapter, native Mastra channels, history, lazy attachments, interaction callbacks and explicit stable-key operations |
| Operations | Explicit configuration/migrations, CLI, readiness, structured component log levels and a non-root container |

The [gateway use case](docs/use-cases/gateway-core.md) owns the precise behavior, failure modes and
format restrictions. Submission, delivery and read receipts are separate observations. An
`ACCEPTED` send is not proof that the recipient received or read it.

### Custom Baileys interactive messages

The runtime pins `digows-7.0.0-rc14-dispatch.1`, rather than a floating Git branch. Its custom
`replyButtons`, `urlButton`, `list` and `carousel` builders are mapped to the gateway's portable
content contracts. Captured native selection responses are retained as regression fixtures.

Client support has limits: the selected carousel profile has disabled reply selection on observed
iOS clients, and horizontal navigation there remains unconfirmed. Image cards/carousels require
JPEG media; some interactive profiles reject quotes, expiration, mentions or forwarding. The core
reports unsupported combinations instead of silently changing the format. Controlled tests do not
establish rendering on every WhatsApp client or current server acceptance.

### Pacing and anti-ban controls

The implemented controls commonly described as **anti-ban** are pacing and session-safety controls:
randomized 1.5–5 second spacing, eight attempts per rolling 60 seconds, a first-day limit of 60
that grows during seven warm-up days, a 1,500 daily ceiling and a reset after 168 hours of inactivity.
These are configurable gateway defaults, not WhatsApp-approved quotas. Typing is bounded and
cleaned up; send retries never invent a fresh operation after an ambiguous outcome.

These controls do not guarantee protection from account restrictions or bans. The project uses
Baileys to connect to WhatsApp Web; it is not Meta's official WhatsApp Business Platform.

## Documentation

| Read | For |
| --- | --- |
| [Ready prompts](prompts/README.md) | Connecting Muse, Grok Bot, dots, Claude Code, Codex and other agents |
| [Integrate your application](docs/integration.md) | HTTP, signed webhooks, Redis Streams, Chat SDK, Mastra, the packages and media |
| [Run and operate](docs/operations.md) | Source install, configuration, SQLite and PostgreSQL, container, health and logs |
| [Gateway use case](docs/use-cases/gateway-core.md) | The exact behavior, guarantees and failure modes |
| [Develop, test and release](docs/development.md) | Tests, versions, releases and what has been qualified |
| [Release notes](docs/releases) | What changed in each version |

## Questions

**Is this the official WhatsApp API?** No. It connects as a linked device of WhatsApp Web, through
[Baileys](https://github.com/digows/baileys). The official one is Meta's WhatsApp Business Platform.

**Can my number be banned?** Yes, WhatsApp can restrict an account. The gateway spaces and limits the sends, which doesn't guarantee
anything. Don't send bulk or unsolicited messages.

**Does it include an AI model?** No. It connects WhatsApp to the agent you already have.

**Does it have an MCP server?** No. Agents use the HTTP API, described at `/openapi.json`.

**Can one gateway serve several numbers?** Yes. Each account has its own session, limits and history, and a token can be limited to one of them.

**Does it import my old conversations?** No. It keeps what it sees from the moment you connect.

## Help and contribute

Questions, bugs and ideas go to [Issues](https://github.com/digows/whatsapp-gateway/issues). To send a change, read
[CONTRIBUTING.md](CONTRIBUTING.md). Report a vulnerability in private, as [SECURITY.md](SECURITY.md) says. Never post phone numbers,
messages, tokens or QR codes.

## License

[MIT](LICENSE). This project is independent. It is not affiliated with or endorsed by WhatsApp, Meta, OpenAI, xAI or the other products
named here, whose trademarks belong to their owners.
