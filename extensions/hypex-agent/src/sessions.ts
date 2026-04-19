/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import type { Message } from './providers/IProvider';

export interface Session {
	id: string;
	title: string;
	createdAt: number;
	updatedAt: number;
	messages: Message[];
	providerId?: string;
	model?: string;
}

interface StoredIndex {
	ids: string[];
	activeId?: string;
}

const INDEX_KEY = 'hypex.sessions.index';
const SESSION_PREFIX = 'hypex.session.';
const LEGACY_HISTORY_KEY = 'hypex.chat.history';
const LEGACY_HISTORY_KEY_ALT = 'hypex.history';

function genId(): string {
	// Lightweight UUIDv4-ish (no crypto dep needed for our use-case).
	const hex = '0123456789abcdef';
	let out = '';
	for (let i = 0; i < 32; i++) {
		const r = Math.floor(Math.random() * 16);
		if (i === 12) {
			out += '4';
		} else if (i === 16) {
			out += hex[(r & 0x3) | 0x8];
		} else {
			out += hex[r];
		}
	}
	return `${out.slice(0, 8)}-${out.slice(8, 12)}-${out.slice(12, 16)}-${out.slice(16, 20)}-${out.slice(20)}`;
}

/**
 * SessionManager owns persistent chat sessions. Each session is stored under
 * its own globalState key (`hypex.session.<id>`) so individual reads/writes
 * stay small. An index key lists known session IDs and the active one.
 */
export class SessionManager {
	private readonly _onDidChange = new vscode.EventEmitter<void>();
	public readonly onDidChange = this._onDidChange.event;

	constructor(private readonly context: vscode.ExtensionContext) {}

	private readIndex(): StoredIndex {
		const idx = this.context.globalState.get<StoredIndex>(INDEX_KEY);
		if (idx && Array.isArray(idx.ids)) {
			return { ids: [...idx.ids], activeId: idx.activeId };
		}
		return { ids: [] };
	}

	private async writeIndex(idx: StoredIndex): Promise<void> {
		await this.context.globalState.update(INDEX_KEY, idx);
	}

	private readSession(id: string): Session | undefined {
		return this.context.globalState.get<Session>(SESSION_PREFIX + id);
	}

	async list(): Promise<Session[]> {
		const idx = this.readIndex();
		const out: Session[] = [];
		for (const id of idx.ids) {
			const s = this.readSession(id);
			if (s) out.push(s);
		}
		out.sort((a, b) => b.updatedAt - a.updatedAt);
		return out;
	}

	async get(id: string): Promise<Session | null> {
		return this.readSession(id) ?? null;
	}

	async create(): Promise<Session> {
		const now = Date.now();
		const session: Session = {
			id: genId(),
			title: 'New chat',
			createdAt: now,
			updatedAt: now,
			messages: []
		};
		await this.context.globalState.update(SESSION_PREFIX + session.id, session);
		const idx = this.readIndex();
		idx.ids.unshift(session.id);
		idx.activeId = session.id;
		await this.writeIndex(idx);
		this._onDidChange.fire();
		return session;
	}

	async save(session: Session): Promise<void> {
		session.updatedAt = Date.now();
		await this.context.globalState.update(SESSION_PREFIX + session.id, session);
		const idx = this.readIndex();
		if (!idx.ids.includes(session.id)) {
			idx.ids.unshift(session.id);
			await this.writeIndex(idx);
		}
		this._onDidChange.fire();
	}

	async delete(id: string): Promise<void> {
		await this.context.globalState.update(SESSION_PREFIX + id, undefined);
		const idx = this.readIndex();
		idx.ids = idx.ids.filter(x => x !== id);
		if (idx.activeId === id) {
			idx.activeId = idx.ids[0];
		}
		await this.writeIndex(idx);
		this._onDidChange.fire();
	}

	async rename(id: string, title: string): Promise<void> {
		const s = this.readSession(id);
		if (!s) return;
		s.title = title.trim() || 'Untitled';
		s.updatedAt = Date.now();
		await this.context.globalState.update(SESSION_PREFIX + id, s);
		this._onDidChange.fire();
	}

	async setActive(id: string): Promise<void> {
		const idx = this.readIndex();
		if (!idx.ids.includes(id)) return;
		idx.activeId = id;
		await this.writeIndex(idx);
		this._onDidChange.fire();
	}

	async getActive(): Promise<Session> {
		const idx = this.readIndex();
		if (idx.activeId) {
			const s = this.readSession(idx.activeId);
			if (s) return s;
		}
		// No active session — try to migrate legacy history into a Default one.
		const migrated = await this.migrateLegacyIfNeeded();
		if (migrated) return migrated;
		// Fall back to any existing session or create a new one.
		const list = await this.list();
		if (list.length > 0) {
			await this.setActive(list[0].id);
			return list[0];
		}
		return await this.create();
	}

	/**
	 * Export a single session as a markdown string (with frontmatter).
	 */
	async exportOne(id: string): Promise<string> {
		const s = this.readSession(id);
		if (!s) throw new Error(`No session with id ${id}`);
		return sessionToMarkdownWithFrontmatter(s);
	}

