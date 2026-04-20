/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as path from 'path';

export interface ContextPin {
	id: string;
	kind: 'file' | 'symbol';
	/** Absolute or workspace-relative fs path to the file. */
	path: string;
	symbolName?: string;
	line?: number;
}

const STORAGE_KEY = 'hypex.pins';
const DEFAULT_MAX_PINS = 10;
const MAX_CHARS_PER_PIN = 5000;

let managerInstance: PinsManager | undefined;

export function getPinsManager(context?: vscode.ExtensionContext): PinsManager {
	if (!managerInstance) {
		if (!context) {
			throw new Error('PinsManager not yet initialized: pass an ExtensionContext on first call.');
		}
		managerInstance = new PinsManager(context);
	}
	return managerInstance;
}

export class PinsManager {
	private readonly _onDidChange = new vscode.EventEmitter<void>();
	readonly onDidChange: vscode.Event<void> = this._onDidChange.event;

	constructor(private readonly context: vscode.ExtensionContext) {}

	/** Is the pins feature enabled in configuration? */
	isEnabled(): boolean {
		return vscode.workspace.getConfiguration('hypex').get<boolean>('pins.enabled', true);
	}

	maxCount(): number {
		const v = vscode.workspace.getConfiguration('hypex').get<number>('pins.maxCount', DEFAULT_MAX_PINS);
		return Math.max(1, Math.min(50, v || DEFAULT_MAX_PINS));
	}

	list(): ContextPin[] {
		const raw = this.context.workspaceState.get<ContextPin[]>(STORAGE_KEY, []);
		// Defensive clone so external callers can't mutate our storage.
		return raw.map(p => ({ ...p }));
	}

	private async save(pins: ContextPin[]): Promise<void> {
		await this.context.workspaceState.update(STORAGE_KEY, pins);
		this._onDidChange.fire();
	}

	async add(pin: Omit<ContextPin, 'id'>): Promise<ContextPin | undefined> {
		if (!this.isEnabled()) {
			vscode.window.showWarningMessage('Hypex: pins are disabled (hypex.pins.enabled).');
			return undefined;
		}
		const pins = this.list();
		if (pins.length >= this.maxCount()) {
			vscode.window.showWarningMessage(`Hypex: pin limit reached (${this.maxCount()}). Remove one first.`);
			return undefined;
		}
		// Dedup: same path + kind + symbolName (if any) → replace.
		const existing = pins.find(p =>
			p.kind === pin.kind
			&& normalizePath(p.path) === normalizePath(pin.path)
			&& (p.symbolName ?? '') === (pin.symbolName ?? '')
		);
		if (existing) {
			vscode.window.showInformationMessage('Hypex: already pinned.');
			return existing;
		}
		const created: ContextPin = { id: makeId(), ...pin };
		await this.save([...pins, created]);
		return created;
	}

	async remove(pinId: string): Promise<boolean> {
		const pins = this.list();
		const next = pins.filter(p => p.id !== pinId);
		if (next.length === pins.length) return false;
		await this.save(next);
		return true;
	}

	async clear(): Promise<void> {
		await this.save([]);
	}

	/**
	 * Produces the aggregated markdown block to inject into the system prompt.
	 * Empty string if disabled, no pins, or workspace closed.
	 *
	 * Edge cases handled here:
	 *   - File deleted → silently auto-unpin.
	 *   - Symbol pin whose symbol moved/disappeared → emit a small warning line.
	 *   - Per-pin content is truncated to MAX_CHARS_PER_PIN.
	 */
	async getPinnedContent(): Promise<string> {
		if (!this.isEnabled()) return '';
		const pins = this.list();
		if (pins.length === 0) return '';

		const chunks: string[] = [];
		const toRemove: string[] = [];

		for (const pin of pins) {
			const abs = await this.resolveAbsolute(pin.path);
			if (!abs) {
				toRemove.push(pin.id);
				continue;
			}
			const uri = vscode.Uri.file(abs);
			let raw: string;
			try {
				const bytes = await vscode.workspace.fs.readFile(uri);
				raw = Buffer.from(bytes).toString('utf8');
			} catch {
				// File gone → auto-unpin.
				toRemove.push(pin.id);
				continue;
			}

			if (pin.kind === 'file') {
				chunks.push(renderChunk(
					`File: ${relativeOrPath(abs)}`,
					truncate(raw)
				));
				continue;
			}

			// Symbol pin.
			const extracted = extractSymbol(raw, pin.symbolName ?? '');
			if (extracted) {
				chunks.push(renderChunk(
					`Symbol: ${pin.symbolName} (${relativeOrPath(abs)})`,
					truncate(extracted)
				));
			} else {
				// Couldn't find the symbol — warn in-line but don't drop the pin.
				chunks.push(renderChunk(
					`Symbol: ${pin.symbolName} (${relativeOrPath(abs)})`,
					`[hypex] warning: symbol "${pin.symbolName}" not found in the file. It may have been renamed or moved.`
				));
			}
		}

		if (toRemove.length) {
			const remaining = this.list().filter(p => !toRemove.includes(p.id));
			await this.save(remaining);
		}

		return chunks.join('\n\n');
	}

