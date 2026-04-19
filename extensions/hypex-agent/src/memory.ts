/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as path from 'path';

const MEMORY_FILE = '.hypex/memory.md';

function workspaceRoot(): string | undefined {
	return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function memoryUri(): vscode.Uri | undefined {
	const root = workspaceRoot();
	if (!root) return undefined;
	return vscode.Uri.file(path.join(root, MEMORY_FILE));
}

export async function readMemory(): Promise<string> {
	const uri = memoryUri();
	if (!uri) return '';
	try {
		const bytes = await vscode.workspace.fs.readFile(uri);
		return Buffer.from(bytes).toString('utf8').trim();
	} catch {
		return '';
	}
}

async function ensureParentDir(uri: vscode.Uri): Promise<void> {
	const parent = vscode.Uri.file(path.dirname(uri.fsPath));
	try {
		await vscode.workspace.fs.createDirectory(parent);
	} catch {
		// already exists or unwritable; the next write will surface the error
	}
}

export async function writeMemory(text: string): Promise<void> {
	const uri = memoryUri();
	if (!uri) throw new Error('no workspace open');
	await ensureParentDir(uri);
	await vscode.workspace.fs.writeFile(uri, Buffer.from(text, 'utf8'));
}

export async function appendMemory(chunk: string): Promise<void> {
	const current = await readMemory();
	const stamp = new Date().toISOString().slice(0, 10);
	const entry = `\n\n## ${stamp}\n${chunk.trim()}\n`;
	const next = current ? current + entry : `# Project memory\n${entry}`;
	await writeMemory(next);
}

/**
 * Delete a `## heading` section (and its body) from the memory file.
 * Matches the first `## Heading` line that equals `heading` (case-insensitive).
 */
export async function deleteMemorySection(heading: string): Promise<boolean> {
	const current = await readMemory();
	if (!current) return false;
	const needle = heading.trim().toLowerCase();
	const lines = current.split(/\r?\n/);
	let start = -1;
	for (let i = 0; i < lines.length; i++) {
		const m = lines[i].match(/^##\s+(.*)$/);
		if (m && m[1].trim().toLowerCase() === needle) {
			start = i;
			break;
		}
	}
	if (start === -1) return false;
	let end = lines.length;
	for (let j = start + 1; j < lines.length; j++) {
		if (/^##\s+/.test(lines[j])) { end = j; break; }
	}
	const next = [...lines.slice(0, start), ...lines.slice(end)].join('\n').replace(/\n{3,}/g, '\n\n').trim();
	await writeMemory(next);
	return true;
}

/**
 * Command: open `.hypex/memory.md` in an editor (create it if missing).
 */
export async function viewMemoryCommand(): Promise<void> {
	const uri = memoryUri();
	if (!uri) {
		vscode.window.showWarningMessage('Hypex: open a workspace folder first.');
		return;
	}
	try {
		await vscode.workspace.fs.stat(uri);
	} catch {
		await ensureParentDir(uri);
		await vscode.workspace.fs.writeFile(uri, Buffer.from('# Project memory\n\n(The agent will update this file with things it learns about the project.)\n', 'utf8'));
	}
	const doc = await vscode.workspace.openTextDocument(uri);
	await vscode.window.showTextDocument(doc);
}

/**
 * Command: confirm, then wipe the memory file.
 */
export async function clearMemoryCommand(): Promise<void> {
	const uri = memoryUri();
	if (!uri) {
		vscode.window.showWarningMessage('Hypex: open a workspace folder first.');
		return;
	}
	const pick = await vscode.window.showWarningMessage(
		'Clear all Hypex project memory? This cannot be undone.',
		{ modal: true },
		'Clear'
	);
	if (pick !== 'Clear') return;
	try {
		await writeMemory('');
		vscode.window.showInformationMessage('Hypex: project memory cleared.');
	} catch (e) {
		vscode.window.showErrorMessage(`Hypex: failed to clear memory — ${(e as Error).message}`);
	}
}
