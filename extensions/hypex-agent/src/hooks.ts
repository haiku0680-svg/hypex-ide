/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Agent Hooks — user-defined rules in `.hypex/hooks/*.md` that automatically
 * trigger the agent on file events (save, create, delete, commit, run).
 *
 * Safety model:
 *  - Hooks require user approval before executing tool calls by default
 *    (controlled by `hypex.hooks.requireApproval`).
 *  - `run_command` is NEVER auto-approved, even when `autoApprove: true` is
 *    set in the hook frontmatter (extra hard guard).
 *  - Anti-loop: at most 3 back-to-back invocations of the same hook in a
 *    rolling 10s window → the hook is auto-disabled for the session.
 *  - Throttle: at most 1 invocation per hook per 5s.
 *  - Pause-all emergency stop via command.
 */

import * as vscode from 'vscode';
import * as path from 'path';
import { parseFrontmatter, matchesGlob } from './steering';

const HOOKS_DIR = '.hypex/hooks';

type HookEvent = 'onSave' | 'onCreate' | 'onDelete' | 'onCommit' | 'onCommandRun';

const VALID_EVENTS: ReadonlySet<string> = new Set([
	'onSave', 'onCreate', 'onDelete', 'onCommit', 'onCommandRun'
]);

interface Hook {
	name: string;
	event: HookEvent;
	matcher?: string;
	model?: string;
	autoApprove: boolean;
	body: string;
	sourcePath: string;
	enabled: boolean;
}

interface HookInvocation {
	at: number;
}

const THROTTLE_MS = 5_000;
const LOOP_WINDOW_MS = 10_000;
const LOOP_MAX_INVOCATIONS = 3;

let manager: HooksManager | undefined;

/**
 * Public entry point. Idempotent.
 */
export async function initHooks(context: vscode.ExtensionContext): Promise<HooksManager | undefined> {
	if (manager) return manager;
	manager = new HooksManager(context);
	await manager.init();
	context.subscriptions.push(manager);
	return manager;
}

export function getHooksManager(): HooksManager | undefined {
	return manager;
}

