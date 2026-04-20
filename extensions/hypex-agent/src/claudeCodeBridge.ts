/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import type { Message } from './providers/IProvider';
import type { HypexChatViewProvider } from './webview/chatPanel';

export interface ClaudeSessionInfo {
	hash: string;
	projectPath: string;
	sessionFile: string;
	messageCount: number;
	lastModified: Date;
	preview: string;
}

const DISMISS_THRESHOLD = 5;
const LARGE_SESSION_THRESHOLD = 500;

let output: vscode.OutputChannel | undefined;
function log(...args: unknown[]): void {
	if (!output) {
		output = vscode.window.createOutputChannel('Hypex Agent');
	}
	const line = args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
	output.appendLine(`[claudeCodeBridge] ${line}`);
	// Also surface in dev console.
	// eslint-disable-next-line no-console
	console.log('[hypex-agent/claudeCodeBridge]', ...args);
}

/**
 * Claude Code uses a directory name derived from the absolute workspace path.
 * Observation (Windows): every non-alphanumeric character (`:`, `\`, `/`, `.`, space, parens, ...)
 * is replaced by a single `-`. Case is preserved. No leading/trailing trim.
 *
 * Examples:
 *   C:\\               -> C--
 *   C:\\Users\\x       -> C--Users-x
 *   C:\\Users\\x\\.claude -> C--Users-x--claude
 *   C:\\Users\\x\\Desktop\\new AntiVGC Slotted Internal (1) (1)
 *     -> C--Users-x-Desktop-new-AntiVGC-Slotted-Internal--1---1-
 */
export function hashWorkspacePath(fsPath: string): string {
	return fsPath.replace(/[^A-Za-z0-9]/g, '-');
}

function claudeProjectsRoot(): string {
	return path.join(os.homedir(), '.claude', 'projects');
}

function safeStat(p: string): fs.Stats | null {
	try {
		return fs.statSync(p);
	} catch {
		return null;
	}
}

/**
 * Count newline-terminated records without reading the whole file into memory
 * (sessions can grow large). Does a chunked read.
 */
function countLines(filePath: string): number {
	try {
		const fd = fs.openSync(filePath, 'r');
		try {
			const bufSize = 64 * 1024;
			const buf = Buffer.alloc(bufSize);
			let count = 0;
			let bytesRead = 0;
			let pos = 0;
			while ((bytesRead = fs.readSync(fd, buf, 0, bufSize, pos)) > 0) {
				for (let i = 0; i < bytesRead; i++) {
					if (buf[i] === 0x0a /* \n */) {
						count++;
					}
				}
				pos += bytesRead;
			}
			return count;
		} finally {
			fs.closeSync(fd);
		}
	} catch (err) {
		log('countLines error:', String(err));
		return 0;
	}
}

/**
 * Read the first "user" line to produce a short preview.
 */
function firstUserPreview(filePath: string): string {
	try {
		// Bounded read: 256KB should cover the first user turn.
		const fd = fs.openSync(filePath, 'r');
		try {
			const buf = Buffer.alloc(256 * 1024);
			const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
			const text = buf.slice(0, bytesRead).toString('utf8');
			const lines = text.split(/\r?\n/);
			for (const line of lines) {
				if (!line.trim()) { continue; }
				try {
					const obj = JSON.parse(line);
					if (obj && obj.type === 'user') {
						const content = obj.message?.content ?? obj.content;
						const text = extractText(content);
						if (text) {
							return text.slice(0, 140);
						}
					}
				} catch {
					// Ignore malformed lines.
				}
			}
		} finally {
			fs.closeSync(fd);
		}
	} catch (err) {
		log('firstUserPreview error:', String(err));
	}
	return '';
}

function extractText(content: unknown): string {
	if (typeof content === 'string') {
		return content;
	}
	if (Array.isArray(content)) {
		const pieces: string[] = [];
		for (const part of content) {
			if (part && typeof part === 'object') {
				const t = (part as { type?: string }).type;
				if (t === 'text' && typeof (part as { text?: unknown }).text === 'string') {
					pieces.push((part as { text: string }).text);
				}
			}
		}
		return pieces.join('\n');
	}
	return '';
}

/**
 * Returns info about the Claude Code session stored for `workspaceFolder`, or null
 * if none exists / is empty / can't be read.
 */
