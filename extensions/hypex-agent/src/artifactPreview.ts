/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as path from 'path';

/**
 * Artifact Preview panel.
 *
 * Renders an in-memory code blob (HTML / SVG / JSX / TSX / Mermaid) in a
 * sandboxed webview panel beside the editor. Reuses the same CDN renderers
 * as `livePreview.ts` but takes the code directly rather than tracking a
 * workspace document.
 *
 * Triggered from the chat by the "Preview" toolbar button on fenced code
 * blocks, via the `hypex-agent.artifact.preview` command.
 */

const MERMAID_CDN = 'https://cdn.jsdelivr.net/npm/mermaid@10/dist/mermaid.min.js';
const ESBUILD_WASM_CDN = 'https://unpkg.com/esbuild-wasm@0.21.5/lib/browser.min.js';
const ESBUILD_WASM_BIN = 'https://unpkg.com/esbuild-wasm@0.21.5/esbuild.wasm';
const REACT_UMD = 'https://unpkg.com/react@18/umd/react.production.min.js';
const REACT_DOM_UMD = 'https://unpkg.com/react-dom@18/umd/react-dom.production.min.js';

const SHARE_ENDPOINT = 'https://hypex-waitlist.haiku0680.workers.dev/artifact';

type ArtifactKind = 'html' | 'svg' | 'jsx' | 'tsx' | 'mermaid';

export interface ArtifactPayload {
	code: string;
	lang: string;
	title?: string;
	/** Optional on-disk path (workspace-absolute) for the rendered artifact.
	 *  When provided for HTML artifacts, the preview iframe loads this file
	 *  via asWebviewUri instead of srcdoc — which renders correctly even
	 *  when the srcdoc content has complex inline CSS + external fonts.
	 */
	filePath?: string;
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

