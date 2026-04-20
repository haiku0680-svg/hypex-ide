/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hypex. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as path from 'path';
import {
	ActiveConnection,
	DatabaseExplorer,
	DbEngine,
	QueryResult,
	StoredConnection,
	TableInfo,
	engineIcon,
	getDatabaseExplorer,
	initDatabaseExplorer
} from './dbExplorer';

/* ------------------------------------------------------------------ */
/*                         Tree node types                             */
/* ------------------------------------------------------------------ */

interface ConnectionNode { kind: 'connection'; profile: StoredConnection; }
interface SchemaGroupNode { kind: 'schemaGroup'; profileId: string; }
interface SchemaNode { kind: 'schema'; profileId: string; schema: string; }
interface TableNode { kind: 'table'; profileId: string; schema: string | undefined; table: TableInfo; }
interface InfoNode { kind: 'info'; label: string; description?: string; icon?: string; }

type DbNode = ConnectionNode | SchemaGroupNode | SchemaNode | TableNode | InfoNode;

class DbTreeItem extends vscode.TreeItem {
	constructor(public readonly node: DbNode) {
		super('', vscode.TreeItemCollapsibleState.None);
		switch (node.kind) {
			case 'connection': {
				this.label = node.profile.name;
				const active = getDatabaseExplorer()?.isConnected(node.profile.id);
				this.description = active ? 'connected' : node.profile.type;
				this.iconPath = engineIcon(node.profile.type);
				this.collapsibleState = active ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed;
				this.contextValue = active ? `dbconn:connected:${node.profile.type}` : `dbconn:disconnected:${node.profile.type}`;
				this.tooltip = new vscode.MarkdownString(
					`**${node.profile.name}**\n\n`
					+ `Engine: \`${node.profile.type}\`\n\n`
					+ (node.profile.host ? `Host: ${node.profile.host}${node.profile.port ? ':' + node.profile.port : ''}\n\n` : '')
					+ (node.profile.database ? `Database: ${node.profile.database}\n\n` : '')
					+ (node.profile.path ? `Path: ${node.profile.path}\n\n` : '')
					+ (active ? '_Connected._' : '_Not connected — click to expand and auto-connect._')
				);
				break;
			}
			case 'schemaGroup': {
				this.label = 'schemas';
				this.iconPath = new vscode.ThemeIcon('folder');
				this.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
				this.contextValue = 'db:schemaGroup';
				break;
			}
			case 'schema': {
				this.label = node.schema;
				this.iconPath = new vscode.ThemeIcon('folder');
				this.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
				this.contextValue = 'db:schema';
				break;
			}
			case 'table': {
				const t = node.table;
				this.label = t.name;
				const bits: string[] = [];
				if (t.columnCount !== undefined) bits.push(`${t.columnCount} cols`);
				if (t.rowCount !== undefined) bits.push(`${formatRowCount(t.rowCount)} rows`);
				this.description = bits.join(', ');
				this.iconPath = new vscode.ThemeIcon(t.kind === 'view' ? 'eye' : t.kind === 'collection' ? 'json' : 'table');
				this.contextValue = `db:table:${t.kind}`;
				this.command = {
					command: 'hypex-agent.db.openTable',
					title: 'Open table',
					arguments: [node.profileId, node.schema ?? '', t.name]
				};
				break;
			}
			case 'info': {
				this.label = node.label;
				this.description = node.description;
				this.iconPath = node.icon ? new vscode.ThemeIcon(node.icon) : undefined;
				this.collapsibleState = vscode.TreeItemCollapsibleState.None;
				this.contextValue = 'db:info';
				break;
			}
		}
	}
}

