/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Hypex API Tester — built-in REST client (Thunder Client / Postman style).
 *
 * Minimal webview that lets the user compose requests, send them via node's
 * built-in `fetch`, view the response (status / headers / body with basic
 * JSON syntax highlighting), and save reusable requests to `.hypex/api/`.
 *
 * Design goals:
 * - Zero runtime dependencies (fetch built-in, JSON parsed manually when needed).
 * - Sandboxed webview with a strict CSP and no external resources.
 * - Truncate response bodies above a hard 10 MB ceiling so the webview stays
 *   responsive.
 * - Support `{{VAR_NAME}}` variable interpolation in URL and headers, with
 *   environments stored as JSON in `.hypex/api/env.json`.
 */

const VIEW_TYPE = 'hypex-agent.apiTester';
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MB

let _current: vscode.WebviewPanel | undefined;

interface SavedRequest {
	name?: string;
	method: string;
	url: string;
	headers: Array<{ key: string; value: string }>;
	auth: { type: 'none' | 'bearer' | 'basic'; token?: string; username?: string; password?: string };
	bodyMode: 'none' | 'json' | 'form' | 'raw';
	body: string;
	environment?: string;
}

interface EnvFile {
	active?: string;
	environments: Record<string, Record<string, string>>;
}

export function showApiTester(_context: vscode.ExtensionContext, initial?: SavedRequest): void {
	if (_current) {
		_current.reveal(vscode.ViewColumn.One);
		if (initial) {
			void _current.webview.postMessage({ type: 'loadRequest', request: initial });
		}
		return;
	}

	const panel = vscode.window.createWebviewPanel(
		VIEW_TYPE,
		'API Tester',
		vscode.ViewColumn.One,
		{
			enableScripts: true,
			retainContextWhenHidden: true,
			localResourceRoots: []
		}
	);

	panel.webview.html = renderHtml(panel.webview);
	_current = panel;

	panel.onDidDispose(() => {
		_current = undefined;
	});

	// Push initial state after the webview has mounted.
	const postInitial = async (): Promise<void> => {
		const collections = await listCollections();
		const env = await readEnvFile();
		await panel.webview.postMessage({
			type: 'init',
			collections,
			environments: Object.keys(env.environments),
			activeEnv: env.active,
			request: initial
		});
	};

	panel.webview.onDidReceiveMessage(async (msg: IncomingMessage) => {
		try {
			switch (msg.type) {
				case 'ready':
					await postInitial();
					break;
				case 'send':
					await handleSend(panel, msg.request, msg.environment);
					break;
				case 'saveCollection':
					await handleSave(panel, msg.request);
					break;
				case 'loadCollection':
					await handleLoad(panel, msg.name);
					break;
				case 'deleteCollection':
					await handleDelete(panel, msg.name);
					break;
				case 'newRequest':
					await panel.webview.postMessage({ type: 'loadRequest', request: blankRequest() });
					break;
				case 'editEnv':
					await openEnvFile();
					break;
				case 'selectEnv':
					await setActiveEnv(msg.name);
					break;
				case 'refresh':
					await postInitial();
					break;
			}
		} catch (err) {
			void panel.webview.postMessage({
				type: 'error',
				message: (err as Error).message || String(err)
			});
		}
	});
}

// ---------------------------------------------------------------------------
// Message types
// ---------------------------------------------------------------------------

type IncomingMessage =
	| { type: 'ready' }
	| { type: 'send'; request: SavedRequest; environment?: string }
	| { type: 'saveCollection'; request: SavedRequest }
	| { type: 'loadCollection'; name: string }
	| { type: 'deleteCollection'; name: string }
	| { type: 'newRequest' }
	| { type: 'editEnv' }
	| { type: 'selectEnv'; name: string }
	| { type: 'refresh' };

// ---------------------------------------------------------------------------
// Request execution
// ---------------------------------------------------------------------------

