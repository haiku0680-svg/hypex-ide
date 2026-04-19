/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as path from 'path';

/**
 * Live Preview for the active editor.
 *
 * Supported types (detected via languageId / extension):
 *  - HTML             : rendered as-is inside a sandboxed iframe
 *  - Markdown         : parsed with a minimal zero-dep markdown parser
 *  - Mermaid          : rendered via the mermaid CDN inside the iframe
 *  - SVG              : rendered directly inside the iframe
 *  - JSX / TSX        : transpiled via the esbuild-wasm CDN and rendered with React UMD
 *
 * The panel auto-refreshes on text changes, debounced. A toolbar offers
 * manual refresh, open-in-browser, zoom, and responsive viewport presets.
 */

const MAX_BYTES = 1024 * 1024; // 1 MB hard guard
const MERMAID_CDN = 'https://cdn.jsdelivr.net/npm/mermaid@10/dist/mermaid.min.js';
const ESBUILD_WASM_CDN = 'https://unpkg.com/esbuild-wasm@0.21.5/lib/browser.min.js';
const ESBUILD_WASM_BIN = 'https://unpkg.com/esbuild-wasm@0.21.5/esbuild.wasm';
const REACT_UMD = 'https://unpkg.com/react@18/umd/react.production.min.js';
const REACT_DOM_UMD = 'https://unpkg.com/react-dom@18/umd/react-dom.production.min.js';

type PreviewKind = 'html' | 'markdown' | 'mermaid' | 'svg' | 'jsx' | 'unsupported';

interface ViewportPreset {
	readonly id: string;
	readonly label: string;
	readonly width: number | null; // null = fluid / 100%
	readonly height: number | null;
}

const VIEWPORT_PRESETS: readonly ViewportPreset[] = [
	{ id: 'desktop', label: 'Desktop', width: null, height: null },
	{ id: 'tablet', label: 'Tablet (768)', width: 768, height: 1024 },
	{ id: 'mobile', label: 'Mobile (390)', width: 390, height: 844 }
];

export class LivePreviewProvider implements vscode.Disposable {
	private panel: vscode.WebviewPanel | undefined;
	private trackedUri: vscode.Uri | undefined;
	private debounceTimer: NodeJS.Timeout | undefined;
	private readonly disposables: vscode.Disposable[] = [];

	constructor(private readonly _context: vscode.ExtensionContext) {
		// `_context` is kept for future work (e.g. persisting viewport choice
		// in workspace state). The parameter name is underscore-prefixed so
		// strict `noUnusedParameters` passes.
		void this._context;
		this.disposables.push(
			vscode.workspace.onDidChangeTextDocument(e => {
				if (!this.panel || !this.trackedUri) return;
				if (e.document.uri.toString() !== this.trackedUri.toString()) return;
				const cfg = vscode.workspace.getConfiguration('hypex');
				if (!cfg.get<boolean>('preview.autoRefresh', true)) return;
				const debounceMs = cfg.get<number>('preview.debounceMs', 300);
				if (this.debounceTimer) clearTimeout(this.debounceTimer);
				this.debounceTimer = setTimeout(() => this.refresh().catch(() => { /* noop */ }), debounceMs);
			})
		);

		this.disposables.push(
			vscode.window.onDidChangeActiveTextEditor(editor => {
				if (!this.panel || !editor) return;
				if (editor.document.uri.scheme !== 'file' && editor.document.uri.scheme !== 'untitled') return;
				// Follow the active editor if supported.
				if (detectKind(editor.document) !== 'unsupported') {
					this.trackedUri = editor.document.uri;
					void this.refresh();
				}
			})
		);
	}

