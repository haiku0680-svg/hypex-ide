/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Skills — Claude-style user-definable skill packs.
 *
 * A skill lives in `.hypex/skills/<name>/SKILL.md` (workspace) or in
 * `~/.hypex/skills/<name>/SKILL.md` (user-level). Each SKILL.md has a
 * frontmatter (name, description, when_to_use, allowed_tools?) plus a free-form
 * markdown body describing steps / references / examples for the agent.
 *
 * The agent loop calls `getRelevantSkills(userMessage)` before each LLM call
 * and injects the top matches into the system prompt. Matching is done with a
 * tiny TF-style keyword overlap — no embeddings, no dependencies.
 *
 * Skills are pure text: this module NEVER executes any script a skill ships.
 * Scripts in a skill folder are considered references the agent can point to.
 */

import * as vscode from 'vscode';
import * as path from 'path';
import * as os from 'os';
import { parseFrontmatter } from './steering';

export interface Skill {
	name: string;
	description: string;
	whenToUse: string;
	allowedTools?: string[];
	body: string;
	sourcePath: string; // absolute path to SKILL.md
	scope: 'workspace' | 'user';
}

const WORKSPACE_SKILLS_DIR = '.hypex/skills';
const DEFAULT_USER_SKILLS_DIR = '~/.hypex/skills';

let manager: SkillsManager | undefined;

/** Public entry-point. Idempotent. */
export async function initSkills(context: vscode.ExtensionContext): Promise<SkillsManager> {
	if (manager) return manager;
	manager = new SkillsManager(context);
	await manager.init();
	context.subscriptions.push(manager);
	return manager;
}

export function getSkillsManager(): SkillsManager | undefined {
	return manager;
}

