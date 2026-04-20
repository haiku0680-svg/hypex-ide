# Roadmap — Artifacts panel (Claude-style sandboxed render pane)

## Goal
Claude-style Artifacts inside Hypex: when the agent produces HTML, React, SVG, Mermaid, or a single-file app, it opens in a sandboxed side panel with live preview, version history, and export-to-file.

## New tools
- `artifact.create` { kind: 'html' | 'react' | 'svg' | 'mermaid' | 'markdown' | 'code', title, content, filename? }
- `artifact.update` { id, content } — version-bumps
- `artifact.list`

## Artifact panel
- New VS Code webview, docked right of chat (below on narrow).
- Tabs: **Preview | Source | Versions**.
- Preview: sandboxed `iframe` (`sandbox="allow-scripts allow-forms"`, **no** `allow-same-origin`), strict CSP.
- Source: read-only diff vs previous version. Copy + Save-to-file buttons.
- Versions: click to restore.

## Persistence
- `.hypex/artifacts/<session>/<id>/v<n>.(html|tsx|svg|md)`
- Exported only on explicit user Save — never auto-written to workspace.

## Render pipelines
- **html** → iframe `srcdoc`
- **react** → esbuild-wasm in-browser bundle → iframe with React + ReactDOM CDN pinned with SRI
- **svg** → wrap in minimal HTML → iframe
- **mermaid** → mermaid.js CDN init
- **markdown** → marked + github-markdown.css

## Agent UX
- When `artifact.create` runs, chat shows "📄 Created artifact: <title>" card with Open button.
- Opening switches layout to artifact panel.

## Security
- CSP: `default-src 'none'; script-src 'sha384-<hash>' cdn:; style-src 'unsafe-inline'; img-src data:`
- No `allow-same-origin` → iframe can't read IDE cookies/localStorage.
- React/mermaid CDN pinned with SHA-384 SRI.
- No outbound fetch from preview.

## Out of scope (v1)
- Streaming diff-based updates inside iframe (re-render full content)
- Custom npm in React artifacts
- Python / Jupyter artifacts

## Acceptance
- User asks for a chart → agent calls `artifact.create kind=svg` → panel opens → user clicks Save → file written.
- `artifact.update` shows diff in Source tab.
- Panel survives reload (session restore).

## Effort (1 dev)
4-6 days. Split:
1. Artifact tool + KV store + basic HTML preview iframe (2 d)
2. React (esbuild-wasm) + mermaid + svg + md pipelines (2 d)
3. Versions tab + export + polish (1-2 d)
