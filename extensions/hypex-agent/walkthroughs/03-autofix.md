# Scan your code for micro-bugs

Auto-fix Scan is a one-shot pass that looks for small, high-confidence issues in the active file: missing awaits, unchecked nulls, obvious typos, dead code, off-by-one errors in loops, missed error cases.

## How

1. Open a file.
2. Press `Ctrl+Alt+F` (Cmd+Alt+F on Mac).
3. Hypex pulls in LSP diagnostics as extra context, reads the file, and proposes a list of fixes.
4. Review each proposed fix individually — accept the ones you want, skip the rest.

## When to use it

- After finishing a feature, before opening a PR.
- When a test is failing for a reason you can't immediately see.
- On legacy files you've just inherited.

## Tuning

- `hypex.autoFix.maxFileLines` — cap how big a file Auto-fix will scan in one go (default 2000).
- `hypex.autoFix.confidenceFilter` — set to `high-only` to hide borderline suggestions.