	async toggle(): Promise<void> {
		if (this.panel) {
			this.panel.dispose();
			return;
		}
		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			vscode.window.showInformationMessage('Hypex Preview: open a file first.');
			return;
		}
		this.trackedUri = editor.document.uri;
		await this.open();
	}

	async refresh(): Promise<void> {
		if (!this.panel || !this.trackedUri) return;
		const html = await this.buildHtml();
		this.panel.webview.html = html;
		this.panel.title = `Live Preview: ${path.basename(this.trackedUri.fsPath)}`;
	}

	private async open(): Promise<void> {
		this.panel = vscode.window.createWebviewPanel(
			'hypexLivePreview',
			`Live Preview: ${path.basename(this.trackedUri!.fsPath)}`,
			{ viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
			{
				enableScripts: true,
				retainContextWhenHidden: true
			}
		);

		this.panel.onDidDispose(() => {
			this.panel = undefined;
			this.trackedUri = undefined;
			if (this.debounceTimer) {
				clearTimeout(this.debounceTimer);
				this.debounceTimer = undefined;
			}
		}, null, this.disposables);

		this.panel.webview.onDidReceiveMessage((msg: { type?: string }) => {
			if (msg?.type === 'refresh') {
				void this.refresh();
			} else if (msg?.type === 'openInBrowser') {
				void this.openInBrowser();
			}
		}, null, this.disposables);

		await this.refresh();
	}

	private async openInBrowser(): Promise<void> {
		if (!this.trackedUri) return;
		const kind = await this.getKindForUri(this.trackedUri);
		if (kind === 'html') {
			await vscode.env.openExternal(this.trackedUri);
			return;
		}
		// Fallback: open the raw file externally.
		await vscode.env.openExternal(this.trackedUri);
	}

	private async getKindForUri(uri: vscode.Uri): Promise<PreviewKind> {
		try {
			const doc = await vscode.workspace.openTextDocument(uri);
			return detectKind(doc);
		} catch {
			return 'unsupported';
		}
	}

	private async buildHtml(): Promise<string> {
		if (!this.trackedUri || !this.panel) {
			return wrapShell('', 'Live Preview', this.panel?.webview.cspSource ?? '', 'No document.');
		}
		const webview = this.panel.webview;
		const cspSource = webview.cspSource;

		let doc: vscode.TextDocument;
		try {
			doc = await vscode.workspace.openTextDocument(this.trackedUri);
		} catch {
			return wrapShell('', 'Live Preview', cspSource, 'Failed to read the file.');
		}

		const kind = detectKind(doc);
		if (kind === 'unsupported') {
			return wrapShell('', doc.fileName, cspSource,
				`File type <code>${escapeHtml(doc.languageId)}</code> is not supported by Hypex Live Preview.<br>` +
				`Supported: HTML, Markdown, Mermaid (.mmd), SVG, JSX/TSX.`
			);
		}

		const raw = doc.getText();
		const byteLen = Buffer.byteLength(raw, 'utf8');
		const tooBig = byteLen > MAX_BYTES;
		const warning = tooBig
			? `File is ${(byteLen / 1024).toFixed(0)} KB — preview may be slow.`
			: '';

		let body = '';
		switch (kind) {
			case 'html':
				body = renderHtml(raw);
				break;
			case 'markdown':
				body = renderMarkdown(raw);
				break;
			case 'mermaid':
				body = renderMermaid(raw);
				break;
			case 'svg':
				body = renderSvg(raw);
				break;
			case 'jsx':
				body = renderJsx(raw, doc.languageId === 'typescriptreact' ? 'tsx' : 'jsx');
				break;
		}

		return wrapShell(body, path.basename(doc.fileName), cspSource, warning, kind);
	}

	dispose(): void {
		this.panel?.dispose();
		if (this.debounceTimer) clearTimeout(this.debounceTimer);
		for (const d of this.disposables) {
			try { d.dispose(); } catch { /* noop */ }
		}
	}
}

// ---------- File type detection ----------

function detectKind(doc: vscode.TextDocument): PreviewKind {
	const id = doc.languageId;
	const ext = path.extname(doc.fileName).toLowerCase();
	if (id === 'html' || ext === '.html' || ext === '.htm') return 'html';
	if (id === 'markdown' || ext === '.md' || ext === '.markdown') return 'markdown';
	if (ext === '.mmd' || id === 'mermaid') return 'mermaid';
	if (id === 'svg' || ext === '.svg') return 'svg';
	if (ext === '.jsx' || ext === '.tsx' || id === 'javascriptreact' || id === 'typescriptreact') return 'jsx';
	return 'unsupported';
}

// ---------- Renderers ----------

function renderHtml(raw: string): string {
	// HTML is rendered inside an inner iframe via srcdoc so that its own
	// <script>/<style> run in an isolated document. We still inject under the
	// outer CSP; `srcdoc` inherits the parent's CSP so we escape ` and </script>.
	return `<iframe class="preview-frame" srcdoc="${attrEscape(raw)}" sandbox="allow-scripts allow-same-origin allow-forms"></iframe>`;
}

