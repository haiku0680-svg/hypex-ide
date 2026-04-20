/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';

/**
 * Artifact Preview panel — Claude-style side pane with tabs, versions,
 * and a real toolbar.
 *
 * Tabs: Preview | Code | Versions
 * Toolbar: Share · Copy · Download · Open external · Refresh · Fullscreen
 *
 * Renders HTML / SVG / JSX / TSX / Mermaid in a sandboxed iframe. Code view
 * uses highlight.js via CDN (CSP includes cdn.jsdelivr.net). Versions tab
 * lists every v<n>.<ext> file from .hypex/artifacts/<id>/ on disk.
 */

const MERMAID_CDN = 'https://cdn.jsdelivr.net/npm/mermaid@10/dist/mermaid.min.js';
const ESBUILD_WASM_CDN = 'https://unpkg.com/esbuild-wasm@0.21.5/lib/browser.min.js';
const ESBUILD_WASM_BIN = 'https://unpkg.com/esbuild-wasm@0.21.5/esbuild.wasm';
const REACT_UMD = 'https://unpkg.com/react@18/umd/react.production.min.js';
const REACT_DOM_UMD = 'https://unpkg.com/react-dom@18/umd/react-dom.production.min.js';
const HLJS_CDN = 'https://cdn.jsdelivr.net/npm/highlight.js@11.10.0/lib/core.min.js';
const HLJS_CSS = 'https://cdn.jsdelivr.net/npm/highlight.js@11.10.0/styles/github-dark-dimmed.min.css';
const HLJS_LANG_HTML = 'https://cdn.jsdelivr.net/npm/highlight.js@11.10.0/lib/languages/xml.min.js';
const HLJS_LANG_JS   = 'https://cdn.jsdelivr.net/npm/highlight.js@11.10.0/lib/languages/javascript.min.js';
const HLJS_LANG_TS   = 'https://cdn.jsdelivr.net/npm/highlight.js@11.10.0/lib/languages/typescript.min.js';

const SHARE_ENDPOINT = 'https://hypex-waitlist.haiku0680.workers.dev/artifact';

type ArtifactKind = 'html' | 'svg' | 'jsx' | 'tsx' | 'mermaid';

export interface ArtifactPayload {
	code: string;
	lang: string;
	title?: string;
	/** Workspace-absolute path to the saved artifact. Enables iframe src= via
	 *  asWebviewUri (more reliable than srcdoc for HTML with external fonts +
	 *  inline CSS) and the Versions tab (by scanning the parent folder). */
	filePath?: string;
	/** Stable slug id (e.g. "cyberpunk-youtube-clone") — derived from filePath's
	 *  parent folder if not provided. Used to list + load past versions. */
	id?: string;
}

interface VersionInfo {
	version: number;
	path: string;          // absolute
	relPath: string;       // workspace-relative
	mtime: number;
}

