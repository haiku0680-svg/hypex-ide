# Agent tools

The tools the agent can call on your behalf. Every tool except the read-only set requires per-call approval by default — change with `hypex.autoApproveTools`.

## Read-only (auto-approved by default)

### `read_file(path)`
Reads a workspace file. **Path traversal is refused** (`../../` blocked — rejects anything escaping the workspace root).

### `search_codebase(pattern, glob?)`
Ripgrep-style regex search across the workspace. Truncates at 100 matches and flags the truncation explicitly so the model knows not to assume it's exhaustive.

### `list_directory(path)`
Lists the contents of a workspace directory. Default excludes: `node_modules/`, `.git/`, `out/`, `dist/`, `build/`, `.next/`, `.turbo/`, `.venv/`, `__pycache__/`.

### `web_search(query)`
DuckDuckGo-backed. No API key required. Rate-limited.

### `web_fetch(url)`
Fetches arbitrary URL content with SSRF protection:
- Only http / https
- Blocks private IPs: 10/8, 127/8, 0/8, 169.254/16 (AWS/GCP/Azure IMDS), 172.16/12, 192.168/16, multicast
- Blocks IPv6 loopback, link-local, ULA, IPv4-mapped
- Max 5 redirects, 20-second timeout

### `read_sqlite(path, query)`
Read-only SQLite access. Connection pool per workspace. Enforces `SELECT` / `PRAGMA` / `EXPLAIN` statements only — no writes.

## Modifying (per-call approval required)

### `write_file(path, content)`
Creates a new file or overwrites an existing one.
- Path traversal blocked
- Uses `workspace.applyEdit` on existing files so the change is visible live in the editor and participates in the undo stack
- Reverts the buffer first if it's dirty (prevents "file is newer" save conflicts)
- Falls back to `fs.writeFile` only for brand-new files
- Auto-normalizes escaped newlines: `\\n` literal sequences in the payload (a common LLM mistake) get converted to real newlines on write

### `edit_file(path, old_string, new_string)`
Surgical replacement. `old_string` must match exactly once in the file (fails if 0 or >1 matches). Uses `applyEdit` on a precise range so the diff is visible live.

### `run_command(command, timeout_ms?)`
Runs a shell command in the workspace root. Uses `cp.exec` with a shell so pipelines work. Timeout default 30 s, capped at 5 min. Stdout + stderr returned (capped at 100 KB). Remote-SSH aware — warns if you're in a remote workspace.

### `query_database(connection_id, query)`
Runs SQL against a registered database connection (see `Hypex: Open Database Explorer`). Read-only by default; `hypex.database.allowWrites` opts in.

### `update_memory(content, section?)`
Upserts a section into `.hypex/memory.md`. Memory is re-injected into the system prompt every turn. `section=""` removes the section.

## Approval cards

Every modifying tool call renders as an approval card in the chat:

```
⚙ Write file                          src/buggy.ts
  interface User {
    id: number;
    ...
  }

  [Deny]  [Always allow write_file]  [Allow]
```

- **Allow** — runs this call, does NOT add to auto-approve
- **Deny** — blocks this call, aborts the turn
- **Always allow** — runs this call AND adds the tool name to `hypex.autoApproveTools`. High-risk tools (`run_command`, `write_file`, `edit_file`, `update_memory`) show a confirmation modal before persisting so a fat-finger doesn't grant perpetual shell access.

## Customizing the approval list

Edit `hypex.autoApproveTools` in `settings.json`:

```json
"hypex.autoApproveTools": [
  "read_file",
  "search_codebase",
  "list_directory",
  "web_search",
  "web_fetch",
  "read_sqlite"
]
```

Add `write_file` / `edit_file` there if you want a completely hands-off agent run. Not recommended unless you also have checkpoints enabled and trust the profile you're running.

## Tool-level telemetry

- Every tool call is logged to the Hypex output channel (`Output → Hypex Agent`).
- The chat UI shows a tool card per call with `running` → `done` / `error` status, click to expand and see full args + result.
- Token usage from the LLM turn that requested the tool is attributed to the model id, not the tool.

## Limits

- Tool results are truncated to 100 KB so a `run_command` that dumps an entire log doesn't blow the context window.
- A single turn is capped at `maxIterations = 20` tool calls before the loop aborts — prevents infinite tool-call loops when a model can't settle on an answer.
