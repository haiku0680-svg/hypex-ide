# Settings

Every `hypex.*` option. Edit in `File → Preferences → Settings` (search "hypex") or directly in `settings.json`.

## Provider + model

| Key | Default | Description |
|---|---|---|
| `hypex.provider` | `anthropic` | `anthropic` / `openai` / `openrouter` / `xai` / `ollama` / `claude-cli` |
| `hypex.model` | `claude-sonnet-4-6` | Model id for the current provider |
| `hypex.maxTokens` | `8192` | Max tokens per agent response |
| `hypex.openrouterBaseUrl` | `https://openrouter.ai/api/v1` | Override OpenRouter endpoint |
| `hypex.xaiBaseUrl` | `https://api.x.ai/v1` | Override xAI endpoint |
| `hypex.ollamaBaseUrl` | `http://localhost:11434/v1` | Ollama server URL |

## Agent

| Key | Default | Description |
|---|---|---|
| `hypex.agent.mode` | `manual` | `manual` / `auto` — auto-picks a profile per message via regex |
| `hypex.agent.profile` | `default` | Active profile when mode is manual |
| `hypex.agent.ollamaDefaultProfile` | `local-unrestricted` | Profile used when provider is Ollama |
| `hypex.autoApproveTools` | read-only set | Tool names to skip approval for |

## Ghost completions

| Key | Default | Description |
|---|---|---|
| `hypex.ghost.enabled` | `true` | Master toggle |
| `hypex.ghost.debounceMs` | `500` | Delay after last keystroke before requesting |
| `hypex.ghost.minCharsBeforeTrigger` | `3` | Skip lines shorter than this |
| `hypex.ghost.model` | (provider default) | Override ghost model (e.g. `claude-haiku-4-5` for Anthropic) |

## Hover explain

| Key | Default | Description |
|---|---|---|
| `hypex.hover.enabled` | `false` | Enable AI-generated hover tooltips |

## Costs + budget

| Key | Default | Description |
|---|---|---|
| `hypex.costs.enabled` | `true` | Track per-turn cost + tokens |
| `hypex.costs.dailyBudget` | `10` | USD — yellow warning at 80 %, red at 100 % |
| `hypex.costs.warnAbove` | `1.0` | Pre-turn confirm if estimated cost exceeds this |

## Battery

| Key | Default | Description |
|---|---|---|
| `hypex.battery.save` | `false` | Disables ghost auto-triggers + 3× LLM debounces + pauses CSS loops |

## Hardware diagnostic

| Key | Default | Description |
|---|---|---|
| `hypex.hardwareDiag.enabled` | `true` | Run one-shot HW probe on first launch |

## Diagrams

| Key | Default | Description |
|---|---|---|
| `hypex.diagrams.autoRender` | `true` | Auto-render Mermaid / Graphviz fences in chat |

## Database

| Key | Default | Description |
|---|---|---|
| `hypex.database.connections` | `[]` | Array of `{id, kind, name, ...}` entries |
| `hypex.database.allowWrites` | `false` | Allow the agent's `query_database` tool to run non-SELECT statements |

## MCP

| Key | Default | Description |
|---|---|---|
| `hypex.mcp.servers` | `{}` | Server config map (mirrors `.hypex/mcp.json`) |

## Checkpoints

| Key | Default | Description |
|---|---|---|
| `hypex.checkpoints.enabled` | `true` | Auto-snapshot before every modifying tool batch |
| `hypex.checkpoints.ignored` | (see pkg) | Paths to skip when snapshotting |

## Remote

| Key | Default | Description |
|---|---|---|
| `hypex.claudeCli.binaryPath` | `claude` | Override the Claude Code CLI binary path |

## Ollama picker

| Key | Default | Description |
|---|---|---|
| `hypex.ollama.quickPickModels` | see pkg | Recommended models shown in `Hypex: Select Local Ollama Model` |

## Setting via CLI

```bash
code --install-extension hypex.hypex-agent
code --disable-extension hypex.hypex-agent
```

Override any setting per-workspace in `.vscode/settings.json`. `.hypex/*` files (memory, steering, pins, specs, dev-servers) override per-workspace too.