function workspaceRoot(): string | undefined {
	return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function expandHome(p: string): string {
	if (!p) return p;
	if (p === '~') return os.homedir();
	if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
	return p;
}

export class SkillsManager implements vscode.Disposable {
	private readonly skills = new Map<string, Skill>(); // key = sourcePath
	private readonly disposables: vscode.Disposable[] = [];
	private readonly emitter = new vscode.EventEmitter<void>();
	private workspaceWatcher: vscode.FileSystemWatcher | undefined;
	private userWatcher: vscode.FileSystemWatcher | undefined;

	readonly onDidChange = this.emitter.event;

	constructor(_context: vscode.ExtensionContext) {
		// context currently unused; kept for future use (e.g. global-state cache).
		void _context;
	}

	async init(): Promise<void> {
		await this.loadAll();
		this.registerWatchers();
	}

	dispose(): void {
		for (const d of this.disposables) {
			try { d.dispose(); } catch { /* ignore */ }
		}
		this.disposables.length = 0;
		this.emitter.dispose();
	}

	// ------------------------------------------------------------------ I/O

	private userDir(): string {
		const cfg = vscode.workspace.getConfiguration('hypex');
		const raw = cfg.get<string>('skills.userDirectory', DEFAULT_USER_SKILLS_DIR);
		return expandHome(raw);
	}

	private async loadAll(): Promise<void> {
		this.skills.clear();
		// Workspace scope (first — so if a workspace skill and a user skill share
		// a name, the workspace one wins when we resolve by name).
		const wsRoot = workspaceRoot();
		if (wsRoot) {
			await this.loadFromDir(path.join(wsRoot, WORKSPACE_SKILLS_DIR), 'workspace');
		}
		// User scope.
		await this.loadFromDir(this.userDir(), 'user');
		this.emitter.fire();
	}

	private async loadFromDir(dir: string, scope: 'workspace' | 'user'): Promise<void> {
		let entries: [string, vscode.FileType][];
		try {
			entries = await vscode.workspace.fs.readDirectory(vscode.Uri.file(dir));
		} catch {
			return; // directory doesn't exist yet — fine
		}
		for (const [name, type] of entries) {
			if (type !== vscode.FileType.Directory) continue;
			const skillFile = path.join(dir, name, 'SKILL.md');
			const skill = await this.readSkillFile(skillFile, scope);
			if (skill) this.skills.set(skillFile, skill);
		}
	}

	private async readSkillFile(filePath: string, scope: 'workspace' | 'user'): Promise<Skill | undefined> {
		try {
			const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(filePath));
			const text = Buffer.from(bytes).toString('utf8');
			if (!text.trim()) return undefined;
			const parsed = parseFrontmatter(text);
			const dirName = path.basename(path.dirname(filePath));
			const name = parsed.data['name'] || dirName;
			const description = parsed.data['description'] || '';
			const whenToUse = parsed.data['when_to_use'] || parsed.data['when'] || '';
			const allowedToolsRaw = parsed.data['allowed_tools'] || parsed.data['allowed-tools'] || '';
			const allowedTools = allowedToolsRaw
				? allowedToolsRaw.split(',').map(s => s.trim()).filter(Boolean)
				: undefined;
			return {
				name,
				description,
				whenToUse,
				allowedTools,
				body: parsed.body,
				sourcePath: filePath,
				scope
			};
		} catch {
			return undefined;
		}
	}

	private registerWatchers(): void {
		const wsRoot = workspaceRoot();
		if (wsRoot) {
			// SKILL.md AND supporting files under each skill folder.
			const pattern = new vscode.RelativePattern(wsRoot, `${WORKSPACE_SKILLS_DIR}/*/SKILL.md`);
			this.workspaceWatcher = vscode.workspace.createFileSystemWatcher(pattern);
			this.disposables.push(
				this.workspaceWatcher,
				this.workspaceWatcher.onDidCreate(uri => void this.reloadOne(uri.fsPath, 'workspace')),
				this.workspaceWatcher.onDidChange(uri => void this.reloadOne(uri.fsPath, 'workspace')),
				this.workspaceWatcher.onDidDelete(uri => { this.skills.delete(uri.fsPath); this.emitter.fire(); })
			);
		}

		const userDir = this.userDir();
		try {
			// Note: VS Code file watchers outside the workspace are best-effort
			// and may not always fire on all OSes, so we also expose a manual
			// reload command. This still handles common cases.
			const absGlob = path.join(userDir, '*', 'SKILL.md').replace(/\\/g, '/');
			this.userWatcher = vscode.workspace.createFileSystemWatcher(absGlob);
			this.disposables.push(
				this.userWatcher,
				this.userWatcher.onDidCreate(uri => void this.reloadOne(uri.fsPath, 'user')),
				this.userWatcher.onDidChange(uri => void this.reloadOne(uri.fsPath, 'user')),
				this.userWatcher.onDidDelete(uri => { this.skills.delete(uri.fsPath); this.emitter.fire(); })
			);
		} catch {
			// ignore — watcher outside workspace may fail, we still have manual reload
		}
	}

	private async reloadOne(filePath: string, scope: 'workspace' | 'user'): Promise<void> {
		const skill = await this.readSkillFile(filePath, scope);
		if (skill) this.skills.set(filePath, skill);
		else this.skills.delete(filePath);
		this.emitter.fire();
	}

	// ----------------------------------------------------------------- API

	listSkills(): Skill[] {
		return [...this.skills.values()].sort((a, b) => {
			if (a.scope !== b.scope) return a.scope === 'workspace' ? -1 : 1;
			return a.name.localeCompare(b.name);
		});
	}

	getSkill(name: string): Skill | null {
		const wanted = name.trim().toLowerCase();
		let userHit: Skill | null = null;
		for (const s of this.skills.values()) {
			if (s.name.trim().toLowerCase() === wanted) {
				if (s.scope === 'workspace') return s;
				if (!userHit) userHit = s;
			}
		}
		return userHit;
	}

	/**
	 * Returns up to `max` skills whose description/when_to_use best match the
	 * given user message. Matching is a dead-simple bag-of-words TF overlap
	 * with IDF-ish down-weighting for common terms — no embeddings, no deps.
	 */
	getRelevantSkills(userMessage: string, max = 3): Skill[] {
		const skills = [...this.skills.values()];
		if (skills.length === 0) return [];

		const msgTokens = tokenize(userMessage);
		if (msgTokens.size === 0) return [];

		// Build skill token bags.
		const bags: { skill: Skill; tokens: Map<string, number> }[] = skills.map(s => ({
			skill: s,
			tokens: tokenize(`${s.name} ${s.description} ${s.whenToUse}`)
		}));

		// Document frequency across skill bags — used to down-weight generic words.
		const df = new Map<string, number>();
		for (const b of bags) {
			for (const tok of b.tokens.keys()) {
				df.set(tok, (df.get(tok) ?? 0) + 1);
			}
		}
		const N = bags.length;

		const scored = bags.map(b => {
			let score = 0;
			for (const [tok, tf] of msgTokens) {
				const bagTf = b.tokens.get(tok);
				if (!bagTf) continue;
				const bagDf = df.get(tok) ?? 1;
				const idf = Math.log(1 + N / bagDf);
				score += tf * bagTf * idf;
			}
			return { skill: b.skill, score };
		});

		scored.sort((a, b) => b.score - a.score);
		return scored.filter(s => s.score > 0).slice(0, max).map(s => s.skill);
	}

	async reload(): Promise<void> {
		await this.loadAll();
	}
}