async function handleSend(panel: vscode.WebviewPanel, req: SavedRequest, envName?: string): Promise<void> {
	const env = await readEnvFile();
	const vars = envName && env.environments[envName] ? env.environments[envName] : {};

	const url = interpolate(req.url, vars);
	if (!url || !/^https?:\/\//i.test(url)) {
		await panel.webview.postMessage({
			type: 'response',
			ok: false,
			error: 'URL must start with http:// or https://'
		});
		return;
	}

	const headers: Record<string, string> = {};
	for (const h of req.headers) {
		if (!h.key.trim()) {
			continue;
		}
		headers[h.key.trim()] = interpolate(h.value, vars);
	}

	// Auth.
	if (req.auth.type === 'bearer' && req.auth.token) {
		headers['Authorization'] = `Bearer ${interpolate(req.auth.token, vars)}`;
	} else if (req.auth.type === 'basic' && req.auth.username != null) {
		const userPass = `${req.auth.username}:${req.auth.password ?? ''}`;
		headers['Authorization'] = `Basic ${Buffer.from(userPass, 'utf8').toString('base64')}`;
	}

	// Body.
	let body: string | undefined;
	const method = req.method.toUpperCase();
	const canHaveBody = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
	if (canHaveBody) {
		if (req.bodyMode === 'json') {
			body = interpolate(req.body ?? '', vars);
			if (!headers['Content-Type'] && !headers['content-type']) {
				headers['Content-Type'] = 'application/json';
			}
		} else if (req.bodyMode === 'form') {
			// Parse "key=value" lines into URL-encoded form data.
			const lines = (req.body ?? '').split(/\r?\n/);
			const parts: string[] = [];
			for (const line of lines) {
				const eq = line.indexOf('=');
				if (eq === -1) {
					continue;
				}
				const k = line.slice(0, eq).trim();
				const v = interpolate(line.slice(eq + 1), vars);
				if (k) {
					parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
				}
			}
			body = parts.join('&');
			if (!headers['Content-Type'] && !headers['content-type']) {
				headers['Content-Type'] = 'application/x-www-form-urlencoded';
			}
		} else if (req.bodyMode === 'raw') {
			body = interpolate(req.body ?? '', vars);
		}
	}

	const started = Date.now();
	try {
		// `fetch` is built-in on node 18+ (project uses node 24).
		const res = await fetch(url, { method, headers, body });
		const elapsed = Date.now() - started;

		const resHeaders: Array<{ key: string; value: string }> = [];
		res.headers.forEach((value, key) => {
			resHeaders.push({ key, value });
		});

		// Read body with a hard size cap so a runaway response can't wedge the
		// webview.
		const reader = res.body?.getReader();
		const chunks: Uint8Array[] = [];
		let received = 0;
		let truncated = false;
		if (reader) {
			for (; ;) {
				const { value, done } = await reader.read();
				if (done) {
					break;
				}
				if (value) {
					received += value.byteLength;
					if (received > MAX_RESPONSE_BYTES) {
						truncated = true;
						try { await reader.cancel(); } catch { /* noop */ }
						break;
					}
					chunks.push(value);
				}
			}
		}
		const buf = Buffer.concat(chunks.map(c => Buffer.from(c)));
		const text = buf.toString('utf8');

		await panel.webview.postMessage({
			type: 'response',
			ok: true,
			status: res.status,
			statusText: res.statusText,
			elapsedMs: elapsed,
			headers: resHeaders,
			body: text,
			truncated,
			size: received
		});
	} catch (err) {
		await panel.webview.postMessage({
			type: 'response',
			ok: false,
			elapsedMs: Date.now() - started,
			error: (err as Error).message || String(err)
		});
	}
}

// ---------------------------------------------------------------------------
// Collections (saved requests)
// ---------------------------------------------------------------------------

function getApiDir(): string | undefined {
	const folder = vscode.workspace.workspaceFolders?.[0];
	if (!folder) {
		return undefined;
	}
	return path.join(folder.uri.fsPath, '.hypex', 'api');
}

async function ensureApiDir(): Promise<string | undefined> {
	const dir = getApiDir();
	if (!dir) {
		return undefined;
	}
	await fs.promises.mkdir(dir, { recursive: true });
	return dir;
}

async function listCollections(): Promise<string[]> {
	const dir = getApiDir();
	if (!dir) {
		return [];
	}
	try {
		const entries = await fs.promises.readdir(dir);
		return entries
			.filter(e => e.endsWith('.json') && e !== 'env.json')
			.map(e => e.replace(/\.json$/, ''))
			.sort();
	} catch {
		return [];
	}
}

async function readCollection(name: string): Promise<SavedRequest | undefined> {
	const dir = getApiDir();
	if (!dir) {
		return undefined;
	}
	try {
		const raw = await fs.promises.readFile(path.join(dir, `${sanitize(name)}.json`), 'utf8');
		return JSON.parse(raw) as SavedRequest;
	} catch {
		return undefined;
	}
}

