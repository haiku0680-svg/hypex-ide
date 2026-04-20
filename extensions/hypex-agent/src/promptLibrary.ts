/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs/promises';

export interface SavedPrompt {
	name: string;
	description?: string;
	body: string;
	path: string;
}

function sanitizeName(name: string): string {
	return name.trim().replace(/[^a-zA-Z0-9_\-]/g, '_').slice(0, 80) || 'prompt';
}

function promptsDir(): string | undefined {
	const ws = vscode.workspace.workspaceFolders?.[0];
	if (!ws) return undefined;
	return path.join(ws.uri.fsPath, '.hypex', 'prompts');
}

async function ensurePromptsDir(): Promise<string | undefined> {
	const dir = promptsDir();
	if (!dir) return undefined;
	try {
		await fs.mkdir(dir, { recursive: true });
	} catch {
		// ignore
	}
	return dir;
}

/**
 * Parse an optional YAML-lite frontmatter block:
 *   ---
 *   name: My Prompt
 *   description: Short line
 *   ---
 * Only `name` and `description` are recognized. Everything after the closing
 * `---` is treated as the prompt body.
 */
function parseFrontmatter(raw: string): { name?: string; description?: string; body: string } {
	if (!raw.startsWith('---')) {
		return { body: raw };
	}
	const end = raw.indexOf('\n---', 3);
	if (end === -1) {
		return { body: raw };
	}
	const block = raw.slice(3, end).trim();
	const rest = raw.slice(end + 4).replace(/^\r?\n/, '');
	const meta: { name?: string; description?: string } = {};
	for (const line of block.split(/\r?\n/)) {
		const m = line.match(/^([a-zA-Z_]+)\s*:\s*(.+)$/);
		if (!m) continue;
		const key = m[1].toLowerCase();
		const val = m[2].trim().replace(/^["']|["']$/g, '');
		if (key === 'name') meta.name = val;
		else if (key === 'description') meta.description = val;
	}
	return { ...meta, body: rest };
}

function formatFrontmatter(name: string, description?: string): string {
	const lines = ['---', `name: ${name}`];
	if (description) {
		lines.push(`description: ${description.replace(/\r?\n/g, ' ')}`);
	}
	lines.push('---', '');
	return lines.join('\n');
}

/** List all saved prompts in the current workspace. Returns empty when no workspace. */
export async function listPrompts(): Promise<SavedPrompt[]> {
	const dir = promptsDir();
	if (!dir) return [];
	let entries: string[] = [];
	try {
		entries = await fs.readdir(dir);
	} catch {
		return [];
	}
	const out: SavedPrompt[] = [];
	for (const entry of entries) {
		if (!entry.endsWith('.md')) continue;
		const full = path.join(dir, entry);
		try {
			const raw = await fs.readFile(full, 'utf8');
			const meta = parseFrontmatter(raw);
			out.push({
				name: meta.name ?? entry.replace(/\.md$/, ''),
				description: meta.description,
				body: meta.body,
				path: full
			});
		} catch {
			// skip unreadable files
		}
	}
	out.sort((a, b) => a.name.localeCompare(b.name));
	return out;
}

/** Load a single prompt by logical name (matches frontmatter `name` or filename stem). */
export async function loadPrompt(name: string): Promise<SavedPrompt | undefined> {
	const all = await listPrompts();
	const lower = name.toLowerCase();
	return all.find(p =>
		p.name.toLowerCase() === lower ||
		path.basename(p.path, '.md').toLowerCase() === lower
	);
}

/**
 * Save a prompt. If `content` already has frontmatter we respect it; otherwise
 * we prepend one with `name`.
 */
export async function savePrompt(name: string, content: string, description?: string): Promise<string | undefined> {
	const dir = await ensurePromptsDir();
	if (!dir) {
		vscode.window.showWarningMessage('Hypex: open a workspace folder to save prompts.');
		return undefined;
	}
	const safe = sanitizeName(name);
	const file = path.join(dir, safe + '.md');
	const hasFrontmatter = content.startsWith('---');
	const body = hasFrontmatter
		? content
		: formatFrontmatter(name, description) + content;
	await fs.writeFile(file, body, 'utf8');
	return file;
}

/** Delete a saved prompt by name. Returns true when something was removed. */
export async function deletePrompt(name: string): Promise<boolean> {
	const prompt = await loadPrompt(name);
	if (!prompt) return false;
	try {
		await fs.unlink(prompt.path);
		return true;
	} catch {
		return false;
	}
}
