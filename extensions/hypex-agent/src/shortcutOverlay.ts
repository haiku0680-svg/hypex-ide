/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

interface ShortcutEntry {
	key: string;
	mac?: string;
	command: string;
	title: string;
	when?: string;
}

interface ShortcutGroup {
	title: string;
	entries: ShortcutEntry[];
}

/**
 * Source of truth for the Hypex keyboard-shortcut overlay.
 *
 * Kept in sync by hand with the `keybindings` section of package.json. We
 * could scan `package.json` at runtime via `context.extension.packageJSON`,
 * but that leaks all commands (incl. unbound ones) and loses grouping. A
 * curated list yields a better UX for the "cheat sheet" use-case.
 */
function getShortcutGroups(): ShortcutGroup[] {
	return [
		{
			title: 'Agent Chat',
			entries: [
				{ key: 'Ctrl+Shift+L', mac: 'Cmd+Shift+L', command: 'hypex-agent.focus', title: 'Focus agent chat' },
				{ key: 'Ctrl+I', mac: 'Cmd+I', command: 'hypex-agent.inlineEdit', title: 'Inline edit (on selection)', when: 'editor + selection' },
				{ key: 'Ctrl+Alt+M', mac: 'Cmd+Alt+M', command: 'hypex-agent.git.commitMessage', title: 'Generate commit message' },
				{ key: 'Ctrl+Alt+F', mac: 'Cmd+Alt+F', command: 'hypex-agent.autoFix', title: 'Auto-fix scan' },
				{ key: 'Ctrl+Alt+G', mac: 'Cmd+Alt+G', command: 'hypex-agent.toggleGhost', title: 'Toggle Ghost Assistant' },
				{ key: 'Ctrl+Alt+Z', mac: 'Cmd+Alt+Z', command: 'hypex-agent.checkpoint.rewindLast', title: 'Rewind to last checkpoint' },
				{ key: 'Ctrl+Alt+N', mac: 'Cmd+Alt+N', command: 'hypex-agent.session.new', title: 'New chat session' },
				{ key: 'Ctrl+Alt+P', mac: 'Cmd+Alt+P', command: 'hypex-agent.pins.add', title: 'Pin file/symbol to context' }
			]
		},
		{
			title: 'Code',
			entries: [
				{ key: 'Ctrl+Alt+Shift+T', mac: 'Cmd+Alt+Shift+T', command: 'hypex-agent.generateTests', title: 'Generate tests for current file' },
				{ key: 'Ctrl+Alt+V', mac: 'Cmd+Alt+V', command: 'hypex-agent.preview.toggle', title: 'Toggle Live Preview' },
				{ key: 'Ctrl+Alt+Shift+S', mac: 'Cmd+Alt+Shift+S', command: 'hypex-agent.screenshot.activeFile', title: 'Screenshot active file' }
			]
		},
		{
			title: 'Workflow',
			entries: [
				{ key: 'Ctrl+Alt+T', mac: 'Cmd+Alt+T', command: 'hypex-agent.terminal.explainLast', title: 'Ask Hypex about last terminal command' }
			]
		}
	];
}

let panel: vscode.WebviewPanel | undefined;

export function showShortcutOverlay(context: vscode.ExtensionContext): void {
	if (panel) {
		panel.reveal(vscode.ViewColumn.Active, false);
		return;
	}
	panel = vscode.window.createWebviewPanel(
		'hypex.shortcutOverlay',
		'Hypex Keyboard Shortcuts',
		{ viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
		{ enableScripts: true, retainContextWhenHidden: false }
	);
	panel.iconPath = new vscode.ThemeIcon('keyboard') as unknown as vscode.Uri;
	panel.webview.html = getHtml();
	panel.onDidDispose(() => { panel = undefined; }, null, context.subscriptions);
	panel.webview.onDidReceiveMessage(async (msg: { type?: string; command?: string }) => {
		if (!msg) return;
		if (msg.type === 'runCommand' && typeof msg.command === 'string') {
			try {
				await vscode.commands.executeCommand(msg.command);
			} catch (e) {
				vscode.window.showErrorMessage(`Hypex: ${(e as Error).message}`);
			}
			panel?.dispose();
		} else if (msg.type === 'allCommands') {
			// Open the command palette pre-filtered to Hypex commands.
			panel?.dispose();
			await vscode.commands.executeCommand('workbench.action.showCommands');
			// Can't preset the palette text reliably across builds; best effort via quickOpen.
			await vscode.commands.executeCommand('workbench.action.quickOpen', '>Hypex: ');
		} else if (msg.type === 'close') {
			panel?.dispose();
		}
	});
}

function getHtml(): string {
	const groups = getShortcutGroups();
	const nonce = getNonce();
	const groupsJson = JSON.stringify(groups);
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
<style>
  :root {
    --accent: #3b82f6;
    --accent-dim: rgba(20, 184, 166, 0.12);
    --accent-border: rgba(20, 184, 166, 0.35);
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; }
  body {
    font-family: var(--vscode-font-family);
    color: var(--vscode-foreground);
    background: var(--vscode-editor-background);
    padding: 32px 40px;
    display: flex;
    flex-direction: column;
    align-items: center;
  }
  .wrap { width: 100%; max-width: 780px; }
  h1 {
    font-size: 22px;
    font-weight: 600;
    margin: 0 0 16px 0;
    display: flex;
    align-items: center;
    gap: 10px;
  }
  h1::before { content: '⌨'; color: var(--accent); font-size: 24px; }
  .search {
    width: 100%;
    padding: 10px 14px;
    font-size: 14px;
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, transparent);
    border-radius: 6px;
    outline: none;
    margin-bottom: 20px;
  }
  .search:focus { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-dim); }
  .group {
    margin-bottom: 22px;
  }
  .group-title {
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--accent);
    border-bottom: 1px solid var(--accent-border);
    padding-bottom: 4px;
    margin-bottom: 8px;
  }
  .row {
    display: flex;
    align-items: center;
    padding: 7px 8px;
    border-radius: 4px;
    cursor: pointer;
    gap: 12px;
  }
  .row:hover { background: var(--accent-dim); }
  .key {
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 12px;
    color: var(--vscode-foreground);
    background: var(--vscode-keybindingLabel-background, rgba(255,255,255,0.05));
    border: 1px solid var(--vscode-keybindingLabel-border, rgba(255,255,255,0.08));
    padding: 3px 8px;
    border-radius: 4px;
    min-width: 160px;
    text-align: center;
    flex-shrink: 0;
  }
  .title { flex: 1; font-size: 13px; }
  .when { font-size: 11px; color: var(--vscode-descriptionForeground); }
  .hidden { display: none; }
  .no-match {
    padding: 16px;
    text-align: center;
    color: var(--vscode-descriptionForeground);
    font-style: italic;
  }
  .footer {
    margin-top: 20px;
    padding-top: 12px;
    border-top: 1px solid var(--vscode-panel-border, rgba(255,255,255,0.08));
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 12px;
    color: var(--vscode-descriptionForeground);
  }
  .link-btn {
    background: none;
    border: none;
    color: var(--accent);
    cursor: pointer;
    font-size: 12px;
    text-decoration: underline;
    padding: 0;
  }
  .hint { opacity: 0.7; }
  kbd {
    font-family: var(--vscode-editor-font-family, monospace);
    background: var(--vscode-keybindingLabel-background, rgba(255,255,255,0.05));
    border: 1px solid var(--vscode-keybindingLabel-border, rgba(255,255,255,0.08));
    padding: 1px 5px;
    border-radius: 3px;
    font-size: 11px;
  }
