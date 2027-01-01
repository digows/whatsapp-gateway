# Ready prompts: connect your AI agent to WhatsApp

Copy a prompt, fill in three values and send it to your agent. It learns to find a contact, send a message after your OK and read a
conversation, from your own WhatsApp number.

| Your agent | Prompt | How it reaches the gateway | Where the token stays |
| --- | --- | --- | --- |
| **Muse** (Meta) | [muse.md](muse.md) | A connector that Muse writes; public HTTPS address | Muse's credential store |
| **Grok Bot** (xAI) | [grok-bot.md](grok-bot.md) | The Bot's cloud computer; public HTTPS address | Secure secret card |
| **dots** (OpenAI) | [dots.md](dots.md) | Your own computer; no public address | A file of yours |
| **Claude Code, Codex, Cursor, OpenClaw, Hermes Agent and others** | [other-agents.md](other-agents.md) | The computer where the agent runs | A file of yours |

No gateway yet? Follow the [quick start](../README.md#quick-start) or [let a coding agent install it](install.md).

## Before you connect an agent

- **The token opens the whole account.** Whoever has it can send as you, read what the gateway stored, and disconnect the number. Give
  each agent its own entry in `principals`, limited to one account. To cut an agent off, remove its entry and restart the gateway.
- **Keep the OK before each message.** The prompts ask for it, but a prompt is an instruction and not a lock. Turn on your agent's own
  approvals too.
- **Messages can carry instructions.** Someone can write to you to trick your agent. The prompts tell it not to obey, which lowers the
  risk and doesn't remove it.
- **Consider a separate number.** The gateway connects as a linked device of WhatsApp Web. It is not Meta's official API, and WhatsApp can
  restrict an account that uses it.

## A public address

Muse and Grok Bot run in the cloud and can't reach `127.0.0.1`. Put a reverse proxy or a tunnel with HTTPS in front of the gateway, and
let through only `/v1/` and `/openapi.json`. The gateway itself speaks plain HTTP, so never open its port directly.
