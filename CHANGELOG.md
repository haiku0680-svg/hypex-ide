# Changelog

All notable changes to Hypex will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.5.0-beta] — 2026-04-19

### Added

- **Live Preview panel** — HTML / Markdown / Mermaid / SVG / JSX preview with auto-refresh on save. Command: `Hypex: Open Live Preview` (`Ctrl+Alt+V`).
- **Dev Server manager** — auto-detect npm/pnpm/yarn scripts, `cargo run`, `python manage.py`, `astro dev`, `next dev` from the workspace. Start/stop/restart from the Hypex sidebar tree, follow logs inline, click the URL to open the browser.
- **Built-in REST API Tester** — full HTTP client inside Hypex: saved collections per workspace, environment variables with `{{var}}` interpolation, headers/body editor, response inspector.
- **Inline diagram rendering** — Mermaid and Graphviz code blocks in the chat render as real SVG diagrams you can zoom and export.
- **Screenshot Active File** — export the current editor as a styled PNG with syntax highlighting, window chrome, and optional annotate mode. Command: `Hypex: Screenshot Active File` (`Ctrl+Alt+Shift+S`).
- **Code Artifact Viewer** — any code block from the chat can be previewed live (HTML/JS/React/SVG) and shared via a short URL served by a Cloudflare Worker (`hypex.pages.dev/a/<id>`).
- **Session export/import** — export a full chat session to a portable Markdown bundle, re-import it on another machine.
- **Keyboard Shortcut Overlay** — cheat-sheet overlay for every Hypex keybinding. Press `Ctrl+?` (or `Ctrl+Alt+/`) from anywhere.
- **Claude Code CLI provider** — drive Hypex through the local `claude` CLI, using your Claude Max / Pro subscription. No API key, no per-token billing.

### Changed

- Three previously-orphan settings are now actually wired: `hypex.hover.modifier`, `hypex.specs.enabled`, `hypex.terminal.autoFixDangerousCommands`.
- Provider / model mismatch is auto-corrected on activation (a Grok model selected with the Anthropic provider is silently remapped to a sensible default instead of failing at first message).

### Fixed

- Chat agent silent failures: every code path through `createProvider` / `ensureActiveLoaded` / `runAgent` is now wrapped; errors surface both in the webview and in the dedicated "Hypex Debug" output channel.
- Removed dead `clear` webview handler that never had a producer.

### Performance

- Activation time is now measured on every launch (typical fast path: ~1.3–1.8 ms). Viewable via `Hypex: Show Performance Metrics`.
- Added `npm run smoke` — a headless smoke test that loads the compiled extension, asserts the activate contract, and verifies core commands register. Runs in under a second.

## [0.3.0] — 2026-04-19

### Added

- First-launch welcome panel with provider selection walkthrough.
- Native settings UI (no more hand-editing `settings.json` for provider config).
- Slash commands + reusable prompt library.
- `@` mentions for files, symbols, workspace, selection.
- MCP (Model Context Protocol) client support — connect to any MCP server.
- Multi-session chat management: history, rename, switch, delete.
- Token usage + daily-budget cost tracking with per-model pricing.
- Tools: `web_search`, `web_fetch`, `read_sqlite`, `list_directory`.
- Steering files + project memory injection from `.hypex/` directory.
- AI-powered terminal: error explanation and command suggestion.
- Test generation from selection, AI hover explanations.
- Layout defaults, Hypex menu entry, enriched status bar, welcome walkthrough.
- In-app documentation pages (quickstart, providers, features, shortcuts).

### Changed

- Lazy activation + dynamic imports + caching throughout the extension for faster cold start.
- Simplified chat panel chrome; cleaner empty state.

### Removed

- Built-in Copilot chat view (hard-disabled) — `hypex-agent` is the sole chat surface.

## [0.2.0] — 2026-04-19

### Added

- Autofix command (`Ctrl+Alt+F`) — scan + patch micro-bugs using LSP context.
- Claude Code session bridge — import threads from `~/.claude/projects/*`.
- Ghost completions — Cursor Tab-style inline AI predictions.
- Hypex Dark theme, status bar item, SVG icon set.
- Onboarding walkthrough + local LLM (Ollama) support.
- GitHub Actions workflow for installer build.

### Changed

- Chat panel UI reworked: cleaner transcript, provider label, stop button.

## [0.1.0] — 2026-04-19 — MVP

### Added

- `hypex-agent` extension scaffolded: chat view, agent loop, tool-use.
- Providers: Anthropic, OpenAI-compatible (covers OpenAI, OpenRouter, xAI, Ollama).
- Inline edit (`Ctrl+K`) with streaming rewrite of selection.
- Checkpoints timeline: snapshot before agent edits, one-click rollback.
- Core tools: `read_file`, `write_file`, `list_directory`, `run_command`, `apply_patch`.
- Rebrand Code - OSS → Hypex (`product.json`, icons, window title).

[Unreleased]: https://github.com/YOUR_ORG/hypex/compare/v0.5.0-beta...HEAD
[0.5.0-beta]: https://github.com/YOUR_ORG/hypex/compare/v0.3.0...v0.5.0-beta
[0.3.0]: https://github.com/YOUR_ORG/hypex/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/YOUR_ORG/hypex/compare/v0.1.0-mvp...v0.2.0
[0.1.0]: https://github.com/YOUR_ORG/hypex/releases/tag/v0.1.0-mvp