/**
 * Tiny tokenizer. Lowercases, splits on non-alphanumerics, drops very short
 * tokens and a short English/French stoplist. Returns a term-frequency map.
 */
const STOPWORDS = new Set([
	// English
	'a', 'an', 'the', 'and', 'or', 'but', 'if', 'of', 'to', 'in', 'on', 'at', 'for',
	'with', 'by', 'is', 'are', 'was', 'be', 'been', 'being', 'it', 'this', 'that',
	'these', 'those', 'as', 'do', 'does', 'did', 'can', 'will', 'would', 'should',
	'i', 'you', 'we', 'they', 'he', 'she', 'my', 'your', 'our', 'their',
	'from', 'into', 'about', 'up', 'down', 'out', 'over', 'under', 'then', 'than',
	// French
	'le', 'la', 'les', 'un', 'une', 'des', 'du', 'de', 'et', 'ou', 'est', 'sont',
	'je', 'tu', 'il', 'elle', 'nous', 'vous', 'ils', 'elles', 'ce', 'cette', 'ces',
	'pour', 'avec', 'sans', 'dans', 'sur', 'par', 'que', 'qui', 'quoi', 'quand',
	'mon', 'ma', 'mes', 'ton', 'ta', 'tes', 'son', 'sa', 'ses', 'notre', 'votre', 'leur',
	// Generic filler
	'please', 'use', 'using', 'some', 'any', 'all', 'new', 'add', 'make'
]);

function tokenize(text: string): Map<string, number> {
	const out = new Map<string, number>();
	if (!text) return out;
	const raw = text.toLowerCase().split(/[^a-z0-9_\-]+/u);
	for (const tok of raw) {
		if (!tok || tok.length < 3) continue;
		if (STOPWORDS.has(tok)) continue;
		out.set(tok, (out.get(tok) ?? 0) + 1);
	}
	return out;
}

// ------------------------------------------------------------------ prompt

/**
 * Build the text block injected into the agent's system prompt on each turn.
 * Returns an empty string when skills are disabled or nothing matches.
 */
export function buildSkillsPromptBlock(userMessage: string): string {
	const cfg = vscode.workspace.getConfiguration('hypex');
	if (!cfg.get<boolean>('skills.enabled', true)) return '';
	const mgr = getSkillsManager();
	if (!mgr) return '';
	const max = Math.max(0, cfg.get<number>('skills.maxRelevantPerTurn', 3));
	if (max === 0) return '';
	const relevant = mgr.getRelevantSkills(userMessage, max);
	if (relevant.length === 0) return '';

	const lines: string[] = [];
	lines.push('## Available skills (use these patterns when relevant)');
	lines.push('');
	for (const s of relevant) {
		lines.push(`### Skill: ${s.name}${s.scope === 'user' ? ' (user)' : ''}`);
		if (s.description) lines.push(s.description);
		if (s.whenToUse) lines.push(`When to use: ${s.whenToUse}`);
		if (s.allowedTools && s.allowedTools.length) {
			lines.push(`Allowed tools: ${s.allowedTools.join(', ')}`);
		}
		if (s.body) {
			lines.push('');
			lines.push(s.body);
		}
		lines.push('');
	}
	lines.push('To invoke a skill, follow its steps in your response. You may adapt the steps to the user\'s specific context.');
	return lines.join('\n');
}