	/**
	 * Export all sessions as a single markdown bundle with `---` frontmatter
	 * separators. Zero-dep, trivial to parse back.
	 */
	async exportAll(): Promise<string> {
		const idx = this.readIndex();
		const parts: string[] = [];
		parts.push('<!-- hypex-session-bundle v1 -->');
		parts.push(`<!-- exported: ${new Date().toISOString()} -->`);
		parts.push('');
		for (const id of idx.ids) {
			const s = this.readSession(id);
			if (!s) continue;
			parts.push(sessionToMarkdownWithFrontmatter(s));
			parts.push('');
		}
		return parts.join('\n');
	}

	/**
	 * Import sessions from a markdown bundle (or single-session file).
	 * Dedup by id: if a session with the same id already exists, assign a new
	 * id to the imported one. Preserves original timestamps when available.
	 * Returns the number of imported sessions.
	 */
	async importFromMarkdown(text: string): Promise<number> {
		const parsed = parseSessionBundle(text);
		if (parsed.length === 0) return 0;
		const idx = this.readIndex();
		const existingIds = new Set(idx.ids);
		let imported = 0;
		for (const p of parsed) {
			let id = p.id;
			if (!id || existingIds.has(id)) {
				id = genId();
			}
			const now = Date.now();
			const session: Session = {
				id,
				title: p.title || 'Imported',
				createdAt: typeof p.createdAt === 'number' ? p.createdAt : now,
				updatedAt: typeof p.updatedAt === 'number' ? p.updatedAt : now,
				messages: p.messages,
				providerId: p.providerId,
				model: p.model
			};
			await this.context.globalState.update(SESSION_PREFIX + session.id, session);
			idx.ids.unshift(session.id);
			existingIds.add(session.id);
			imported++;
		}
		await this.writeIndex(idx);
		this._onDidChange.fire();
		return imported;
	}

	/**
	 * One-shot migration from the pre-multi-session globalState keys. If any
	 * old history is found it's wrapped into a "Default" session; otherwise
	 * we simply create an empty starter session.
	 */
	private async migrateLegacyIfNeeded(): Promise<Session | undefined> {
		let legacy = this.context.globalState.get<Message[]>(LEGACY_HISTORY_KEY);
		if (!Array.isArray(legacy) || legacy.length === 0) {
			legacy = this.context.globalState.get<Message[]>(LEGACY_HISTORY_KEY_ALT);
		}
		if (!Array.isArray(legacy) || legacy.length === 0) {
			return undefined;
		}
		const now = Date.now();
		const session: Session = {
			id: genId(),
			title: 'Default',
			createdAt: now,
			updatedAt: now,
			messages: legacy.slice()
		};
		await this.context.globalState.update(SESSION_PREFIX + session.id, session);
		const idx = this.readIndex();
		idx.ids.unshift(session.id);
		idx.activeId = session.id;
		await this.writeIndex(idx);
		// Drop the old keys so we don't re-migrate.
		await this.context.globalState.update(LEGACY_HISTORY_KEY, undefined);
		await this.context.globalState.update(LEGACY_HISTORY_KEY_ALT, undefined);
		this._onDidChange.fire();
		return session;
	}
}

/** Summarize a session body for UI preview (1 short line). */
export function sessionPreview(session: Session): string {
	const firstUser = session.messages.find(m => m.role === 'user');
	const text = (firstUser?.content ?? '').replace(/\s+/g, ' ').trim();
	if (!text) return '(empty)';
	return text.length > 80 ? text.slice(0, 77) + '...' : text;
}

/** Render a session as markdown for export. */
export function sessionToMarkdown(session: Session): string {
	const lines: string[] = [];
	lines.push(`# ${session.title}`);
	lines.push('');
	lines.push(`_Created: ${new Date(session.createdAt).toISOString()}_`);
	lines.push(`_Updated: ${new Date(session.updatedAt).toISOString()}_`);
	if (session.providerId) lines.push(`_Provider: ${session.providerId}${session.model ? ' · ' + session.model : ''}_`);
	lines.push('');
	for (const m of session.messages) {
		if (m.role === 'user') {
			lines.push('## User');
			lines.push('');
			lines.push(m.content);
			lines.push('');
		} else if (m.role === 'assistant') {
			lines.push('## Assistant');
			lines.push('');
			lines.push(m.content);
			lines.push('');
		}
	}
	return lines.join('\n');
}

/**
 * Render a session with YAML-ish frontmatter so it can be round-tripped by
 * `importFromMarkdown`. Format:
 *   ---
 *   id: <id>
 *   title: <title>
 *   createdAt: <ms>
 *   updatedAt: <ms>
 *   providerId: <id>
 *   model: <name>
 *   ---
 *   # Session: <title>
 *   ...
 */
