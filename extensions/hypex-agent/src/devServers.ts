/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hypex. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Lifecycle status of a detected dev server.
 */
export type DevServerStatus = 'stopped' | 'starting' | 'running' | 'error';

/**
 * Kind of graphical project engine detected. `undefined` means the entry is
 * a regular (web/CLI) dev server — keeps the field optional for b/c.
 */
export type GraphicalKind =
	| 'unity'
	| 'unreal'
	| 'godot'
	| 'pygame'
	| 'electron'
	| 'tauri'
	| 'love2d'
	| 'processing'
	| 'p5js';

/**
 * A detected dev server entry. One workspace folder may yield multiple
 * entries (e.g. many scripts from package.json).
 */
export interface DevServerEntry {
	readonly id: string;
	readonly name: string;
	readonly command: string;
	readonly cwd: string;
	readonly source: string; // e.g. 'package.json:dev', 'cargo', 'django', 'static'
	/** If set, this entry is a graphical/game project, not a web server. */
	readonly graphicalKind?: GraphicalKind;
	/** Engine version, main scene, detected main script — purely informational. */
	readonly extraInfo?: { engineVersion?: string; scene?: string; mainFile?: string };
	port?: number;
	status: DevServerStatus;
	error?: string;
	/** Child process, only when spawned (not when launched in a Terminal). */
	proc?: cp.ChildProcess;
	/** Terminal created for visible stdout, when using vscode terminal. */
	terminal?: vscode.Terminal;
	/** Recent lines of captured stdout (spawned mode). Bounded ring. */
	logs: string[];
}

const MAX_LOG_LINES = 500;

const PORT_PATTERNS: RegExp[] = [
	/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)[:]([0-9]{2,5})/i,
	/listening (?:on|at)[^0-9]*([0-9]{2,5})/i,
	/ready.*?(?:port|on)[^0-9]*([0-9]{2,5})/i,
	/\bport[^0-9]{1,5}([0-9]{2,5})/i,
	/\b:([0-9]{2,5})\b/
];

function extractPort(line: string): number | undefined {
	for (const re of PORT_PATTERNS) {
		const m = line.match(re);
		if (m) {
			const p = parseInt(m[1], 10);
			if (p >= 1024 && p <= 65535) {
				return p;
			}
		}
	}
	return undefined;
}

/**
 * Manages detection + lifecycle of dev servers for the current workspace.
 * Zero external dependencies; uses node's child_process + vscode terminals.
 */
export class DevServerManager implements vscode.Disposable {
	private readonly _onDidChange = new vscode.EventEmitter<void>();
	readonly onDidChange = this._onDidChange.event;

	private readonly entries = new Map<string, DevServerEntry>();
	private readonly disposables: vscode.Disposable[] = [];

	constructor() {
		// If a user closes a terminal we spawned into, mark the server as stopped.
		this.disposables.push(
			vscode.window.onDidCloseTerminal(term => {
				for (const e of this.entries.values()) {
					if (e.terminal === term && e.status === 'running') {
						e.status = 'stopped';
						e.terminal = undefined;
						this._onDidChange.fire();
					}
				}
			})
		);
	}

	list(): DevServerEntry[] {
		return Array.from(this.entries.values()).sort((a, b) => a.name.localeCompare(b.name));
	}

	get(id: string): DevServerEntry | undefined {
		return this.entries.get(id);
	}

	/**
	 * Scan every workspace folder for detectable dev servers.
	 * Preserves existing entries that are currently running (matched by id).
	 */
	async scan(): Promise<void> {
		const folders = vscode.workspace.workspaceFolders ?? [];
		const found = new Map<string, DevServerEntry>();
		for (const folder of folders) {
			await this.scanFolder(folder.uri.fsPath, found);
		}

		// Keep running entries even if detection changed.
		for (const [id, existing] of this.entries) {
			if (existing.status === 'running' || existing.status === 'starting') {
				if (!found.has(id)) {
					found.set(id, existing);
				} else {
					// preserve proc/terminal/logs/status on the freshly detected entry
					const fresh = found.get(id)!;
					fresh.status = existing.status;
					fresh.port = existing.port ?? fresh.port;
					fresh.proc = existing.proc;
					fresh.terminal = existing.terminal;
					fresh.logs = existing.logs;
				}
			}
		}

		this.entries.clear();
		for (const [id, e] of found) {
			this.entries.set(id, e);
		}
		this._onDidChange.fire();
	}

