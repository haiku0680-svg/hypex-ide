# Hypex

[![Build](https://img.shields.io/badge/build-local-lightgrey.svg)](#development-workflow)
[![Version](https://img.shields.io/badge/version-v0.3.0-blue.svg)](./CHANGELOG.md)
[![License](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE.txt)

```
  _   _                      
 | | | |_   _ _ __   _____  __
 | |_| | | | | '_ \ / _ \ \/ /
 |  _  | |_| | |_) |  __/>  < 
 |_| |_|\__, | .__/ \___/_/\_\
        |___/|_|              
```

**Your IDE. Your model. Your rules.**

Hypex is an open, agentic IDE. It is a community fork of [Code - OSS](https://github.com/microsoft/vscode) with a native AI agent, multi-provider BYOK (bring-your-own-key), and first-class workflows for people who actually ship code.

This project is **not affiliated with, endorsed by, or supported by Microsoft**.

---

## Quick start

```bash
git clone <your-fork-url> hypex && cd hypex
npm install
./scripts/code.sh    # or scripts\code.bat on Windows
```

On first launch a welcome panel walks you through adding a provider key.

---

## Features

- :speech_balloon: **Agent chat panel** — streaming, tool use, multi-session history, rename/switch
- :zap: **Ghost completions** — Cursor Tab-style inline predictions
- :pencil2: **Inline edit** (Ctrl+K) — rewrite selection with a natural-language prompt
- :hammer: **Autofix** (Ctrl+Alt+F) — scan + patch micro-bugs with LSP context
- :camera: **Checkpoints timeline** — one-click rollback of agent-authored changes
- :link: **Claude Code session bridge** — import existing `~/.claude/projects/*` threads
- :electric_plug: **MCP client** — connect to any Model Context Protocol server
- :books: **Steering files + project memory** — `.hypex/` folder auto-injected into context
- :at: **@mentions** — files, symbols, workspace, selection
- :arrow_forward: **Slash commands** — reusable prompt library
- :bar_chart: **Cost tracking** — token usage, pricing table, daily budget warnings
- :mag: **Web search / fetch / read_sqlite / list_directory** tools
- :seedling: **Git AI** — commit message + diff explain
- :computer: **Terminal AI** — explain errors, suggest commands
- :test_tube: **Test generation** from selection
- :mortar_board: **Hover explain** — cursor-on-symbol AI description
- :sparkles: **Welcome + settings UI** — native panels, no config-JSON archaeology
- :key: **Multi-provider BYOK** — Anthropic, OpenAI, OpenRouter, xAI, Ollama (local)

---

## Tech stack

- Fork of **Code - OSS** (Microsoft VS Code base)
- **TypeScript** + **Electron**
- Core agent extension: `extensions/hypex-agent/`
- No runtime dependency on Microsoft services, Copilot, or the VS Marketplace

---

## Installation

Hypex is currently **source-only**. Packaged installers (Windows `.exe`, macOS `.dmg`, Linux `.deb` / `.rpm`) are on the roadmap via `gulp vscode-<platform>` — see [`HYPEX_PACKAGING.md`](./HYPEX_PACKAGING.md).

Requirements:

- Node.js 22 LTS or newer (24 tested)
- Python 3 (for `node-gyp`)
- A C/C++ toolchain (MSVC build tools on Windows, Xcode CLI on macOS, `build-essential` on Linux)

---

## Development workflow

```bash
# 1. Clone
git clone <your-fork-url> hypex
cd hypex

# 2. Install
npm install

# 3. Compile the Hypex agent extension
cd extensions/hypex-agent
npx tsc -p ./
cd ../..

# 4. Launch
./scripts/code.sh         # Linux / macOS
scripts\code.bat          # Windows
```

To iterate on the agent extension with watch mode:

```bash
cd extensions/hypex-agent && npx tsc -p ./ --watch
```

The upstream Code - OSS build (`npm run watch`) is only needed when you touch core VS Code sources.

---

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md). TL;DR: open an issue first for anything larger than a typo, follow the existing code style, keep commits scoped.

---

## License

[MIT](./LICENSE.txt) — inherited from Code - OSS (Copyright (c) Microsoft Corporation). Hypex modifications are also released under MIT.

> **This is an independent fork.** Hypex is not produced, sponsored, or endorsed by Microsoft. "Visual Studio Code", "VS Code" and the Code - OSS logos are trademarks of Microsoft Corporation.

---

## Links

- Landing: <https://hypex.pages.dev>
- Changelog: [CHANGELOG.md](./CHANGELOG.md)
- Roadmap / TODO: [HYPEX_TODO.md](./HYPEX_TODO.md)
- Status: [STATUS.md](./STATUS.md)