function workspaceRoot(): string | undefined {
	return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

export class HooksManager implements vscode.Disposable {
	private readonly context: vscode.ExtensionContext;
	private readonly hooks = new Map<string, Hook>();
	private readonly lastInvocation = new Map<string, number>();
	private readonly invocationHistory = new Map<string, HookInvocation[]>();
	private readonly disabledInSession = new Set<string>();
	private readonly disposables: vscode.Disposable[] = [];
	private readonly out: vscode.OutputChannel;
	private readonly statusItem: vscode.StatusBarItem;
	private watcher: vscode.FileSystemWatcher | undefined;
	private pausedAll = false;
	private running = 0;

	constructor(context: vscode.ExtensionContext) {
		this.context = context;
		this.out = vscode.window.createOutputChannel('Hypex Hooks');
		this.statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 96);
		this.statusItem.command = 'hypex-agent.hooks.list';
	}

	async init(): Promise<void> {
		await this.loadAll();
		this.registerWatcher();
		this.registerEventListeners();
		this.refreshStatusBar();
	}

	dispose(): void {
		for (const d of this.disposables) {
			try { d.dispose(); } catch { /* ignore */ }
		}
		this.disposables.length = 0;
		try { this.watcher?.dispose(); } catch { /* ignore */ }
		try { this.statusItem.dispose(); } catch { /* ignore */ }
		try { this.out.dispose(); } catch { /* ignore */ }
	}

	// ------------------------------------------------------------------ loading

	private async loadAll(): Promise<void> {
		this.hooks.clear();
		const root = workspaceRoot();
		if (!root) return;
		const dirUri = vscode.Uri.file(path.join(root, HOOKS_DIR));
		let entries: [string, vscode.FileType][];
		try {
			entries = await vscode.workspace.fs.readDirectory(dirUri);
		} catch {
			return;
		}
		for (const [name, type] of entries) {
			if (type !== vscode.FileType.File) continue;
			if (!name.toLowerCase().endsWith('.md')) continue;
			const uri = vscode.Uri.file(path.join(dirUri.fsPath, name));
			const hook = await this.readHook(uri);
			if (hook) this.hooks.set(uri.fsPath, hook);
		}
		this.log(`loaded ${this.hooks.size} hook(s)`);
	}

	private async readHook(uri: vscode.Uri): Promise<Hook | undefined> {
		try {
			const bytes = await vscode.workspace.fs.readFile(uri);
			const text = Buffer.from(bytes).toString('utf8');
			if (!text.trim()) return undefined;
			const parsed = parseFrontmatter(text);
			const data = parsed.data;
			const event = (data['event'] ?? '').trim() as HookEvent;
			if (!VALID_EVENTS.has(event)) {
				this.log(`skip ${uri.fsPath}: invalid or missing "event" (${event || '<empty>'})`);
				return undefined;
			}
			const fileBase = path.basename(uri.fsPath).replace(/\.md$/i, '');
			const autoApproveRaw = (data['autoapprove'] ?? data['auto_approve'] ?? 'false').trim().toLowerCase();
			const autoApprove = autoApproveRaw === 'true' || autoApproveRaw === '1' || autoApproveRaw === 'yes';
			return {
				name: (data['name'] || fileBase).trim(),
				event,
				matcher: data['matcher']?.trim() || undefined,
				model: data['model']?.trim() || undefined,
				autoApprove,
				body: parsed.body,
				sourcePath: uri.fsPath,
				enabled: true
			};
		} catch (e) {
			this.log(`read error ${uri.fsPath}: ${(e as Error).message}`);
			return undefined;
		}
	}

	private registerWatcher(): void {
		const root = workspaceRoot();
		if (!root) return;
		const pattern = new vscode.RelativePattern(root, `${HOOKS_DIR}/*.md`);
		this.watcher = vscode.workspace.createFileSystemWatcher(pattern);
		const reload = async (uri: vscode.Uri) => {
			const h = await this.readHook(uri);
			if (h) this.hooks.set(uri.fsPath, h);
			else this.hooks.delete(uri.fsPath);
			this.refreshStatusBar();
		};
		this.disposables.push(
			this.watcher,
			this.watcher.onDidCreate(reload),
			this.watcher.onDidChange(reload),
			this.watcher.onDidDelete(uri => {
				this.hooks.delete(uri.fsPath);
				this.refreshStatusBar();
			})
		);
	}

	// ------------------------------------------------------------ event listeners

	private registerEventListeners(): void {
		this.disposables.push(
			vscode.workspace.onDidSaveTextDocument(doc => {
				void this.dispatch('onSave', {
					filePath: doc.uri.fsPath,
					content: doc.getText()
				});
			})
		);

		this.disposables.push(
			vscode.workspace.onDidCreateFiles(e => {
				for (const uri of e.files) {
					void this.dispatch('onCreate', { filePath: uri.fsPath });
				}
			})
		);

		this.disposables.push(
			vscode.workspace.onDidDeleteFiles(e => {
				for (const uri of e.files) {
					void this.dispatch('onDelete', { filePath: uri.fsPath });
				}
			})
		);

		// onCommit: poll the Git extension API. Best-effort; if the git ext isn't
		// available, commit hooks simply stay inert.
		void this.registerGitCommitListener();

		// onCommandRun: terminal task end covers most "run a script" cases.
		this.disposables.push(
			vscode.tasks.onDidEndTask(e => {
				const name = e.execution.task.name;
				void this.dispatch('onCommandRun', {
					filePath: undefined,
					command: name
				});
			})
		);
	}

	private async registerGitCommitListener(): Promise<void> {
		try {
			const gitExt = vscode.extensions.getExtension<unknown>('vscode.git');
			if (!gitExt) return;
			const api = gitExt.isActive ? gitExt.exports : await gitExt.activate();
			const gitApi = (api as { getAPI?: (v: number) => unknown }).getAPI?.(1) as
				| { repositories: Array<{ state: { HEAD?: { commit?: string } }; rootUri: vscode.Uri; onDidRunGitStatus?(cb: () => void): vscode.Disposable; state$?: unknown }> }
				| undefined;
			if (!gitApi) return;
			for (const repo of gitApi.repositories) {
				let lastSha = repo.state.HEAD?.commit;
				// The git ext exposes onDidRunGitStatus which fires after each git op.
				const onStatus = (repo as unknown as { state: { onDidChange?(cb: () => void): vscode.Disposable } }).state.onDidChange;
				if (typeof onStatus === 'function') {
					const sub = onStatus.call(repo.state, () => {
						const sha = repo.state.HEAD?.commit;
						if (sha && sha !== lastSha) {
							lastSha = sha;
							void this.dispatch('onCommit', {
								filePath: repo.rootUri.fsPath,
								commitSha: sha
							});
						}
					});
					if (sub && typeof sub === 'object') this.disposables.push(sub);
				}
			}
		} catch (e) {
			this.log(`git commit listener setup failed: ${(e as Error).message}`);
		}
	}

	// ----------------------------------------------------------------- dispatch

	private async dispatch(
		event: HookEvent,
		ctx: { filePath?: string; content?: string; command?: string; commitSha?: string }
	): Promise<void> {
		const cfg = vscode.workspace.getConfiguration('hypex');
		if (!cfg.get<boolean>('hooks.enabled', true)) return;
		if (this.pausedAll) return;

		const root = workspaceRoot();
		const rel = ctx.filePath && root
			? path.relative(root, ctx.filePath).replace(/\\/g, '/')
			: undefined;

		for (const hook of this.hooks.values()) {
			if (!hook.enabled) continue;
			if (hook.event !== event) continue;
			if (this.disabledInSession.has(hook.sourcePath)) continue;

			// Matcher only applies to file-scoped events.
			if (hook.matcher && rel) {
				if (!matchesGlob(hook.matcher, rel)) continue;
			} else if (hook.matcher && !rel && (event === 'onSave' || event === 'onCreate' || event === 'onDelete')) {
				continue;
			}

			// Throttle.
			const now = Date.now();
			const last = this.lastInvocation.get(hook.sourcePath) ?? 0;
			if (now - last < THROTTLE_MS) {
				this.log(`throttled "${hook.name}" (${now - last}ms since last)`);
				continue;
			}

			// Loop detection.
			const history = this.invocationHistory.get(hook.sourcePath) ?? [];
			const recent = history.filter(i => now - i.at < LOOP_WINDOW_MS);
			if (recent.length >= LOOP_MAX_INVOCATIONS) {
				this.disabledInSession.add(hook.sourcePath);
				this.log(`LOOP DETECTED on "${hook.name}" — auto-disabled for this session (${recent.length} invocations in ${LOOP_WINDOW_MS}ms)`);
				void vscode.window.showWarningMessage(
					`Hypex Hooks: "${hook.name}" disabled (anti-loop). Open logs for details.`,
					'Open Logs'
				).then(a => { if (a === 'Open Logs') this.out.show(true); });
				continue;
			}

			recent.push({ at: now });
			this.invocationHistory.set(hook.sourcePath, recent);
			this.lastInvocation.set(hook.sourcePath, now);

			void this.runHook(hook, ctx);
		}
	}

	private async runHook(
		hook: Hook,
		ctx: { filePath?: string; content?: string; command?: string; commitSha?: string }
	): Promise<void> {
		this.running++;
		this.refreshStatusBar(hook.name);
		this.log(`▶ running "${hook.name}" (${hook.event})${ctx.filePath ? ` on ${ctx.filePath}` : ''}`);

		try {
			const [{ runAgent }, { createProvider }] = await Promise.all([
				import('./agent/agentLoop'),
				import('./providers/factory')
			]);
			const provider = await createProvider(this.context);
			if (!provider) {
				this.log(`  ✗ no provider available, skipped`);
				return;
			}

			const cfg = vscode.workspace.getConfiguration('hypex');
			const globalRequireApproval = cfg.get<boolean>('hooks.requireApproval', true);

			// Compute approval set. autoApprove (per-hook) merges the default
			// auto-approved reads + (optionally) write tools. run_command is
			// ALWAYS excluded, regardless of hook config.
			const baseAuto = cfg.get<string[]>('autoApproveTools', []);
			const autoApproveSet = new Set<string>(baseAuto);
			const effectiveAutoApprove = hook.autoApprove && !globalRequireApproval;
			if (effectiveAutoApprove) {
				autoApproveSet.add('write_file');
				autoApproveSet.add('edit_file');
				// run_command stays out — hard guard.
			}

			const prompt = this.buildPrompt(hook, ctx);

			let approvals = 0;
			let denials = 0;
			const onApproval = async (name: string, _args: Record<string, unknown>): Promise<boolean> => {
				// Hard guard: never auto-approve run_command.
				if (name === 'run_command') {
					const pick = await vscode.window.showWarningMessage(
						`Hook "${hook.name}" wants to run a command. Allow?`,
						{ modal: true }, 'Allow', 'Deny'
					);
					if (pick === 'Allow') { approvals++; return true; }
					denials++;
					return false;
				}
				if (effectiveAutoApprove && (name === 'write_file' || name === 'edit_file')) {
					approvals++;
					return true;
				}
				const pick = await vscode.window.showInformationMessage(
					`Hook "${hook.name}" wants to use "${name}". Allow?`,
					'Allow', 'Deny'
				);
				if (pick === 'Allow') { approvals++; return true; }
				denials++;
				return false;
			};

			const controller = new AbortController();
			// Safety: cap hook runtime at 2 minutes.
			const timeout = setTimeout(() => controller.abort(), 120_000);
			try {
				const runIter = runAgent({
					userMessage: prompt,
					history: [],
					provider,
					autoApprove: autoApproveSet,
					onApproval,
					signal: controller.signal,
					maxIterations: 8
				});
				for await (const ev of runIter) {
					if (ev.type === 'tool_start') {
						this.log(`  · tool: ${ev.toolName}`);
					} else if (ev.type === 'error') {
						this.log(`  ✗ error: ${ev.error}`);
					} else if (ev.type === 'done') {
						this.log(`  ✓ done (approvals: ${approvals}, denials: ${denials})`);
					}
				}
			} finally {
				clearTimeout(timeout);
			}
		} catch (e) {
			this.log(`  ✗ hook crashed: ${(e as Error).message}`);
		} finally {
			this.running--;
			this.refreshStatusBar();
		}
	}

	private buildPrompt(
		hook: Hook,
		ctx: { filePath?: string; content?: string; command?: string; commitSha?: string }
	): string {
		const lines: string[] = [];
		lines.push(`# Agent Hook: ${hook.name}`);
		lines.push(`Triggered by event: ${hook.event}`);
		if (ctx.filePath) lines.push(`File: ${ctx.filePath}`);
		if (ctx.command) lines.push(`Command: ${ctx.command}`);
		if (ctx.commitSha) lines.push(`Commit: ${ctx.commitSha}`);
		lines.push('');
		lines.push('## Instructions');
		lines.push(hook.body);
		if (ctx.content && ctx.content.length < 20_000) {
			lines.push('');
			lines.push('## Current file content');
			lines.push('```');
			lines.push(ctx.content);
			lines.push('```');
		}
		return lines.join('\n');
	}

	// ------------------------------------------------------------- UI / commands

	private refreshStatusBar(runningName?: string): void {
		const cfg = vscode.workspace.getConfiguration('hypex');
		if (!cfg.get<boolean>('hooks.enabled', true) || this.hooks.size === 0) {
			this.statusItem.hide();
			return;
		}
		if (this.pausedAll) {
			this.statusItem.text = '$(debug-pause) Hooks paused';
			this.statusItem.tooltip = 'All Hypex hooks are paused. Click to manage.';
			this.statusItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
		} else if (this.running > 0 || runningName) {
			this.statusItem.text = `$(gear~spin) Hook: ${runningName ?? 'running'}`;
			this.statusItem.tooltip = `Hypex hook in progress.`;
			this.statusItem.backgroundColor = undefined;
		} else {
			this.statusItem.text = `$(zap) ${this.hooks.size} hook${this.hooks.size === 1 ? '' : 's'}`;
			this.statusItem.tooltip = new vscode.MarkdownString(`**Hypex Agent Hooks**\n\n${this.hooks.size} hook(s) registered.\n\nClick to manage.`);
			this.statusItem.backgroundColor = undefined;
		}
		this.statusItem.show();
	}

	private log(msg: string): void {
		const stamp = new Date().toISOString();
		this.out.appendLine(`[${stamp}] ${msg}`);
	}

	showLogs(): void {
		this.out.show(true);
	}

	getAllHooks(): Hook[] {
		return [...this.hooks.values()].sort((a, b) => a.name.localeCompare(b.name));
	}

	toggleHook(sourcePath: string): void {
		const h = this.hooks.get(sourcePath);
		if (!h) return;
		h.enabled = !h.enabled;
		if (h.enabled) this.disabledInSession.delete(sourcePath);
		this.log(`hook "${h.name}" ${h.enabled ? 'enabled' : 'disabled'}`);
		this.refreshStatusBar();
	}

	pauseAll(): void {
		this.pausedAll = true;
		this.log('ALL HOOKS PAUSED');
		this.refreshStatusBar();
	}

	resumeAll(): void {
		this.pausedAll = false;
		this.log('hooks resumed');
		this.refreshStatusBar();
	}

	isPaused(): boolean {
		return this.pausedAll;
	}
}