</style>
</head>
<body>
<div class="wrap">
  <h1>Hypex Keyboard Shortcuts</h1>
  <input class="search" id="search" type="text" placeholder="Filter shortcuts..." autofocus />
  <div id="groups"></div>
  <div class="footer">
    <span class="hint">Press <kbd>Enter</kbd> to run first match, <kbd>Esc</kbd> to close.</span>
    <button class="link-btn" id="allCmds">View all commands →</button>
  </div>
</div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const groups = ${groupsJson};
  const isMac = navigator.platform.toLowerCase().includes('mac');
  const container = document.getElementById('groups');
  const search = document.getElementById('search');

  function render() {
    container.innerHTML = '';
    for (const g of groups) {
      const section = document.createElement('div');
      section.className = 'group';
      section.dataset.group = g.title;
      const h = document.createElement('div');
      h.className = 'group-title';
      h.textContent = g.title;
      section.appendChild(h);
      for (const e of g.entries) {
        const row = document.createElement('div');
        row.className = 'row';
        row.dataset.command = e.command;
        row.dataset.search = (e.title + ' ' + e.command + ' ' + e.key + ' ' + (e.mac || '')).toLowerCase();
        const keyEl = document.createElement('div');
        keyEl.className = 'key';
        keyEl.textContent = (isMac && e.mac) ? e.mac : e.key;
        const titleEl = document.createElement('div');
        titleEl.className = 'title';
        titleEl.textContent = e.title;
        row.appendChild(keyEl);
        row.appendChild(titleEl);
        if (e.when) {
          const wEl = document.createElement('div');
          wEl.className = 'when';
          wEl.textContent = e.when;
          row.appendChild(wEl);
        }
        row.addEventListener('click', () => {
          vscode.postMessage({ type: 'runCommand', command: e.command });
        });
        section.appendChild(row);
      }
      container.appendChild(section);
    }
  }

  function filter() {
    const q = search.value.trim().toLowerCase();
    let anyVisible = false;
    document.querySelectorAll('.group').forEach(gEl => {
      let groupHasVisible = false;
      gEl.querySelectorAll('.row').forEach(rEl => {
        const match = !q || rEl.dataset.search.includes(q);
        rEl.classList.toggle('hidden', !match);
        if (match) { groupHasVisible = true; anyVisible = true; }
      });
      gEl.classList.toggle('hidden', !groupHasVisible);
    });
    const existing = document.querySelector('.no-match');
    if (!anyVisible && !existing) {
      const nm = document.createElement('div');
      nm.className = 'no-match';
      nm.textContent = 'No shortcuts match "' + q + '"';
      container.appendChild(nm);
    } else if (anyVisible && existing) {
      existing.remove();
    }
  }

  search.addEventListener('input', filter);
  search.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      vscode.postMessage({ type: 'close' });
    } else if (ev.key === 'Enter') {
      const first = document.querySelector('.row:not(.hidden)');
      if (first) {
        vscode.postMessage({ type: 'runCommand', command: first.dataset.command });
      }
    }
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      vscode.postMessage({ type: 'close' });
    }
  });
  document.getElementById('allCmds').addEventListener('click', () => {
    vscode.postMessage({ type: 'allCommands' });
  });

  render();
  search.focus();
</script>
</body>
</html>`;
}

function getNonce(): string {
	let text = '';
	const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
	for (let i = 0; i < 32; i++) {
		text += possible.charAt(Math.floor(Math.random() * possible.length));
	}
	return text;
}
