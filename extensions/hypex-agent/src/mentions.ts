/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

/**
 * @-mention support for the Hypex chat.
 *
 * Mention kinds supported in the chat input:
 *   @file       — inline file reference, resolved to full file contents
 *   @symbol     — workspace symbol reference, resolved to a code excerpt
 *   @workspace  — special tag, resolves to a tree summary of the workspace
 *   @selection  — resolves to the current editor selection
 *
 * The webview asks the backend for fuzzy suggestions while typing, and the
 * backend resolves the final content just before the message is sent to the
 * model. Results are truncated so a single mention can never blow up the
 * prompt (see MAX_FILE_LINES / MAX_CONTENT_CHARS below).
 */

export interface MentionItem {
	kind: 'file' | 'symbol' | 'workspace' | 'selection';
	label: string;           // what we render in the popup (e.g. "chatPanel.ts")
	detail?: string;         // muted secondary line (e.g. "src/webview/…")
	insert: string;          // the token inserted into the textarea (e.g. "@src/webview/chatPanel.ts")
	/**
	 * Opaque payload that lets the backend resolve the reference later.
	 * For files: workspace-relative path.
	 * For symbols: JSON-encoded { name, uri, range }.
	 */
	ref: string;
}

export interface ParsedMention {
	kind: MentionItem['kind'];
	token: string;           // original @… text
	ref: string;             // payload identifier (path / symbol / special)
}

/**
 * Output size caps. Deliberately conservative — users with huge files should
 * reach for the tool-use read_file path, not stuff everything inline via @.
 */
const MAX_FILE_LINES = 10000;
const MAX_CONTENT_CHARS = 60000;
const MAX_SYMBOL_CONTEXT_LINES = 30;
const MAX_TREE_ENTRIES = 250;

const DEFAULT_FILE_EXCLUDE = '{**/node_modules/**,**/.git/**,**/out/**,**/dist/**,**/build/**,**/.next/**,**/.turbo/**,**/.venv/**,**/__pycache__/**}';

/**
 * Build a naive relevance score for a fuzzy-ish match. We deliberately avoid
 * pulling in a fuzzy library — this is just substring + prefix bonus.
 */
function score(candidate: string, query: string): number {
	if (!query) {
		return 1;
	}
	const c = candidate.toLowerCase();
	const q = query.toLowerCase();
	const idx = c.indexOf(q);
	if (idx < 0) {
		return 0;
	}
	let s = 100 - idx; // earlier match = better
	if (c.startsWith(q)) {
		s += 50;
	}
	// Prefer shorter candidates.
	s -= Math.min(40, Math.floor(candidate.length / 4));
	return s;
}

/**
 * Query files via VS Code's file search. Returns at most `limit` matches,
 * ordered by our naive relevance score.
 */
export async function queryFiles(query: string, limit = 20): Promise<MentionItem[]> {
	const folders = vscode.workspace.workspaceFolders;
	if (!folders || folders.length === 0) {
		return [];
	}
	// Using '**/<query>*' lets findFiles leverage the file picker's glob engine
	// without us having to walk the whole tree.
	const glob = query ? `**/*${query}*` : `**/*`;
	const uris = await vscode.workspace.findFiles(glob, DEFAULT_FILE_EXCLUDE, 200);
	const items: MentionItem[] = [];
	for (const uri of uris) {
		const rel = vscode.workspace.asRelativePath(uri, false);
		const base = rel.split(/[\\/]/).pop() ?? rel;
		const s = score(base, query) || score(rel, query);
		if (s <= 0 && query) {
			continue;
		}
		items.push({
			kind: 'file',
			label: base,
			detail: rel,
			insert: '@' + rel,
			ref: rel,
			// @ts-expect-error stash the score for the sort below
			_score: s
		});
	}
	items.sort((a, b) => ((b as unknown as { _score: number })._score) - ((a as unknown as { _score: number })._score));
	return items.slice(0, limit).map(({ kind, label, detail, insert, ref }) => ({ kind, label, detail, insert, ref }));
}

/**
 * Query workspace symbols. Relies on VS Code's built-in symbol provider so
 * we get whatever language servers are loaded for free.
 */