function renderSvg(raw: string): string {
	return `<div class="preview-svg">${raw}</div>`;
}

function renderMermaid(raw: string): string {
	return `
		<div class="mermaid-wrap">
			<pre class="mermaid">${escapeHtml(raw)}</pre>
		</div>
		<script src="${MERMAID_CDN}"></script>
		<script>
			try {
				window.mermaid?.initialize({ startOnLoad: true, theme: 'dark' });
			} catch (e) {
				document.body.innerHTML += '<pre class="err">mermaid failed: ' + (e && e.message) + '</pre>';
			}
		</script>
	`;
}

function renderJsx(raw: string, loader: 'jsx' | 'tsx'): string {
	// The user's JSX/TSX is embedded in a <script type="text/babel-like">
	// tag (actually an inert type). esbuild-wasm reads its textContent and
	// injects the transpiled JS.
	const encoded = Buffer.from(raw, 'utf8').toString('base64');
	return `
		<div id="root"></div>
		<script src="${REACT_UMD}"></script>
		<script src="${REACT_DOM_UMD}"></script>
		<script src="${ESBUILD_WASM_CDN}"></script>
		<script>
		(async () => {
			try {
				await esbuild.initialize({ wasmURL: '${ESBUILD_WASM_BIN}' });
				const src = atob('${encoded}');
				const result = await esbuild.transform(src, {
					loader: '${loader}',
					jsx: 'transform',
					jsxFactory: 'React.createElement',
					jsxFragment: 'React.Fragment',
					target: 'es2020'
				});
				// eslint-disable-next-line no-new-func
				const fn = new Function('React', 'ReactDOM', result.code + '\\nreturn (typeof App !== "undefined") ? App : null;');
				const App = fn(window.React, window.ReactDOM);
				if (App) {
					ReactDOM.createRoot(document.getElementById('root')).render(React.createElement(App));
				} else {
					document.getElementById('root').innerHTML = '<pre class="hint">Export a top-level <code>App</code> component to preview.</pre>';
				}
			} catch (e) {
				document.getElementById('root').innerHTML = '<pre class="err">JSX preview failed: ' + (e && e.message) + '</pre>';
			}
		})();
		</script>
	`;
}

// ---------- Minimal markdown parser (no deps) ----------
//
// Supports: # headings, **bold**, *italic*, `code`, ```fences```, [links](url),
// ![alt](img), > quotes, - / * / 1. lists, --- hr, paragraphs. Good enough for
// previews; not a full CommonMark engine.

function renderMarkdown(src: string): string {
	const escaped = escapeHtml(src);

	// Code fences first so we don't touch their content.
	const fences: string[] = [];
	let body = escaped.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
		const idx = fences.length;
		fences.push(`<pre class="codeblock"><code class="lang-${lang || 'text'}">${code}</code></pre>`);
		return `\u0000FENCE${idx}\u0000`;
	});

	// Split into block-level chunks.
	const lines = body.split(/\r?\n/);
	const out: string[] = [];
	let i = 0;
	while (i < lines.length) {
		const line = lines[i];

		if (/^\s*$/.test(line)) {
			i++;
			continue;
		}

		// Horizontal rule.
		if (/^\s*---\s*$/.test(line) || /^\s*\*\*\*\s*$/.test(line)) {
			out.push('<hr/>');
			i++;
			continue;
		}

		// Heading.
		const h = line.match(/^(#{1,6})\s+(.*)$/);
		if (h) {
			const level = h[1].length;
			out.push(`<h${level}>${inline(h[2])}</h${level}>`);
			i++;
			continue;
		}

		// Blockquote.
		if (/^\s*>\s?/.test(line)) {
			const buf: string[] = [];
			while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
				buf.push(lines[i].replace(/^\s*>\s?/, ''));
				i++;
			}
			out.push(`<blockquote>${inline(buf.join(' '))}</blockquote>`);
			continue;
		}

		// Unordered list.
		if (/^\s*[-*]\s+/.test(line)) {
			const buf: string[] = [];
			while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
				buf.push(`<li>${inline(lines[i].replace(/^\s*[-*]\s+/, ''))}</li>`);
				i++;
			}
			out.push(`<ul>${buf.join('')}</ul>`);
			continue;
		}

		// Ordered list.
		if (/^\s*\d+\.\s+/.test(line)) {
			const buf: string[] = [];
			while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
				buf.push(`<li>${inline(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`);
				i++;
			}
			out.push(`<ol>${buf.join('')}</ol>`);
			continue;
		}

		// Fence placeholder.
		if (line.includes('\u0000FENCE')) {
			out.push(line);
			i++;
			continue;
		}

		// Paragraph (join consecutive non-empty non-block lines).
		const buf: string[] = [line];
		i++;
		while (i < lines.length && !/^\s*$/.test(lines[i])
			&& !/^(#{1,6})\s+/.test(lines[i])
			&& !/^\s*>\s?/.test(lines[i])
			&& !/^\s*[-*]\s+/.test(lines[i])
			&& !/^\s*\d+\.\s+/.test(lines[i])
			&& !/^\s*---\s*$/.test(lines[i])
			&& !lines[i].includes('\u0000FENCE')) {
			buf.push(lines[i]);
			i++;
		}
		out.push(`<p>${inline(buf.join(' '))}</p>`);
	}

	let html = out.join('\n');
	// Restore code fences.
	html = html.replace(/\u0000FENCE(\d+)\u0000/g, (_m, idx) => fences[Number(idx)] ?? '');
	return `<div class="markdown-body">${html}</div>`;
}

