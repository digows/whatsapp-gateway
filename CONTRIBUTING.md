# Contributing

1. For anything larger than a fix, open an [issue](https://github.com/digows/whatsapp-gateway/issues) first and say what you need and why.
2. Read [AGENTS.md](AGENTS.md), the engineering rules of this repository, for people and for coding agents.
3. When behavior changes, update [the gateway use case](docs/use-cases/gateway-core.md) in the same pull request.
4. Run the checks in [Develop, test and release](docs/development.md) and say in the pull request which ones you ran.

Tests never need a real WhatsApp number. Everything here is public: use invented data, and never post phone numbers, messages, tokens or
QR codes. By sending a pull request, you license it under [MIT](LICENSE).

A new ready prompt for another agent is welcome in [`prompts/`](prompts/README.md). Link the product's public page for each thing the
prompt relies on, and say whether you ran it there.