	private async resolveAbsolute(p: string): Promise<string | undefined> {
		if (path.isAbsolute(p)) {
			try {
				await vscode.workspace.fs.stat(vscode.Uri.file(p));
				return p;
			} catch {
				return undefined;
			}
		}
		const root = workspaceRoot();
		if (!root) return undefined;
		const abs = path.join(root, p);
		try {
			await vscode.workspace.fs.stat(vscode.Uri.file(abs));
			return abs;
		} catch {
			return undefined;
		}
	}
}

function makeId(): string {
	return `pin_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function workspaceRoot(): string | undefined {
	return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function normalizePath(p: string): string {
	return p.replace(/\\/g, '/').toLowerCase();
}

function relativeOrPath(abs: string): string {
	const root = workspaceRoot();
	if (root) {
		const rel = path.relative(root, abs).replace(/\\/g, '/');
		if (rel && !rel.startsWith('..')) return rel;
	}
	return abs.replace(/\\/g, '/');
}

function truncate(text: string): string {
	if (text.length <= MAX_CHARS_PER_PIN) return text;
	const head = text.slice(0, MAX_CHARS_PER_PIN);
	return `${head}\n\n[hypex] …truncated (${text.length - MAX_CHARS_PER_PIN} chars omitted, max is ${MAX_CHARS_PER_PIN}).`;
}

function renderChunk(header: string, body: string): string {
	return `### ${header}\n\n\`\`\`\n${body}\n\`\`\``;
}

/**
 * Best-effort symbol extractor. We don't run the real language service here
 * (would require activating every LS on startup), so we grep for the symbol
 * by name and return the enclosing block using a naive brace/indent heuristic.
 * Good enough for functions, classes, types, and top-level consts.
 */
function extractSymbol(source: string, symbolName: string): string | undefined {
	if (!symbolName) return undefined;
	const lines = source.split(/\r?\n/);
	// Match the symbol as a whole word.
	const rx = new RegExp(`\\b${escapeRegex(symbolName)}\\b`);
	let startLine = -1;
	for (let i = 0; i < lines.length; i++) {
		if (rx.test(lines[i])) {
			startLine = i;
			break;
		}
	}
	if (startLine < 0) return undefined;

	// Find end-of-block. Prefer brace matching; fall back to indent.
	const startText = lines[startLine];
	if (startText.includes('{')) {
		let depth = 0;
		let seenOpen = false;
		for (let i = startLine; i < lines.length; i++) {
			for (const ch of lines[i]) {
				if (ch === '{') { depth++; seenOpen = true; }
				else if (ch === '}') { depth--; }
				if (seenOpen && depth === 0) {
					return lines.slice(startLine, i + 1).join('\n');
				}
			}
		}
	}
	// Indent-based fallback (Python-ish): take the line + all following lines
	// that are more indented than the start line, until we dedent.
	const baseIndent = (startText.match(/^\s*/) ?? [''])[0].length;
	const out = [startText];
	for (let i = startLine + 1; i < lines.length; i++) {
		const l = lines[i];
		if (!l.trim()) { out.push(l); continue; }
		const indent = (l.match(/^\s*/) ?? [''])[0].length;
		if (indent <= baseIndent) break;
		out.push(l);
	}
	return out.join('\n');
}

