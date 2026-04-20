# What's new in Hypex v0.5.0-beta

Nine new features shipped in this release. TL;DR: Hypex is now a full-surface IDE, not just a chat side-panel.

---

## Live Preview panel

Live preview for HTML, Markdown, Mermaid, SVG, and JSX files. Auto-refreshes on save. Handy for static sites, diagrams, or ad-hoc prototyping without wiring up a dev server.

```
Keybinding: Ctrl+Alt+V
Command:    Hypex: Open Live Preview
```

## Dev Server manager

Hypex scans your workspace on startup for `package.json` scripts (`dev`, `start`, `serve`), `Cargo.toml`, `manage.py`, `astro.config.*`, `next.config.*`. Everything it finds shows up in the **Dev Servers** tree in the Hypex sidebar — start, stop, restart, follow logs, click the URL to open in your browser.

```
View:    Hypex sidebar > Dev Servers
Setting: hypex.devServers.autoDetect (default: true)
```

## Built-in REST API Tester

A Postman-in-your-IDE. Saved collections live under `.hypex/api/`, environments give you `{{base_url}}` style interpolation, responses open in a side panel with syntax-highlighted JSON.

```
Command: Hypex: Open API Tester
```

## Inline diagram rendering

Mermaid and Graphviz code blocks in the chat render as real SVGs you can zoom and export — no more copy-paste to mermaid.live.

```
(no keybinding — just paste a ```mermaid block in chat)
```

## Screenshot Active File

Export the current editor as a styled PNG: syntax highlighting, window chrome, optional annotate mode before saving. Great for READMEs, tweets, and blog posts.

```
Keybinding: Ctrl+Alt+Shift+S
Command:    Hypex: Screenshot Active File
```

## Code Artifact Viewer + Share

Any HTML / JS / React / SVG block in the chat can be "opened as artifact" for a live preview, or shared via a short URL (`hypex.pages.dev/a/<id>`) backed by a Cloudflare Worker. Links expire after 30 days.

```
Command: Hypex: Preview Artifact / Hypex: Share Artifact
```

## Session export/import

Chat sessions round-trip through a portable Markdown bundle: transcript, tool calls, file references, cost summary. Drop it in another Hypex install and continue where you left off.

```
Commands: Hypex: Export Session  /  Hypex: Import Session
```

## Keyboard Shortcut Overlay

A floating cheat-sheet of every Hypex keybinding, grouped by category. Searchable. Dismiss with `Esc`.

```
Keybinding: Ctrl+?   (also Ctrl+Alt+/)
Command:    Hypex: Show Keyboard Shortcuts
```

## Claude Code CLI provider

A new provider that drives Hypex through the local `claude` CLI. If you have a Claude Max / Pro subscription, this routes your Hypex calls through it — no API key, no per-token billing.

```
Command: Hypex: Select Provider  →  "Claude Code CLI"
Prereq:  npm i -g @anthropic-ai/claude-code  (and `claude login` once)
```
