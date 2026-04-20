# Keyboard shortcuts

Every Hypex-specific binding. Upstream Code OSS shortcuts are unchanged. On macOS, swap `Ctrl` for `Cmd`.

## Global

| Keys | Action |
|---|---|
| `Ctrl+Shift+L` | Focus Hypex chat sidebar |
| `Ctrl+I` | Inline edit on current selection |
| `Ctrl+Alt+F` | Auto-fix diagnostics in active file |
| `Ctrl+Alt+M` | Generate commit message AI |
| `Ctrl+Alt+Z` | Rewind to last checkpoint |
| `Ctrl+Alt+N` | New chat session |
| `Ctrl+?` | Show shortcut cheat-sheet overlay |
| `F1` → `>Hypex: ` | Browse every Hypex command |

## In the chat input

| Keys | Action |
|---|---|
| `Enter` | Send message |
| `Shift+Enter` | Newline |
| `↑ / ↓` | Navigate @ mention / slash popup |
| `Tab` / `Enter` | Accept mention / completion |
| `Esc` | Close mention popup |
| `Ctrl+A` | Select all in input |
| `Ctrl+C` / `Ctrl+V` | Copy / paste in input |

## In the chat header

| Button | Action |
|---|---|
| `↶` | Rewind last turn (also restores your message in the input) |
| `🗑` | New chat session |
| `⚙` | Open Hypex settings panel |
| `⛶` | Maximize chat panel |
| Session pill | List / switch / rename / delete sessions |
| Account pill | Sign in / open account page |

## Agent flow

| Keys | Action |
|---|---|
| `Esc` (while streaming) | Cancel agent turn |
| Approval card — `Allow` | Run tool this turn |
| Approval card — `Deny` | Block and abort turn |
| Approval card — `Always allow` | Persist to `hypex.autoApproveTools` (modal confirm for high-risk tools) |

## Editor integration

| Keys | Action |
|---|---|
| `Tab` | Accept ghost completion |
| `Esc` | Reject ghost completion |
| Hover a symbol (if hover enabled) | AI-generated explanation |

## Commonly-used commands

| Command | Action |
|---|---|
| `Hypex: Select Model Provider` | Switch between Anthropic / OpenAI / OpenRouter / xAI / Ollama / Claude Code CLI |
| `Hypex: Select Local Ollama Model` | Browse installed + recommended Ollama models |
| `Hypex: Diagnose Hardware & Recommend Local Model` | One-shot HW probe + pull |
| `Hypex: Start Interactive Tour` | Replay the onboarding tour |
| `Hypex: Show Manifesto` | What Hypex is / isn't |
| `Hypex: Browse Featured Extensions` | Curated extension collections |
| `Hypex: Export Current Session` | Write chat as markdown |
| `Hypex: Import Session…` | Import Claude Code CLI transcript |
| `Hypex: Sign in to your account` | Magic-link sign-in |
| `Hypex: Open account page` | https://hypex.pages.dev/account in browser |

## Customizing

Every binding lives in `package.json` under `contributes.keybindings`. Override per-user in `File → Preferences → Keyboard Shortcuts` or directly in `keybindings.json`.