	private async scanFolder(root: string, out: Map<string, DevServerEntry>): Promise<void> {
		const add = (e: DevServerEntry): void => {
			if (!out.has(e.id)) {
				out.set(e.id, e);
			}
		};
		const folderLabel = path.basename(root);

		// package.json -> scripts matching dev|start|serve|watch
		const pkgPath = path.join(root, 'package.json');
		if (fileExists(pkgPath)) {
			try {
				const raw = await fs.promises.readFile(pkgPath, 'utf8');
				const pkg = JSON.parse(raw) as { scripts?: Record<string, string>; name?: string };
				const scripts = pkg.scripts ?? {};
				for (const scriptName of Object.keys(scripts)) {
					if (/^(dev|start|serve|watch|preview)(:|$)/i.test(scriptName)) {
						add({
							id: `${root}::npm:${scriptName}`,
							name: `${folderLabel}: npm run ${scriptName}`,
							command: pickNpmRunner(scripts[scriptName]) + ` run ${scriptName}`,
							cwd: root,
							source: `package.json:${scriptName}`,
							status: 'stopped',
							logs: []
						});
					}
				}
			} catch {
				// bad json — skip silently
			}
		}

		// Cargo.toml
		if (fileExists(path.join(root, 'Cargo.toml'))) {
			add({
				id: `${root}::cargo:run`,
				name: `${folderLabel}: cargo run`,
				command: 'cargo run',
				cwd: root,
				source: 'Cargo.toml',
				status: 'stopped',
				logs: []
			});
		}

		// Django manage.py
		if (fileExists(path.join(root, 'manage.py'))) {
			add({
				id: `${root}::django:runserver`,
				name: `${folderLabel}: manage.py runserver`,
				command: 'python manage.py runserver',
				cwd: root,
				source: 'manage.py',
				status: 'stopped',
				logs: []
			});
		}

		// requirements.txt + app.py / main.py
		if (fileExists(path.join(root, 'requirements.txt'))) {
			for (const name of ['app.py', 'main.py', 'server.py']) {
				if (fileExists(path.join(root, name))) {
					add({
						id: `${root}::python:${name}`,
						name: `${folderLabel}: python ${name}`,
						command: `python ${name}`,
						cwd: root,
						source: name,
						status: 'stopped',
						logs: []
					});
					break;
				}
			}
		}

		// index.html at root -> static server
		if (fileExists(path.join(root, 'index.html')) && !fileExists(path.join(root, 'package.json'))) {
			add({
				id: `${root}::static:8000`,
				name: `${folderLabel}: static (python http.server)`,
				command: 'python -m http.server 8000',
				cwd: root,
				source: 'index.html',
				status: 'stopped',
				logs: []
			});
		}

		// Astro: astro.config.{mjs,js,ts,cjs}
		if (['astro.config.mjs', 'astro.config.js', 'astro.config.ts', 'astro.config.cjs']
			.some(f => fileExists(path.join(root, f)))) {
			add({
				id: `${root}::astro:dev`,
				name: `${folderLabel}: astro dev`,
				command: 'npm run dev',
				cwd: root,
				source: 'astro.config',
				status: 'stopped',
				logs: []
			});
		}

		// Next.js: next.config.{js,mjs,ts}
		if (['next.config.js', 'next.config.mjs', 'next.config.ts']
			.some(f => fileExists(path.join(root, f)))) {
			add({
				id: `${root}::next:dev`,
				name: `${folderLabel}: next dev`,
				command: 'npm run dev',
				cwd: root,
				source: 'next.config',
				status: 'stopped',
				logs: []
			});
		}

		// ---- Graphical / game projects ----
		await this.scanGraphicalFolder(root, folderLabel, add);
	}