	// If we have a file path, compute the webview URI + localResourceRoot
	// so the iframe can load it.
	let fileUri: string | undefined;
	const localResourceRoots: vscode.Uri[] = [];
	if (p.filePath && kind === 'html') {
		try {
			const abs = vscode.Uri.file(p.filePath);
			localResourceRoots.push(vscode.Uri.file(path.dirname(p.filePath)));
			const panelTemp = vscode.window.createWebviewPanel(
				'hypexArtifactPreviewProbe', 'probe',
				{ viewColumn: vscode.ViewColumn.Active, preserveFocus: true },
				{ enableScripts: false }
			);
			fileUri = panelTemp.webview.asWebviewUri(abs).toString();
			panelTemp.dispose();
		} catch { /* fall back to srcdoc below */ }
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

	// Recompute fileUri using the actual panel's webview (URIs are webview-scoped).
	if (p.filePath && kind === 'html') {
		try {
			fileUri = panel.webview.asWebviewUri(vscode.Uri.file(p.filePath)).toString();
		} catch { fileUri = undefined; }
	}

	panel.webview.html = buildHtml(panel.webview.cspSource, p.code, kind, p.title || `Artifact (${kind})`, fileUri);

	panel.webview.onDidReceiveMessage(async (msg: { type?: string }) => {
		if (msg?.type === 'share') {
			await shareArtifact(p);
		}
	});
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
	const obj = input as { code?: unknown; lang?: unknown; title?: unknown };
	if (typeof obj.code !== 'string' || !obj.code) return undefined;
	if (typeof obj.lang !== 'string' || !obj.lang) return undefined;
	return {
		code: obj.code,
		lang: obj.lang.toLowerCase(),
		title: typeof obj.title === 'string' ? obj.title : undefined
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

function buildHtml(cspSource: string, code: string, kind: ArtifactKind, title: string, fileUri?: string): string {
	const scriptSrc = `'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com 'wasm-unsafe-eval'`;
	// Include about:srcdoc (encoded as 'self' won't match) for inline iframes.
	// Also allow https: in frame-src so the iframe can load images/fonts from CDNs.
	const csp = [
		`default-src 'none'`,
		`img-src ${cspSource} https: data: blob:`,
		`style-src ${cspSource} 'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com https://fonts.googleapis.com`,
		`script-src ${scriptSrc}`,
		`frame-src ${cspSource} data: blob: about:`,
		`font-src ${cspSource} https: data:`,
		`connect-src https: data: blob:`
	].join('; ');

	let body = '';
	switch (kind) {
		case 'html':
			// Prefer file URI (asWebviewUri) — srcdoc renders unreliably when
			// content has external @import fonts + complex inline CSS.
			if (fileUri) {
				body = `<iframe class="preview-frame" src="${attrEscape(fileUri)}" sandbox="allow-scripts allow-same-origin allow-forms"></iframe>`;
			} else {
				body = `<iframe class="preview-frame" srcdoc="${attrEscape(code)}" sandbox="allow-scripts allow-same-origin allow-forms"></iframe>`;
			}
			break;
		case 'svg':
			body = `<div class="preview-svg">${code}</div>`;
			break;
		case 'mermaid':
			body = `
				<div class="mermaid-wrap"><pre class="mermaid">${escapeHtml(code)}</pre></div>
				<script src="${MERMAID_CDN}"></script>
				<script>
					try { window.mermaid?.initialize({ startOnLoad: true, theme: 'dark' }); }
					catch (e) { document.body.innerHTML += '<pre class="err">mermaid failed: ' + (e && e.message) + '</pre>'; }
				</script>`;
			break;
		case 'jsx':
		case 'tsx': {
			const encoded = Buffer.from(code, 'utf8').toString('base64');
			const loader = kind === 'tsx' ? 'tsx' : 'jsx';
			body = `
				<div id="root"></div>
				<script src="${REACT_UMD}"></script>
				<script src="${REACT_DOM_UMD}"></script>
				<script src="${ESBUILD_WASM_CDN}"></script>
				<script>
				(async () => {
					try {
						await esbuild.initialize({ wasmURL: '${ESBUILD_WASM_BIN}' });
						const src = atob('${encoded}');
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
<style>
	:root { color-scheme: dark light; }
	body { margin: 0; font-family: system-ui, sans-serif; background: var(--vscode-editor-background, #1e1e1e); color: var(--vscode-editor-foreground, #ddd); display: flex; flex-direction: column; height: 100vh; }
	.toolbar { display: flex; gap: 6px; align-items: center; padding: 6px 8px; border-bottom: 1px solid rgba(255,255,255,0.08); }
	.toolbar button { background: transparent; color: inherit; border: 1px solid rgba(255,255,255,0.12); padding: 3px 10px; font-size: 12px; border-radius: 4px; cursor: pointer; }
	.toolbar button:hover { background: rgba(255,255,255,0.06); border-color: rgba(255,255,255,0.25); }
	.toolbar .title { font-size: 12px; opacity: 0.7; margin-left: auto; }
	.stage { flex: 1; overflow: auto; background: white; color: black; }
	.preview-frame { width: 100%; height: 100%; border: 0; }
	.preview-svg { display: flex; justify-content: center; align-items: center; padding: 20px; }
	.preview-svg svg { max-width: 100%; max-height: 100%; }
	.mermaid-wrap { padding: 20px; }
	.err { color: #c00; padding: 12px; white-space: pre-wrap; }
	.hint { color: #666; padding: 12px; font-style: italic; }
</style>
</head>
<body>
<div class="toolbar">
	<button id="btn-share" title="Upload artifact and copy short URL">\u{1F517} Share</button>
	<span class="title">${escapeHtml(title)} \u00B7 ${kind}</span>
</div>
<div class="stage">${body}</div>
<script>
	(function() {
		const vscode = acquireVsCodeApi();
		document.getElementById('btn-share').onclick = () => vscode.postMessage({ type: 'share' });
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
