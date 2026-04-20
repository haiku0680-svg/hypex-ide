# Set your provider API key

Hypex is **BYOK** (bring your own key). Nothing ever goes to a Hypex server — your key is stored in the OS secret store (Credential Manager / Keychain / libsecret) and used only to talk to the model provider you pick.

## Supported providers

- **Anthropic** — Claude Opus, Sonnet, Haiku
- **OpenAI** — GPT-5, GPT-4o
- **OpenRouter** — one key, every frontier model (Qwen, DeepSeek, GLM, Kimi...)
- **xAI** — Grok 4, Grok 4 Fast Reasoning
- **Ollama** — local models, no key needed

## How

Open the command palette (`Ctrl+Shift+P`) and run:

- `Hypex: Select Model Provider` — pick your provider
- `Hypex: Set Provider API Key` — paste your key

The status bar at the bottom of the window shows which provider and model Hypex is using. Click it to switch any time.