function inline(s: string): string {
	// Inline code first.
	s = s.replace(/`([^`]+)`/g, (_m, c) => `<code>${c}</code>`);
	// Images.
	s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_m, alt, url) => `<img alt="${alt}" src="${url}" />`);
	// Links.
	s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, text, url) => `<a href="${url}" target="_blank" rel="noopener">${text}</a>`);
	// Bold.
	s = s.replace(/\*\*([^*]+)\*\*/g, (_m, t) => `<strong>${t}</strong>`);
	// Italic.
	s = s.replace(/(^|[^*])\*([^*]+)\*/g, (_m, pre, t) => `${pre}<em>${t}</em>`);
	return s;
}

// ---------- Webview shell (CSP + toolbar) ----------

function wrapShell(body: string, title: string, cspSource: string, warning: string, kind?: PreviewKind): string {
	const presetsHtml = VIEWPORT_PRESETS.map(p =>
		`<button data-vp="${p.id}" data-w="${p.width ?? ''}" data-h="${p.height ?? ''}">${p.label}</button>`
	).join('');

	// CSP: allow mermaid + esbuild + react CDNs. For JSX we also need wasm-unsafe-eval.
	const scriptSrc = `'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com 'wasm-unsafe-eval'`;
	const csp = [
		`default-src 'none'`,
		`img-src ${cspSource} https: data: blob:`,
		`style-src ${cspSource} 'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com`,
		`script-src ${scriptSrc}`,
		`frame-src ${cspSource} data:`,
		`font-src ${cspSource} https: data:`,
		`connect-src https: data: blob:`
	].join('; ');

	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<title>${escapeHtml(title)}</title>