export async function querySymbols(query: string, limit = 20): Promise<MentionItem[]> {
	if (!query) {
		return [];
	}
	const symbols = await vscode.commands.executeCommand<vscode.SymbolInformation[]>(
		'vscode.executeWorkspaceSymbolProvider',
		query
	);
	if (!symbols || symbols.length === 0) {
		return [];
	}
	const items: MentionItem[] = [];
	for (const sym of symbols.slice(0, limit * 2)) {
		const rel = vscode.workspace.asRelativePath(sym.location.uri, false);
		const line = sym.location.range.start.line + 1;
		items.push({
			kind: 'symbol',
			label: sym.name,
			detail: `${rel}:${line}`,
			insert: '@' + sym.name,
			ref: JSON.stringify({
				name: sym.name,
				uri: sym.location.uri.toString(),
				range: {
					start: { line: sym.location.range.start.line, character: sym.location.range.start.character },
					end: { line: sym.location.range.end.line, character: sym.location.range.end.character }
				}
			})
		});
	}
	return items.slice(0, limit);
}

/**
 * Parse @-mentions out of the raw input text. We accept tokens like
 * `@src/foo/bar.ts`, `@MyClass`, `@workspace`, `@selection`. A mention ends
 * on whitespace.
 */
export function parseMentions(text: string): ParsedMention[] {
	const out: ParsedMention[] = [];
	const seen = new Set<string>();
	const re = /(^|\s)(@[^\s@]+)/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(text))) {
		const token = m[2];
		if (seen.has(token)) {
			continue;
		}
		seen.add(token);
		const body = token.slice(1);
		if (body === 'workspace') {
			out.push({ kind: 'workspace', token, ref: 'workspace' });
		} else if (body === 'selection') {
			out.push({ kind: 'selection', token, ref: 'selection' });
		} else if (body.includes('/') || body.includes('\\') || body.includes('.')) {
			// Heuristic: looks like a path — treat as file.
			out.push({ kind: 'file', token, ref: body });
		} else {
			// Otherwise, treat as a symbol name. Resolution happens later.
			out.push({ kind: 'symbol', token, ref: body });
		}
	}
	return out;
}

function truncate(content: string, warnLabel: string): string {
	if (content.length <= MAX_CONTENT_CHARS) {
		return content;
	}
	return content.slice(0, MAX_CONTENT_CHARS) + `\n\n… [truncated ${content.length - MAX_CONTENT_CHARS} chars — ${warnLabel}]`;
}

async function resolveFile(ref: string): Promise<{ header: string; body: string } | undefined> {
	const folders = vscode.workspace.workspaceFolders;
	if (!folders || folders.length === 0) {
		return undefined;
	}
	// Try each workspace folder in turn.
	for (const folder of folders) {
		const uri = vscode.Uri.joinPath(folder.uri, ref);
		try {
			const data = await vscode.workspace.fs.readFile(uri);
			let text = new TextDecoder('utf-8').decode(data);
			const lineCount = text.split('\n').length;
			if (lineCount > MAX_FILE_LINES) {
				const head = text.split('\n').slice(0, MAX_FILE_LINES).join('\n');
				text = head + `\n\n… [truncated: file has ${lineCount} lines, showing first ${MAX_FILE_LINES}]`;
			}
			text = truncate(text, 'max 60k chars');
			return {
				header: `- File @${ref}`,
				body: `### @${ref}\n\`\`\`\n${text}\n\`\`\``
			};
		} catch {
			// try next folder
		}
	}
	return { header: `- File @${ref} (not found)`, body: `### @${ref}\n[file not found in workspace]` };
}

