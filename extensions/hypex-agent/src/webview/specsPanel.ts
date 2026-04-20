/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import {
	listSpecs,
	readSpecTasks,
	toggleSpecTask,
	implementTaskCommand,
	type SpecInfo,
	type SpecTask
} from '../spec/specDriven';

interface SpecViewModel extends SpecInfo {
	tasks: SpecTask[];
}

export class HypexSpecsViewProvider implements vscode.WebviewViewProvider {
	public static readonly viewType = 'hypex-agent.specs';

	private view?: vscode.WebviewView;
	private refreshTimer?: NodeJS.Timeout;

	constructor(
		_context: vscode.ExtensionContext,
		private readonly chatProvider: { sendPrefilledMessage(text: string): void }
	) {}

	public notifyChanged(): void {
		if (this.refreshTimer) clearTimeout(this.refreshTimer);
		this.refreshTimer = setTimeout(() => void this.pushState(), 150);
	}

	resolveWebviewView(view: vscode.WebviewView): void {
		this.view = view;
		view.webview.options = { enableScripts: true, localResourceRoots: [] };
		view.webview.html = this.getHtml();

		view.webview.onDidReceiveMessage(async msg => {
			try {
				if (msg.type === 'ready' || msg.type === 'refresh') {
					await this.pushState();
				} else if (msg.type === 'newSpec') {
					await vscode.commands.executeCommand('hypex-agent.spec.new');
					setTimeout(() => void this.pushState(), 500);
				} else if (msg.type === 'openFile') {
					const doc = await vscode.workspace.openTextDocument(String(msg.path));
					await vscode.window.showTextDocument(doc, { preview: false });
				} else if (msg.type === 'toggleTask') {
					await toggleSpecTask(String(msg.folder), Number(msg.line));
					await this.pushState();
				} else if (msg.type === 'implementTask') {
					await implementTaskCommand(this.chatProvider, {
						folder: String(msg.folder),
						taskText: String(msg.taskText)
					});
				} else if (msg.type === 'continueSpec') {
					// Re-launch the workflow with the existing spec's title so it
					// resumes / regenerates the missing stage.
					await vscode.commands.executeCommand('hypex-agent.spec.new');
				}
			} catch (e) {
				vscode.window.showErrorMessage(`Hypex Specs: ${(e as Error).message}`);
			}
		});

		view.onDidChangeVisibility(() => {
			if (view.visible) {
				void this.pushState();
			}
		});

		// Refresh when hypex.specs.* config changes so the enabled toggle takes
		// effect without reloading the window.
		const cfgSub = vscode.workspace.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration('hypex.specs')) {
				void this.pushState();
			}
		});
		view.onDidDispose(() => cfgSub.dispose());

		void this.pushState();
	}

	private async pushState(): Promise<void> {
		if (!this.view) {
			return;
		}
		const cfg = vscode.workspace.getConfiguration('hypex');
		if (!cfg.get<boolean>('specs.enabled', true)) {
			this.view.webview.postMessage({
				type: 'state',
				enabled: false,
				reason: 'Specs are disabled. Set hypex.specs.enabled to true.',
				specs: []
			});
			return;
		}
		const ws = vscode.workspace.workspaceFolders?.[0];
		if (!ws) {
			this.view.webview.postMessage({
				type: 'state',
				enabled: false,
				reason: 'Open a workspace folder to use Specs.',
				specs: []
			});
			return;
		}
		const specs = await listSpecs();
		const enriched: SpecViewModel[] = [];
		for (const s of specs) {
			const tasks = s.hasTasks ? await readSpecTasks(s.folder) : [];
			enriched.push({ ...s, tasks });
		}
		this.view.webview.postMessage({
			type: 'state',
			enabled: true,
			reason: '',
			specs: enriched
		});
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
	.spec { border-bottom: 1px solid var(--vscode-panel-border); }
	.spec-head { display: flex; align-items: center; justify-content: space-between; padding: 8px 10px; cursor: pointer; }
	.spec-head:hover { background: var(--vscode-list-hoverBackground); }
	.spec-title { font-weight: 500; flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
	.spec-progress { opacity: 0.7; font-size: 11px; margin-left: 8px; }
	.chev { opacity: 0.6; margin-right: 6px; width: 10px; display: inline-block; }
	.spec-body { padding: 0 10px 10px 26px; display: none; }
	.spec.open .spec-body { display: block; }
	.doc-links { display: flex; gap: 8px; margin: 4px 0 8px 0; flex-wrap: wrap; }
	.doc-link { background: var(--vscode-button-secondaryBackground, transparent); color: var(--vscode-button-secondaryForeground, var(--vscode-foreground)); border: 1px solid var(--vscode-button-border, var(--vscode-panel-border)); padding: 2px 8px; border-radius: 2px; cursor: pointer; font-size: 11px; }
	.doc-link:hover { background: var(--vscode-button-secondaryHoverBackground, var(--vscode-list-hoverBackground)); }
	.doc-link.missing { opacity: 0.4; cursor: default; }
	.tasks { list-style: none; padding: 0; margin: 0; }
	.task { display: flex; align-items: flex-start; gap: 6px; padding: 3px 0; font-size: 12px; }
	.task input { margin-top: 2px; }
	.task.done .task-text { text-decoration: line-through; opacity: 0.6; }
	.task-text { flex: 1; line-height: 1.4; }
	.task-run { background: transparent; color: var(--vscode-textLink-foreground); border: none; padding: 0 4px; cursor: pointer; font-size: 11px; opacity: 0; }
	.task:hover .task-run { opacity: 1; }
	.task-run:hover { text-decoration: underline; }
	.slug { opacity: 0.5; font-size: 10px; font-family: var(--vscode-editor-font-family); }
</style>
</head>
<body>
	<div class="header">
		<h3>Hypex Specs</h3>
		<div>
			<button id="newBtn" title="Create new spec">+ New</button>
			<button id="refreshBtn" title="Refresh">&#x21bb;</button>
		</div>
	</div>
	<div id="content" class="empty">Loading&hellip;</div>

<script nonce="${nonce}">
	const vscodeApi = acquireVsCodeApi();
	const openState = new Set();

	function escapeHtml(s) {
		return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
	}

	function render(state) {
		const root = document.getElementById('content');
		if (!state.enabled) {
			root.className = 'empty';
			root.textContent = state.reason || 'Specs unavailable.';
			return;
		}
		if (!state.specs || state.specs.length === 0) {
			root.className = 'empty';
			root.innerHTML = 'No specs yet. Click <b>+ New</b> to start.';
			return;
		}
		root.className = '';
		const html = [];
		for (const s of state.specs) {
			const isOpen = openState.has(s.slug);
			const progress = s.hasTasks
				? (s.taskDone + '/' + s.taskTotal + ' tasks')
				: (s.hasDesign ? 'design ready' : 'requirements only');
			html.push('<div class="spec ' + (isOpen ? 'open' : '') + '" data-slug="' + escapeHtml(s.slug) + '">');
			html.push('  <div class="spec-head">');
			html.push('    <span class="chev">' + (isOpen ? '\u25be' : '\u25b8') + '</span>');
			html.push('    <div class="spec-title" title="' + escapeHtml(s.title) + '">' + escapeHtml(s.title) + ' <span class="slug">' + escapeHtml(s.slug) + '</span></div>');
			html.push('    <div class="spec-progress">' + escapeHtml(progress) + '</div>');
			html.push('  </div>');
			html.push('  <div class="spec-body">');
			html.push('    <div class="doc-links">');
			html.push('      ' + docBtn(s, 'requirements.md', s.hasRequirements));
			html.push('      ' + docBtn(s, 'design.md', s.hasDesign));
			html.push('      ' + docBtn(s, 'tasks.md', s.hasTasks));
			html.push('    </div>');
			if (s.tasks && s.tasks.length > 0) {
				html.push('    <ul class="tasks">');
				for (const t of s.tasks) {
					html.push(
						'<li class="task ' + (t.done ? 'done' : '') + '" data-line="' + t.line + '">' +
							'<input type="checkbox" ' + (t.done ? 'checked' : '') + '>' +
							'<span class="task-text">' + escapeHtml(t.text) + '</span>' +
							'<button class="task-run" title="Implement this task in chat">Run</button>' +
						'</li>'
					);
				}
				html.push('    </ul>');
			} else if (s.hasTasks) {
				html.push('    <div class="empty" style="padding:4px 0">No tasks parsed.</div>');
			} else {
				html.push('    <div class="empty" style="padding:4px 0">Tasks not generated yet.</div>');
			}
			html.push('  </div>');
			html.push('</div>');
		}
		root.innerHTML = html.join('');

		root.querySelectorAll('.spec').forEach(el => {
			const slug = el.getAttribute('data-slug');
			const spec = state.specs.find(x => x.slug === slug);
			el.querySelector('.spec-head').addEventListener('click', () => {
				if (openState.has(slug)) openState.delete(slug); else openState.add(slug);
				render(state);
			});
			el.querySelectorAll('.doc-link').forEach(btn => {
				btn.addEventListener('click', (e) => {
					e.stopPropagation();
					if (btn.classList.contains('missing')) return;
					vscodeApi.postMessage({ type: 'openFile', path: btn.dataset.path });
				});
			});
			el.querySelectorAll('.task').forEach(li => {
				const line = Number(li.getAttribute('data-line'));
				li.querySelector('input').addEventListener('change', (e) => {
					e.stopPropagation();
					vscodeApi.postMessage({ type: 'toggleTask', folder: spec.folder, line });
				});
				li.querySelector('.task-run').addEventListener('click', (e) => {
					e.stopPropagation();
					const txt = li.querySelector('.task-text').textContent;
					vscodeApi.postMessage({ type: 'implementTask', folder: spec.folder, taskText: txt });
				});
			});
		});
	}

	function docBtn(s, name, exists) {
		const cls = 'doc-link' + (exists ? '' : ' missing');
		const joined = s.folder.replace(/[\\\\/]+$/, '') + '/' + name;
		return '<button class="' + cls + '" data-path="' + escapeHtml(joined) + '">' + name + '</button>';
	}

	window.addEventListener('message', ev => {
		const msg = ev.data;
		if (msg && msg.type === 'state') render(msg);
	});

	document.getElementById('refreshBtn').addEventListener('click', () => vscodeApi.postMessage({ type: 'refresh' }));
	document.getElementById('newBtn').addEventListener('click', () => vscodeApi.postMessage({ type: 'newSpec' }));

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