async function handleSave(panel: vscode.WebviewPanel, req: SavedRequest): Promise<void> {
	const dir = await ensureApiDir();
	if (!dir) {
		await panel.webview.postMessage({ type: 'error', message: 'Open a workspace folder to save requests.' });
		return;
	}
	const defaultName = req.name || guessName(req);
	const name = await vscode.window.showInputBox({
		title: 'Save API request',
		prompt: 'Name for this saved request',
		value: defaultName,
		ignoreFocusOut: true,
		validateInput: v => v && v.trim().length > 0 ? null : 'Name is required.'
	});
	if (!name) {
		return;
	}
	const safe = sanitize(name);
	req.name = name;
	await fs.promises.writeFile(path.join(dir, `${safe}.json`), JSON.stringify(req, null, 2), 'utf8');
	vscode.window.showInformationMessage(`Hypex API: saved "${name}".`);
	await panel.webview.postMessage({ type: 'collections', collections: await listCollections() });
}

async function handleLoad(panel: vscode.WebviewPanel, name: string): Promise<void> {
	const req = await readCollection(name);
	if (!req) {
		await panel.webview.postMessage({ type: 'error', message: `Saved request "${name}" not found.` });
		return;
	}
	await panel.webview.postMessage({ type: 'loadRequest', request: req });
}

async function handleDelete(panel: vscode.WebviewPanel, name: string): Promise<void> {
	const dir = getApiDir();
	if (!dir) {
		return;
	}
	const confirm = await vscode.window.showWarningMessage(
		`Delete saved request "${name}"?`,
		{ modal: true },
		'Delete'
	);
	if (confirm !== 'Delete') {
		return;
	}
	try {
		await fs.promises.unlink(path.join(dir, `${sanitize(name)}.json`));
	} catch { /* noop */ }
	await panel.webview.postMessage({ type: 'collections', collections: await listCollections() });
}

function guessName(req: SavedRequest): string {
	try {
		const u = new URL(req.url);
		const p = u.pathname.replace(/^\/+|\/+$/g, '').replace(/\//g, '-') || u.host;
		return `${req.method.toLowerCase()}-${p}`.slice(0, 60);
	} catch {
		return `${req.method.toLowerCase()}-request`;
	}
}

function sanitize(name: string): string {
	return name.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120);
}

// ---------------------------------------------------------------------------
// Environments
// ---------------------------------------------------------------------------

async function readEnvFile(): Promise<EnvFile> {
	const dir = getApiDir();
	if (!dir) {
		return { environments: {} };
	}
	const file = path.join(dir, 'env.json');
	try {
		const raw = await fs.promises.readFile(file, 'utf8');
		const parsed = JSON.parse(raw);
		if (parsed && typeof parsed === 'object' && parsed.environments && typeof parsed.environments === 'object') {
			return parsed as EnvFile;
		}
		return { environments: {} };
	} catch {
		return { environments: {} };
	}
}

async function writeEnvFile(env: EnvFile): Promise<void> {
	const dir = await ensureApiDir();
	if (!dir) {
		return;
	}
	await fs.promises.writeFile(path.join(dir, 'env.json'), JSON.stringify(env, null, 2), 'utf8');
}

async function setActiveEnv(name: string): Promise<void> {
	const env = await readEnvFile();
	env.active = name || undefined;
	await writeEnvFile(env);
}

async function openEnvFile(): Promise<void> {
	const dir = await ensureApiDir();
	if (!dir) {
		vscode.window.showWarningMessage('Hypex API: open a workspace folder first.');
		return;
	}
	const file = path.join(dir, 'env.json');
	try {
		await fs.promises.access(file);
	} catch {
		const template: EnvFile = {
			active: 'dev',
			environments: {
				dev: { BASE_URL: 'http://localhost:3000', TOKEN: '' },
				prod: { BASE_URL: 'https://api.example.com', TOKEN: '' }
			}
		};
		await writeEnvFile(template);
	}
	const doc = await vscode.workspace.openTextDocument(file);
	await vscode.window.showTextDocument(doc);
}

function interpolate(input: string, vars: Record<string, string>): string {
	if (!input) {
		return input;
	}
	return input.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_, k) => {
		return Object.prototype.hasOwnProperty.call(vars, k) ? vars[k] : `{{${k}}}`;
	});
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export function openCommand(context: vscode.ExtensionContext): void {
	showApiTester(context);
}