export async function previewArtifactCommand(
	_context: vscode.ExtensionContext,
	payload: unknown
): Promise<void> {
	const p = normalize(payload);
	if (!p) {
		vscode.window.showWarningMessage('Hypex: no artifact payload received.');
		return;
	}
	const kind = detectKind(p.lang);
	if (!kind) {
		vscode.window.showWarningMessage(`Hypex: language "${p.lang}" is not previewable (html, svg, jsx, tsx, mermaid).`);
		return;
	}

	// Derive id from filePath if not given. Used for Versions tab.
	const artifactId = p.id || (p.filePath ? path.basename(path.dirname(p.filePath)) : undefined);
	const artifactDir = p.filePath ? path.dirname(p.filePath) : undefined;

	const localResourceRoots: vscode.Uri[] = [];
	if (artifactDir) {
		localResourceRoots.push(vscode.Uri.file(artifactDir));
	}

	const panel = vscode.window.createWebviewPanel(
		'hypexArtifactPreview',
		p.title || `Artifact (${kind})`,
		{ viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
		{
			enableScripts: true,
			retainContextWhenHidden: true,
			localResourceRoots: localResourceRoots.length ? localResourceRoots : undefined,
		}
	);

	let fileUri: string | undefined;
	if (p.filePath && kind === 'html') {
		try {
			fileUri = panel.webview.asWebviewUri(vscode.Uri.file(p.filePath)).toString();
		} catch { fileUri = undefined; }
	}

	panel.webview.html = buildHtml(
		panel.webview.cspSource,
		p.code, kind,
		p.title || `Artifact (${kind})`,
		fileUri,
		!!artifactId,
	);

	panel.webview.onDidReceiveMessage(async (msg: { type?: string; version?: number }) => {
		try {
			if (msg?.type === 'share') {
				await shareArtifact(p);
				return;
			}
			if (msg?.type === 'copy-source') {
				await vscode.env.clipboard.writeText(p.code);
				vscode.window.showInformationMessage('Artifact source copied to clipboard.');
				return;
			}
			if (msg?.type === 'download') {
				const extByKind: Record<ArtifactKind, string> = {
					html: 'html', svg: 'svg', jsx: 'jsx', tsx: 'tsx', mermaid: 'mmd',
				};
				const defaultName = (p.title || 'artifact').toLowerCase().replace(/[^a-z0-9]+/g, '-')
					+ '.' + extByKind[kind];
				const target = await vscode.window.showSaveDialog({
					defaultUri: vscode.Uri.file(path.join(os.homedir(), 'Downloads', defaultName)),
				});
				if (target) {
					fs.writeFileSync(target.fsPath, p.code, 'utf8');
					vscode.window.showInformationMessage(`Saved to ${target.fsPath}`);
				}
				return;
			}
			if (msg?.type === 'open-external' && p.filePath) {
				await vscode.env.openExternal(vscode.Uri.file(p.filePath));
				return;
			}
			if (msg?.type === 'list-versions' && artifactDir) {
				const versions = listVersions(artifactDir, kind);
				panel.webview.postMessage({ type: 'versions', versions });
				return;
			}
			if (msg?.type === 'load-version' && artifactDir && typeof msg.version === 'number') {
				const fname = `v${msg.version}.${extForKind(kind)}`;
				const abs = path.join(artifactDir, fname);
				if (!fs.existsSync(abs)) {
					panel.webview.postMessage({ type: 'version-error', error: `v${msg.version} not found` });
					return;
				}
				const content = fs.readFileSync(abs, 'utf8');
				let uri: string | undefined;
				if (kind === 'html') {
					try { uri = panel.webview.asWebviewUri(vscode.Uri.file(abs)).toString(); } catch { /* ignore */ }
				}
				panel.webview.postMessage({ type: 'version-loaded', version: msg.version, content, fileUri: uri });
				return;
			}
		} catch (e) {
			vscode.window.showErrorMessage(`Artifact panel: ${(e as Error).message}`);
		}
	});
}

function extForKind(kind: ArtifactKind): string {
	return kind === 'mermaid' ? 'mmd' : kind;
}

function listVersions(dir: string, kind: ArtifactKind): VersionInfo[] {
	const ext = extForKind(kind);
	let entries: string[];
	try { entries = fs.readdirSync(dir); } catch { return []; }
	const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
	const out: VersionInfo[] = [];
	for (const name of entries) {
		const m = name.match(new RegExp(`^v(\\d+)\\.${ext}$`));
		if (!m) continue;
		const abs = path.join(dir, name);
		try {
			const st = fs.statSync(abs);
			out.push({
				version: parseInt(m[1], 10),
				path: abs,
				relPath: root ? path.relative(root, abs).replace(/\\/g, '/') : abs,
				mtime: st.mtimeMs,
			});
		} catch { /* skip */ }
	}
	out.sort((a, b) => b.version - a.version);
	return out;
}

export async function shareArtifactCommand(
	_context: vscode.ExtensionContext,
	payload: unknown
): Promise<void> {
	const p = normalize(payload);
	if (!p) {
		vscode.window.showWarningMessage('Hypex: no artifact payload received.');
		return;
	}
	await shareArtifact(p);
}

async function shareArtifact(p: ArtifactPayload): Promise<void> {
	try {
		const res = await vscode.window.withProgress(
			{ location: vscode.ProgressLocation.Notification, title: 'Hypex: sharing artifact…' },
			async () => {
				const r = await fetch(SHARE_ENDPOINT, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ code: p.code, lang: p.lang, title: p.title })
				});
				return r;
			}
		);
		if (!res.ok) {
			let body = '';
			try { body = await res.text(); } catch { /* noop */ }
			throw new Error(`HTTP ${res.status}${body ? ': ' + body : ''}`);
		}
		const data = await res.json() as { ok?: boolean; url?: string; error?: string };
		if (!data.ok || !data.url) {
			throw new Error(data.error || 'unknown_error');
		}
		await vscode.env.clipboard.writeText(data.url);
		const pick = await vscode.window.showInformationMessage(
			`Shared: ${data.url} (copied)`,
			'Open'
		);
		if (pick === 'Open') {
			await vscode.env.openExternal(vscode.Uri.parse(data.url));
		}
	} catch (e) {
		vscode.window.showErrorMessage(`Hypex share failed: ${(e as Error).message}`);
	}
}