function formatRowCount(n: number): string {
	if (n < 1000) return String(n);
	if (n < 1_000_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K`;
	if (n < 1_000_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
	return `${(n / 1_000_000_000).toFixed(1).replace(/\.0$/, '')}B`;
}

/**
 * Tree provider for the "Databases" sidebar panel.
 */
class DatabasesTreeProvider implements vscode.TreeDataProvider<DbNode> {
	private readonly _onDidChangeTreeData = new vscode.EventEmitter<DbNode | undefined | void>();
	readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

	/**
	 * Cached `listTables` results per connection so expansion doesn't hammer
	 * the database on every tree refresh.
	 */
	private readonly tablesCache = new Map<string, TableInfo[]>();

	constructor(private readonly explorer: DatabaseExplorer) {
		this.explorer.onDidChange(() => {
			this.tablesCache.clear();
			this._onDidChangeTreeData.fire();
		});
	}

	invalidate(profileId?: string): void {
		if (profileId) this.tablesCache.delete(profileId);
		else this.tablesCache.clear();
		this._onDidChangeTreeData.fire();
	}

	getTreeItem(element: DbNode): vscode.TreeItem {
		return new DbTreeItem(element);
	}

	async getChildren(element?: DbNode): Promise<DbNode[]> {
		if (!element) {
			const profiles = this.explorer.listProfiles();
			if (profiles.length === 0) {
				return [{
					kind: 'info',
					label: 'No connections yet',
					description: 'Click + to add',
					icon: 'plug'
				}];
			}
			return profiles.map<ConnectionNode>(p => ({ kind: 'connection', profile: p }));
		}
		if (element.kind === 'connection') {
			const active = this.explorer.getActive(element.profile.id);
			if (!active) {
				return [{ kind: 'info', label: 'Disconnected', description: 'Click Connect', icon: 'circle-outline' }];
			}
			return [{ kind: 'schemaGroup', profileId: element.profile.id }];
		}
		if (element.kind === 'schemaGroup') {
			const active = this.explorer.getActive(element.profileId);
			if (!active) return [];
			try {
				const schemas = await active.listSchemas();
				if (schemas.length === 0) {
					return [{ kind: 'info', label: '(no schemas)', icon: 'dash' }];
				}
				return schemas.map<SchemaNode>(s => ({ kind: 'schema', profileId: element.profileId, schema: s }));
			} catch (e) {
				return [{ kind: 'info', label: `Error: ${(e as Error).message}`, icon: 'error' }];
			}
		}
		if (element.kind === 'schema') {
			const active = this.explorer.getActive(element.profileId);
			if (!active) return [];
			try {
				let tables = this.tablesCache.get(element.profileId + '::' + element.schema);
				if (!tables) {
					tables = await active.listTables(element.schema);
					this.tablesCache.set(element.profileId + '::' + element.schema, tables);
				}
				if (tables.length === 0) {
					return [{ kind: 'info', label: '(no tables)', icon: 'dash' }];
				}
				return tables.map<TableNode>(t => ({ kind: 'table', profileId: element.profileId, schema: element.schema, table: t }));
			} catch (e) {
				return [{ kind: 'info', label: `Error: ${(e as Error).message}`, icon: 'error' }];
			}
		}
		return [];
	}
}

/* ------------------------------------------------------------------ */
/*                         Query results webview                       */
/* ------------------------------------------------------------------ */

interface ResultsState {
	connName: string;
	profileId: string;
	sql: string;
	result?: QueryResult;
	error?: string;
}

const RESULTS_VIEW_TYPE = 'hypex-agent.dbQueryResults';
const resultsPanels = new Map<string, vscode.WebviewPanel>();

function renderResultsHtml(state: ResultsState): string {
	const csp = `default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';`;
	const esc = (s: unknown): string => String(s ?? '')
		.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

	let body = '';
	if (state.error) {
		body = `<div class="err">${esc(state.error)}</div>`;
	} else if (!state.result) {
		body = `<div class="muted">(no results yet — press Run)</div>`;
	} else {
		const r = state.result;
		if (r.columns.length === 0) {
			body = `<div class="muted">Query ok. 0 rows. ${r.durationMs} ms.</div>`;
		} else {
			const header = r.columns.map(c => `<th>${esc(c)}</th>`).join('');
			const rows = r.rows.map(row =>
				`<tr>${r.columns.map(c => `<td>${esc(formatCell(row[c]))}</td>`).join('')}</tr>`
			).join('');
			body = `
				<div class="meta">${r.rowCount} row${r.rowCount === 1 ? '' : 's'} — ${r.durationMs} ms${r.truncated ? ' <span class="trunc">(truncated)</span>' : ''}</div>
				<div class="table-wrap">
					<table>
						<thead><tr>${header}</tr></thead>
						<tbody>${rows}</tbody>
					</table>
				</div>
			`;
		}
	}

	return `<!doctype html>
<html>
<head>
	<meta charset="utf-8" />
	<meta http-equiv="Content-Security-Policy" content="${csp}" />
	<style>
		body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 8px 12px; }
		h3 { margin: 0 0 4px 0; font-weight: 600; font-size: 13px; }
		.conn { font-size: 11px; color: var(--vscode-descriptionForeground); margin-bottom: 8px; }
		.sql { font-family: var(--vscode-editor-font-family); font-size: 12px; background: var(--vscode-textBlockQuote-background); padding: 6px 8px; border-radius: 4px; white-space: pre-wrap; margin-bottom: 12px; }
		.meta { font-size: 11px; color: var(--vscode-descriptionForeground); margin-bottom: 6px; }
		.trunc { color: var(--vscode-editorWarning-foreground); }
		.muted { color: var(--vscode-descriptionForeground); font-style: italic; }
		.err { color: var(--vscode-errorForeground); white-space: pre-wrap; background: var(--vscode-inputValidation-errorBackground); padding: 8px; border-radius: 4px; }
		.table-wrap { overflow: auto; max-height: calc(100vh - 120px); border: 1px solid var(--vscode-panel-border); border-radius: 4px; }
		table { border-collapse: collapse; font-size: 12px; width: 100%; }
		th, td { text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--vscode-panel-border); white-space: nowrap; max-width: 320px; overflow: hidden; text-overflow: ellipsis; }
		th { background: var(--vscode-editor-background); position: sticky; top: 0; cursor: pointer; user-select: none; }
		th:hover { background: var(--vscode-list-hoverBackground); }
		tr:hover td { background: var(--vscode-list-hoverBackground); }
		.toolbar { display: flex; gap: 6px; margin-bottom: 8px; }
		button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 4px 10px; border-radius: 2px; cursor: pointer; font-size: 12px; }
		button:hover { background: var(--vscode-button-hoverBackground); }
	</style>
</head>
<body>
	<h3>Query results — ${esc(state.connName)}</h3>
	<div class="conn">${esc(state.profileId)}</div>
	<div class="sql">${esc(state.sql)}</div>
	<div class="toolbar">
		<button onclick="exportCsv()">Export CSV</button>
	</div>
	${body}
	<script>
		const vscode = acquireVsCodeApi();
		function exportCsv() { vscode.postMessage({ type: 'exportCsv' }); }
		// Sortable columns: click header to sort asc/desc in-place.
		document.querySelectorAll('thead th').forEach((th, idx) => {
			let asc = true;
			th.addEventListener('click', () => {
				const tbody = th.closest('table').querySelector('tbody');
				const rows = Array.from(tbody.querySelectorAll('tr'));
				rows.sort((a, b) => {
					const av = a.children[idx]?.textContent ?? '';
					const bv = b.children[idx]?.textContent ?? '';
					const an = Number(av), bn = Number(bv);
					if (!isNaN(an) && !isNaN(bn)) return asc ? an - bn : bn - an;
					return asc ? av.localeCompare(bv) : bv.localeCompare(av);
				});
				asc = !asc;
				rows.forEach(r => tbody.appendChild(r));
			});
		});
	</script>
</body>
</html>`;
}

function formatCell(v: unknown): string {
	if (v === null || v === undefined) return '';
	if (v instanceof Date) return v.toISOString();
	if (typeof v === 'object') return JSON.stringify(v);
	return String(v);
}

function toCsv(result: QueryResult): string {
	const escape = (s: unknown): string => {
		const str = formatCell(s);
		if (/[",\n\r]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
		return str;
	};
	const header = result.columns.map(escape).join(',');
	const rows = result.rows.map(r => result.columns.map(c => escape(r[c])).join(','));
	return [header, ...rows].join('\n');
}

/* ------------------------------------------------------------------ */
/*                    Query editor (untitled SQL doc)                  */
/* ------------------------------------------------------------------ */

/** Tracks which profile each query editor document belongs to. */
const queryDocProfile = new Map<string, string>();

function queryTabTitle(profileName: string, schema: string | undefined, table: string): string {
	return schema ? `Query: ${profileName}.${schema}.${table}` : `Query: ${profileName}.${table}`;
}

async function openQueryEditor(
	profile: StoredConnection,
	schema: string | undefined,
	table: string,
	initialSql: string
): Promise<void> {
	const doc = await vscode.workspace.openTextDocument({
		language: profile.type === 'mongodb' ? 'javascript' : 'sql',
		content: `-- ${queryTabTitle(profile.name, schema, table)}\n-- Press F5 or run Hypex: Run Query (active editor).\n\n${initialSql}\n`
	});
	queryDocProfile.set(doc.uri.toString(), profile.id);
	await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, preview: false });
}

async function runActiveEditorQuery(explorer: DatabaseExplorer): Promise<void> {
	const ed = vscode.window.activeTextEditor;
	if (!ed) {
		vscode.window.showInformationMessage('Hypex DB: no active editor.');
		return;
	}
	const fullText = ed.document.getText();
	// Prefer the selection, otherwise the whole buffer stripped of `-- ` line comments.
	const text = ed.selection && !ed.selection.isEmpty ? ed.document.getText(ed.selection) : fullText;
	const sql = text.split('\n').filter(l => !/^\s*--/.test(l)).join('\n').trim();
	if (!sql) {
		vscode.window.showInformationMessage('Hypex DB: empty query.');
		return;
	}

	// Identify connection: either from the doc map or prompt the user.
	let profileId = queryDocProfile.get(ed.document.uri.toString());
	if (!profileId) {
		const pick = await pickActive(explorer, 'Run query on...');
		if (!pick) return;
		profileId = pick.id;
		queryDocProfile.set(ed.document.uri.toString(), profileId);
	}
	const active = explorer.getActive(profileId);
	if (!active) {
		vscode.window.showWarningMessage(`Hypex DB: connection ${profileId} is not active. Use Connect first.`);
		return;
	}
	await runQueryAndShow(explorer, active, sql);
}

async function pickActive(explorer: DatabaseExplorer, title: string): Promise<ActiveConnection | undefined> {
	const list = explorer.listActive();
	if (list.length === 0) {
		vscode.window.showWarningMessage('Hypex DB: no active connections. Use Hypex DB: Connect first.');
		return undefined;
	}
	if (list.length === 1) return list[0];
	const pick = await vscode.window.showQuickPick(
		list.map(c => ({ label: c.name, description: `${c.engine} (${c.driverMode})`, id: c.id })),
		{ title }
	);
	if (!pick) return undefined;
	return explorer.getActive(pick.id);
}

async function runQueryAndShow(explorer: DatabaseExplorer, active: ActiveConnection, sql: string): Promise<void> {
	const cfg = vscode.workspace.getConfiguration('hypex');
	const timeoutMs = cfg.get<number>('database.queryTimeoutMs', 30_000);
	const maxRows = cfg.get<number>('database.maxRowsInViewer', 500);

	const key = active.id;
	let panel = resultsPanels.get(key);
	if (!panel) {
		panel = vscode.window.createWebviewPanel(
			RESULTS_VIEW_TYPE,
			`DB Results — ${active.name}`,
			vscode.ViewColumn.Beside,
			{ enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] }
		);
		panel.onDidDispose(() => resultsPanels.delete(key));
		resultsPanels.set(key, panel);
	} else {
		panel.reveal(vscode.ViewColumn.Beside, true);
	}

	panel.title = `DB Results — ${active.name}`;
	panel.webview.html = renderResultsHtml({ connName: active.name, profileId: active.id, sql });

	const dispSub = panel.webview.onDidReceiveMessage(async (msg: { type: string }) => {
		if (msg.type === 'exportCsv') {
			const last = lastResults.get(key);
			if (!last) return;
			const target = await vscode.window.showSaveDialog({
				defaultUri: vscode.Uri.file(path.join(explorer['workspaceRoot' as keyof DatabaseExplorer] as unknown as string ?? '.', `${active.name.replace(/\s+/g, '_')}_results.csv`)),
				filters: { CSV: ['csv'] }
			});
			if (!target) return;
			await vscode.workspace.fs.writeFile(target, Buffer.from(toCsv(last), 'utf8'));
			vscode.window.showInformationMessage(`Hypex DB: exported ${last.rowCount} rows to ${target.fsPath}`);
		}
	});
	panel.onDidDispose(() => dispSub.dispose());

	try {
		const result = await active.query(sql, { timeoutMs, maxRows });
		lastResults.set(key, result);
		panel.webview.html = renderResultsHtml({ connName: active.name, profileId: active.id, sql, result });
	} catch (e) {
		panel.webview.html = renderResultsHtml({ connName: active.name, profileId: active.id, sql, error: (e as Error).message });
	}
}