	/**
	 * Detect graphical / game-engine projects. Purely file-pattern based —
	 * we never spawn anything here (version checks etc. happen lazily).
	 */
	private async scanGraphicalFolder(
		root: string,
		folderLabel: string,
		add: (e: DevServerEntry) => void
	): Promise<void> {
		const cfg = vscode.workspace.getConfiguration('hypex');

		// ---- Unreal Engine: *.uproject ----
		const uproject = findFirstByExt(root, '.uproject');
		if (uproject) {
			const unrealPath = cfg.get<string>('graphical.unrealPath', '') || '';
			const editor = unrealPath
				? `"${path.join(unrealPath, 'Engine', 'Binaries', 'Win64', 'UnrealEditor.exe')}" "${uproject}"`
				: `UnrealEditor "${uproject}"`;
			add({
				id: `${root}::unreal:${path.basename(uproject)}`,
				name: `${folderLabel}: Unreal — ${path.basename(uproject, '.uproject')}`,
				command: editor,
				cwd: root,
				source: path.basename(uproject),
				graphicalKind: 'unreal',
				extraInfo: { mainFile: uproject },
				status: 'stopped',
				logs: []
			});
		}

		// ---- Unity: Assets/ + ProjectSettings/ProjectVersion.txt ----
		const projectVersionTxt = path.join(root, 'ProjectSettings', 'ProjectVersion.txt');
		if (dirExists(path.join(root, 'Assets')) && fileExists(projectVersionTxt)) {
			const engineVersion = readUnityVersion(projectVersionTxt);
			const unityPath = cfg.get<string>('graphical.unityPath', '') || '';
			const exe = unityPath
				? unityPath
				: engineVersion
					? `C:\\Program Files\\Unity\\Hub\\Editor\\${engineVersion}\\Editor\\Unity.exe`
					: 'Unity.exe';
			add({
				id: `${root}::unity`,
				name: `${folderLabel}: Unity${engineVersion ? ` (${engineVersion})` : ''}`,
				command: `"${exe}" -projectPath "${root}"`,
				cwd: root,
				source: 'ProjectSettings/ProjectVersion.txt',
				graphicalKind: 'unity',
				extraInfo: { engineVersion },
				status: 'stopped',
				logs: []
			});
		}

		// ---- Godot: project.godot ----
		if (fileExists(path.join(root, 'project.godot'))) {
			const godot = cfg.get<string>('graphical.godotPath', 'godot') || 'godot';
			add({
				id: `${root}::godot`,
				name: `${folderLabel}: Godot`,
				command: `${godot} --editor --path "${root}"`,
				cwd: root,
				source: 'project.godot',
				graphicalKind: 'godot',
				status: 'stopped',
				logs: []
			});
		}

		// ---- Love2D: main.lua + conf.lua ----
		if (fileExists(path.join(root, 'main.lua')) && fileExists(path.join(root, 'conf.lua'))) {
			add({
				id: `${root}::love2d`,
				name: `${folderLabel}: Love2D`,
				command: `love "${root}"`,
				cwd: root,
				source: 'main.lua + conf.lua',
				graphicalKind: 'love2d',
				status: 'stopped',
				logs: []
			});
		}

		// ---- Tauri: src-tauri/ OR tauri.conf.json ----
		if (dirExists(path.join(root, 'src-tauri')) || fileExists(path.join(root, 'tauri.conf.json'))) {
			add({
				id: `${root}::tauri:dev`,
				name: `${folderLabel}: Tauri dev`,
				command: fileExists(path.join(root, 'package.json')) ? 'npm run tauri dev' : 'cargo tauri dev',
				cwd: root,
				source: 'src-tauri/',
				graphicalKind: 'tauri',
				status: 'stopped',
				logs: []
			});
		}

		// ---- Electron: package.json has "electron" dep ----
		const pkgPath = path.join(root, 'package.json');
		if (fileExists(pkgPath)) {
			try {
				const raw = await fs.promises.readFile(pkgPath, 'utf8');
				const pkg = JSON.parse(raw) as {
					scripts?: Record<string, string>;
					dependencies?: Record<string, string>;
					devDependencies?: Record<string, string>;
				};
				const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
				if ('electron' in deps) {
					const hasScript = pkg.scripts && ('electron' in pkg.scripts || 'start' in pkg.scripts);
					add({
						id: `${root}::electron`,
						name: `${folderLabel}: Electron`,
						command: hasScript && pkg.scripts && 'electron' in pkg.scripts
							? 'npm run electron'
							: 'npx electron .',
						cwd: root,
						source: 'package.json:electron',
						graphicalKind: 'electron',
						status: 'stopped',
						logs: []
					});
				}
			} catch {
				// bad json — skip silently
			}
		}

		// ---- pygame: requirements.txt contains "pygame" OR py file imports pygame ----
		const pygameMain = detectPygameMain(root);
		if (pygameMain) {
			add({
				id: `${root}::pygame:${path.basename(pygameMain)}`,
				name: `${folderLabel}: pygame — ${path.basename(pygameMain)}`,
				command: `python "${pygameMain}"`,
				cwd: root,
				source: 'pygame',
				graphicalKind: 'pygame',
				extraInfo: { mainFile: pygameMain },
				status: 'stopped',
				logs: []
			});
		}

		// ---- p5.js / Processing ----
		const sketchJs = path.join(root, 'sketch.js');
		if (fileExists(sketchJs)) {
			// p5.js — usually paired with index.html. Launch via static server.
			add({
				id: `${root}::p5js`,
				name: `${folderLabel}: p5.js sketch`,
				command: 'python -m http.server 8000',
				cwd: root,
				source: 'sketch.js',
				graphicalKind: 'p5js',
				extraInfo: { mainFile: sketchJs },
				status: 'stopped',
				logs: []
			});
		}
		const pde = findFirstByExt(root, '.pde');
		if (pde) {
			add({
				id: `${root}::processing:${path.basename(pde)}`,
				name: `${folderLabel}: Processing — ${path.basename(pde, '.pde')}`,
				command: `processing-java --sketch="${root}" --run`,
				cwd: root,
				source: path.basename(pde),
				graphicalKind: 'processing',
				extraInfo: { mainFile: pde },
				status: 'stopped',
				logs: []
			});
		}
	}

