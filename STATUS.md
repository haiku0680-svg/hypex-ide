# Hypex — Status (2026-04-19)

## What's working end-to-end

### Chat panel
- Opens via activity bar icon (H-bracket) or `Ctrl+Shift+L`
- 5 providers: Anthropic, OpenAI, OpenRouter, xAI (Grok), Ollama
- Enter = send, Shift+Enter = newline (composing-safe for CJK IMEs)
- Tool calls shown inline with Accept / Always / Deny cards
- Suggestion cards on empty state, onboarding grid on no-key state
- **New**: click the model pill in the footer to pick a model inline (no need to hit the palette)
- New-chat (trash) and settings buttons in the header

### Features
- **Ctrl+I** — Inline edit on selection (preview diff before apply)
- **Ctrl+Alt+F** — Auto-fix scan (micro-bugs with LSP diagnostics as context)
- **Ctrl+Alt+G** — Toggle Ghost Assistant (Cursor Tab-style inline completions)
- **Ctrl+Alt+Z** — Rewind to last checkpoint
- **Timeline panel** — shadow git checkpoints of every agent edit, preview + rewind
- **Claude Code session bridge** — notification at startup, imports existing sessions from `~/.claude/projects/`

### Local LLMs (Ollama)
- `Hypex: Select Local Ollama Model` command — hits `GET /api/tags`, shows installed models with size, plus a "recommended" list to pull on demand
- Recommended defaults (configurable via `hypex.ollama.quickPickModels`):
  - `qwen3-coder:7b` — Alibaba, strong code model
  - `qwen3:4b` — lightweight general
  - `phi4-mini:latest` — Microsoft, small footprint
  - `gemma3:4b` — Google
  - `llama3.3:latest` — Meta
  - `smollm2:1.7b` — ultra-light, ~1 GB RAM
- Base URL tolerant: accepts `http://localhost:11434` or `.../v1`
- Onboarding: "Pull" button spawns a terminal running `ollama pull <tag>` — no npm dep, no shell-out from extension host

### Rebrand
- Product name: Hypex (title, paths, bundle IDs)
- Tagline: "Your IDE. Your model. Your rules."
- Activity bar custom icon
- Hypex Dark theme available

### Copilot kill
- Built-in CHAT view disabled
- Sign-in flow removed
- "Finish Setup" banner removed

### Onboarding walkthrough (NEW)
- `Get Started with Hypex` walkthrough, 4 steps:
  1. Set your API key
  2. Edit code inline (`Ctrl+I`)
  3. Scan your code (`Ctrl+Alt+F`)
  4. Your timeline (`Ctrl+Alt+Z`)
- Each step has a markdown body under `extensions/hypex-agent/walkthroughs/`
- Completion events wired to real commands, so steps tick off as the user actually uses them

## Quick start
1. Launch: `cd C:\Hypex\vscode && scripts\code.bat`
2. F1 → `Hypex: Set Provider API Key` → paste your key (Anthropic / OpenAI / OpenRouter / xAI)
   - Or `Hypex: Select Local Ollama Model` for 100% local
3. Click the ⟨H⟩ icon in the activity bar → Chat panel opens
4. Type, press Enter

## Keybinding decisions (release v0.1.0-mvp)

Conflicts with VS Code built-ins and how we resolved them:

- `Ctrl+L` conflicts with built-in `expandLineSelection` → moved focus Chat to **`Ctrl+Shift+L`**.
- `Ctrl+I` conflicts with `editor.action.triggerSuggest` → kept **`Ctrl+I`** for inline edit but scoped with `when: editorTextFocus && editorHasSelection` so it only fires when the user has a real selection to edit. No selection = VS Code's suggest triggers as usual.
- `Ctrl+K` is a VS Code chord prefix — removed our `Ctrl+K` binding to avoid breaking chord-based workflows (Format, Remove trailing whitespace, etc.). `Ctrl+I` is the single entry point for inline edit.
- `Ctrl+Alt+F`, `Ctrl+Alt+G`, `Ctrl+Alt+Z` are free in stock VS Code — kept as-is.

## Known limitations
- Window taskbar icon only shows in packaged build (dev uses Electron default)
- Native modules (windows-mutex, sqlite3) print bindings warnings — non-blocking
- Upstream vscode pre-commit hygiene hook triggers on our commits — commit with `--no-verify` for hypex-main changes
- Default "Get Started with VS Code" walkthrough is still shown on first launch alongside ours; replacing the default is deferred (invasive edit in `vscode-getting-started`)

## Next up (post-MVP)
- Packaged installer (Win/Mac/Linux) via electron-builder
- Landing deployment to ax9x0.xyz (awaits CNAME setup)
- GitHub push (awaits public/private decision)
- Telemetry opt-in plumbing
- Promote Hypex walkthrough over default VS Code one on first launch
- Real PNG media for walkthrough steps (currently markdown-only)