export function newRequestCommand(context: vscode.ExtensionContext): void {
	showApiTester(context, blankRequest());
}

export async function runFromFileCommand(context: vscode.ExtensionContext): Promise<void> {
	const names = await listCollections();
	if (names.length === 0) {
		vscode.window.showInformationMessage('Hypex API: no saved requests in .hypex/api/.');
		return;
	}
	const pick = await vscode.window.showQuickPick(names, { title: 'Run saved API request' });
	if (!pick) {
		return;
	}
	const req = await readCollection(pick);
	if (!req) {
		vscode.window.showErrorMessage(`Hypex API: could not read "${pick}".`);
		return;
	}
	showApiTester(context, req);
}

function blankRequest(): SavedRequest {
	return {
		method: 'GET',
		url: '',
		headers: [{ key: '', value: '' }],
		auth: { type: 'none' },
		bodyMode: 'none',
		body: ''
	};
}

// ---------------------------------------------------------------------------
// Webview HTML
// ---------------------------------------------------------------------------

function renderHtml(webview: vscode.Webview): string {
	const nonce = makeNonce();
	const csp = `default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';`;
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<title>API Tester</title>
<style>
body { margin: 0; padding: 0; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); background: var(--vscode-editor-background); }
.layout { display: grid; grid-template-columns: 220px 1fr; height: 100vh; }
.sidebar { border-right: 1px solid var(--vscode-panel-border); padding: 8px; overflow-y: auto; }
.sidebar h3 { margin: 6px 4px; font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; opacity: 0.7; }
.sidebar .coll { display: flex; align-items: center; justify-content: space-between; padding: 4px 6px; border-radius: 3px; cursor: pointer; }
.sidebar .coll:hover { background: var(--vscode-list-hoverBackground); }
.sidebar .coll .del { opacity: 0.5; cursor: pointer; padding: 0 4px; }
.sidebar .coll .del:hover { opacity: 1; color: var(--vscode-errorForeground); }
.main { display: flex; flex-direction: column; overflow: hidden; }
.topbar { display: flex; gap: 6px; align-items: center; padding: 8px; border-bottom: 1px solid var(--vscode-panel-border); }
.topbar select, .topbar input, .topbar button { font-family: inherit; font-size: inherit; color: inherit; background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); padding: 4px 8px; border-radius: 3px; }
.topbar input.url { flex: 1; }
.topbar button { cursor: pointer; background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; }
.topbar button:hover { background: var(--vscode-button-hoverBackground); }
.topbar button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
.tabs { display: flex; gap: 2px; border-bottom: 1px solid var(--vscode-panel-border); padding: 0 8px; }
.tabs .tab { padding: 6px 12px; cursor: pointer; border-bottom: 2px solid transparent; }
.tabs .tab.active { border-bottom-color: var(--vscode-focusBorder); }
.panel { padding: 10px; overflow-y: auto; flex: 1; }
.row { display: flex; gap: 6px; margin-bottom: 6px; }
.row input { flex: 1; background: var(--vscode-input-background); color: inherit; border: 1px solid var(--vscode-input-border, transparent); padding: 4px 6px; border-radius: 3px; }
.row button { background: transparent; color: var(--vscode-foreground); border: 1px solid var(--vscode-panel-border); padding: 2px 8px; cursor: pointer; border-radius: 3px; }
.section { margin-top: 14px; }
.section h4 { margin: 6px 0; font-size: 12px; opacity: 0.8; }
.radios { display: flex; gap: 12px; margin-bottom: 6px; }
textarea { width: 100%; min-height: 140px; box-sizing: border-box; background: var(--vscode-input-background); color: inherit; border: 1px solid var(--vscode-input-border, transparent); padding: 6px; font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); border-radius: 3px; }
.status { padding: 8px; border-bottom: 1px solid var(--vscode-panel-border); }
.status-code { display: inline-block; padding: 2px 8px; border-radius: 3px; font-weight: bold; margin-right: 8px; }
.st-2xx { background: #1a7f37; color: white; }
.st-3xx { background: #0969da; color: white; }
.st-4xx { background: #bf8700; color: black; }
.st-5xx { background: #d1242f; color: white; }
.st-err { background: #6e7781; color: white; }
.resp-body { white-space: pre; font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); padding: 8px; overflow: auto; }
.hdr-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.hdr-table td { padding: 2px 8px; vertical-align: top; border-bottom: 1px solid var(--vscode-panel-border); }
.hdr-table td.k { opacity: 0.7; width: 30%; }
.warn { color: var(--vscode-editorWarning-foreground); padding: 6px 8px; font-size: 12px; }
.json-key { color: #9cdcfe; }
.json-string { color: #ce9178; }
.json-number { color: #b5cea8; }
.json-bool { color: #569cd6; }
.json-null { color: #808080; }
.env-bar { display: flex; gap: 6px; align-items: center; padding: 6px 8px; border-bottom: 1px solid var(--vscode-panel-border); font-size: 12px; background: var(--vscode-sideBar-background); }
.env-bar select { background: var(--vscode-input-background); color: inherit; border: 1px solid var(--vscode-input-border, transparent); padding: 2px 6px; }
.env-bar a { color: var(--vscode-textLink-foreground); cursor: pointer; text-decoration: none; }
.env-bar a:hover { text-decoration: underline; }
.muted { opacity: 0.6; font-size: 11px; padding: 4px; }
</style>
</head>
<body>
<div class="layout">
	<div class="sidebar">
		<h3>Collections</h3>
		<div id="collections"></div>
		<div class="muted">Saved in .hypex/api/</div>
	</div>
	<div class="main">
		<div class="env-bar">
			<span>Env:</span>
			<select id="env"></select>
			<a id="editEnv">Edit env.json</a>
			<span style="flex:1"></span>
			<a id="refresh">Refresh</a>
		</div>
		<div class="topbar">
			<select id="method">
				<option>GET</option><option>POST</option><option>PUT</option><option>PATCH</option><option>DELETE</option><option>OPTIONS</option>
			</select>
			<input id="url" class="url" placeholder="https://api.example.com/users  (supports {{VAR}})" />
			<button id="send">Send</button>
			<button id="save" class="secondary">Save</button>
			<button id="new" class="secondary">New</button>
		</div>
		<div class="tabs">
			<div class="tab active" data-tab="request">Request</div>
			<div class="tab" data-tab="response">Response</div>
		</div>
		<div class="panel" id="p-request">
			<div class="section">
				<h4>Headers</h4>
				<div id="headers"></div>
				<button id="addHeader" style="background:transparent;color:inherit;border:1px solid var(--vscode-panel-border);padding:2px 8px;cursor:pointer;border-radius:3px;">+ Add header</button>
			</div>
			<div class="section">
				<h4>Auth</h4>
				<div class="row">
					<select id="authType" style="width:140px">
						<option value="none">None</option>
						<option value="bearer">Bearer</option>
						<option value="basic">Basic</option>
					</select>
					<input id="authA" placeholder="token" style="display:none" />
					<input id="authB" placeholder="password" style="display:none" />
				</div>
			</div>
			<div class="section">
				<h4>Body</h4>
				<div class="radios">
					<label><input type="radio" name="bm" value="none" checked /> none</label>
					<label><input type="radio" name="bm" value="json" /> JSON</label>
					<label><input type="radio" name="bm" value="form" /> form-data</label>
					<label><input type="radio" name="bm" value="raw" /> raw</label>
				</div>
				<textarea id="body" placeholder='{"key": "value"}'></textarea>
			</div>
		</div>
		<div class="panel" id="p-response" style="display:none">
			<div id="respStatus" class="status muted">No response yet. Click Send.</div>
			<div class="section">
				<h4>Headers</h4>
				<table class="hdr-table"><tbody id="respHeaders"></tbody></table>
			</div>
			<div class="section">
				<h4>Body</h4>
				<div id="respBody" class="resp-body"></div>
			</div>
		</div>
	</div>
</div>
<script nonce="${nonce}">
(function() {
	const vscode = acquireVsCodeApi();
	let headers = [{ key: '', value: '' }];
	let collections = [];
	let environments = [];

	function el(id) { return document.getElementById(id); }

	function renderHeaders() {
		const root = el('headers');
		root.innerHTML = '';
		headers.forEach((h, i) => {
			const row = document.createElement('div');
			row.className = 'row';
			const k = document.createElement('input');
			k.placeholder = 'Header';
			k.value = h.key;
			k.addEventListener('input', e => { headers[i].key = e.target.value; });
			const v = document.createElement('input');
			v.placeholder = 'Value (supports {{VAR}})';
			v.value = h.value;
			v.addEventListener('input', e => { headers[i].value = e.target.value; });
			const del = document.createElement('button');
			del.textContent = '\u2715';
			del.title = 'Remove';
			del.addEventListener('click', () => { headers.splice(i, 1); if (headers.length === 0) headers.push({ key: '', value: '' }); renderHeaders(); });
			row.appendChild(k); row.appendChild(v); row.appendChild(del);
			root.appendChild(row);
		});
	}

	function renderCollections() {
		const root = el('collections');
		root.innerHTML = '';
		if (collections.length === 0) {
			const empty = document.createElement('div');
			empty.className = 'muted';
			empty.textContent = 'No saved requests yet.';
			root.appendChild(empty);
			return;
		}
		collections.forEach(name => {
			const row = document.createElement('div');
			row.className = 'coll';
			const label = document.createElement('span');
			label.textContent = name;
			label.style.flex = '1';
			label.style.overflow = 'hidden';
			label.style.textOverflow = 'ellipsis';
			label.addEventListener('click', () => vscode.postMessage({ type: 'loadCollection', name }));
			const del = document.createElement('span');
			del.className = 'del';
			del.textContent = '\u2715';
			del.title = 'Delete';
			del.addEventListener('click', e => { e.stopPropagation(); vscode.postMessage({ type: 'deleteCollection', name }); });
			row.appendChild(label); row.appendChild(del);
			root.appendChild(row);
		});
	}

	function renderEnvs(active) {
		const sel = el('env');
		sel.innerHTML = '<option value="">(no env)</option>';
		environments.forEach(e => {
			const opt = document.createElement('option');
			opt.value = e; opt.textContent = e;
			if (e === active) opt.selected = true;
			sel.appendChild(opt);
		});
	}

	function currentRequest() {
		const bm = (document.querySelector('input[name=bm]:checked') || {}).value || 'none';
		const authType = el('authType').value;
		const authA = el('authA').value;
		const authB = el('authB').value;
		const auth = { type: authType };
		if (authType === 'bearer') auth.token = authA;
		else if (authType === 'basic') { auth.username = authA; auth.password = authB; }
		return {
			method: el('method').value,
			url: el('url').value,
			headers: headers.filter(h => h.key || h.value),
			auth,
			bodyMode: bm,
			body: el('body').value
		};
	}

	function loadRequest(req) {
		el('method').value = (req.method || 'GET').toUpperCase();
		el('url').value = req.url || '';
		headers = (req.headers && req.headers.length ? req.headers.slice() : [{ key: '', value: '' }]);
		renderHeaders();
		const at = (req.auth && req.auth.type) || 'none';
		el('authType').value = at;
		onAuthChange();
		if (at === 'bearer') { el('authA').value = req.auth.token || ''; }
		else if (at === 'basic') { el('authA').value = req.auth.username || ''; el('authB').value = req.auth.password || ''; }
		const bm = req.bodyMode || 'none';
		document.querySelectorAll('input[name=bm]').forEach(r => { r.checked = (r.value === bm); });
		el('body').value = req.body || '';
	}

	function statusClass(s) {
		if (!s) return 'st-err';
		if (s < 300) return 'st-2xx';
		if (s < 400) return 'st-3xx';
		if (s < 500) return 'st-4xx';
		return 'st-5xx';
	}

	function escapeHtml(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

	function highlightJson(text) {
		try {
			const parsed = JSON.parse(text);
			const pretty = JSON.stringify(parsed, null, 2);
			return escapeHtml(pretty).replace(
				/&quot;([^&]*?)&quot;(\\s*:)?|\\b(true|false|null)\\b|-?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?/g,
				function(m, str, colon, bool) {
					if (colon) return '<span class="json-key">&quot;' + str + '&quot;</span>' + colon;
					if (str !== undefined) return '<span class="json-string">&quot;' + str + '&quot;</span>';
					if (bool === 'null') return '<span class="json-null">null</span>';
					if (bool) return '<span class="json-bool">' + bool + '</span>';
					return '<span class="json-number">' + m + '</span>';
				}
			);
		} catch {
			return escapeHtml(text);
		}
	}

	function renderResponse(res) {
		document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === 'response'));
		el('p-request').style.display = 'none';
		el('p-response').style.display = 'block';

		const status = el('respStatus');
		const hdrs = el('respHeaders');
		const body = el('respBody');
		hdrs.innerHTML = '';
		if (!res.ok) {
			status.innerHTML = '<span class="status-code st-err">ERROR</span> ' + escapeHtml(res.error || 'Request failed') + ' <span style="opacity:0.6">(' + (res.elapsedMs || 0) + ' ms)</span>';
			body.innerHTML = '';
			return;
		}
		const cls = statusClass(res.status);
		let head = '<span class="status-code ' + cls + '">' + res.status + '</span> ' + escapeHtml(res.statusText || '') + ' <span style="opacity:0.6">\u00b7 ' + res.elapsedMs + ' ms \u00b7 ' + formatBytes(res.size) + '</span>';
		if (res.truncated) head += '<div class="warn">Response truncated at 10 MB.</div>';
		status.innerHTML = head;
		(res.headers || []).forEach(h => {
			const tr = document.createElement('tr');
			const k = document.createElement('td'); k.className = 'k'; k.textContent = h.key;
			const v = document.createElement('td'); v.textContent = h.value;
			tr.appendChild(k); tr.appendChild(v); hdrs.appendChild(tr);
		});
		const ctHeader = (res.headers || []).find(h => /^content-type$/i.test(h.key));
		const isJson = ctHeader && /json/i.test(ctHeader.value);
		if (isJson || looksLikeJson(res.body)) {
			body.innerHTML = highlightJson(res.body);
		} else {
			body.textContent = res.body;
		}
	}

	function looksLikeJson(t) {
		if (!t) return false;
		const s = t.trim();
		return (s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'));
	}

	function formatBytes(n) {
		if (!n && n !== 0) return '?';
		if (n < 1024) return n + ' B';
		if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
		return (n / 1024 / 1024).toFixed(2) + ' MB';
	}

	function onAuthChange() {
		const t = el('authType').value;
		const a = el('authA'), b = el('authB');
		if (t === 'bearer') { a.placeholder = 'token (supports {{VAR}})'; a.style.display = ''; b.style.display = 'none'; }
		else if (t === 'basic') { a.placeholder = 'username'; b.placeholder = 'password'; a.style.display = ''; b.style.display = ''; }
		else { a.style.display = 'none'; b.style.display = 'none'; }
	}

	// === Event wiring ===
	document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => {
		document.querySelectorAll('.tab').forEach(x => x.classList.toggle('active', x === t));
		el('p-request').style.display = t.dataset.tab === 'request' ? 'block' : 'none';
		el('p-response').style.display = t.dataset.tab === 'response' ? 'block' : 'none';
	}));
	el('addHeader').addEventListener('click', () => { headers.push({ key: '', value: '' }); renderHeaders(); });
	el('authType').addEventListener('change', onAuthChange);
	el('send').addEventListener('click', () => {
		vscode.postMessage({ type: 'send', request: currentRequest(), environment: el('env').value || undefined });
	});
	el('save').addEventListener('click', () => {
		vscode.postMessage({ type: 'saveCollection', request: currentRequest() });
	});
	el('new').addEventListener('click', () => vscode.postMessage({ type: 'newRequest' }));
	el('editEnv').addEventListener('click', () => vscode.postMessage({ type: 'editEnv' }));
	el('refresh').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
	el('env').addEventListener('change', () => vscode.postMessage({ type: 'selectEnv', name: el('env').value }));

	window.addEventListener('message', ev => {
		const msg = ev.data;
		switch (msg.type) {
			case 'init':
				collections = msg.collections || [];
				environments = msg.environments || [];
				renderCollections();
				renderEnvs(msg.activeEnv);
				if (msg.request) loadRequest(msg.request);
				break;
			case 'collections':
				collections = msg.collections || [];
				renderCollections();
				break;
			case 'loadRequest':
				loadRequest(msg.request);
				document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === 'request'));
				el('p-request').style.display = 'block';
				el('p-response').style.display = 'none';
				break;
			case 'response':
				renderResponse(msg);
				break;
			case 'error':
				alert(msg.message);
				break;
		}
	});

	// initial skeleton
	renderHeaders();
	onAuthChange();
	vscode.postMessage({ type: 'ready' });
})();
</script>
</body>
</html>`;
}

function makeNonce(): string {
	const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
	let out = '';
	for (let i = 0; i < 32; i++) {
		out += chars.charAt(Math.floor(Math.random() * chars.length));
	}
	return out;
}
