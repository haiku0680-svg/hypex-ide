# Every feature in Hypex

Hypex is a fork of Code OSS + one big native extension (`hypex-agent`). Below is every user-facing feature grouped by surface.

## Chat (sidebar, `Ctrl+Shift+L`)

- **Natural-language chat** with the configured provider + model.
- **Slash commands** (`/`):
  - `/explain` — describe the active file
  - `/tests` — generate tests for the active file (runs `hypex-agent.generateTests`)
  - `/commit` — draft commit message from the current diff
  - `/fix` — auto-fix diagnostics in the active file
  - `/refactor <instruction>` — refactor the selection with an instruction
  - `/clear` — new chat session
  - `/export` — export current chat as markdown
  - `/save` — save current prompt into your prompt library
- **Context mentions** (`@`):
  - `@<filename>` — file content as context
  - `@<symbol>` — symbol body via workspace symbol provider
  - `@workspace` — whole-workspace summary
  - `@selection` — current editor selection
- **Approval cards** for destructive tools (write_file, edit_file, run_command, update_memory). Click **Allow** / **Deny** / **Always allow** (with a modal confirm for high-risk tools).
- **Rewind ↶** — undo the last turn and restore your message in the input.
- **Token counter** shows approx conversation size + model budget.
- **Cost pill** under each assistant reply shows `$X · Nin / Mout (Kcached)`.

## Inline AI

- **Ghost completions** — inline AI suggestions as you type. `Tab` accepts, `Esc` rejects. Configurable debounce (`hypex.ghost.debounceMs`, default 500 ms).
- **Inline edit** (`Ctrl+I`) — prompt-driven rewrite of the current selection.
- **Hover explain** — hover any symbol for an AI-generated explanation. Off by default, toggle with `Hypex: Toggle Hover Explain`.

## Auto-fix + testing

- **Auto-fix** (`Ctrl+Alt+F`) — scans the active file for diagnostics (TS errors, ESLint, Pylint, etc.) and proposes one patch per issue.
- **Test generator** — `Hypex: Generate Tests from Active File`. Detects framework (Jest / Vitest / Mocha / pytest) and writes tests next to the source.

## Git integration

- **AI commit message** (`Ctrl+Alt+M`) — diff → conventional-commit-style message.
- **PR description** — `Hypex: Generate PR Description` — draft from the branch diff.
- **Checkpoints** — every modifying tool batch creates a rollback point. Timeline at `Hypex: Show Checkpoint Timeline`.

## Terminal AI

- **Explain last failed command** — `Hypex: Explain Last Failed Terminal Command`.
- **Suggest command** — `Hypex: Suggest Terminal Command` — describe what you want, get the command.

## Agent profiles

Twelve specialized system prompts. Select via `Hypex: Select Agent Profile` or auto-switch based on your message.

| Profile | When to use |
|---|---|
| `default` | General-purpose Kiro-level assistant |
| `permissive` | Treats you as a pro — no moralizing on security / RE work |
| `local-unrestricted` | Zero-refusal, default for Ollama |
| `free-tier` | Tuned for small local models (Gemma 4, Qwen3, Phi-4) |
| `architect` | Design patterns, trade-offs, system-level thinking |
| `debugger` | Hypothesis → test → observe |
| `tester` | TDD, red → green → refactor |
| `refactor` | Surgical, behavior-preserving edits |
| `explainer` | Pedagogical, why-first explanations |
| `security` | Threat modeling, vuln classes |
| `reverse-eng` | IDA / Ghidra / r2 workflows |
| `kernel` | WDK / WDM / Linux kernel / BSOD debugging |

Set `hypex.agent.mode = "auto"` to route per message via regex triggers.

## Database explorer

`Hypex: Open Database Explorer`. Postgres, MySQL, SQLite, MongoDB. `query_database` tool lets the agent read schemas + run queries.

## Skills

A skills library at `~/.hypex/skills/` and `.hypex/skills/` in the workspace. Each skill is a markdown file with a YAML frontmatter. Browse with `Hypex: List Skills`. Auto-activate by keyword — the agent picks the matching skill and injects its instructions for the turn.