/** Last result per connection, used for CSV export. */
const lastResults = new Map<string, QueryResult>();

/* ------------------------------------------------------------------ */
/*                         Command registration                        */
/* ------------------------------------------------------------------ */

/**
 * Public entrypoint. Creates (or returns) the singleton explorer, registers
 * the tree view and all `hypex-agent.db.*` commands. The returned disposable
 * tears everything down.
 */
export function registerDatabaseExplorer(_context: vscode.ExtensionContext): vscode.Disposable {
	const folders = vscode.workspace.workspaceFolders;
	const root = folders?.[0]?.uri.fsPath ?? process.cwd();
	const explorer = initDatabaseExplorer(root);
	const treeProvider = new DatabasesTreeProvider(explorer);

	const disposables: vscode.Disposable[] = [
		explorer,
		vscode.window.registerTreeDataProvider('hypex-agent.databases', treeProvider)
	];

	// --- Auto-connect on launch, if configured -------------------------
	const cfg = vscode.workspace.getConfiguration('hypex');
	if (cfg.get<boolean>('database.autoConnectOnLaunch', false)) {
		void (async () => {
			await explorer.ensureLoaded();
			for (const p of explorer.listProfiles()) {
				try { await explorer.connect(p.id); } catch { /* ignore per-conn errors */ }
			}
		})();
	}

	// --- Commands -------------------------------------------------------
	disposables.push(vscode.commands.registerCommand('hypex-agent.db.refresh', () => treeProvider.invalidate()));

	disposables.push(vscode.commands.registerCommand('hypex-agent.db.connect', async (arg?: unknown) => {
		await explorer.ensureLoaded();
		const id = extractProfileId(arg) ?? await pickProfile(explorer, 'Connect to database');
		if (!id) return;
		try {
			const c = await explorer.connect(id);
			vscode.window.showInformationMessage(`Hypex DB: connected to ${c.name} (${c.engine}, ${c.driverMode}).`);
		} catch (e) {
			vscode.window.showErrorMessage(`Hypex DB: ${(e as Error).message}`);
		}
	}));

	disposables.push(vscode.commands.registerCommand('hypex-agent.db.disconnect', async (arg?: unknown) => {
		const id = extractProfileId(arg) ?? await pickActiveId(explorer, 'Disconnect from...');
		if (!id) return;
		await explorer.disconnect(id);
		vscode.window.showInformationMessage(`Hypex DB: disconnected ${id}.`);
	}));

	disposables.push(vscode.commands.registerCommand('hypex-agent.db.addConnection', async () => {
		const created = await addConnectionFlow(explorer);
		if (created) {
			vscode.window.showInformationMessage(`Hypex DB: added connection "${created.name}".`);
			treeProvider.invalidate();
		}
	}));

	disposables.push(vscode.commands.registerCommand('hypex-agent.db.removeConnection', async (arg?: unknown) => {
		const id = extractProfileId(arg) ?? await pickProfile(explorer, 'Remove connection');
		if (!id) return;
		const confirm = await vscode.window.showWarningMessage(`Remove connection "${id}"? This only deletes the profile, not the database.`, { modal: true }, 'Remove');
		if (confirm !== 'Remove') return;
		await explorer.removeProfile(id);
	}));

	disposables.push(vscode.commands.registerCommand('hypex-agent.db.editConnections', async () => {
		const file = explorer.getConnectionsFilePath();
		try {
			const uri = vscode.Uri.file(file);
			if (!require('fs').existsSync(file)) {
				await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(file)));
				await vscode.workspace.fs.writeFile(uri, Buffer.from('{\n\t"connections": []\n}\n', 'utf8'));
			}
			await vscode.window.showTextDocument(uri);
		} catch (e) {
			vscode.window.showErrorMessage(`Hypex DB: ${(e as Error).message}`);
		}
	}));

	disposables.push(vscode.commands.registerCommand('hypex-agent.db.openTable', async (profileId?: string, schema?: string, tableName?: string) => {
		if (!profileId || !tableName) return;
		const profile = explorer.getProfile(profileId);
		if (!profile) return;
		if (!explorer.isConnected(profileId)) {
			try { await explorer.connect(profileId); }
			catch (e) { vscode.window.showErrorMessage(`Hypex DB: ${(e as Error).message}`); return; }
		}
		const sql = defaultSelectForTable(profile.type, schema, tableName);
		await openQueryEditor(profile, schema || undefined, tableName, sql);
	}));

	disposables.push(vscode.commands.registerCommand('hypex-agent.db.viewData', async (arg?: unknown) => {
		const n = extractTableNode(arg);
		if (!n) return;
		await vscode.commands.executeCommand('hypex-agent.db.openTable', n.profileId, n.schema ?? '', n.table.name);
	}));

	disposables.push(vscode.commands.registerCommand('hypex-agent.db.dropTable', async (arg?: unknown) => {
		const n = extractTableNode(arg);
		if (!n) return;
		const active = explorer.getActive(n.profileId);
		if (!active) { vscode.window.showWarningMessage('Hypex DB: not connected.'); return; }
		const confirm = await vscode.window.showWarningMessage(
			`Drop ${n.table.kind} ${n.table.name}? This CANNOT be undone.`,
			{ modal: true, detail: `Connection: ${n.profileId}` },
			'Drop'
		);
		if (confirm !== 'Drop') return;
		const stmt = active.engine === 'mongodb'
			? `db.${n.table.name}.drop()`
			: `DROP ${n.table.kind === 'view' ? 'VIEW' : 'TABLE'} ${qualifyName(active.engine, n.schema, n.table.name)}`;
		try {
			await active.query(stmt);
			vscode.window.showInformationMessage(`Hypex DB: dropped ${n.table.name}.`);
			treeProvider.invalidate(n.profileId);
		} catch (e) {
			vscode.window.showErrorMessage(`Hypex DB: ${(e as Error).message}`);
		}
	}));

	disposables.push(vscode.commands.registerCommand('hypex-agent.db.runQuery', async () => {
		const active = await pickActive(explorer, 'Run query on...');
		if (!active) return;
		const sql = await vscode.window.showInputBox({
			title: `SQL for ${active.name}`,
			prompt: 'Enter a query. Use the query editor for multi-line input.',
			ignoreFocusOut: true
		});
		if (!sql) return;
		await runQueryAndShow(explorer, active, sql);
	}));

	disposables.push(vscode.commands.registerCommand('hypex-agent.db.runActiveQuery', () => runActiveEditorQuery(explorer)));

	disposables.push(vscode.commands.registerCommand('hypex-agent.db.exportSchema', async (arg?: unknown) => {
		const id = extractProfileId(arg) ?? await pickActiveId(explorer, 'Export schema of...');
		if (!id) return;
		const active = explorer.getActive(id);
		if (!active) { vscode.window.showWarningMessage('Hypex DB: not connected.'); return; }
		try {
			const ddl = await active.exportSchema();
			const doc = await vscode.workspace.openTextDocument({ language: active.engine === 'mongodb' ? 'javascript' : 'sql', content: ddl });
			await vscode.window.showTextDocument(doc);
		} catch (e) {
			vscode.window.showErrorMessage(`Hypex DB: ${(e as Error).message}`);
		}
	}));

	// Reload profiles when the user edits the connections file by hand.
	disposables.push(vscode.workspace.onDidSaveTextDocument(doc => {
		if (doc.uri.fsPath === explorer.getConnectionsFilePath()) {
			void explorer.reload();
		}
	}));

	return {
		dispose(): void {
			for (const d of disposables) {
				try { d.dispose(); } catch { /* ignore */ }
			}
		}
	};
}

