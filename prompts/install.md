# Let a coding agent install the gateway

For an agent that runs commands where the gateway will live, such as Claude Code, Codex or Cursor. You need Docker there. At the end you
scan a QR code with your phone.

```text
Install the WhatsApp Gateway on this computer, following its official quick start, and stop before the pairing.

1. Read https://github.com/digows/whatsapp-gateway/blob/main/README.md, section "Quick start". Use its commands. Don't invent settings:
   the gateway refuses unknown ones. Details are in docs/operations.md of the same repository.
2. Check that Docker works, that port 8080 is free, and that there is no container or volume called "whatsapp-gateway" or "whatsapp-gateway-data".
   If something is already there, stop and ask me. Don't delete or replace anything.
3. Tell me in one message what you'll create and where, and wait for my OK.
4. Create the configuration, run "migrate" and then "serve". Keep the port bound to 127.0.0.1. Don't open it to the internet.
5. Check that GET /health/ready answers 200 and that the account's state is "STOPPED".
6. Stop there. Don't turn the account on and don't open the QR code: it gives access to my WhatsApp, so I do that part myself.

Don't print the token. Tell me which file has it.
Finish with: the address, the workspace and account identifiers, and the quick start commands I run to connect my number.
```

Then connect the agent you want to use: [Muse](muse.md), [Grok Bot](grok-bot.md), [dots](dots.md) or [another one](other-agents.md).
