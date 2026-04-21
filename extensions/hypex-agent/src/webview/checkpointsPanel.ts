/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import type { Checkpoint } from '../checkpoints';
import { ensureCheckpointManagerInitialized, formatRelativeTime, getCheckpointManager } from '../checkpoints';

interface CheckpointEnriched extends Checkpoint {
	fileCount: number;
	relative: string;
}

export class HypexCheckpointsViewProvider implements vscode.WebviewViewProvider {
	public static readonly viewType = 'hypex-agent.checkpoints';

	private view?: vscode.WebviewView;
	private refreshTimer?: NodeJS.Timeout;
	// Cached enriched list. Invalidated on notifyChanged() (which fires from
	// file saves and explicit agent tool-call events). Without this, every
	// onDidChangeVisibility + notifyChanged would re-run `git log` + 50
	// `git diff --name-status` spawn calls.
	private cachedEnriched?: CheckpointEnriched[];
	private cacheInvalid = true;

	constructor(private readonly context: vscode.ExtensionContext) {}

	resolveWebviewView(view: vscode.WebviewView): void {
		this.view = view;
		view.webview.options = {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')]
		};
		view.webview.html = this.getHtml();

		view.webview.onDidReceiveMessage(async msg => {
			try {
				if (msg.type === 'ready' || msg.type === 'refresh') {
					await this.pushState();
				} else if (msg.type === 'rewind') {
					await this.handleRewind(String(msg.sha ?? ''));
				} else if (msg.type === 'preview') {
					await this.handlePreview(String(msg.sha ?? ''));
				} else if (msg.type === 'createManual') {
					const mgr = await ensureCheckpointManagerInitialized();
					if (mgr) {
						await mgr.createCheckpoint('manual checkpoint');
						await this.pushState();
					}
				}
			} catch (e) {
				vscode.window.showErrorMessage(`Hypex checkpoints: ${(e as Error).message}`);
			}
		});

		// Periodic refresh while visible
		view.onDidChangeVisibility(() => {
			if (view.visible) {
				void this.pushState();
			}
		});

		void this.pushState();
	}

	public notifyChanged(): void {
		this.cacheInvalid = true;
		if (this.refreshTimer) clearTimeout(this.refreshTimer);
		this.refreshTimer = setTimeout(() => {
			void this.pushState();
		}, 150);
	}

	private async pushState(): Promise<void> {
		if (!this.view) return;
		const mgr = await ensureCheckpointManagerInitialized();
		if (!mgr) {
			this.view.webview.postMessage({
				type: 'state',
				enabled: false,
				reason: 'No workspace open, git not installed, or checkpoints disabled in settings.',
				checkpoints: []
			});
			return;
		}

		// Serve cached enriched list when possible — the enrichment step spawns
		// `git diff` once per checkpoint (up to 50), which is the main cost.
		if (!this.cacheInvalid && this.cachedEnriched) {
			// Just refresh the relative-time strings (cheap, no I/O).
			const refreshed = this.cachedEnriched.map(c => ({ ...c, relative: formatRelativeTime(c.timestamp) }));
			this.view.webview.postMessage({
				type: 'state',
				enabled: true,
				reason: '',
				checkpoints: refreshed
			});
			return;
		}

		const all = await mgr.listCheckpoints(100);
		// Don't show the root "initial" placeholder if nothing else
		const visible = all.filter(c => !(c.label === 'initial' && all.length > 1 && all.indexOf(c) === all.length - 1));
		// Enrich with changed-file count (capped to avoid lag)
		const enriched: CheckpointEnriched[] = [];
		for (const c of visible.slice(0, 50)) {
			const files = await mgr.changedFilesSince(c.sha);
			enriched.push({ ...c, fileCount: files.length, relative: formatRelativeTime(c.timestamp) });
		}
		this.cachedEnriched = enriched;
		this.cacheInvalid = false;
		this.view.webview.postMessage({
			type: 'state',
			enabled: true,
			reason: '',
			checkpoints: enriched
		});
	}