function normalize(input: unknown): ArtifactPayload | undefined {
	if (!input || typeof input !== 'object') return undefined;
	const obj = input as { code?: unknown; lang?: unknown; title?: unknown; filePath?: unknown; id?: unknown };
	if (typeof obj.code !== 'string' || !obj.code) return undefined;
	if (typeof obj.lang !== 'string' || !obj.lang) return undefined;
	return {
		code: obj.code,
		lang: obj.lang.toLowerCase(),
		title: typeof obj.title === 'string' ? obj.title : undefined,
		filePath: typeof obj.filePath === 'string' ? obj.filePath : undefined,
		id: typeof obj.id === 'string' ? obj.id : undefined,
	};
}

function detectKind(lang: string): ArtifactKind | undefined {
	const l = lang.toLowerCase();
	if (l === 'html' || l === 'htm') return 'html';
	if (l === 'svg') return 'svg';
	if (l === 'jsx' || l === 'javascriptreact') return 'jsx';
	if (l === 'tsx' || l === 'typescriptreact') return 'tsx';
	if (l === 'mermaid' || l === 'mmd') return 'mermaid';
	return undefined;
}

export function isArtifactPreviewable(lang: string): boolean {
	return detectKind(lang) !== undefined;
}

function buildHtml(
	cspSource: string,
	code: string,
	kind: ArtifactKind,
	title: string,
	fileUri?: string,
	hasVersions?: boolean,
): string {
	const scriptSrc = `'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com 'wasm-unsafe-eval'`;
	const csp = [
		`default-src 'none'`,
		`img-src ${cspSource} https: data: blob:`,
		`style-src ${cspSource} 'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com https://fonts.googleapis.com`,
		`script-src ${scriptSrc}`,
		`frame-src ${cspSource} data: blob: about:`,
		`font-src ${cspSource} https: data: https://fonts.gstatic.com`,
		`connect-src https: data: blob:`
	].join('; ');

	const encodedCode = Buffer.from(code, 'utf8').toString('base64');
	const hlLang =
		kind === 'html' ? 'xml' :
		kind === 'svg' ? 'xml' :
		kind === 'jsx' ? 'javascript' :
		kind === 'tsx' ? 'typescript' :
		'plaintext';

	let previewBody = '';
	switch (kind) {
		case 'html':
			previewBody = fileUri
				? `<iframe id="preview-iframe" class="preview-frame" src="${attrEscape(fileUri)}" sandbox="allow-scripts allow-same-origin allow-forms"></iframe>`
				: `<iframe id="preview-iframe" class="preview-frame" srcdoc="${attrEscape(code)}" sandbox="allow-scripts allow-same-origin allow-forms"></iframe>`;
			break;
		case 'svg':
			previewBody = `<div class="preview-svg">${code}</div>`;
			break;
		case 'mermaid':
			previewBody = `
				<div class="mermaid-wrap"><pre class="mermaid">${escapeHtml(code)}</pre></div>
				<script src="${MERMAID_CDN}"></script>
				<script>
					try { window.mermaid?.initialize({ startOnLoad: true, theme: 'dark' }); }
					catch (e) { document.body.innerHTML += '<pre class="err">mermaid failed: ' + (e && e.message) + '</pre>'; }
				</script>`;
			break;
		case 'jsx':
		case 'tsx': {
			const loader = kind === 'tsx' ? 'tsx' : 'jsx';
			previewBody = `
				<div id="root"></div>
				<script src="${REACT_UMD}"></script>
				<script src="${REACT_DOM_UMD}"></script>
				<script src="${ESBUILD_WASM_CDN}"></script>
				<script>
				(async () => {
					try {
						await esbuild.initialize({ wasmURL: '${ESBUILD_WASM_BIN}' });
						const src = atob('${encodedCode}');
						const result = await esbuild.transform(src, { loader: '${loader}', jsx: 'transform', jsxFactory: 'React.createElement', jsxFragment: 'React.Fragment', target: 'es2020' });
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
				</script>`;
			break;
		}
	}

	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="${HLJS_CSS}" />
<style>
	:root { color-scheme: dark; }
	html, body { height: 100%; }
	body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif; background: var(--vscode-editor-background, #0d1117); color: var(--vscode-editor-foreground, #e6edf3); display: flex; flex-direction: column; }

	.topbar { display: flex; align-items: center; gap: 4px; padding: 8px 10px; border-bottom: 1px solid rgba(255,255,255,0.08); background: rgba(0,0,0,0.2); flex-shrink: 0; }
	.topbar .title { font-size: 12px; font-weight: 500; color: rgba(230,237,243,0.85); margin-right: auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.topbar .kind { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 10px; color: rgba(230,237,243,0.4); padding: 2px 6px; border: 1px solid rgba(255,255,255,0.1); border-radius: 4px; margin-right: 10px; text-transform: uppercase; letter-spacing: 0.05em; }
	.tabs { display: flex; gap: 2px; padding: 0 10px 0 10px; border-bottom: 1px solid rgba(255,255,255,0.08); background: rgba(0,0,0,0.15); flex-shrink: 0; }
	.tab { background: transparent; color: rgba(230,237,243,0.5); border: 0; padding: 8px 14px; font-size: 12px; font-weight: 500; cursor: pointer; border-bottom: 2px solid transparent; transition: all 0.15s; }
	.tab:hover { color: rgba(230,237,243,0.9); }
	.tab.active { color: #58a6ff; border-bottom-color: #58a6ff; }
	.tab:disabled { opacity: 0.3; cursor: not-allowed; }

	.toolbar { display: flex; gap: 4px; align-items: center; padding: 6px 10px; border-bottom: 1px solid rgba(255,255,255,0.08); background: rgba(0,0,0,0.1); flex-shrink: 0; flex-wrap: wrap; }
	.toolbar button { background: rgba(255,255,255,0.03); color: rgba(230,237,243,0.85); border: 1px solid rgba(255,255,255,0.08); padding: 4px 10px; font-size: 11px; border-radius: 5px; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; transition: all 0.15s; }
	.toolbar button:hover { background: rgba(255,255,255,0.08); border-color: rgba(255,255,255,0.2); color: #fff; }
	.toolbar button:active { transform: translateY(1px); }
	.toolbar .sep { width: 1px; height: 16px; background: rgba(255,255,255,0.1); margin: 0 4px; }
	.toolbar .spacer { flex: 1; }
	.toolbar .status { font-family: ui-monospace, monospace; font-size: 10px; color: rgba(230,237,243,0.4); padding: 0 6px; }

	.panel { flex: 1; overflow: hidden; position: relative; }
	.panel.hidden { display: none; }

	/* Preview tab */
	#pane-preview { background: white; color: black; height: 100%; overflow: auto; }
	.preview-frame { width: 100%; height: 100%; border: 0; display: block; }
	.preview-svg { display: flex; justify-content: center; align-items: center; padding: 20px; min-height: 100%; background: #fff; }
	.preview-svg svg { max-width: 100%; max-height: 90vh; }
	.mermaid-wrap { padding: 20px; background: #0d1117; color: #e6edf3; min-height: 100%; }
	.err { color: #f85149; background: #2d1114; padding: 12px; white-space: pre-wrap; font-family: ui-monospace, monospace; font-size: 12px; margin: 12px; border-radius: 6px; border: 1px solid rgba(248,81,73,0.3); }
	.hint { color: #7d8590; padding: 12px; font-style: italic; font-family: ui-monospace, monospace; }

	/* Code tab */
	#pane-code { background: #0d1117; height: 100%; overflow: auto; }
	#pane-code pre { margin: 0; padding: 16px 18px; font-size: 12.5px; line-height: 1.55; font-family: ui-monospace, 'Cascadia Code', 'JetBrains Mono', Menlo, Consolas, monospace; }
	#pane-code code { display: block; white-space: pre; }

	/* Versions tab */
	#pane-versions { padding: 16px 20px; overflow: auto; height: 100%; }
	#pane-versions .versions-header { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.08em; color: rgba(230,237,243,0.5); margin-bottom: 12px; }
	#pane-versions .version-item { display: flex; align-items: center; justify-content: space-between; padding: 12px 14px; border: 1px solid rgba(255,255,255,0.08); border-radius: 8px; margin-bottom: 8px; cursor: pointer; transition: all 0.15s; background: rgba(255,255,255,0.02); }
	#pane-versions .version-item:hover { border-color: rgba(88,166,255,0.4); background: rgba(88,166,255,0.06); }
	#pane-versions .version-item.current { border-color: rgba(35,197,92,0.5); background: rgba(35,197,92,0.08); }
	#pane-versions .version-info { display: flex; align-items: center; gap: 10px; }
	#pane-versions .version-tag { font-family: ui-monospace, monospace; font-size: 12px; font-weight: 600; color: #58a6ff; padding: 2px 8px; background: rgba(88,166,255,0.1); border-radius: 4px; }
	#pane-versions .version-date { font-size: 11px; color: rgba(230,237,243,0.5); }
	#pane-versions .version-actions { display: flex; gap: 6px; }
	#pane-versions .version-action { font-size: 10px; padding: 3px 8px; background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.08); border-radius: 4px; color: rgba(230,237,243,0.7); cursor: pointer; }
	#pane-versions .version-action:hover { background: rgba(255,255,255,0.08); color: #fff; }
	#pane-versions .empty { color: rgba(230,237,243,0.4); font-style: italic; padding: 20px 0; text-align: center; }

	/* Fullscreen */
	body.fullscreen .topbar, body.fullscreen .tabs, body.fullscreen .toolbar { display: none; }
	body.fullscreen .panel { height: 100vh; }
</style>
</head>
<body>
<div class="topbar">
	<span class="title">${escapeHtml(title)}</span>
	<span class="kind">${kind}</span>
</div>
<div class="tabs">
	<button class="tab active" data-tab="preview">Preview</button>
	<button class="tab" data-tab="code">Code</button>
	<button class="tab" data-tab="versions" ${hasVersions ? '' : 'disabled title="No workspace directory for this artifact"'}>Versions</button>
</div>
<div class="toolbar">
	<button id="btn-copy" title="Copy source to clipboard">\u{1F4CB} Copy</button>
	<button id="btn-download" title="Save source as a file">\u2B07 Download</button>
	${fileUri ? `<button id="btn-open-ext" title="Open the saved HTML in your default browser">\u{1F310} Open external</button>` : ''}
	<button id="btn-refresh" title="Reload the preview (iframe)">\u21BB Refresh</button>
	<button id="btn-share" title="Upload artifact and copy a public short URL">\u{1F517} Share</button>
	<div class="spacer"></div>
	<span class="status" id="status">Ready</span>
	<div class="sep"></div>
	<button id="btn-fullscreen" title="Toggle fullscreen preview">\u2922 Fullscreen</button>
</div>

<div id="pane-preview" class="panel">${previewBody}</div>
<div id="pane-code" class="panel hidden"><pre><code class="language-${hlLang}" id="code-block">${escapeHtml(code)}</code></pre></div>
<div id="pane-versions" class="panel hidden">
	<div class="versions-header">Version history — click to load</div>
	<div id="versions-list"><div class="empty">Loading versions\u2026</div></div>
</div>

<script src="${HLJS_CDN}"></script>
<script src="${HLJS_LANG_HTML}"></script>
<script src="${HLJS_LANG_JS}"></script>
<script src="${HLJS_LANG_TS}"></script>
<script>
(function() {
	const vscode = acquireVsCodeApi();
	const statusEl = document.getElementById('status');
	let currentVersion = null;

	function setStatus(msg, kind) {
		statusEl.textContent = msg;
		statusEl.style.color = kind === 'err' ? '#f85149' : kind === 'ok' ? '#3fb950' : 'rgba(230,237,243,0.4)';
		if (kind === 'ok' || kind === 'err') setTimeout(() => setStatus('Ready'), 2500);
	}

	// Tab switching
	document.querySelectorAll('.tab').forEach(btn => {
		btn.addEventListener('click', () => {
			if (btn.disabled) return;
			document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
			btn.classList.add('active');
			document.querySelectorAll('.panel').forEach(p => p.classList.add('hidden'));
			document.getElementById('pane-' + btn.dataset.tab).classList.remove('hidden');
			if (btn.dataset.tab === 'versions') {
				vscode.postMessage({ type: 'list-versions' });
			}
		});
	});

	// Syntax highlight
	try {
		if (window.hljs) {
			hljs.registerLanguage('xml', window.hljsXml || (function(){ return {}; }));
			const block = document.getElementById('code-block');
			if (block) hljs.highlightElement(block);
		}
	} catch (e) { /* hljs optional */ }

	// Toolbar buttons
	document.getElementById('btn-copy').onclick = () => {
		const src = document.getElementById('code-block').textContent || '';
		navigator.clipboard.writeText(src).then(
			() => setStatus('Copied \u2713', 'ok'),
			() => { vscode.postMessage({ type: 'copy-source' }); setStatus('Copying\u2026'); }
		);
	};
	document.getElementById('btn-download').onclick = () => {
		vscode.postMessage({ type: 'download' });
		setStatus('Save dialog opened\u2026');
	};
	const extBtn = document.getElementById('btn-open-ext');
	if (extBtn) extBtn.onclick = () => {
		vscode.postMessage({ type: 'open-external' });
		setStatus('Opening in browser\u2026');
	};
	document.getElementById('btn-refresh').onclick = () => {
		const iframe = document.getElementById('preview-iframe');
		if (iframe) {
			const src = iframe.src;
			iframe.src = 'about:blank';
			setTimeout(() => { iframe.src = src; }, 30);
			setStatus('Reloaded \u2713', 'ok');
		} else {
			setStatus('Nothing to refresh');
		}
	};
	document.getElementById('btn-share').onclick = () => vscode.postMessage({ type: 'share' });
	document.getElementById('btn-fullscreen').onclick = () => {
		document.body.classList.toggle('fullscreen');
		setStatus(document.body.classList.contains('fullscreen') ? 'Fullscreen \u2713' : 'Windowed', 'ok');
	};

	// Versions messaging
	window.addEventListener('message', (ev) => {
		const d = ev.data;
		if (d?.type === 'versions') {
			const list = document.getElementById('versions-list');
			if (!d.versions || d.versions.length === 0) {
				list.innerHTML = '<div class="empty">No saved versions yet. Ask the agent to update this artifact and a v2 will appear here.</div>';
				return;
			}
			const latest = d.versions[0]?.version;
			list.innerHTML = d.versions.map(v => {
				const date = new Date(v.mtime).toLocaleString();
				const isCurrent = v.version === currentVersion || (currentVersion === null && v.version === latest);
				return '<div class="version-item' + (isCurrent ? ' current' : '') + '" data-v="' + v.version + '">' +
					'<div class="version-info">' +
						'<span class="version-tag">v' + v.version + '</span>' +
						'<span class="version-date">' + date + '</span>' +
						(isCurrent ? '<span class="version-date" style="color:#3fb950;">\u2713 current</span>' : '') +
					'</div>' +
					'<div class="version-actions"><button class="version-action">Load</button></div>' +
				'</div>';
			}).join('');
			list.querySelectorAll('.version-item').forEach(it => {
				it.addEventListener('click', () => {
					const v = parseInt(it.getAttribute('data-v'), 10);
					vscode.postMessage({ type: 'load-version', version: v });
					setStatus('Loading v' + v + '\u2026');
				});
			});
			return;
		}
		if (d?.type === 'version-loaded') {
			currentVersion = d.version;
			// Swap code
			const block = document.getElementById('code-block');
			if (block) {
				block.textContent = d.content;
				try { if (window.hljs) hljs.highlightElement(block); } catch (e) { /* skip */ }
			}
			// Swap preview
			const iframe = document.getElementById('preview-iframe');
			if (iframe && d.fileUri) {
				iframe.src = d.fileUri;
			}
			setStatus('Loaded v' + d.version + ' \u2713', 'ok');
			// Refresh versions list highlight
			vscode.postMessage({ type: 'list-versions' });
			return;
		}
		if (d?.type === 'version-error') {
			setStatus(d.error, 'err');
			return;
		}
	});
})();
</script>
</body>
</html>`;
}

function escapeHtml(s: string): string {
	return s
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function attrEscape(s: string): string {
	return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}
