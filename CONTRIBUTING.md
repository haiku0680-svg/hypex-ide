# Contributing to Hypex

Thanks for wanting to make Hypex better. Hypex is a small project and we try to keep the contribution loop short.

## Code of conduct

We follow a simplified version of the [Rust Code of Conduct](https://www.rust-lang.org/policies/code-of-conduct):

- Be kind and courteous.
- Assume good faith.
- No harassment, personal attacks, or discrimination of any kind.
- Keep discussions focused on the work.

Violations can be reported via email to the maintainer (see `package.json` / `git log` for the address). All reports are handled privately.

## How to report bugs

Before filing, please:

1. Make sure you are on the latest `hypex-main` branch (or latest release tag).
2. Check existing issues.
3. Reproduce with as minimal a setup as possible.

A good bug report contains:

- Hypex version (Help > About, or the git SHA you built from)
- OS + Node version
- Provider you were using (Anthropic / OpenAI / OpenRouter / xAI / Ollama) and the model id
- Exact steps to reproduce
- What you expected vs what happened
- Logs from the **Hypex Debug** output channel (View > Output > Hypex Debug)

## How to request features

Open an issue titled `[feature] <short description>`. Explain:

- The problem you are trying to solve (not only the solution you imagined)
- Who this helps
- Any prior art from other tools

Small, focused proposals get picked up faster than big re-architectures.

## Pull requests

1. **Open an issue first** for anything non-trivial. This avoids wasted work.
2. **Keep PRs scoped.** One concern per PR. Split mechanical refactors from behaviour changes.
3. **Follow the existing style.** Hypex inherits upstream VS Code conventions: tabs for indentation, double quotes for user-facing strings, single quotes otherwise, PascalCase types, camelCase functions. See `.editorconfig` and `eslint.config.js`.
4. **Don't break the build.** Run `npx tsc -p extensions/hypex-agent` locally before pushing. Full VS Code compile only needed if you touched `src/`.
5. **Commit messages** use the conventional prefix format already in the log: `feat(scope):`, `fix(scope):`, `chore:`, `perf:`, `refactor:`, `docs:`.
6. **Write a clear PR description.** What, why, how tested. Screenshots or GIFs for UI changes.

## Code style

Hypex follows the upstream VS Code guidelines (see `.claude/CLAUDE.md` in the repo for the full list). Highlights:

- Tabs, not spaces.
- Arrow functions over anonymous `function` expressions.
- Always brace loop/conditional bodies.
- Register disposables immediately with `DisposableStore` / `MutableDisposable`.
- Don't introduce `any` / `unknown` unless truly unavoidable.
- Prefer `async` / `await` over raw Promises.
- No duplicate imports.

For the `extensions/hypex-agent/` codebase specifically, the bar is slightly more relaxed (no `nls` localization required yet), but readability and dispose-correctness still matter.

## Testing

- Unit tests for the agent extension: none yet — this is a gap we'd love help closing.
- Manual smoke test: launch the app, open a folder, send a chat message with your configured provider, verify checkpoints / inline edit / ghost completion.
- If you add a feature, please add at least one manual-test step to the PR description.

## Links

- Discord: _coming soon_
- Twitter / X: _coming soon_
- Landing: <https://hypex.pages.dev>

Thanks again.