export async function detectClaudeSession(workspaceFolder: vscode.WorkspaceFolder): Promise<ClaudeSessionInfo | null> {
	try {
		const fsPath = workspaceFolder.uri.fsPath;
		const hash = hashWorkspacePath(fsPath);
		const projectDir = path.join(claudeProjectsRoot(), hash);
		const stat = safeStat(projectDir);
		if (!stat || !stat.isDirectory()) {
			return null;
		}

		let entries: string[] = [];
		try {
			entries = fs.readdirSync(projectDir).filter(f => f.endsWith('.jsonl'));
		} catch (err) {
			log('readdir error:', String(err));
			return null;
		}
		if (entries.length === 0) {
			return null;
		}

		let best: { file: string; mtime: number } | null = null;
		for (const f of entries) {
			const full = path.join(projectDir, f);
			const st = safeStat(full);
			if (!st || !st.isFile()) { continue; }
			if (!best || st.mtimeMs > best.mtime) {
				best = { file: full, mtime: st.mtimeMs };
			}
		}
		if (!best) {
			return null;
		}

		const messageCount = countLines(best.file);
		if (messageCount === 0) {
			return null;
		}

		return {
			hash,
			projectPath: projectDir,
			sessionFile: best.file,
			messageCount,
			lastModified: new Date(best.mtime),
			preview: firstUserPreview(best.file)
		};
	} catch (err) {
		log('detectClaudeSession unexpected error:', String(err));
		return null;
	}
}

/**
 * Parse a Claude Code JSONL session file into our internal `Message[]` format.
 *
 * The JSONL format stores a variety of record types (file-history-snapshot,
 * queue-operation, user, assistant, tool_use, ...). We only keep user/assistant
 * text turns; tool calls and tool results are dropped for compatibility with
 * providers that may not share the same tool schema.
 */
export async function importClaudeSession(
	info: ClaudeSessionInfo,
	_context: vscode.ExtensionContext
): Promise<Message[]> {
	const messages: Message[] = [];
	let raw: string;
	try {
		raw = fs.readFileSync(info.sessionFile, 'utf8');
	} catch (err) {
		log('readFile error:', String(err));
		return messages;
	}

	const lines = raw.split(/\r?\n/);
	for (const line of lines) {
		if (!line.trim()) { continue; }
		let obj: Record<string, unknown>;
		try {
			obj = JSON.parse(line) as Record<string, unknown>;
		} catch {
			// Skip corrupt line, keep going.
			continue;
		}

		const type = obj.type as string | undefined;
		if (type !== 'user' && type !== 'assistant') {
			continue;
		}

		const msg = (obj as { message?: unknown }).message;
		let role: 'user' | 'assistant';
		let content: unknown;
		if (msg && typeof msg === 'object') {
			const m = msg as { role?: string; content?: unknown };
			role = (m.role === 'assistant' ? 'assistant' : 'user');
			content = m.content;
		} else {
			role = type === 'assistant' ? 'assistant' : 'user';
			content = (obj as { content?: unknown }).content;
		}

		const text = extractText(content).trim();
		if (!text) {
			continue; // drop tool-only / empty turns
		}

		// Skip synthetic "Not logged in" style messages.
		if ((obj as { isApiErrorMessage?: boolean }).isApiErrorMessage) {
			continue;
		}

		messages.push({ role, content: text });
	}

	return messages;
}

interface ChatProviderWithImport {
	importMessages(messages: Message[]): Promise<void>;
}

function hasImportMessages(p: unknown): p is ChatProviderWithImport {
	return !!p && typeof (p as { importMessages?: unknown }).importMessages === 'function';
}

async function promptAndImport(
	info: ClaudeSessionInfo,
	context: vscode.ExtensionContext,
	chatProvider: HypexChatViewProvider
): Promise<void> {
	try {
		if (info.messageCount > LARGE_SESSION_THRESHOLD) {
			const confirm = await vscode.window.showWarningMessage(
				`Import large Claude Code session (${info.messageCount} messages)?`,
				'Import', 'Cancel'
			);
			if (confirm !== 'Import') {
				return;
			}
		}

		const messages = await importClaudeSession(info, context);
		if (messages.length === 0) {
			vscode.window.showWarningMessage('Hypex: Claude Code session had no importable messages.');
			return;
		}

		if (hasImportMessages(chatProvider)) {
			await chatProvider.importMessages(messages);
		} else {
			log('chatProvider.importMessages not available — noop.');
		}

		vscode.window.showInformationMessage(`Hypex: imported ${messages.length} messages from Claude Code.`);
	} catch (err) {
		log('promptAndImport error:', String(err));
		vscode.window.showErrorMessage(`Hypex: failed to import Claude Code session (${String(err)})`);
	}
}

