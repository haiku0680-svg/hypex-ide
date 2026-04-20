/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hypex. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { MCP_CATALOG, entryToServerConfig, getCatalogEntry } from './mcpCatalog';
import { getMcpRegistry, McpRegistry } from './mcpRegistry';

/**
 * Webview "MCP Marketplace".
 *
 * A grid of cards, one per catalog entry. Clicking "Install" collects required
 * env vars via a VS Code input box and writes the server into `.hypex/mcp.json`.
 */

let _panel: vscode.WebviewPanel | undefined;

export function openMcpMarketplace(context: vscode.ExtensionContext): void {
	if (_panel) {
		_panel.reveal();
		return;
	}
	const panel = vscode.window.createWebviewPanel(
		'hypex-agent.mcpMarketplace',
		'MCP Marketplace',
		vscode.ViewColumn.One,
		{
			enableScripts: true,
			retainContextWhenHidden: true,
			localResourceRoots: []
		}
	);
	_panel = panel;
	panel.onDidDispose(() => { _panel = undefined; }, null, context.subscriptions);

	const registry = getMcpRegistry();

	const pushState = async (): Promise<void> => {
		const installed = new Set(Object.keys(await registry.readRawConfig()));
		await panel.webview.postMessage({
			type: 'state',
			catalog: MCP_CATALOG,
			installed: Array.from(installed)
		});
	};

	panel.webview.onDidReceiveMessage(async (msg: { type: string; id?: string; query?: string }) => {
		try {
			if (msg.type === 'ready' || msg.type === 'refresh') {
				await pushState();
			} else if (msg.type === 'install' && msg.id) {
				await installCatalogEntry(msg.id, registry);
				await pushState();
			} else if (msg.type === 'uninstall' && msg.id) {
				await uninstallById(msg.id, registry);
				await pushState();
			} else if (msg.type === 'reload') {
				await registry.reload();
				await pushState();
			}
		} catch (e) {
			vscode.window.showErrorMessage(`MCP Marketplace: ${(e as Error).message}`);
		}
	}, undefined, context.subscriptions);

	// Re-push state whenever the registry changes.
	const off = () => { void pushState(); };
	registry.on('changed', off);
	panel.onDidDispose(() => registry.off('changed', off));

	panel.webview.html = renderHtml(panel.webview);
}

/** Invoked by the `hypex-agent.mcp.install` command. */
export async function installCatalogEntry(id: string, registry?: McpRegistry): Promise<void> {
	const reg = registry ?? getMcpRegistry();
	const entry = getCatalogEntry(id);
	if (!entry) {
		vscode.window.showErrorMessage(`MCP: unknown catalog entry '${id}'`);
		return;
	}

	// Collect env values.
	const envValues: Record<string, string> = {};
	for (const req of entry.requiresEnv) {
		const val = await vscode.window.showInputBox({
			title: `${entry.name} — ${req.name}`,
			prompt: req.description,
			password: !!req.secret,
			ignoreFocusOut: true,
			placeHolder: req.secret ? 'paste secret' : `value for ${req.name}`
		});
		if (val === undefined) {
			vscode.window.showWarningMessage(`MCP install cancelled (${entry.name}).`);
			return;
		}
		if (val.trim()) envValues[req.name] = val.trim();
	}

	const cfg = entryToServerConfig(entry, envValues);
	await reg.upsertServers({ [entry.id]: cfg });
	vscode.window.showInformationMessage(`MCP: installed '${entry.name}'.`);
}

export async function uninstallById(id: string, registry?: McpRegistry): Promise<void> {
	const reg = registry ?? getMcpRegistry();
	await reg.removeServer(id);
	vscode.window.showInformationMessage(`MCP: uninstalled '${id}'.`);
}

/** Picker for the `hypex-agent.mcp.uninstall` command. */
export async function uninstallInteractive(): Promise<void> {
	const reg = getMcpRegistry();
	const raw = await reg.readRawConfig();
	const names = Object.keys(raw);
	if (names.length === 0) {
		vscode.window.showInformationMessage('MCP: no servers installed.');
		return;
	}
	const pick = await vscode.window.showQuickPick(
		names.map(n => ({ label: n, description: raw[n].transport ?? 'stdio' })),
		{ title: 'Uninstall MCP Server', placeHolder: 'Pick a server to remove' }
	);
	if (!pick) return;
	await uninstallById(pick.label, reg);
}