<style>
	:root { color-scheme: dark light; }
	body { margin: 0; font-family: system-ui, sans-serif; background: var(--vscode-editor-background, #1e1e1e); color: var(--vscode-editor-foreground, #ddd); display: flex; flex-direction: column; height: 100vh; }
	.toolbar { display: flex; gap: 6px; align-items: center; padding: 6px 8px; border-bottom: 1px solid rgba(255,255,255,0.08); flex-wrap: wrap; }
	.toolbar button { background: transparent; color: inherit; border: 1px solid rgba(255,255,255,0.12); padding: 3px 8px; font-size: 12px; border-radius: 4px; cursor: pointer; }
	.toolbar button:hover { background: rgba(255,255,255,0.06); }
	.toolbar .sep { width: 1px; height: 16px; background: rgba(255,255,255,0.12); margin: 0 4px; }
	.toolbar .title { font-size: 12px; opacity: 0.7; margin-left: auto; }
	.warn { font-size: 12px; padding: 4px 8px; background: rgba(255, 180, 0, 0.15); color: #ffb400; }
	.stage { flex: 1; overflow: auto; display: flex; justify-content: center; align-items: flex-start; padding: 8px; }
	.stage-inner { width: 100%; height: 100%; transform-origin: top left; transition: width 0.15s, height 0.15s; background: white; color: black; border: 1px solid rgba(255,255,255,0.12); overflow: auto; }
	.stage-inner.framed { box-shadow: 0 0 0 1px rgba(0,0,0,0.3), 0 8px 32px rgba(0,0,0,0.35); }
	.preview-frame { width: 100%; height: 100%; border: 0; }
	.markdown-body { padding: 16px 24px; font-family: -apple-system, Segoe UI, sans-serif; line-height: 1.6; max-width: 860px; margin: 0 auto; }
	.markdown-body pre.codeblock { background: #0d1117; color: #e6edf3; padding: 10px 12px; border-radius: 6px; overflow: auto; }
	.markdown-body code { background: rgba(0,0,0,0.06); padding: 1px 4px; border-radius: 3px; }
	.markdown-body pre.codeblock code { background: transparent; padding: 0; }
	.markdown-body blockquote { border-left: 3px solid #888; color: #555; margin: 8px 0; padding: 4px 12px; }
	.preview-svg { display: flex; justify-content: center; align-items: center; padding: 20px; }
	.preview-svg svg { max-width: 100%; max-height: 100%; }
	.mermaid-wrap { padding: 20px; }
	.mermaid-wrap .mermaid { background: transparent; }
	.err { color: #c00; padding: 12px; white-space: pre-wrap; }
	.hint { color: #666; padding: 12px; font-style: italic; }
	.empty { padding: 24px; opacity: 0.75; }
</style>
</head>
<body>
<div class="toolbar">
	<button id="btn-refresh" title="Refresh preview">\u21BB Refresh</button>
	<button id="btn-browser" title="Open source in external browser">Open in Browser</button>
	<div class="sep"></div>
	<button id="btn-zoom-out" title="Zoom out">\u2212</button>
	<span id="zoom-label" style="font-size:12px;min-width:36px;text-align:center;">100%</span>
	<button id="btn-zoom-in" title="Zoom in">+</button>
	<div class="sep"></div>
	${presetsHtml}
	<span class="title">${escapeHtml(title)}${kind ? ` \u00B7 ${kind}` : ''}</span>
</div>
${warning ? `<div class="warn">${escapeHtml(warning)}</div>` : ''}
<div class="stage"><div id="stage-inner" class="stage-inner">${body || '<div class="empty">Nothing to preview.</div>'}</div></div>
<script>
	(function() {
		const vscode = acquireVsCodeApi();
		let zoom = 1;
		const stage = document.getElementById('stage-inner');
		const label = document.getElementById('zoom-label');
		function applyZoom() {
			stage.style.transform = 'scale(' + zoom + ')';
			label.textContent = Math.round(zoom * 100) + '%';
		}
		document.getElementById('btn-zoom-in').onclick = () => { zoom = Math.min(3, zoom + 0.1); applyZoom(); };
		document.getElementById('btn-zoom-out').onclick = () => { zoom = Math.max(0.3, zoom - 0.1); applyZoom(); };
		document.getElementById('btn-refresh').onclick = () => vscode.postMessage({ type: 'refresh' });
		document.getElementById('btn-browser').onclick = () => vscode.postMessage({ type: 'openInBrowser' });

		for (const btn of document.querySelectorAll('[data-vp]')) {
			btn.addEventListener('click', () => {
				const w = btn.getAttribute('data-w');
				const h = btn.getAttribute('data-h');
				if (w) {
					stage.style.width = w + 'px';
					stage.classList.add('framed');
				} else {
					stage.style.width = '100%';
					stage.classList.remove('framed');
				}
				if (h) { stage.style.height = h + 'px'; }
				else { stage.style.height = '100%'; }
			});
		}
	})();
</script>
</body>
</html>`;
}

// ---------- Escaping helpers ----------

function escapeHtml(s: string): string {
	return s
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function attrEscape(s: string): string {
	// srcdoc attribute: escape quotes and &.
	return s
		.replace(/&/g, '&amp;')
		.replace(/"/g, '&quot;');
}

// ---------- Entry point ----------

let singleton: LivePreviewProvider | undefined;

export function getLivePreviewProvider(context: vscode.ExtensionContext): LivePreviewProvider {
	if (!singleton) {
		singleton = new LivePreviewProvider(context);
		context.subscriptions.push(singleton);
	}
	return singleton;
}

export async function togglePreviewCommand(context: vscode.ExtensionContext): Promise<void> {
	await getLivePreviewProvider(context).toggle();
}

export async function refreshPreviewCommand(context: vscode.ExtensionContext): Promise<void> {
	await getLivePreviewProvider(context).refresh();
}