// =========================================================== command handlers

export async function createHookCommand(): Promise<void> {
	const root = workspaceRoot();
	if (!root) {
		vscode.window.showWarningMessage('Hypex: open a workspace folder first.');
		return;
	}

	const eventPick = await vscode.window.showQuickPick(
		[
			{ label: 'onSave', description: 'When a file is saved', value: 'onSave' },
			{ label: 'onCreate', description: 'When a file is created', value: 'onCreate' },
			{ label: 'onDelete', description: 'When a file is deleted', value: 'onDelete' },
			{ label: 'onCommit', description: 'When a git commit lands', value: 'onCommit' },
			{ label: 'onCommandRun', description: 'When a VS Code task ends', value: 'onCommandRun' }
		],
		{ title: 'Hypex Hook: choose event' }
	);
	if (!eventPick) return;

	const name = await vscode.window.showInputBox({
		title: 'Hook name',
		prompt: 'Short descriptive name (e.g. "Update tests on save")',
		ignoreFocusOut: true
	});
	if (!name) return;

	let matcher = '';
	if (eventPick.value === 'onSave' || eventPick.value === 'onCreate' || eventPick.value === 'onDelete') {
		const mRaw = await vscode.window.showInputBox({
			title: 'File matcher (glob)',
			prompt: 'Example: **/*.ts — leave blank for all files',
			ignoreFocusOut: true
		});
		matcher = (mRaw ?? '').trim();
	}

	const slug = name
		.toLowerCase()
		.trim()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '') || 'hook';

	const dir = path.join(root, HOOKS_DIR);
	await vscode.workspace.fs.createDirectory(vscode.Uri.file(dir));
	const fileUri = vscode.Uri.file(path.join(dir, `${slug}.md`));

	try {
		await vscode.workspace.fs.stat(fileUri);
		vscode.window.showWarningMessage(`Hypex: ${slug}.md already exists.`);
	} catch {
		const template = `---
name: ${name}
event: ${eventPick.value}
${matcher ? `matcher: "${matcher}"\n` : ''}autoApprove: false
---

<!-- Describe what the agent should do when this hook fires.
     The triggering file path and (for onSave) the file content are passed as context. -->

When this hook fires, <describe the action>.
`;
		await vscode.workspace.fs.writeFile(fileUri, Buffer.from(template, 'utf8'));
	}

	const doc = await vscode.workspace.openTextDocument(fileUri);
	await vscode.window.showTextDocument(doc);
}