	private async handleRewind(sha: string): Promise<void> {
		if (!sha) return;
		const mgr = getCheckpointManager();
		if (!mgr.isEnabled()) return;

		const dirty = await mgr.hasUncommittedChanges();
		const warn = dirty
			? 'You have uncommitted manual changes. Rewind will overwrite them. Continue?'
			: `Rewind workspace to checkpoint ${sha.slice(0, 7)}? A safety checkpoint of the current state will be created first.`;
		const pick = await vscode.window.showWarningMessage(
			warn,
			{ modal: true },
			'Rewind'
		);
		if (pick !== 'Rewind') return;

		// Create a safety checkpoint of the CURRENT state before rewinding
		await mgr.createCheckpoint('pre-rewind safety');

		const result = await mgr.rewind(sha);
		if (result.ok) {
			vscode.window.showInformationMessage(`Hypex: ${result.message}`);
		} else {
			vscode.window.showErrorMessage(`Hypex: ${result.message}`);
		}
		await this.pushState();
	}

	private async handlePreview(sha: string): Promise<void> {
		if (!sha) return;
		const mgr = getCheckpointManager();
		if (!mgr.isEnabled()) return;

		const files = await mgr.changedFilesSince(sha);
		if (files.length === 0) {
			vscode.window.showInformationMessage('Hypex: checkpoint has no file changes.');
			return;
		}

		// For each changed file, open a diff between checkpoint and current
		const root = mgr.getWorkspaceRoot();
		if (!root) return;

		const pick = files.length === 1 ? files[0] : await vscode.window.showQuickPick(
			files.map(f => ({ label: `${f.status}  ${f.path}`, description: '', file: f })),
			{ title: `Checkpoint ${sha.slice(0, 7)} — select file to preview` }
		).then(p => p?.file);

		if (!pick) return;

		const content = await mgr.fileAtCheckpoint(sha, pick.path);
		if (content === null) {
			vscode.window.showWarningMessage(`Hypex: cannot read ${pick.path} at checkpoint.`);
			return;
		}

		// Write to a temp file to create a diff view
		const tmpDir = path.join(os.tmpdir(), 'hypex-checkpoints');
		await fs.promises.mkdir(tmpDir, { recursive: true });
		const safeName = pick.path.replace(/[\\/]/g, '_');
		const tmpFile = path.join(tmpDir, `${sha.slice(0, 7)}_${safeName}`);
		await fs.promises.writeFile(tmpFile, content, 'utf8');

		const leftUri = vscode.Uri.file(tmpFile);
		const rightUri = vscode.Uri.file(path.join(root, pick.path));
		await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri,
			`Checkpoint ${sha.slice(0, 7)} ↔ Working Tree — ${pick.path}`);
	}

	private getHtml(): string {
		const nonce = getNonce();
		return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
	body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-sideBar-background); padding: 0; margin: 0; font-size: 12px; }
	.header { display: flex; align-items: center; justify-content: space-between; padding: 8px 10px; border-bottom: 1px solid var(--vscode-panel-border); }
	.header h3 { margin: 0; font-size: 11px; text-transform: uppercase; letter-spacing: 0.5px; opacity: 0.85; }
	.header button { background: transparent; color: var(--vscode-foreground); border: 1px solid var(--vscode-button-border, transparent); padding: 2px 8px; border-radius: 2px; cursor: pointer; font-size: 11px; }
	.header button:hover { background: var(--vscode-list-hoverBackground); }
	.empty { padding: 16px; opacity: 0.7; font-style: italic; }
	.timeline { list-style: none; padding: 0; margin: 0; }
	.item { position: relative; padding: 8px 10px 8px 26px; border-bottom: 1px solid var(--vscode-panel-border); cursor: default; }
	.item:hover { background: var(--vscode-list-hoverBackground); }
	.item:hover .actions { opacity: 1; }
	.dot { position: absolute; left: 10px; top: 12px; width: 8px; height: 8px; border-radius: 50%; background: var(--vscode-charts-blue); box-shadow: 0 0 0 2px var(--vscode-sideBar-background); }
	.item::before { content: ''; position: absolute; left: 13.5px; top: 0; bottom: 0; width: 1px; background: var(--vscode-panel-border); }
	.item:first-child::before { top: 12px; }
	.item:last-child::before { bottom: calc(100% - 12px); }
	.label { font-weight: 500; line-height: 1.35; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
	.meta { opacity: 0.65; font-size: 11px; margin-top: 2px; display: flex; gap: 8px; }
	.actions { position: absolute; right: 8px; top: 6px; display: flex; gap: 4px; opacity: 0; transition: opacity 120ms; }
	.actions button { background: var(--vscode-button-secondaryBackground, transparent); color: var(--vscode-button-secondaryForeground, var(--vscode-foreground)); border: 1px solid var(--vscode-button-border, var(--vscode-panel-border)); padding: 2px 6px; border-radius: 2px; cursor: pointer; font-size: 11px; }
	.actions button:hover { background: var(--vscode-button-secondaryHoverBackground, var(--vscode-list-hoverBackground)); }
	.actions button.rewind { color: var(--vscode-charts-orange); }
</style>
</head>
<body>
	<div class="header">
		<h3>Hypex Timeline</h3>
		<div>
			<button id="createBtn" title="Create checkpoint now">+ Snapshot</button>
			<button id="refreshBtn" title="Refresh">↻</button>
		</div>
	</div>
	<div id="content" class="empty">Loading…</div>

<script nonce="${nonce}">
	const vscodeApi = acquireVsCodeApi();

	function escapeHtml(s) {
		return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
	}

	function render(state) {
		const root = document.getElementById('content');
		if (!state.enabled) {
			root.className = 'empty';
			root.textContent = state.reason || 'Checkpoints unavailable.';
			return;
		}
		if (!state.checkpoints || state.checkpoints.length === 0) {
			root.className = 'empty';
			root.textContent = 'No checkpoints yet. The agent will create one before modifying files.';
			return;
		}
		root.className = '';
		const html = ['<ul class="timeline">'];
		for (const c of state.checkpoints) {
			const label = escapeHtml((c.label || '').slice(0, 80));
			const files = c.fileCount === 1 ? '1 file' : c.fileCount + ' files';
			html.push(
				'<li class="item" data-sha="' + c.sha + '">' +
					'<span class="dot"></span>' +
					'<div class="label" title="' + escapeHtml(c.label || '') + '">' + (label || '(empty)') + '</div>' +
					'<div class="meta">' +
						'<span>' + escapeHtml(c.relative) + '</span>' +
						'<span>•</span>' +
						'<span>' + files + '</span>' +
						'<span>•</span>' +
						'<span>' + c.sha.slice(0, 7) + '</span>' +
					'</div>' +
					'<div class="actions">' +
						'<button class="preview" title="Preview diff">Preview</button>' +
						'<button class="rewind" title="Rewind to this checkpoint">Rewind</button>' +
					'</div>' +
				'</li>'
			);
		}
		html.push('</ul>');
		root.innerHTML = html.join('');

		root.querySelectorAll('.item').forEach(el => {
			const sha = el.getAttribute('data-sha');
			el.querySelector('.preview').addEventListener('click', (e) => {
				e.stopPropagation();
				vscodeApi.postMessage({ type: 'preview', sha });
			});
			el.querySelector('.rewind').addEventListener('click', (e) => {
				e.stopPropagation();
				vscodeApi.postMessage({ type: 'rewind', sha });
			});
		});
	}

	window.addEventListener('message', ev => {
		const msg = ev.data;
		if (msg && msg.type === 'state') render(msg);
	});

	document.getElementById('refreshBtn').addEventListener('click', () => {
		vscodeApi.postMessage({ type: 'refresh' });
	});
	document.getElementById('createBtn').addEventListener('click', () => {
		vscodeApi.postMessage({ type: 'createManual' });
	});

	vscodeApi.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
	}
}

function getNonce(): string {
	let text = '';
	const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
	for (let i = 0; i < 32; i++) {
		text += possible.charAt(Math.floor(Math.random() * possible.length));
	}
	return text;
}
