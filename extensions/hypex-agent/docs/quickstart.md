# Quickstart

Get from zero to shipping with Hypex in under 5 minutes.

## 1. Pick a provider

Open the command palette (`F1`) and run **`Hypex: Select Model Provider`**. Choose one:

| Provider | Best for | Key needed |
|---|---|---|
| **Anthropic** | Best-in-class reasoning (Claude Opus / Sonnet) | Yes — get from console.anthropic.com |
| **OpenAI** | GPT-5 / GPT-4o | Yes — platform.openai.com |
| **OpenRouter** | 300+ models via one key (Qwen, DeepSeek, Kimi…) | Yes — openrouter.ai |
| **xAI (Grok)** | Fast reasoning (grok-4-fast-reasoning) | Yes — x.ai |
| **Ollama** | 100% local, no cloud, free forever | **No key** |
| **Claude Code CLI** | Use your Claude Max subscription | No key (uses your CLI OAuth) |

> **BYOK is always unlimited.** Hypex never proxies your LLM calls. Your key goes straight from your machine to the provider. A Hypex account is optional (only for cross-device session sync).

## 2. Add your API key

`Hypex: Set Provider API Key` → paste the key. Stored in your OS keychain (Windows Credentials / macOS Keychain / libsecret). Never leaves your machine.

**Tip:** for Ollama, skip this step entirely and instead run:

```bash
ollama pull gemma4:4b      # 2.6 GB — starts instantly on 8 GB RAM
ollama pull qwen3-coder:7b # 4.7 GB — the best sub-8B code model
ollama pull gemma4:31b     # 19 GB — #3 on Arena open LLM leaderboard (24 GB VRAM+)
```

Run **`Hypex: Diagnose Hardware & Recommend Local Model`** to get an adaptive recommendation.

## 3. Open a folder

`File → Open Folder…` or `Ctrl+O`. Hypex works with any project.

## 4. Chat with Hypex

`Ctrl+Shift+L` opens the chat sidebar. Try:

- Type natural language: *"fix the bug in buggy.ts"*
- Type `/` for slash commands: `/explain`, `/tests`, `/commit`, `/fix`
- Type `@` for context mentions: `@buggy.ts`, `@workspace`, `@selection`

Hypex will read files, propose edits, and wait for your approval before writing. Click **Allow** on each approval card the first time; click **Always allow** once you trust the tool.

## 5. Try an inline edit

Select code in the editor. `Ctrl+I` opens an inline-edit prompt. Type *"add types"* → Hypex rewrites the selection in place. `Tab` accepts, `Esc` rejects.

## What to do next

- **Ghost completions** kick in automatically as you type. Toggle with `Hypex: Toggle Ghost Completions`.
- **Auto-fix** scans the file for diagnostics and proposes fixes: `Ctrl+Alt+F`.
- **Commit message AI** drafts your commit from the diff: `Ctrl+Alt+M`.
- **Rewind** any agent edit: `↶` button in chat header or `Ctrl+Alt+Z`.
- **Keyboard cheat-sheet**: `Ctrl+?`

For the full feature list, see [features.md](./features.md).