	/**
	 * Start an entry. Never called implicitly — only as a result of a user click
	 * or an explicit command. Uses a spawned child process so we can capture
	 * stdout and detect the port.
	 */
	async start(id: string): Promise<void> {
		const entry = this.entries.get(id);
		if (!entry) {
			return;
		}
		if (entry.status === 'running' || entry.status === 'starting') {
			return;
		}
		entry.logs = [];
		entry.status = 'starting';
		entry.error = undefined;
		entry.port = undefined;
		this._onDidChange.fire();

		try {
			// Use a shell so things like "npm run dev" work cross-platform.
			const proc = cp.spawn(entry.command, {
				cwd: entry.cwd,
				shell: true,
				env: process.env,
				windowsHide: true
			});
			entry.proc = proc;
			entry.status = 'running';

			const timeoutMs = vscode.workspace
				.getConfiguration('hypex')
				.get<number>('devservers.portScanTimeoutMs', 15000);
			const portDeadline = Date.now() + Math.max(1000, timeoutMs);

			const onData = (buf: Buffer): void => {
				const text = buf.toString();
				for (const line of text.split(/\r?\n/)) {
					if (!line) {
						continue;
					}
					entry.logs.push(line);
					if (entry.logs.length > MAX_LOG_LINES) {
						entry.logs.splice(0, entry.logs.length - MAX_LOG_LINES);
					}
					if (entry.port === undefined && Date.now() < portDeadline) {
						const p = extractPort(line);
						if (p) {
							entry.port = p;
							this._onDidChange.fire();
						}
					}
				}
			};
			proc.stdout?.on('data', onData);
			proc.stderr?.on('data', onData);

			proc.on('error', err => {
				entry.status = 'error';
				entry.error = err.message;
				entry.proc = undefined;
				this._onDidChange.fire();
			});
			proc.on('exit', code => {
				if (entry.status === 'running' || entry.status === 'starting') {
					if (code && code !== 0) {
						entry.status = 'error';
						entry.error = `exit ${code}`;
					} else {
						entry.status = 'stopped';
					}
				}
				entry.proc = undefined;
				this._onDidChange.fire();
			});

			this._onDidChange.fire();
		} catch (e) {
			entry.status = 'error';
			entry.error = (e as Error).message;
			this._onDidChange.fire();
		}
	}

