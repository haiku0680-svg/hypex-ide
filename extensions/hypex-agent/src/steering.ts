/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as path from 'path';

export interface SteeringFile {
	name: string;
	when?: string; // glob pattern; if absent applies always
	body: string;
	sourcePath: string; // absolute path
}

interface ParsedFrontmatter {
	data: Record<string, string>;
	body: string;
}

const STEERING_DIR = '.hypex/steering';

// In-memory cache of parsed steering files keyed by absolute path.
const cache = new Map<string, SteeringFile>();

let watcher: vscode.FileSystemWatcher | undefined;
let initialized = false;

/**
 * Minimal YAML-ish frontmatter parser. Accepts the form:
 *   ---
 *   key: value
 *   other-key: some value
 *   ---
 *   (body)
 *
 * Malformed frontmatter is treated as no frontmatter (the whole file becomes the body).
 */
export function parseFrontmatter(raw: string): ParsedFrontmatter {
	const text = raw.replace(/^\uFEFF/, '');
	const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
	if (!match) {
		return { data: {}, body: text.trim() };
	}
	const [, head, body] = match;
	const data: Record<string, string> = {};
	const lines = head.split(/\r?\n/);
	for (const line of lines) {
		if (!line.trim() || line.trim().startsWith('#')) continue;
		const m = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
		if (!m) continue;
		const key = m[1].trim().toLowerCase();
		let value = m[2].trim();
		// Strip optional surrounding quotes.
		if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
			value = value.slice(1, -1);
		}
		data[key] = value;
	}
	return { data, body: (body ?? '').trim() };
}

/**
 * Very small glob matcher. Supports **, *, ? and literal segments.
 * Matches against a forward-slash workspace-relative path.
 */
export function matchesGlob(pattern: string, fsPath: string): boolean {
	if (!pattern) return true;
	const normalized = fsPath.replace(/\\/g, '/');
	// Escape regex specials, then map glob tokens.
	let re = '';
	let i = 0;
	while (i < pattern.length) {
		const c = pattern[i];
		if (c === '*' && pattern[i + 1] === '*') {
			re += '.*';
			i += 2;
			if (pattern[i] === '/') i++;
			continue;
		}
		if (c === '*') { re += '[^/]*'; i++; continue; }
		if (c === '?') { re += '[^/]'; i++; continue; }
		if ('.+^$(){}|[]\\'.includes(c)) { re += '\\' + c; i++; continue; }
		re += c;
		i++;
	}
	try {
		return new RegExp('^' + re + '$').test(normalized);
	} catch {
		return false;
	}
}

function workspaceRoot(): string | undefined {
	return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

async function readSteeringFile(uri: vscode.Uri): Promise<SteeringFile | undefined> {
	try {
		const bytes = await vscode.workspace.fs.readFile(uri);
		const text = Buffer.from(bytes).toString('utf8');
		if (!text.trim()) return undefined;
		const parsed = parseFrontmatter(text);
		const fileBase = path.basename(uri.fsPath).replace(/\.md$/i, '');
		return {
			name: parsed.data['name'] || fileBase,
			when: parsed.data['when'] || undefined,
			body: parsed.body,
			sourcePath: uri.fsPath
		};
	} catch {
		return undefined;
	}
}

async function loadAll(): Promise<void> {
	cache.clear();
	const root = workspaceRoot();
	if (!root) return;
	const dirUri = vscode.Uri.file(path.join(root, STEERING_DIR));
	let entries: [string, vscode.FileType][];
	try {
		entries = await vscode.workspace.fs.readDirectory(dirUri);
	} catch {
		return; // no .hypex/steering folder yet
	}
	for (const [name, type] of entries) {
		if (type !== vscode.FileType.File) continue;
		if (!name.toLowerCase().endsWith('.md')) continue;
		const uri = vscode.Uri.file(path.join(dirUri.fsPath, name));
		const sf = await readSteeringFile(uri);
		if (sf) cache.set(uri.fsPath, sf);
	}
}

/**
 * Initialize the steering subsystem. Safe to call multiple times.
 */
export async function initSteering(context: vscode.ExtensionContext): Promise<void> {
	if (initialized) return;
	initialized = true;

	await loadAll();

	const root = workspaceRoot();
	if (!root) return;

	const pattern = new vscode.RelativePattern(root, `${STEERING_DIR}/*.md`);
	watcher = vscode.workspace.createFileSystemWatcher(pattern);

	const reload = async (uri: vscode.Uri) => {
		const sf = await readSteeringFile(uri);
		if (sf) cache.set(uri.fsPath, sf);
		else cache.delete(uri.fsPath);
	};

	context.subscriptions.push(
		watcher,
		watcher.onDidCreate(reload),
		watcher.onDidChange(reload),
		watcher.onDidDelete(uri => cache.delete(uri.fsPath))
	);
}

export function getAllSteering(): SteeringFile[] {
	return [...cache.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Returns steering file bodies to inject into the system prompt, filtered by
 * the active file path (so `when` globs match only when relevant).
 * If `activeFilePath` is undefined, only unconditional steering files are returned.
 */
export function getActiveSteering(activeFilePath?: string): string {
	const root = workspaceRoot();
	let rel: string | undefined;
	if (activeFilePath && root) {
		const r = path.relative(root, activeFilePath).replace(/\\/g, '/');
		if (!r.startsWith('..')) rel = r;
	}
	const chunks: string[] = [];
	for (const sf of getAllSteering()) {
		if (sf.when) {
			if (!rel) continue;
			if (!matchesGlob(sf.when, rel)) continue;
		}
		const header = `### ${sf.name}${sf.when ? ` (when: ${sf.when})` : ''}`;
		chunks.push(`${header}\n${sf.body}`);
	}
	return chunks.join('\n\n');
}

/**
 * Command handler: create a new steering file with a starter template.
 */
export async function createSteeringFileCommand(): Promise<void> {
	const root = workspaceRoot();
	if (!root) {
		vscode.window.showWarningMessage('Hypex: open a workspace folder first.');
		return;
	}
	const name = await vscode.window.showInputBox({
		title: 'New steering file',
		prompt: 'Short name (e.g. "Python style", "Architecture notes")',
		ignoreFocusOut: true
	});
	if (!name) return;

	const slug = name
		.toLowerCase()
		.trim()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '') || 'steering';

	const whenRaw = await vscode.window.showInputBox({
		title: 'Optional glob (when this steering applies)',
		prompt: 'Leave blank for "always". Example: **/*.py',
		ignoreFocusOut: true
	});
	const when = (whenRaw ?? '').trim();

	const dir = path.join(root, STEERING_DIR);
	await vscode.workspace.fs.createDirectory(vscode.Uri.file(dir));
	const fileUri = vscode.Uri.file(path.join(dir, `${slug}.md`));

	try {
		await vscode.workspace.fs.stat(fileUri);
		vscode.window.showWarningMessage(`Hypex: ${slug}.md already exists.`);
	} catch {
		const template = `---\nname: ${name}\n${when ? `when: ${when}\n` : ''}---\n\n<!-- Rules the agent will follow when this steering file is active. -->\n- Rule one.\n- Rule two.\n`;
		await vscode.workspace.fs.writeFile(fileUri, Buffer.from(template, 'utf8'));
	}
	const doc = await vscode.workspace.openTextDocument(fileUri);
	await vscode.window.showTextDocument(doc);
}
