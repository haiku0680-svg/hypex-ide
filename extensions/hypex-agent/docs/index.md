# Hypex documentation

Complete docs for Hypex — the agentic IDE. Pick a starting point:

## Getting started
- **[Quickstart](./quickstart.md)** — zero to shipping in 5 minutes
- **[Providers](./providers.md)** — pick between Anthropic / OpenAI / OpenRouter / xAI / Ollama / Claude Code CLI
- **[Features](./features.md)** — every feature, grouped by surface

## Daily driving
- **[Keyboard shortcuts](./shortcuts.md)** — every binding
- **[Agent profiles](./profiles.md)** — 12 built-in profiles + how to write steering rules
- **[Settings](./settings.md)** — every `hypex.*` option

## Agent internals
- **[Tools](./tools.md)** — what the agent can do on your behalf (file ops, shell, web, database)

## Account + billing
- **[Account](./account.md)** — magic-link sign-in, cross-device sync, plans, devices

## Advanced
- **[Remote development](./remote.md)** — SSH, containers, extension-host semantics

## Reference
- Manifesto: `Hypex: Show Manifesto` inside the IDE
- Release notes: [hypex.pages.dev/#roadmap](https://hypex.pages.dev/#roadmap)
- Issues: [github.com/hypex-dev/hypex/issues](https://github.com/hypex-dev/hypex/issues)

## Philosophy

Hypex is a local-first, BYOK-first IDE. Your keys never leave your machine. Every feature that touches your code goes through an approval flow (or opts in via `hypex.autoApproveTools`). Ollama gets special treatment — local models are always unlimited and default to the zero-refusal `local-unrestricted` profile.

Accounts and billing are entirely optional. If you never sign in, you get 100 % of the IDE features for $0 — you just pay your LLM provider directly whatever they charge you.