// ---------------------------------------------------------------- commands

export async function listSkillsCommand(): Promise<void> {
	const mgr = getSkillsManager();
	if (!mgr) {
		vscode.window.showWarningMessage('Hypex: skills are not initialized yet.');
		return;
	}
	const all = mgr.listSkills();
	if (all.length === 0) {
		const choice = await vscode.window.showInformationMessage(
			'Hypex: no skills yet. Create one?',
			'Create Skill'
		);
		if (choice === 'Create Skill') {
			await vscode.commands.executeCommand('hypex-agent.skills.create');
		}
		return;
	}
	type Item = vscode.QuickPickItem & { skill: Skill };
	const items: Item[] = all.map(s => ({
		label: `$(symbol-method) ${s.name}`,
		description: s.scope === 'workspace' ? 'workspace' : 'user',
		detail: s.description || s.whenToUse || s.sourcePath,
		skill: s
	}));
	const pick = await vscode.window.showQuickPick(items, {
		title: 'Hypex Skills',
		placeHolder: 'Select a skill to open its SKILL.md'
	});
	if (!pick) return;
	const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(pick.skill.sourcePath));
	await vscode.window.showTextDocument(doc);
}

export async function createSkillCommand(): Promise<void> {
	const scopePick = await vscode.window.showQuickPick(
		[
			{ label: 'Workspace', description: '.hypex/skills/<name>/ in this project', value: 'workspace' as const },
			{ label: 'User', description: '~/.hypex/skills/<name>/ (shared across projects)', value: 'user' as const }
		],
		{ title: 'New skill: choose scope' }
	);
	if (!scopePick) return;

	if (scopePick.value === 'workspace' && !workspaceRoot()) {
		vscode.window.showWarningMessage('Hypex: open a workspace folder first.');
		return;
	}

	const name = await vscode.window.showInputBox({
		title: 'New skill name',
		prompt: 'Short name, e.g. "create-react-component"',
		ignoreFocusOut: true,
		validateInput: v => (v.trim().length === 0 ? 'Name is required' : undefined)
	});
	if (!name) return;
	const slug = name.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'skill';

	const description = await vscode.window.showInputBox({
		title: 'Short description',
		prompt: 'One-sentence summary of what this skill does',
		ignoreFocusOut: true
	});
	const whenToUse = await vscode.window.showInputBox({
		title: 'When should the agent use this skill?',
		prompt: 'Keywords / phrases that indicate the user wants this skill',
		ignoreFocusOut: true
	});

	const baseDir = scopePick.value === 'workspace'
		? path.join(workspaceRoot()!, WORKSPACE_SKILLS_DIR)
		: expandHome((vscode.workspace.getConfiguration('hypex').get<string>('skills.userDirectory', DEFAULT_USER_SKILLS_DIR)));
	const skillDir = path.join(baseDir, slug);
	const fileUri = vscode.Uri.file(path.join(skillDir, 'SKILL.md'));

	await vscode.workspace.fs.createDirectory(vscode.Uri.file(skillDir));
	try {
		await vscode.workspace.fs.stat(fileUri);
		vscode.window.showWarningMessage(`Hypex: skill "${slug}" already exists.`);
	} catch {
		const template = `---
name: ${slug}
description: ${description ?? ''}
when_to_use: ${whenToUse ?? ''}
---

## Steps

1. Step one.
2. Step two.

## Examples

\`\`\`
(Reference examples the agent can follow.)
\`\`\`
`;
		await vscode.workspace.fs.writeFile(fileUri, Buffer.from(template, 'utf8'));
	}
	const mgr = getSkillsManager();
	if (mgr) await mgr.reload();
	const doc = await vscode.workspace.openTextDocument(fileUri);
	await vscode.window.showTextDocument(doc);
}

export async function reloadSkillsCommand(): Promise<void> {
	const mgr = getSkillsManager();
	if (!mgr) {
		vscode.window.showWarningMessage('Hypex: skills are not initialized.');
		return;
	}
	await mgr.reload();
	vscode.window.showInformationMessage(`Hypex: reloaded ${mgr.listSkills().length} skill(s).`);
}