	async stop(id: string): Promise<void> {
		const entry = this.entries.get(id);
		if (!entry) {
			return;
		}
		if (entry.proc && !entry.proc.killed) {
			try {
				if (process.platform === 'win32') {
					// Kill the whole process tree on Windows; npm spawns child nodes.
					cp.exec(`taskkill /pid ${entry.proc.pid} /T /F`);
				} else {
					entry.proc.kill('SIGTERM');
				}
			} catch (e) {
				entry.error = (e as Error).message;
			}
		}
		if (entry.terminal) {
			entry.terminal.dispose();
			entry.terminal = undefined;
		}
		entry.status = 'stopped';
		entry.proc = undefined;
		this._onDidChange.fire();
	}

	async restart(id: string): Promise<void> {
		await this.stop(id);
		// Brief gap to let the process tear down.
		await new Promise(r => setTimeout(r, 250));
		await this.start(id);
	}

	async stopAll(): Promise<void> {
		for (const id of Array.from(this.entries.keys())) {
			await this.stop(id);
		}
	}

	/** Show captured logs for a server in an output channel. */
	showLogs(id: string): void {
		const entry = this.entries.get(id);
		if (!entry) {
			return;
		}
		const channel = vscode.window.createOutputChannel(`Hypex DevServer: ${entry.name}`);
		for (const line of entry.logs) {
			channel.appendLine(line);
		}
		channel.show(true);
	}

	dispose(): void {
		// Fire and forget — no await in dispose.
		void this.stopAll();
		for (const d of this.disposables) {
			try { d.dispose(); } catch { /* ignore */ }
		}
		this._onDidChange.dispose();
	}
}

function fileExists(p: string): boolean {
	try {
		return fs.statSync(p).isFile();
	} catch {
		return false;
	}
}