function escapeRegex(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ==========================================================================
// UI / Commands
// ==========================================================================

type AddSource =
	| { kind: 'currentFile' }
	| { kind: 'currentSelection' }
	| { kind: 'pathPrompt' }
	| { kind: 'symbolPrompt' }
	| { kind: 'uri', uri: vscode.Uri };

export async function addPinCommand(context: vscode.ExtensionContext, arg?: unknown): Promise<void> {
	const mgr = getPinsManager(context);
	if (!mgr.isEnabled()) {
		vscode.window.showWarningMessage('Hypex: pins are disabled. Enable hypex.pins.enabled first.');
		return;
	}

	// If invoked from explorer context menu we receive a Uri.
	if (arg && arg instanceof vscode.Uri) {
		await addFilePin(mgr, arg.fsPath);
		return;
	}

	const pick = await vscode.window.showQuickPick<{ label: string; description?: string; source: AddSource }>(
		[
			{ label: '$(file) Pin current file', source: { kind: 'currentFile' } },
			{ label: '$(symbol-method) Pin current selection as symbol', source: { kind: 'currentSelection' } },
			{ label: '$(edit) Enter file path...', source: { kind: 'pathPrompt' } },
			{ label: '$(symbol-method) Enter symbol name...', source: { kind: 'symbolPrompt' } }
		],
		{ title: 'Hypex: add pin', placeHolder: 'What do you want to pin?' }
	);
	if (!pick) return;

	switch (pick.source.kind) {
		case 'currentFile': {
			const editor = vscode.window.activeTextEditor;
			if (!editor) { vscode.window.showWarningMessage('Hypex: no active file.'); return; }
			await addFilePin(mgr, editor.document.uri.fsPath);
			break;
		}
		case 'currentSelection': {
			const editor = vscode.window.activeTextEditor;
			if (!editor) { vscode.window.showWarningMessage('Hypex: no active editor.'); return; }
			const sel = editor.document.getText(editor.selection).trim();
			const symbolName = sel || (await vscode.window.showInputBox({
				title: 'Symbol name to pin',
				prompt: 'e.g. buildSystemPrompt, PinsManager',
				ignoreFocusOut: true
			}))?.trim();
			if (!symbolName) return;
			await addSymbolPin(mgr, editor.document.uri.fsPath, symbolName, editor.selection.start.line);
			break;
		}
		case 'pathPrompt': {
			const input = await vscode.window.showInputBox({
				title: 'Workspace-relative file path to pin',
				prompt: 'e.g. src/agent/systemPrompt.ts',
				ignoreFocusOut: true
			});
			if (!input) return;
			await addFilePin(mgr, input.trim());
			break;
		}
		case 'symbolPrompt': {
			const editor = vscode.window.activeTextEditor;
			const filePath = editor?.document.uri.fsPath ?? (await vscode.window.showInputBox({
				title: 'File path containing the symbol',
				prompt: 'Workspace-relative path',
				ignoreFocusOut: true
			}))?.trim();
			if (!filePath) return;
			const symbolName = (await vscode.window.showInputBox({
				title: 'Symbol name',
				prompt: 'e.g. PinsManager',
				ignoreFocusOut: true
			}))?.trim();
			if (!symbolName) return;
			await addSymbolPin(mgr, filePath, symbolName);
			break;
		}
	}
}

export async function addFileCommand(context: vscode.ExtensionContext, arg?: unknown): Promise<void> {
	const mgr = getPinsManager(context);
	if (arg instanceof vscode.Uri) {
		await addFilePin(mgr, arg.fsPath);
	} else {
		await addPinCommand(context);
	}
}

async function addFilePin(mgr: PinsManager, filePath: string): Promise<void> {
	const created = await mgr.add({ kind: 'file', path: filePath });
	if (created) {
		vscode.window.showInformationMessage(`Hypex: pinned ${path.basename(filePath)}.`);
	}
}

async function addSymbolPin(mgr: PinsManager, filePath: string, symbolName: string, line?: number): Promise<void> {
	const created = await mgr.add({ kind: 'symbol', path: filePath, symbolName, line });
	if (created) {
		vscode.window.showInformationMessage(`Hypex: pinned symbol ${symbolName}.`);
	}
}

export async function listPinsCommand(context: vscode.ExtensionContext): Promise<void> {
	const mgr = getPinsManager(context);
	const pins = mgr.list();
	if (pins.length === 0) {
		vscode.window.showInformationMessage('Hypex: no pins yet. Ctrl+Alt+P to add one.');
		return;
	}
	type Item = vscode.QuickPickItem & { pin: ContextPin };
	const items: Item[] = pins.map(p => ({
		label: p.kind === 'file'
			? `$(file) ${path.basename(p.path)}`
			: `$(symbol-method) ${p.symbolName ?? '<symbol>'}`,
		description: p.kind === 'file' ? p.path : `${path.basename(p.path)}${p.line !== undefined ? `:${p.line + 1}` : ''}`,
		pin: p
	}));

	const picked = await vscode.window.showQuickPick(items, {
		title: `Hypex pins (${pins.length}/${mgr.maxCount()}) — pick one to remove`,
		placeHolder: 'Select a pin to remove, or press Esc to close'
	});
	if (!picked) return;
	const confirm = await vscode.window.showWarningMessage(
		`Remove pin: ${picked.label}?`,
		{ modal: false },
		'Remove'
	);
	if (confirm === 'Remove') {
		await mgr.remove(picked.pin.id);
		vscode.window.showInformationMessage('Hypex: pin removed.');
	}
}

export async function clearPinsCommand(context: vscode.ExtensionContext): Promise<void> {
	const mgr = getPinsManager(context);
	const pins = mgr.list();
	if (pins.length === 0) {
		vscode.window.showInformationMessage('Hypex: no pins to clear.');
		return;
	}
	const pick = await vscode.window.showWarningMessage(
		`Clear all ${pins.length} Hypex pin(s)?`,
		{ modal: true },
		'Clear all'
	);
	if (pick === 'Clear all') {
		await mgr.clear();
		vscode.window.showInformationMessage('Hypex: all pins cleared.');
	}
}