// ---------------------------------------------------------------- tree view

class SkillTreeItem extends vscode.TreeItem {
	constructor(public readonly skill: Skill) {
		super(skill.name, vscode.TreeItemCollapsibleState.None);
		this.description = skill.scope;
		this.tooltip = new vscode.MarkdownString(
			`**${skill.name}** _(${skill.scope})_\n\n${skill.description || ''}\n\n` +
			(skill.whenToUse ? `*When to use:* ${skill.whenToUse}\n\n` : '') +
			`\`${skill.sourcePath}\``
		);
		this.resourceUri = vscode.Uri.file(skill.sourcePath);
		this.command = {
			command: 'vscode.open',
			title: 'Open SKILL.md',
			arguments: [vscode.Uri.file(skill.sourcePath)]
		};
		this.contextValue = `skill:${skill.scope}`;
		this.iconPath = new vscode.ThemeIcon('symbol-method');
	}
}

class SkillsGroupItem extends vscode.TreeItem {
	constructor(label: string, public readonly scope: 'workspace' | 'user') {
		super(label, vscode.TreeItemCollapsibleState.Expanded);
		this.contextValue = `skills-group:${scope}`;
		this.iconPath = new vscode.ThemeIcon(scope === 'workspace' ? 'folder' : 'home');
	}
}

type SkillTreeNode = SkillTreeItem | SkillsGroupItem;

export class SkillsTreeProvider implements vscode.TreeDataProvider<SkillTreeNode>, vscode.Disposable {
	private readonly emitter = new vscode.EventEmitter<SkillTreeNode | undefined>();
	readonly onDidChangeTreeData = this.emitter.event;
	private readonly sub: vscode.Disposable;

	constructor(manager: SkillsManager) {
		this.sub = manager.onDidChange(() => this.emitter.fire(undefined));
	}

	dispose(): void {
		this.sub.dispose();
		this.emitter.dispose();
	}

	getTreeItem(el: SkillTreeNode): vscode.TreeItem { return el; }

	getChildren(el?: SkillTreeNode): SkillTreeNode[] {
		const mgr = getSkillsManager();
		if (!mgr) return [];
		const all = mgr.listSkills();
		if (!el) {
			const groups: SkillTreeNode[] = [];
			const wsCount = all.filter(s => s.scope === 'workspace').length;
			const userCount = all.filter(s => s.scope === 'user').length;
			groups.push(new SkillsGroupItem(`Workspace (${wsCount})`, 'workspace'));
			groups.push(new SkillsGroupItem(`User (${userCount})`, 'user'));
			return groups;
		}
		if (el instanceof SkillsGroupItem) {
			return all.filter(s => s.scope === el.scope).map(s => new SkillTreeItem(s));
		}
		return [];
	}
}

/**
 * Delete a skill (and its folder) after confirmation. Invoked from tree view
 * context menu.
 */
export async function deleteSkillCommand(arg?: unknown): Promise<void> {
	const mgr = getSkillsManager();
	if (!mgr) return;
	let skill: Skill | undefined;
	if (arg && typeof arg === 'object' && 'skill' in (arg as Record<string, unknown>)) {
		skill = (arg as { skill: Skill }).skill;
	}
	if (!skill) {
		const pick = await vscode.window.showQuickPick(
			mgr.listSkills().map(s => ({ label: s.name, description: s.scope, skill: s })),
			{ title: 'Delete skill', placeHolder: 'Pick a skill to delete' }
		);
		if (!pick) return;
		skill = pick.skill;
	}
	const confirm = await vscode.window.showWarningMessage(
		`Delete skill "${skill.name}" (${skill.scope})? This removes the folder ${path.dirname(skill.sourcePath)}.`,
		{ modal: true },
		'Delete'
	);
	if (confirm !== 'Delete') return;
	try {
		await vscode.workspace.fs.delete(vscode.Uri.file(path.dirname(skill.sourcePath)), { recursive: true, useTrash: true });
		await mgr.reload();
	} catch (e) {
		vscode.window.showErrorMessage(`Hypex: delete failed — ${(e as Error).message}`);
	}
}