function dirExists(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

/** Find first top-level file with the given extension (e.g. '.uproject'). */
function findFirstByExt(root: string, ext: string): string | null {
	try {
		const entries = fs.readdirSync(root);
		for (const name of entries) {
			if (name.toLowerCase().endsWith(ext.toLowerCase())) {
				const full = path.join(root, name);
				if (fileExists(full)) {
					return full;
				}
			}
		}
	} catch {
		// unreadable dir
	}
	return null;
}

/** Parse ProjectSettings/ProjectVersion.txt to recover the m_EditorVersion. */
function readUnityVersion(versionTxt: string): string | undefined {
	try {
		const raw = fs.readFileSync(versionTxt, 'utf8');
		const m = raw.match(/m_EditorVersion:\s*(\S+)/);
		return m?.[1];
	} catch {
		return undefined;
	}
}

/**
 * Walk top-level .py files; return the first one that looks like a pygame
 * entry point (import pygame + pygame.init() or pygame.display.set_mode).
 * Falls back to main.py if requirements.txt lists pygame.
 */
function detectPygameMain(root: string): string | null {
	let requirementsMentionsPygame = false;
	const req = path.join(root, 'requirements.txt');
	if (fileExists(req)) {
		try {
			const raw = fs.readFileSync(req, 'utf8');
			if (/\bpygame\b/i.test(raw)) {
				requirementsMentionsPygame = true;
			}
		} catch {
			// unreadable — ignore
		}
	}
	let best: string | null = null;
	try {
		const entries = fs.readdirSync(root);
		for (const name of entries) {
			if (!name.toLowerCase().endsWith('.py')) {
				continue;
			}
			const full = path.join(root, name);
			if (!fileExists(full)) {
				continue;
			}
			try {
				const raw = fs.readFileSync(full, 'utf8');
				if (!/\bimport\s+pygame\b/.test(raw) && !/\bfrom\s+pygame\b/.test(raw)) {
					continue;
				}
				if (/pygame\.init\s*\(/.test(raw) || /pygame\.display\.set_mode\s*\(/.test(raw)) {
					return full;
				}
				if (!best) {
					best = full;
				}
			} catch {
				// unreadable file
			}
		}
	} catch {
		// unreadable dir
	}
	if (best) {
		return best;
	}
	if (requirementsMentionsPygame) {
		for (const candidate of ['main.py', 'game.py', 'app.py']) {
			const full = path.join(root, candidate);
			if (fileExists(full)) {
				return full;
			}
		}
	}
	return null;
}

/**
 * npm vs yarn vs pnpm: pick based on lockfile presence. We only detect; we
 * never mutate lockfiles. Falls back to npm.
 */
function pickNpmRunner(_script: string): string {
	// A future improvement: look at workspace lockfiles. For now stick to npm.
	return 'npm';
}

/* ------------------------------------------------------------------ */
/*                        Tree view + commands                         */
/* ------------------------------------------------------------------ */

/**
 * Section header (Web Servers / Graphical Projects) — a group root that
 * expands to contain actual entry items.
 */
class DevServerSectionItem extends vscode.TreeItem {
	constructor(public readonly section: 'web' | 'graphical') {
		super(
			section === 'web' ? 'Web Servers' : 'Graphical Projects',
			vscode.TreeItemCollapsibleState.Expanded
		);
		this.iconPath = new vscode.ThemeIcon(section === 'web' ? 'server' : 'game');
		this.contextValue = `devserver-section:${section}`;
	}
}

type DevServerTreeNode = DevServerTreeItem | DevServerSectionItem | vscode.TreeItem;

class DevServerTreeItem extends vscode.TreeItem {
	constructor(public readonly entry: DevServerEntry) {
		super(entry.name, vscode.TreeItemCollapsibleState.None);
		const portLabel = entry.port !== undefined ? ` :${entry.port}` : '';
		this.description = `${entry.status}${portLabel}`;
		this.tooltip = tooltipFor(entry);
		this.iconPath = entry.graphicalKind
			? iconForGraphical(entry.graphicalKind, entry.status)
			: iconFor(entry.status);
		this.contextValue = `devserver:${entry.status}${entry.port !== undefined ? ':port' : ''}${entry.graphicalKind ? `:graphical:${entry.graphicalKind}` : ''}`;
		this.command = {
			command: 'hypex-agent.devservers.toggle',
			title: 'Toggle dev server',
			arguments: [entry.id]
		};
	}
}

function tooltipFor(e: DevServerEntry): vscode.MarkdownString {
	const md = new vscode.MarkdownString(undefined, true);
	md.appendMarkdown(`**${e.name}**\n\n`);
	md.appendMarkdown(`Status: \`${e.status}\`\n\n`);
	md.appendMarkdown(`Source: ${e.source}\n\n`);
	if (e.graphicalKind) {
		md.appendMarkdown(`Engine: \`${e.graphicalKind}\`\n\n`);
		if (e.extraInfo?.engineVersion) {
			md.appendMarkdown(`Version: ${e.extraInfo.engineVersion}\n\n`);
		}
		if (e.extraInfo?.mainFile) {
			md.appendMarkdown(`Main: \`${e.extraInfo.mainFile}\`\n\n`);
		}
	}
	md.appendMarkdown(`\`\`\`\n${e.command}\n\`\`\`\n\n`);
	md.appendMarkdown(`cwd: \`${e.cwd}\`\n\n`);
	if (e.port !== undefined) {
		md.appendMarkdown(`Port: ${e.port}\n\n`);
	}
	if (e.error) {
		md.appendMarkdown(`Error: ${e.error}`);
	}
	return md;
}

/**
 * Per-engine icon. Uses VS Code codicons (we don't ship emoji icons into
 * tree items — stays consistent with the rest of the workbench).
 */
function iconForGraphical(kind: GraphicalKind, status: DevServerStatus): vscode.ThemeIcon {
	if (status === 'running' || status === 'starting') {
		return iconFor(status);
	}
	// Codicon mapping — closest semantic icon per engine.
	const byKind: Record<GraphicalKind, string> = {
		unity: 'game',
		unreal: 'zap',
		godot: 'symbol-color',
		pygame: 'snake',
		electron: 'window',
		tauri: 'rocket',
		love2d: 'heart',
		processing: 'symbol-method',
		p5js: 'symbol-method'
	};
	return new vscode.ThemeIcon(byKind[kind] ?? 'game');
}

function iconFor(status: DevServerStatus): vscode.ThemeIcon {
	switch (status) {
		case 'running':
			return new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor('testing.iconPassed'));
		case 'starting':
			return new vscode.ThemeIcon('loading~spin');
		case 'error':
			return new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor('testing.iconFailed'));
		case 'stopped':
		default:
			return new vscode.ThemeIcon('circle-outline', new vscode.ThemeColor('disabledForeground'));
	}
}

/**
 * Tree provider backing the "Dev Servers" sidebar entry. Groups entries
 * into "Web Servers" and "Graphical Projects" sections.
 */
export class DevServersTreeProvider implements vscode.TreeDataProvider<DevServerTreeNode> {
	private _onDidChangeTreeData = new vscode.EventEmitter<DevServerTreeNode | undefined | void>();
	readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

	constructor(private readonly manager: DevServerManager) {
		manager.onDidChange(() => this._onDidChangeTreeData.fire());
	}

	getTreeItem(element: DevServerTreeNode): vscode.TreeItem {
		return element;
	}

	getChildren(element?: DevServerTreeNode): DevServerTreeNode[] {
		const list = this.manager.list();
		// Section children ------------------------------------------------
		if (element instanceof DevServerSectionItem) {
			const entries = element.section === 'web'
				? list.filter(e => !e.graphicalKind)
				: list.filter(e => !!e.graphicalKind);
			if (entries.length === 0) {
				const empty = new vscode.TreeItem(
					element.section === 'web' ? 'No web servers detected' : 'No graphical projects detected',
					vscode.TreeItemCollapsibleState.None
				);
				empty.iconPath = new vscode.ThemeIcon('dash');
				return [empty];
			}
			return entries.map(e => new DevServerTreeItem(e));
		}

		// Root -----------------------------------------------------------
		if (list.length === 0) {
			const empty = new vscode.TreeItem('No dev servers detected', vscode.TreeItemCollapsibleState.None);
			empty.description = 'Click refresh to scan';
			empty.iconPath = new vscode.ThemeIcon('search');
			empty.command = {
				command: 'hypex-agent.devservers.refresh',
				title: 'Refresh'
			};
			return [empty];
		}
		return [
			new DevServerSectionItem('web'),
			new DevServerSectionItem('graphical')
		];
	}
}

/**
 * Register the tree view + commands. Returns a disposable that tears
 * everything down (including running servers) on extension shutdown.
 */
export function registerDevServers(_context: vscode.ExtensionContext): vscode.Disposable {
	const manager = new DevServerManager();
	const treeProvider = new DevServersTreeProvider(manager);
	const disposables: vscode.Disposable[] = [manager];

	disposables.push(
		vscode.window.registerTreeDataProvider('hypex-agent.devservers', treeProvider)
	);

	// Initial scan if autoScan is on. We never auto-START — that's what
	// the rule says: no implicit launches.
	const cfg = vscode.workspace.getConfiguration('hypex');
	if (cfg.get<boolean>('devservers.autoScan', true)) {
		void manager.scan();
	}

	disposables.push(
		vscode.commands.registerCommand('hypex-agent.devservers.refresh', () => manager.scan())
	);

	disposables.push(
		vscode.commands.registerCommand('hypex-agent.devservers.start', async (arg?: string | DevServerTreeItem) => {
			const id = typeof arg === 'string' ? arg : arg?.entry.id;
			if (id) {
				return manager.start(id);
			}
			// No arg -> QuickPick
			const items = manager.list().filter(e => e.status !== 'running');
			if (items.length === 0) {
				vscode.window.showInformationMessage('No stopped dev servers to start.');
				return;
			}
			const picked = await vscode.window.showQuickPick(
				items.map(e => ({ label: e.name, description: e.command, id: e.id })),
				{ placeHolder: 'Select a dev server to start' }
			);
			if (picked) {
				return manager.start(picked.id);
			}
		})
	);

	disposables.push(
		vscode.commands.registerCommand('hypex-agent.devservers.stop', async (arg?: string | DevServerTreeItem) => {
			const id = typeof arg === 'string' ? arg : arg?.entry.id;
			if (id) {
				return manager.stop(id);
			}
		})
	);

	disposables.push(
		vscode.commands.registerCommand('hypex-agent.devservers.restart', async (arg?: string | DevServerTreeItem) => {
			const id = typeof arg === 'string' ? arg : arg?.entry.id;
			if (id) {
				return manager.restart(id);
			}
		})
	);

	disposables.push(
		vscode.commands.registerCommand('hypex-agent.devservers.stopAll', () => manager.stopAll())
	);

	disposables.push(
		vscode.commands.registerCommand('hypex-agent.devservers.openInBrowser', async (arg?: string | DevServerTreeItem) => {
			const id = typeof arg === 'string' ? arg : arg?.entry.id;
			if (!id) {
				return;
			}
			const entry = manager.get(id);
			if (!entry?.port) {
				vscode.window.showInformationMessage('No port detected yet for this server.');
				return;
			}
			await vscode.env.openExternal(vscode.Uri.parse(`http://localhost:${entry.port}`));
		})
	);

	disposables.push(
		vscode.commands.registerCommand('hypex-agent.devservers.viewLogs', (arg?: string | DevServerTreeItem) => {
			const id = typeof arg === 'string' ? arg : arg?.entry.id;
			if (id) {
				manager.showLogs(id);
			}
		})
	);

	disposables.push(
		vscode.commands.registerCommand('hypex-agent.devservers.toggle', async (id: string) => {
			const entry = manager.get(id);
			if (!entry) {
				return;
			}
			if (entry.status === 'running' || entry.status === 'starting') {
				await manager.stop(id);
			} else {
				await manager.start(id);
			}
		})
	);

	// ----- Graphical project commands -------------------------------------
	disposables.push(
		vscode.commands.registerCommand('hypex-agent.graphical.detect', async () => {
			await manager.scan();
			const graphical = manager.list().filter(e => !!e.graphicalKind);
			vscode.window.showInformationMessage(
				graphical.length === 0
					? 'No graphical/game projects detected in this workspace.'
					: `Detected ${graphical.length} graphical project(s): ${graphical.map(g => g.graphicalKind).join(', ')}`
			);
		})
	);

	disposables.push(
		vscode.commands.registerCommand('hypex-agent.graphical.launch', async () => {
			const graphical = manager.list().filter(e => !!e.graphicalKind && e.status !== 'running');
			if (graphical.length === 0) {
				vscode.window.showInformationMessage('No graphical projects to launch.');
				return;
			}
			const picked = await vscode.window.showQuickPick(
				graphical.map(e => ({
					label: e.name,
					description: e.graphicalKind,
					detail: e.command,
					id: e.id
				})),
				{ placeHolder: 'Launch a graphical project' }
			);
			if (picked) {
				await manager.start(picked.id);
			}
		})
	);

	disposables.push(
		vscode.commands.registerCommand('hypex-agent.graphical.openInEditor', async (arg?: string | DevServerTreeItem) => {
			let id = typeof arg === 'string' ? arg : arg?.entry.id;
			if (!id) {
				const editable = manager.list().filter(e =>
					e.graphicalKind === 'unity' || e.graphicalKind === 'unreal' || e.graphicalKind === 'godot'
				);
				if (editable.length === 0) {
					vscode.window.showInformationMessage('No Unity / Unreal / Godot project detected.');
					return;
				}
				const picked = await vscode.window.showQuickPick(
					editable.map(e => ({ label: e.name, description: e.graphicalKind, id: e.id })),
					{ placeHolder: 'Open native editor for...' }
				);
				if (!picked) {
					return;
				}
				id = picked.id;
			}
			// Launching with the default command already opens the native editor
			// for Unity / Unreal / Godot.
			await manager.start(id);
		})
	);

	// Rescan on folder changes.
	disposables.push(
		vscode.workspace.onDidChangeWorkspaceFolders(() => void manager.scan())
	);

	return {
		dispose(): void {
			for (const d of disposables) {
				try { d.dispose(); } catch { /* ignore */ }
			}
		}
	};
}