export async function listHooksCommand(): Promise<void> {
	const mgr = getHooksManager();
	if (!mgr) {
		vscode.window.showWarningMessage('Hypex: hooks manager not initialized.');
		return;
	}
	const hooks = mgr.getAllHooks();
	if (hooks.length === 0) {
		const action = await vscode.window.showInformationMessage(
			'No hooks defined. Create one?',
			'Create Hook'
		);
		if (action === 'Create Hook') {
			await vscode.commands.executeCommand('hypex-agent.hooks.create');
		}
		return;
	}

	const items: (vscode.QuickPickItem & { sourcePath: string; action: 'toggle' | 'open' })[] = [];
	for (const h of hooks) {
		items.push({
			label: `${h.enabled ? '$(check)' : '$(circle-slash)'} ${h.name}`,
			description: `${h.event}${h.matcher ? ` — ${h.matcher}` : ''}`,
			detail: `Click to toggle. ${h.sourcePath}`,
			sourcePath: h.sourcePath,
			action: 'toggle'
		});
	}
	items.push({
		label: '$(edit) Open hooks folder',
		description: '.hypex/hooks/',
		sourcePath: '',
		action: 'open'
	});

	const pick = await vscode.window.showQuickPick(items, { title: 'Hypex Hooks — toggle enabled' });
	if (!pick) return;
	if (pick.action === 'toggle') {
		mgr.toggleHook(pick.sourcePath);
		vscode.window.showInformationMessage(`Hook toggled.`);
	} else if (pick.action === 'open') {
		const root = workspaceRoot();
		if (root) {
			const uri = vscode.Uri.file(path.join(root, HOOKS_DIR));
			await vscode.commands.executeCommand('revealInExplorer', uri);
		}
	}
}

export function showHooksLogsCommand(): void {
	const mgr = getHooksManager();
	if (!mgr) {
		vscode.window.showWarningMessage('Hypex: hooks manager not initialized.');
		return;
	}
	mgr.showLogs();
}

export async function pauseAllHooksCommand(): Promise<void> {
	const mgr = getHooksManager();
	if (!mgr) return;
	if (mgr.isPaused()) {
		mgr.resumeAll();
		vscode.window.showInformationMessage('Hypex Hooks: resumed.');
	} else {
		mgr.pauseAll();
		vscode.window.showWarningMessage('Hypex Hooks: all hooks paused.');
	}
}
