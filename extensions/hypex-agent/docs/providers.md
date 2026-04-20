# Provider comparison

Every provider is BYOK. Your key lives in the OS secret store (Windows Credentials / macOS Keychain / libsecret on Linux). Hypex never proxies your requests.

## Which to pick

| Provider | Best for | Costs | Speed | Privacy |
|---|---|---|---|---|
| **Anthropic** | Best reasoning, agent work, code edits | $$$ ($3/$15 per Mtok Sonnet) | Medium | Cloud |
| **OpenAI** | General, multimodal | $$$ | Medium | Cloud |
| **xAI (Grok)** | Fast reasoning, 95% prompt-cache hit rate | $$ (grok-4-fast = ~$0.2/$0.5 per Mtok) | Fast | Cloud |
| **OpenRouter** | 300+ models via one key, price routing | Varies | Varies | Cloud (via OpenRouter) |
| **Ollama** | Fully local, offline, unlimited | $0 | Depends on HW | **100% local** |
| **Claude Code CLI** | Use your Claude Max subscription | Included in Max | Medium | Cloud (Anthropic) |

## Recommended models per provider

### Anthropic
- `claude-opus-4-7` — largest, best for architecture / hard debugging
- `claude-sonnet-4-6` — balanced default, ships as the Hypex default for Anthropic
- `claude-haiku-4-5` — fast + cheap, good for ghost completions + auto-fix

### OpenAI
- `gpt-5` — frontier
- `gpt-5-mini` — fast, good for inline completions
- `gpt-4o` — multimodal

### xAI (Grok)
- `grok-4` — flagship
- `grok-4-fast-reasoning` — fast; 95% prompt-cache hit rate — recommended default

### OpenRouter
- `qwen/qwen3-coder` — Alibaba's best code model
- `deepseek/deepseek-chat-v3.1` — strong reasoning, cheap
- `anthropic/claude-sonnet-4-6` — Claude via OpenRouter (if you already have OR credit)
- `z-ai/glm-4.6` — Zhipu GLM
- `moonshotai/kimi-k2` — Kimi 2 (1M context)

### Ollama (local)
Pick based on your hardware — run `Hypex: Diagnose Hardware & Recommend Local Model` for an automatic pick.
- `smollm2:1.7b` — floor, useful on 8 GB RAM
- `gemma4:4b` — Apache 2.0, Gemini-3-derived, fits 4-8 GB VRAM
- `qwen3-coder:7b` — best sub-8B code model
- `gemma4:26b` — MoE (~5B active), fits 16 GB VRAM / 32 GB RAM
- `gemma4:31b` dense — #3 on Arena open LLM leaderboard, needs 24 GB+ VRAM

### Claude Code CLI
- Uses whatever model the CLI itself picks (defaults to Sonnet 4).
- Requires the `claude` binary on `PATH` — Hypex will warn if it's missing.
- Consumes your Claude Max quota, not Hypex's.

## Switching providers

`Hypex: Select Model Provider` → pick → Hypex auto-picks a sensible default model. If your previously-stored model id doesn't fit the new provider (e.g. you had `claude-sonnet-4-6` selected and you pick xAI), Hypex resets to `grok-4-fast-reasoning` so you don't hit a silent 404.

To change the model afterwards: `Hypex: Select Model for Current Provider`.

## Prompt caching

Hypex enables provider-specific prompt caching on every supported backend:

- **Anthropic** — ephemeral cache breakpoints on system prompt + tools + last user message. 5-minute TTL.
- **OpenRouter** — via the `prompt_tokens_details.cached_tokens` field.
- **xAI** — ditto.
- **OpenAI** — implicit caching via `prompt_tokens_details.cached_tokens` when available.
- **Claude Code CLI** — the CLI itself caches.

Per-turn you can see the cache ratio inline: `$0.0006 · 3021 in / 45 out (154 cached)` means 154/3021 input tokens were served from cache. Ghost completions specifically cache the last 30 completions for 60 seconds.

## Base URL overrides

Each non-Ollama provider has a `hypex.<provider>BaseUrl` setting for air-gapped or proxy setups:
- `hypex.openrouterBaseUrl` default `https://openrouter.ai/api/v1`
- `hypex.xaiBaseUrl` default `https://api.x.ai/v1`
- `hypex.ollamaBaseUrl` default `http://localhost:11434/v1` — accepts either root or `/v1` suffix

## Running Ollama on a different machine

Set `hypex.provider = "ollama"` and `hypex.ollamaBaseUrl = "http://my-gpu-box:11434/v1"`. Hypex sends OpenAI-compatible requests to that URL — any server speaking that dialect works (llama.cpp, LM Studio, vLLM, OpenLLM).

## No-key providers

**Ollama** and **Claude Code CLI** need no API key. The factory passes a harmless sentinel string where the SDK requires one. For Ollama, ensure `ollama serve` is running locally (or the remote URL is reachable).