/* ------------------------------------------------------------------ */
/*                          Helpers                                    */
/* ------------------------------------------------------------------ */

function extractProfileId(arg: unknown): string | undefined {
	if (!arg) return undefined;
	if (typeof arg === 'string') return arg;
	if (typeof arg === 'object') {
		const maybe = arg as { node?: DbNode };
		if (maybe.node?.kind === 'connection') return maybe.node.profile.id;
	}
	return undefined;
}

function extractTableNode(arg: unknown): TableNode | undefined {
	if (!arg || typeof arg !== 'object') return undefined;
	const maybe = arg as { node?: DbNode };
	if (maybe.node?.kind === 'table') return maybe.node;
	return undefined;
}

async function pickProfile(explorer: DatabaseExplorer, title: string): Promise<string | undefined> {
	const list = explorer.listProfiles();
	if (list.length === 0) {
		const addNow = await vscode.window.showInformationMessage('Hypex DB: no connections yet. Add one?', 'Add connection');
		if (addNow === 'Add connection') await vscode.commands.executeCommand('hypex-agent.db.addConnection');
		return undefined;
	}
	const pick = await vscode.window.showQuickPick(
		list.map(p => ({ label: p.name, description: p.type, detail: p.id, id: p.id })),
		{ title }
	);
	return pick?.id;
}

