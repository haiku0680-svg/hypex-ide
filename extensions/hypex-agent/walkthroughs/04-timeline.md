# Your timeline — rewind any change

Every time the agent touches a file, Hypex creates a checkpoint in a **shadow git repo** that lives alongside your workspace (it never pollutes your real `.git`). You can preview any previous state, diff it against now, and rewind with a single click.

## How

- Click the **Timeline** view in the Hypex activity bar to see all checkpoints.
- Click any checkpoint to preview the changes that happened *at* that point.
- Press `Ctrl+Alt+Z` to rewind to the last checkpoint instantly.
- Use `Hypex: Create Checkpoint Manually` (from the command palette) to stamp the current state before a risky manual edit.

## Why this matters

Agents are powerful but occasionally wrong. Checkpoints mean you can always hit undo — even on changes that span multiple files, or that an agent committed while you were away.

## Tuning

- `hypex.checkpoints.autoCreate` — disable if you prefer to manage snapshots manually.
- `hypex.checkpoints.maxCount` — cap retained checkpoints (default 50; oldest pruned first).