async function checkAndOffer(
	folder: vscode.WorkspaceFolder,
	context: vscode.ExtensionContext,
	chatProvider: HypexChatViewProvider
): Promise<void> {
	const info = await detectClaudeSession(folder);
	if (!info) {
		return;
	}

	const dismissKey = `hypex.claudeCodeBridge.dismissed.${info.hash}`;
	const dismissCountKey = `hypex.claudeCodeBridge.dismissCount.${info.hash}`;
	const dismissed = context.globalState.get<boolean>(dismissKey, false);
	if (dismissed) {
		log('Skipping offer; user dismissed repeatedly for', info.hash);
		return;
	}

	const previewLine = info.preview ? ` — "${info.preview.replace(/\s+/g, ' ').slice(0, 60)}"` : '';
	const choice = await vscode.window.showInformationMessage(
		`Claude Code session found for this project (${info.messageCount} messages)${previewLine}. Import into Hypex?`,
		'Import', 'Dismiss'
	);

	if (choice === 'Import') {
		await promptAndImport(info, context, chatProvider);
		// Reset the dismiss counter after a successful (or attempted) import.
		await context.globalState.update(dismissCountKey, 0);
	} else {
		const prev = context.globalState.get<number>(dismissCountKey, 0);
		const next = prev + 1;
		await context.globalState.update(dismissCountKey, next);
		if (next >= DISMISS_THRESHOLD) {
			await context.globalState.update(dismissKey, true);
			log(`Dismissed ${next} times for ${info.hash}; silencing future prompts.`);
		}
	}
}

/**
 * Register the Claude Code session bridge: detect sessions at startup, offer import,
 * and expose a manual command.
 */
/**
 * The user-facing "import claude code session" command handler. Registered
 * eagerly in extension.ts; the heavy fs scanning only runs if the user invokes
 * it.
 */
export async function importClaudeCodeCommand(
	context: vscode.ExtensionContext,
	chatProvider: HypexChatViewProvider
): Promise<void> {
	const folders = vscode.workspace.workspaceFolders ?? [];
	if (folders.length === 0) {
		vscode.window.showWarningMessage('Hypex: open a folder first to import a Claude Code session.');
		return;
	}

	let target: vscode.WorkspaceFolder | undefined = folders[0];
	if (folders.length > 1) {
		const pick = await vscode.window.showQuickPick(
			folders.map(f => ({ label: f.name, description: f.uri.fsPath, folder: f })),
			{ title: 'Select workspace folder to import Claude Code session from' }
		);
		if (!pick) { return; }
		target = pick.folder;
	}

	const info = await detectClaudeSession(target);
	if (!info) {
		vscode.window.showInformationMessage('Hypex: no Claude Code session found for this project.');
		return;
	}
	// Clear dismiss state so user can re-offer implicitly on next startup too.
	await context.globalState.update(`hypex.claudeCodeBridge.dismissed.${info.hash}`, false);
	await promptAndImport(info, context, chatProvider);
}

/**
 * Background wiring only: startup scan + folder-change scan. The user-facing
 * command is registered separately in extension.ts so activation stays fast.
 */
export function registerClaudeCodeBridge(
	context: vscode.ExtensionContext,
	chatProvider: HypexChatViewProvider
): vscode.Disposable {
	const disposables: vscode.Disposable[] = [];

	// Startup scan (fire-and-forget; never block activation).
	(async () => {
		try {
			const folders = vscode.workspace.workspaceFolders ?? [];
			for (const f of folders) {
				await checkAndOffer(f, context, chatProvider);
			}
		} catch (err) {
			log('startup scan error:', String(err));
		}
	})();

	// React to folder changes.
	disposables.push(vscode.workspace.onDidChangeWorkspaceFolders(async evt => {
		for (const f of evt.added) {
			try {
				await checkAndOffer(f, context, chatProvider);
			} catch (err) {
				log('onDidChangeWorkspaceFolders error:', String(err));
			}
		}
	}));

	return vscode.Disposable.from(...disposables);
}