function renderHtml(webview: vscode.Webview): string {
	const nonce = getNonce();
	// Strict CSP: no inline scripts (only the nonce-tagged one), no remote assets.
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
	:root { color-scheme: light dark; }
	body {
		font-family: var(--vscode-font-family);
		color: var(--vscode-foreground);
		background: var(--vscode-editor-background);
		margin: 0; padding: 0; font-size: 13px;
	}
	.header { padding: 16px 20px; border-bottom: 1px solid var(--vscode-panel-border); position: sticky; top: 0; background: var(--vscode-editor-background); z-index: 10; }
	.header h1 { margin: 0 0 4px 0; font-size: 18px; }
	.header p { margin: 0; opacity: 0.75; font-size: 12px; }
	.toolbar { display: flex; gap: 8px; margin-top: 12px; flex-wrap: wrap; }
	.toolbar input[type="search"] {
		flex: 1; min-width: 200px;
		background: var(--vscode-input-background);
		color: var(--vscode-input-foreground);
		border: 1px solid var(--vscode-input-border, transparent);
		padding: 6px 10px; border-radius: 3px; font-size: 13px;
	}
	.toolbar select {
		background: var(--vscode-dropdown-background);
		color: var(--vscode-dropdown-foreground);
		border: 1px solid var(--vscode-dropdown-border, transparent);
		padding: 6px 10px; border-radius: 3px;
	}
	.grid {
		display: grid; gap: 14px;
		grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
		padding: 20px;
	}
	.card {
		background: var(--vscode-sideBar-background);
		border: 1px solid var(--vscode-panel-border);
		border-radius: 6px;
		padding: 14px;
		display: flex; flex-direction: column;
		min-height: 160px;
	}
	.card .top { display: flex; align-items: center; gap: 10px; }
	.card .icon { font-size: 26px; line-height: 1; }
	.card h3 { margin: 0; font-size: 14px; font-weight: 600; }
	.card .desc { margin: 10px 0; opacity: 0.85; font-size: 12px; flex: 1; line-height: 1.4; }
	.badges { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 8px; }
	.badge {
		font-size: 10px; text-transform: uppercase; letter-spacing: 0.5px;
		padding: 2px 6px; border-radius: 3px;
		background: var(--vscode-badge-background); color: var(--vscode-badge-foreground);
	}
	.badge.featured { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
	.badge.requires { background: var(--vscode-inputValidation-warningBackground, #5a4400); color: var(--vscode-inputValidation-warningForeground, #fff); }
	.card .actions { display: flex; gap: 6px; margin-top: 10px; }
	.btn {
		background: var(--vscode-button-background);
		color: var(--vscode-button-foreground);
		border: none; padding: 6px 12px; border-radius: 3px; cursor: pointer; font-size: 12px;
	}
	.btn:hover { background: var(--vscode-button-hoverBackground); }
	.btn.secondary {
		background: var(--vscode-button-secondaryBackground);
		color: var(--vscode-button-secondaryForeground);
	}
	.btn.installed {
		background: transparent;
		color: var(--vscode-testing-iconPassed, #4caf50);
		border: 1px solid var(--vscode-testing-iconPassed, #4caf50);
		cursor: default;
	}
	.empty { padding: 40px 20px; text-align: center; opacity: 0.7; }
</style>
</head>
<body>
	<div class="header">
		<h1>MCP Marketplace</h1>
		<p>Install Model Context Protocol servers in one click. All entries are community-vetted and map to public npm packages.</p>
		<div class="toolbar">
			<input id="search" type="search" placeholder="Search MCP servers..." />
			<select id="category">
				<option value="">All categories</option>
				<option value="dev">Dev</option>
				<option value="docs">Docs</option>
				<option value="comms">Comms</option>
				<option value="data">Data</option>
				<option value="web">Web</option>
				<option value="productivity">Productivity</option>
				<option value="search">Search</option>
				<option value="utility">Utility</option>
			</select>
			<select id="transport">
				<option value="">All transports</option>
				<option value="stdio">stdio</option>
				<option value="http">http</option>
				<option value="sse">sse</option>
			</select>
		</div>
	</div>
	<div id="grid" class="grid"></div>
<script nonce="${nonce}">
	const vscode = acquireVsCodeApi();
	let state = { catalog: [], installed: [] };

	function render() {
		const grid = document.getElementById('grid');
		const q = (document.getElementById('search').value || '').toLowerCase();
		const cat = document.getElementById('category').value;
		const tr = document.getElementById('transport').value;
		const installed = new Set(state.installed);
		const items = state.catalog.filter(e => {
			if (cat && e.category !== cat) return false;
			if (tr && e.transport !== tr) return false;
			if (q && !(e.name.toLowerCase().includes(q) || e.description.toLowerCase().includes(q) || e.id.includes(q))) return false;
			return true;
		});
		if (items.length === 0) {
			grid.innerHTML = '<div class="empty">No servers match your filters.</div>';
			return;
		}
		grid.innerHTML = items.map(e => renderCard(e, installed.has(e.id))).join('');
		grid.querySelectorAll('[data-install]').forEach(btn => {
			btn.addEventListener('click', () => vscode.postMessage({ type: 'install', id: btn.getAttribute('data-install') }));
		});
		grid.querySelectorAll('[data-uninstall]').forEach(btn => {
			btn.addEventListener('click', () => vscode.postMessage({ type: 'uninstall', id: btn.getAttribute('data-uninstall') }));
		});
	}

	function esc(s) { return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

	function renderCard(e, isInstalled) {
		const badges = [
			'<span class="badge">' + esc(e.transport) + '</span>',
			e.featured ? '<span class="badge featured">Featured</span>' : '',
			(e.requiresEnv && e.requiresEnv.length > 0) ? '<span class="badge requires">Needs ' + e.requiresEnv.length + ' env</span>' : ''
		].filter(Boolean).join('');
		const actions = isInstalled
			? '<button class="btn installed" disabled>Installed \u2713</button>'
				+ '<button class="btn secondary" data-uninstall="' + esc(e.id) + '">Remove</button>'
			: '<button class="btn" data-install="' + esc(e.id) + '">Install</button>';
		return '<div class="card">'
			+ '<div class="top"><div class="icon">' + esc(e.icon || '\uD83D\uDD0C') + '</div><h3>' + esc(e.name) + '</h3></div>'
			+ '<div class="badges">' + badges + '</div>'
			+ '<div class="desc">' + esc(e.description) + '</div>'
			+ '<div class="actions">' + actions + '</div>'
			+ '</div>';
	}

	document.getElementById('search').addEventListener('input', render);
	document.getElementById('category').addEventListener('change', render);
	document.getElementById('transport').addEventListener('change', render);

	window.addEventListener('message', ev => {
		const msg = ev.data;
		if (msg && msg.type === 'state') {
			state = { catalog: msg.catalog, installed: msg.installed };
			render();
		}
	});
	vscode.postMessage({ type: 'ready' });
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