export function sessionToMarkdownWithFrontmatter(session: Session): string {
	const fm: string[] = ['---'];
	fm.push(`id: ${session.id}`);
	fm.push(`title: ${escapeYamlValue(session.title)}`);
	fm.push(`createdAt: ${session.createdAt}`);
	fm.push(`updatedAt: ${session.updatedAt}`);
	if (session.providerId) fm.push(`providerId: ${session.providerId}`);
	if (session.model) fm.push(`model: ${escapeYamlValue(session.model)}`);
	fm.push('---');
	const body: string[] = [];
	body.push(`# Session: ${session.title}`);
	body.push('');
	body.push(`Created: ${new Date(session.createdAt).toISOString()}`);
	body.push(`Updated: ${new Date(session.updatedAt).toISOString()}`);
	if (session.providerId) body.push(`Provider: ${session.providerId}`);
	if (session.model) body.push(`Model: ${session.model}`);
	body.push('');
	for (const m of session.messages) {
		if (m.role === 'user') {
			body.push('## User');
			body.push('');
			body.push(m.content);
			body.push('');
		} else if (m.role === 'assistant') {
			body.push('## Assistant');
			body.push('');
			body.push(m.content);
			body.push('');
		}
	}
	return fm.join('\n') + '\n' + body.join('\n');
}

function escapeYamlValue(v: string): string {
	// Quote if contains special chars or leading/trailing spaces.
	if (/^[\w .\-_/:+]*$/.test(v) && !v.startsWith(' ') && !v.endsWith(' ')) return v;
	return JSON.stringify(v);
}

function unescapeYamlValue(v: string): string {
	v = v.trim();
	if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
		try {
			return JSON.parse(v.startsWith("'") ? `"${v.slice(1, -1).replace(/"/g, '\\"')}"` : v);
		} catch {
			return v.slice(1, -1);
		}
	}
	return v;
}

interface ParsedSession {
	id?: string;
	title: string;
	createdAt?: number;
	updatedAt?: number;
	providerId?: string;
	model?: string;
	messages: Message[];
}

/**
 * Parse a markdown bundle (one or many sessions) back into Session-shaped
 * records. Tolerant: missing frontmatter is OK (title taken from `# Session:`
 * heading, ids/timestamps regenerated by the caller).
 */
export function parseSessionBundle(text: string): ParsedSession[] {
	// Split on frontmatter starts — each `---\n...---` block begins a session.
	const lines = text.split(/\r?\n/);
	const sessions: ParsedSession[] = [];
	let i = 0;
	// If the file has no frontmatter at all, treat the whole thing as one
	// session parsed from the body only.
	const hasFrontmatter = lines.some(l => l.trim() === '---');
	if (!hasFrontmatter) {
		const s = parseSessionBody(lines, {});
		if (s) sessions.push(s);
		return sessions;
	}
	while (i < lines.length) {
		// Find next frontmatter opener.
		while (i < lines.length && lines[i].trim() !== '---') i++;
		if (i >= lines.length) break;
		i++; // skip opener
		const fm: Record<string, string> = {};
		while (i < lines.length && lines[i].trim() !== '---') {
			const line = lines[i];
			const m = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(line);
			if (m) fm[m[1]] = unescapeYamlValue(m[2]);
			i++;
		}
		if (i < lines.length) i++; // skip closer
		// Body runs until next frontmatter opener.
		const bodyStart = i;
		while (i < lines.length && lines[i].trim() !== '---') i++;
		const bodyLines = lines.slice(bodyStart, i);
		const parsed = parseSessionBody(bodyLines, fm);
		if (parsed) sessions.push(parsed);
	}
	return sessions;
}

function parseSessionBody(lines: string[], fm: Record<string, string>): ParsedSession | null {
	const messages: Message[] = [];
	let title = fm.title || 'Imported session';
	let currentRole: 'user' | 'assistant' | null = null;
	let buf: string[] = [];
	const flush = () => {
		if (currentRole) {
			const content = buf.join('\n').replace(/^\s+|\s+$/g, '');
			if (content) messages.push({ role: currentRole, content });
		}
		buf = [];
	};
	for (const raw of lines) {
		const line = raw;
		if (/^#\s+Session:\s*/i.test(line)) {
			if (!fm.title) title = line.replace(/^#\s+Session:\s*/i, '').trim() || title;
			continue;
		}
		if (/^#\s+/.test(line) && !currentRole) {
			// Treat a leading `# Title` (no "Session:" prefix) as the title too.
			if (!fm.title) title = line.replace(/^#\s+/, '').trim() || title;
			continue;
		}
		if (/^##\s+User\s*$/i.test(line)) {
			flush();
			currentRole = 'user';
			continue;
		}
		if (/^##\s+Assistant\s*$/i.test(line)) {
			flush();
			currentRole = 'assistant';
			continue;
		}
		if (!currentRole) {
			// Skip preamble lines (Created:, Updated:, Provider:, Model:, blank).
			continue;
		}
		buf.push(line);
	}
	flush();
	if (messages.length === 0 && !fm.id) return null;
	const createdAt = fm.createdAt ? Number(fm.createdAt) : undefined;
	const updatedAt = fm.updatedAt ? Number(fm.updatedAt) : undefined;
	return {
		id: fm.id,
		title,
		createdAt: Number.isFinite(createdAt) ? createdAt : undefined,
		updatedAt: Number.isFinite(updatedAt) ? updatedAt : undefined,
		providerId: fm.providerId,
		model: fm.model,
		messages
	};
}