## MCP (Model Context Protocol)

- **Marketplace** — `Hypex: MCP Marketplace` — browse + install MCP servers in one click.
- Configure in `.hypex/mcp.json` — `Hypex: Edit MCP Config`.

## Dev servers

A lightweight replacement for `launch.json`: declare processes (web dev server, Python app, worker…) in `.hypex/dev-servers.json`. Start / stop / restart from the Hypex sidebar. Managed via `child_process.spawn` with log streaming.

## Specs + steering

- **Specs panel** — `.hypex/specs/*.md` tasks tracked in the sidebar. `Hypex: Create Spec`.
- **Steering rules** — `.hypex/steering/*.md` with YAML frontmatter glob; auto-injected into the system prompt when editing matching files.

## Checkpoints

Git-backed snapshots. Every batch of agent tool calls first writes a checkpoint. `Ctrl+Alt+Z` rewinds to the previous checkpoint. `Hypex: Show Checkpoint Timeline` shows every snapshot.

## Context pins

`Hypex: Pin File as Context` / `Hypex: Pin Symbol`. Pinned content is re-injected into the system prompt every turn. View at `.hypex/pins.json`.

## Sessions

- Multi-session chat. `btnNew` (🗑 in header) starts a new session; click the session pill to list / switch / rename / delete.
- **Export** current session as markdown: `Hypex: Export Current Session`.
- **Import** from a Claude Code CLI `.jsonl` transcript: `Hypex: Import Session…`.

## Cost tracking

- **Status bar** shows `$X today`. Click → **cost report** with daily / by-model breakdown.
- **Daily budget** — set `hypex.costs.dailyBudget` (default $10). Yellow warning at 80%, red modal at 100% with "Pause agent" / "Raise budget" actions.
- **Cache hit rate** shown per-turn in the cost pill.

## Account (optional)

See [account.md](./account.md). BYOK works entirely without signing in; an account only adds cross-device sync + priority routing on paid plans.

## Themes + UI

- **Hypex Dark** theme — blue/indigo accent, ships as the default.
- **Welcome panel** — `Hypex: Show Welcome Panel` — onboarding + quick setup.
- **Manifesto** — `Hypex: Show Manifesto` — a one-pager on what Hypex is and isn't.
- **Interactive tour** — 6-slide walkthrough on first launch. Rerun: `Hypex: Start Interactive Tour`.
- **Shortcut overlay** — `Ctrl+?` — full keyboard cheat-sheet.
- **Featured Extensions** — `Hypex: Browse Featured Extensions` — curated groupings (Web, Python, Rust, DevOps, Game Dev, Kernel).

## Battery-saver mode

Toggle `hypex.battery.save = true` when on battery. Effect:
- Ghost inline completions skip auto-triggers (manual `Ctrl+I` still works).
- All LLM debounce timers multiply by 3.
- Placeholder rotation + looping CSS animations pause (also respects OS `prefers-reduced-motion`).

## Remote development

Standard Remote-SSH + Remote Containers work as in upstream Code OSS. The agent's `run_command` tool runs on the **extension host** of the remote — see [remote.md](./remote.md).

## Hardware diag

`Hypex: Diagnose Hardware & Recommend Local Model` — one-shot RAM / CPU / VRAM probe (nvidia-smi → rocm-smi → wmic fallback) that recommends a fitting Ollama model (SmolLM2 1.7B → Gemma 4 31B) and offers a one-click install.

## Security

- All file tools (`read_file` / `write_file` / `edit_file`) workspace-sandboxed — `../../` paths are refused.
- `run_command` + `write_file` + `edit_file` require per-call approval by default. Always-allow is modal-confirmed.
- `web_fetch` blocks private IPs + cloud metadata endpoints (10/8, 127/8, 169.254/16, 172.16/12, 192.168/16, IPv6 loopback / ULA).
- API keys live in `SecretStorage` (OS keychain), never in config files or logs.
