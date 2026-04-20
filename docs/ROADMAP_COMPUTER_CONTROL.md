# Roadmap — Computer control (desktop automation) inside Hypex

## Goal
Let the Hypex agent drive the desktop (screenshot, click, type, scroll) with per-action approval — same shape as Claude's computer-use, embedded in the IDE so the agent can see the screen, click through a test flow, or fill a form without the user alt-tabbing.

## New tools (built-in, behind a settings flag)
- `desktop.screenshot` → returns base64 PNG of primary display (Electron `desktopCapturer`)
- `desktop.click` → { x, y, button?, modifiers? }
- `desktop.double_click` → { x, y }
- `desktop.type` → { text }
- `desktop.key` → { combo: 'ctrl+s' | 'escape' | … }
- `desktop.scroll` → { x, y, deltaX, deltaY }
- `desktop.move` → { x, y }
- `desktop.wait` → { ms }

## Permission model
- Disabled by default. Setting `hypex.desktop.enabled: false`.
- First use prompts a modal: "Hypex wants to control your mouse and keyboard." — one-time per workspace.
- Every action requires approval unless **Full Auto Mode** is on (already shipped). In auto mode, show a small non-blocking floating indicator "🤖 auto-driving" with Esc to abort.
- Hard cap: 500 actions / 10 min / workspace to bound runaway loops.
- Ctrl+Shift+Esc = global panic-stop.

## Implementation
- Native bindings: `nut-js` (cross-platform, needs node-gyp at install).
- Screenshot: `desktopCapturer` via Electron main → extension host IPC bridge.
- Primary display only for MVP.
- Screenshot returns DPR so model can click correctly on HiDPI.

## UI
- New sidebar panel "Desktop control": live screenshot preview, last action, action log.
- Ctrl+Shift+Esc panic-stop works even when Hypex doesn't have focus.

## Security
- No auto-approve on first run, even with Full Auto Mode on.
- Blocklist key combos at tool layer: Ctrl+Alt+Del, Win+L, Alt+F4 (by default).
- Clipboard-read is a separate tool (`desktop.clipboard_read`) that prompts every time.

## Out of scope (v1)
- Multi-monitor awareness
- Per-window targeting (needs per-platform accessibility APIs)
- Mobile device automation

## Acceptance
- Agent: screenshot → identify "submit" visually → click → screenshot result. One turn.
- Esc during an auto-driven run cancels immediately.
- Ctrl+Shift+Esc works globally.

## Effort (1 dev)
5-8 days. Split:
1. Platform bridge + screenshot + click (2 d)
2. Keyboard + scroll + permission model (2 d)
3. Sidebar UI + panic-stop + auto-mode integration (2 d)
4. Polish + cross-platform test (1-2 d)