async function pickActiveId(explorer: DatabaseExplorer, title: string): Promise<string | undefined> {
	const list = explorer.listActive();
	if (list.length === 0) {
		vscode.window.showInformationMessage('Hypex DB: no active connections.');
		return undefined;
	}
	const pick = await vscode.window.showQuickPick(
		list.map(c => ({ label: c.name, description: `${c.engine} (${c.driverMode})`, id: c.id })),
		{ title }
	);
	return pick?.id;
}

async function addConnectionFlow(explorer: DatabaseExplorer): Promise<StoredConnection | undefined> {
	const type = await vscode.window.showQuickPick(
		[
			{ label: 'SQLite', value: 'sqlite' as DbEngine },
			{ label: 'Postgres', value: 'postgres' as DbEngine },
			{ label: 'MySQL', value: 'mysql' as DbEngine },
			{ label: 'MongoDB', value: 'mongodb' as DbEngine }
		],
		{ title: 'New database connection: pick engine' }
	);
	if (!type) return undefined;

	const id = await vscode.window.showInputBox({ title: 'Connection id (alphanum/dashes)', validateInput: s => /^[a-zA-Z0-9_-]+$/.test(s) ? null : 'Use letters, digits, dashes or underscores.' });
	if (!id) return undefined;
	const name = await vscode.window.showInputBox({ title: 'Display name', value: id });
	if (!name) return undefined;

	const profile: StoredConnection = { id, name, type: type.value };

	if (type.value === 'sqlite') {
		const p = await vscode.window.showInputBox({ title: 'SQLite path (absolute or workspace-relative)' });
		if (!p) return undefined;
		profile.path = p;
	} else if (type.value === 'mongodb') {
		const useUri = await vscode.window.showQuickPick([{ label: 'Connection URI' }, { label: 'Host / port / user / password' }], { title: 'MongoDB — connection style' });
		if (!useUri) return undefined;
		if (useUri.label === 'Connection URI') {
			const uri = await vscode.window.showInputBox({ title: 'mongodb:// URI', placeHolder: 'mongodb://user:pass@host:27017/mydb' });
			if (!uri) return undefined;
			profile.uri = uri;
		} else {
			profile.host = await vscode.window.showInputBox({ title: 'Host', value: 'localhost' }) ?? 'localhost';
			const port = await vscode.window.showInputBox({ title: 'Port', value: '27017' });
			profile.port = port ? Number(port) : 27017;
			profile.database = await vscode.window.showInputBox({ title: 'Database name' });
			profile.user = await vscode.window.showInputBox({ title: 'Username (leave blank for none)' });
			if (profile.user) {
				const pw = await vscode.window.showInputBox({ title: 'Password (or ${env:VAR})', password: true });
				if (pw) profile.password = pw;
			}
		}
	} else {
		const defaultPort = type.value === 'postgres' ? '5432' : '3306';
		profile.host = await vscode.window.showInputBox({ title: 'Host', value: 'localhost' }) ?? 'localhost';
		const port = await vscode.window.showInputBox({ title: 'Port', value: defaultPort });
		profile.port = port ? Number(port) : Number(defaultPort);
		profile.database = await vscode.window.showInputBox({ title: 'Database name' });
		profile.user = await vscode.window.showInputBox({ title: 'Username' });
		const pw = await vscode.window.showInputBox({ title: 'Password (or ${env:VAR})', password: true });
		if (pw) profile.password = pw;
	}

	try {
		await explorer.addProfile(profile);
		return profile;
	} catch (e) {
		vscode.window.showErrorMessage(`Hypex DB: ${(e as Error).message}`);
		return undefined;
	}
}

function defaultSelectForTable(engine: DbEngine, schema: string | undefined, table: string): string {
	if (engine === 'mongodb') {
		return `${table} LIMIT 100`;
	}
	const qualified = qualifyName(engine, schema, table);
	return `SELECT * FROM ${qualified} LIMIT 100;`;
}

function qualifyName(engine: DbEngine, schema: string | undefined, table: string): string {
	if (engine === 'mysql') {
		return schema ? `\`${schema}\`.\`${table}\`` : `\`${table}\``;
	}
	if (engine === 'postgres') {
		return schema ? `"${schema}"."${table}"` : `"${table}"`;
	}
	if (engine === 'sqlite') {
		return `"${table}"`;
	}
	return table;
}