async function resolveSymbol(ref: string): Promise<{ header: string; body: string } | undefined> {
	// Try to parse stored JSON payload first (from picker), else look up by name.
	let name: string | undefined;
	let uri: vscode.Uri | undefined;
	let range: vscode.Range | undefined;
	try {
		const parsed = JSON.parse(ref) as { name: string; uri: string; range: { start: { line: number; character: number }; end: { line: number; character: number } } };
		name = parsed.name;
		uri = vscode.Uri.parse(parsed.uri);
		range = new vscode.Range(parsed.range.start.line, parsed.range.start.character, parsed.range.end.line, parsed.range.end.character);
	} catch {
		name = ref;
		const syms = await vscode.commands.executeCommand<vscode.SymbolInformation[]>(
			'vscode.executeWorkspaceSymbolProvider',
			ref
		);
		const first = (syms ?? [])[0];
		if (first) {
			uri = first.location.uri;
			range = first.location.range;
		}
	}
	if (!uri || !range) {
		return { header: `- Symbol @${ref} (not found)`, body: `### @${ref}\n[symbol not found]` };
	}
	try {
		const data = await vscode.workspace.fs.readFile(uri);
		const text = new TextDecoder('utf-8').decode(data);
		const lines = text.split('\n');
		const startLine = Math.max(0, range.start.line - 2);
		const endLine = Math.min(lines.length, range.start.line + MAX_SYMBOL_CONTEXT_LINES);
		const excerpt = lines.slice(startLine, endLine).join('\n');
		const rel = vscode.workspace.asRelativePath(uri, false);
		return {
			header: `- Symbol @${name ?? ref} (${rel}:${range.start.line + 1})`,
			body: `### @${name ?? ref} — ${rel}:${range.start.line + 1}\n\`\`\`\n${truncate(excerpt, 'symbol context capped')}\n\`\`\``
		};
	} catch {
		return { header: `- Symbol @${name ?? ref} (unreadable)`, body: `### @${name ?? ref}\n[could not read source]` };
	}
}

async function resolveWorkspace(): Promise<{ header: string; body: string } | undefined> {
	const folders = vscode.workspace.workspaceFolders;
	if (!folders || folders.length === 0) {
		return { header: `- Workspace @workspace (none open)`, body: `### @workspace\n[no workspace folder open]` };
	}
	const uris = await vscode.workspace.findFiles('**/*', DEFAULT_FILE_EXCLUDE, MAX_TREE_ENTRIES + 1);
	const paths = uris
		.slice(0, MAX_TREE_ENTRIES)
		.map(u => vscode.workspace.asRelativePath(u, false))
		.sort();
	const more = uris.length > MAX_TREE_ENTRIES ? `\n… (+${uris.length - MAX_TREE_ENTRIES} more files)` : '';
	const root = folders.map(f => f.name).join(', ');
	return {
		header: `- Workspace @workspace (${paths.length} files from ${root})`,
		body: `### @workspace — ${root}\n\`\`\`\n${paths.join('\n')}${more}\n\`\`\``
	};
}

function resolveSelection(): { header: string; body: string } {
	const ed = vscode.window.activeTextEditor;
	if (!ed || ed.selection.isEmpty) {
		return { header: `- Selection @selection (empty)`, body: `### @selection\n[no active selection]` };
	}
	const rel = vscode.workspace.asRelativePath(ed.document.uri, false);
	const sel = ed.document.getText(ed.selection);
	const startLine = ed.selection.start.line + 1;
	const endLine = ed.selection.end.line + 1;
	return {
		header: `- Selection @selection (${rel}:${startLine}-${endLine})`,
		body: `### @selection — ${rel}:${startLine}-${endLine}\n\`\`\`\n${truncate(sel, 'selection capped')}\n\`\`\``
	};
}

/**
 * Resolve every mention in `text` to its context block and return the final
 * string that should be sent to the model (prepended with a Context header).
 */
export async function resolveMentionsForPrompt(text: string): Promise<string> {
	const mentions = parseMentions(text);
	if (mentions.length === 0) {
		return text;
	}

	const headers: string[] = [];
	const bodies: string[] = [];

	for (const m of mentions) {
		let out: { header: string; body: string } | undefined;
		if (m.kind === 'file') {
			out = await resolveFile(m.ref);
		} else if (m.kind === 'symbol') {
			out = await resolveSymbol(m.ref);
		} else if (m.kind === 'workspace') {
			out = await resolveWorkspace();
		} else if (m.kind === 'selection') {
			out = resolveSelection();
		}
		if (out) {
			headers.push(out.header);
			bodies.push(out.body);
		}
	}

	if (headers.length === 0) {
		return text;
	}

	const contextBlock = `[Context:\n${headers.join('\n')}\n]`;
	return `${contextBlock}\n\n${bodies.join('\n\n')}\n\n---\n\n${text}`;
}
