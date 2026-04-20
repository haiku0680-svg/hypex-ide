import * as vscode from 'vscode';
import * as path from 'path';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as dns from 'dns';
import * as net from 'net';
import { URL } from 'url';
import { promisify } from 'util';
import type { ToolSchema } from '../providers/IProvider';
import { appendMemory, deleteMemorySection, readMemory, writeMemory } from '../memory';
import { DESKTOP_TOOL_SCHEMAS, DESKTOP_TOOLS } from './desktopControl';
import { ARTIFACT_TOOL_SCHEMAS, ARTIFACT_TOOLS } from './artifactTools';

const dnsLookup = promisify(dns.lookup);

export interface ToolContext {
	workspaceRoot: string;
	autoApprove: Set<string>;
}

export interface ToolResult {
	ok: boolean;
	content: string;
}

export type ToolHandler = (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>;

export const TOOL_SCHEMAS: ToolSchema[] = [
	{
		name: 'read_file',
		description: 'Read the full contents of a file in the workspace. Use this before editing to understand current state.',
		parameters: {
			type: 'object',
			properties: {
				path: { type: 'string', description: 'Workspace-relative path to the file.' }
			},
			required: ['path']
		}
	},
	{
		name: 'write_file',
		description: 'Create a new file or fully overwrite an existing one. Prefer edit_file for modifications. When the user refers to "the open file", "ce fichier", "le fichier ouvert", "this file" without naming a path, use the path shown in the system prompt under `## Active editor` — do NOT invent a filename based on the conversation topic. Pass REAL newlines in the content (use actual line breaks in the JSON string, which JSON encodes as \\n on the wire) — never emit literal two-char "\\n" sequences in the file body or the file will collapse onto one line.',
		parameters: {
			type: 'object',
			properties: {
				path: { type: 'string', description: 'Workspace-relative path. If the user meant the currently-open editor, use the exact path from the `## Active editor` block of the system prompt.' },
				content: { type: 'string', description: 'Full file content. Use real newlines (LF), not backslash-n text.' }
			},
			required: ['path', 'content']
		}
	},
	{
		name: 'edit_file',
		description: 'Replace an exact string in a file. old_string must match verbatim and be unique.',
		parameters: {
			type: 'object',
			properties: {
				path: { type: 'string' },
				old_string: { type: 'string', description: 'Exact text to find. Must be unique in the file.' },
				new_string: { type: 'string', description: 'Replacement text.' }
			},
			required: ['path', 'old_string', 'new_string']
		}
	},
	{
		name: 'search_codebase',
		description: 'Search for a regex pattern across the workspace. Returns matching file paths and lines.',
		parameters: {
			type: 'object',
			properties: {
				pattern: { type: 'string' },
				glob: { type: 'string', description: 'Optional file glob filter, e.g. "**/*.ts".' }
			},
			required: ['pattern']
		}
	},
	{
		name: 'update_memory',
		description: 'Write to the persistent project memory at .hypex/memory.md. Use to record durable facts about this project that should survive across sessions. Default mode is append.',
		parameters: {
			type: 'object',
			properties: {
				content: { type: 'string', description: 'The memory text. For append/replace this is the new body. For delete_section this is the exact heading (without the "## " prefix).' },
				mode: { type: 'string', enum: ['append', 'replace', 'delete_section'], description: 'append = add a new dated section; replace = overwrite the whole file; delete_section = remove a "## heading" block by name.' }
			},
			required: ['content']
		}
	},
	{
		name: 'run_command',
		description: 'Run a shell command in the workspace root. Avoid long-running or destructive commands without explicit user intent.',
		parameters: {
			type: 'object',
			properties: {
				command: { type: 'string' },
				timeout_ms: { type: 'number', description: 'Kill after this many ms. Default 30000.' }
			},
			required: ['command']
		}
	},
	{
		name: 'web_fetch',
		description: 'Fetch a URL over HTTP(S) and return its body as text. If the response is HTML, tags are stripped to approximate markdown. Blocks private/loopback IPs (SSRF protection). Example: web_fetch({ url: "https://example.com", max_chars: 20000 }).',
		parameters: {
			type: 'object',
			properties: {
				url: { type: 'string', description: 'Absolute http:// or https:// URL.' },
				max_chars: { type: 'number', description: 'Max characters to return. Default 50000.' }
			},
			required: ['url']
		}
	},
	{
		name: 'web_search',
		description: 'Search the web via DuckDuckGo HTML (no API key). Returns a numbered list of title/URL/snippet entries. Example: web_search({ query: "Node 24 fetch timeout", max_results: 5 }).',
		parameters: {
			type: 'object',
			properties: {
				query: { type: 'string', description: 'Search query.' },
				max_results: { type: 'number', description: 'Max results to return. Default 10.' }
			},
			required: ['query']
		}
	},
	{
		name: 'read_sqlite',
		description: 'Run a read-only SELECT query against a SQLite database file and return results as a markdown table. Only SELECT is permitted. Example: read_sqlite({ db_path: "data/app.db", query: "SELECT id, name FROM users LIMIT 10" }).',
		parameters: {
			type: 'object',
			properties: {
				db_path: { type: 'string', description: 'Workspace-relative path to the .sqlite/.db file.' },
				query: { type: 'string', description: 'A single SELECT statement.' },
				max_rows: { type: 'number', description: 'Max rows to return. Default 100.' }
			},
			required: ['db_path', 'query']
		}
	},
	{
		name: 'list_directory',
		description: 'List files and folders at a workspace-relative path, with size and mtime. Directories come first, then files, both sorted by name. Example: list_directory({ path: "src", max_entries: 100 }).',
		parameters: {
			type: 'object',
			properties: {
				path: { type: 'string', description: 'Workspace-relative directory path. Use "." for the root.' },
				max_entries: { type: 'number', description: 'Max entries to return. Default 200.' }
			},
			required: ['path']
		}
	},
	...DESKTOP_TOOL_SCHEMAS,
	...ARTIFACT_TOOL_SCHEMAS
];

// --------------------------------------------------------------------------
// Helpers
// --------------------------------------------------------------------------

function isPrivateIP(ip: string): boolean {
	const fam = net.isIP(ip);
	if (fam === 4) {
		const parts = ip.split('.').map(p => parseInt(p, 10));
		if (parts[0] === 10) return true;
		if (parts[0] === 127) return true;
		if (parts[0] === 0) return true;
		if (parts[0] === 169 && parts[1] === 254) return true; // link-local
		if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
		if (parts[0] === 192 && parts[1] === 168) return true;
		if (parts[0] >= 224) return true; // multicast / reserved
		return false;
	}
	if (fam === 6) {
		const lower = ip.toLowerCase();
		if (lower === '::1' || lower === '::') return true;
		if (lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) return true;
		// IPv4-mapped ::ffff:a.b.c.d
		const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
		if (mapped) return isPrivateIP(mapped[1]);
		return false;
	}
	return false;
}

function htmlToText(html: string): string {
	// minimal html -> text conversion
	let s = html;
	s = s.replace(/<script[\s\S]*?<\/script>/gi, '');
	s = s.replace(/<style[\s\S]*?<\/style>/gi, '');
	s = s.replace(/<noscript[\s\S]*?<\/noscript>/gi, '');
	s = s.replace(/<!--[\s\S]*?-->/g, '');
	s = s.replace(/<(h[1-6])[^>]*>/gi, '\n\n# ');
	s = s.replace(/<\/(h[1-6])>/gi, '\n');
	s = s.replace(/<br\s*\/?>/gi, '\n');
	s = s.replace(/<\/p>/gi, '\n\n');
	s = s.replace(/<li[^>]*>/gi, '\n- ');
	s = s.replace(/<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, '$2 ($1)');
	s = s.replace(/<[^>]+>/g, '');
	s = s.replace(/&nbsp;/g, ' ');
	s = s.replace(/&amp;/g, '&');
	s = s.replace(/&lt;/g, '<');
	s = s.replace(/&gt;/g, '>');
	s = s.replace(/&quot;/g, '"');
	s = s.replace(/&#39;/g, "'");
	s = s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)));
	s = s.replace(/\n{3,}/g, '\n\n');
	s = s.replace(/[ \t]+\n/g, '\n');
	return s.trim();
}

/**
 * Detect and fix the "escaped newlines" pattern some models produce when
 * they pass tool arguments: the model writes \\n in the JSON value (two
 * chars: backslash + n) instead of a real newline. After JSON.parse we get
 * a literal "\n" pair in the string. When we then write that to a file,
 * the whole file collapses onto one line with visible "\n" text.
 *
 * Heuristic: if the content has MANY literal "\n" pairs AND almost no real
 * newlines, it's almost certainly escaped. Replace in-place.
 *
 * Conservative: only rewrites when the ratio is overwhelming (>= 4 literal
 * vs 0 real, or at least 8x the real-newline count) so we don't corrupt
 * legitimate content like regex source or JSON string literals.
 */
function normalizeEscapedNewlines(s: string): string {
	if (!s) return s;
	const realNewlines = (s.match(/\n/g) || []).length;
	const literalPairs = (s.match(/\\n/g) || []).length;
	if (literalPairs === 0) return s;
	const shouldFix = (realNewlines === 0 && literalPairs >= 4)
		|| (literalPairs >= 8 && literalPairs >= realNewlines * 8);
	if (!shouldFix) return s;
	return s
		.replace(/\\r\\n/g, '\n')
		.replace(/\\n/g, '\n')
		.replace(/\\t/g, '\t')
		.replace(/\\"/g, '"')
		.replace(/\\'/g, "'")
		.replace(/\\\\/g, '\\');
}

function resolveInsideWorkspace(ctx: ToolContext, rel: string): string | null {
	const abs = path.resolve(ctx.workspaceRoot, rel);
	const root = path.resolve(ctx.workspaceRoot);
	const relPart = path.relative(root, abs);
	if (relPart.startsWith('..') || path.isAbsolute(relPart)) {
		return null;
	}
	return abs;
}

async function fetchWithTimeout(url: string, timeoutMs: number, maxRedirects: number): Promise<{ status: number; contentType: string; body: string }> {
	let currentUrl = url;
	let redirects = 0;
	while (true) {
		const parsed = new URL(currentUrl);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			throw new Error(`Unsupported protocol: ${parsed.protocol}`);
		}
		// SSRF guard: resolve hostname, reject private
		const host = parsed.hostname;
		if (net.isIP(host)) {
			if (isPrivateIP(host)) throw new Error(`Refusing to fetch private IP: ${host}`);
		} else {
			const lookup = await dnsLookup(host, { all: true });
			for (const addr of lookup) {
				if (isPrivateIP(addr.address)) {
					throw new Error(`Refusing to fetch host that resolves to private IP: ${host} -> ${addr.address}`);
				}
			}
		}

		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		let res: Response;
		try {
			res = await fetch(currentUrl, {
				method: 'GET',
				redirect: 'manual',
				signal: controller.signal,
				headers: {
					'User-Agent': 'Hypex-Agent/0.8',
					'Accept': 'text/html,text/plain,application/json;q=0.9,*/*;q=0.5'
				}
			});
		} finally {
			clearTimeout(timer);
		}

		if (res.status >= 300 && res.status < 400) {
			const loc = res.headers.get('location');
			if (!loc) {
				return { status: res.status, contentType: res.headers.get('content-type') ?? '', body: '' };
			}
			redirects++;
			if (redirects > maxRedirects) {
				throw new Error(`Too many redirects (> ${maxRedirects})`);
			}
			currentUrl = new URL(loc, currentUrl).toString();
			continue;
		}

		const contentType = res.headers.get('content-type') ?? '';
		const body = await res.text();
		return { status: res.status, contentType, body };
	}
}

// --------------------------------------------------------------------------
// Tools
// --------------------------------------------------------------------------

export const TOOLS: Record<string, ToolHandler> = {
	async read_file(args, ctx) {
		const rel = String(args.path ?? '');
		const abs = resolveInsideWorkspace(ctx, rel);
		if (!abs) {
			return { ok: false, content: `read_file: refused — path "${rel}" escapes the workspace root` };
		}
		const uri = vscode.Uri.file(abs);
		try {
			const bytes = await vscode.workspace.fs.readFile(uri);
			return { ok: true, content: Buffer.from(bytes).toString('utf8') };
		} catch (e) {
			return { ok: false, content: `read_file error: ${(e as Error).message}` };
		}
	},

	async write_file(args, ctx) {
		const rel = String(args.path ?? '');
		let content = normalizeEscapedNewlines(String(args.content ?? ''));
		const abs = resolveInsideWorkspace(ctx, rel);
		if (!abs) {
			return { ok: false, content: `write_file: refused — path "${rel}" escapes the workspace root` };
		}
		const uri = vscode.Uri.file(abs);
		try {
			// Probe: does the file exist on disk?
			let fileExistsOnDisk = false;
			try {
				await vscode.workspace.fs.stat(uri);
				fileExistsOnDisk = true;
			} catch { /* new file */ }

			if (fileExistsOnDisk) {
				// Existing file — always go through applyEdit so dirty buffers
				// and the undo stack stay consistent. Never mix with fs.writeFile
				// here: that's what produced the "content of the file is newer"
				// conflicts in beta.9.
				let doc = await vscode.workspace.openTextDocument(uri);
				// If the buffer is dirty (stale baseline mtime or user had
				// unsaved edits the agent is now being asked to replace), revert
				// to disk first. Otherwise doc.save() after our applyEdit will
				// fail with "The content of the file is newer".
				if (doc.isDirty) {
					await vscode.window.showTextDocument(doc, { preserveFocus: true, preview: false });
					await vscode.commands.executeCommand('workbench.action.files.revert');
					doc = await vscode.workspace.openTextDocument(uri);
				}
				const fullRange = new vscode.Range(
					new vscode.Position(0, 0),
					doc.lineAt(doc.lineCount - 1).range.end
				);
				const edit = new vscode.WorkspaceEdit();
				edit.replace(uri, fullRange, content);
				const applied = await vscode.workspace.applyEdit(edit);
				if (!applied) {
					return { ok: false, content: `write_file: editor rejected the edit for ${rel}` };
				}
				await vscode.window.showTextDocument(doc, { preserveFocus: true, preview: false });
				await doc.save();
			} else {
				// New file — fs.writeFile creates it, then reveal.
				await vscode.workspace.fs.writeFile(uri, Buffer.from(content, 'utf8'));
				try {
					const doc = await vscode.workspace.openTextDocument(uri);
					await vscode.window.showTextDocument(doc, { preserveFocus: true, preview: false });
				} catch { /* best-effort reveal */ }
			}
			return { ok: true, content: `wrote ${rel} (${content.length} bytes)` };
		} catch (e) {
			return { ok: false, content: `write_file error: ${(e as Error).message}` };
		}
	},

	async edit_file(args, ctx) {
		const rel = String(args.path ?? '');
		const oldStr = normalizeEscapedNewlines(String(args.old_string ?? ''));
		const newStr = normalizeEscapedNewlines(String(args.new_string ?? ''));
		const abs = resolveInsideWorkspace(ctx, rel);
		if (!abs) {
			return { ok: false, content: `edit_file: refused — path "${rel}" escapes the workspace root` };
		}
		const uri = vscode.Uri.file(abs);
		try {
			let doc = await vscode.workspace.openTextDocument(uri);
			if (doc.isDirty) {
				await vscode.window.showTextDocument(doc, { preserveFocus: true, preview: false });
				await vscode.commands.executeCommand('workbench.action.files.revert');
				doc = await vscode.workspace.openTextDocument(uri);
			}
			const current = doc.getText();
			const occurrences = current.split(oldStr).length - 1;
			if (occurrences === 0) {
				return { ok: false, content: `edit_file: old_string not found in ${rel}` };
			}
			if (occurrences > 1) {
				return { ok: false, content: `edit_file: old_string matches ${occurrences} times in ${rel}; make it more unique` };
			}
			const idx = current.indexOf(oldStr);
			const startPos = doc.positionAt(idx);
			const endPos = doc.positionAt(idx + oldStr.length);
			const range = new vscode.Range(startPos, endPos);

			const edit = new vscode.WorkspaceEdit();
			edit.replace(uri, range, newStr);
			const applied = await vscode.workspace.applyEdit(edit);
			if (!applied) {
				return { ok: false, content: `edit_file: editor rejected the edit for ${rel} (buffer may be in a conflicting state — try Save in the editor then retry)` };
			}
			await vscode.window.showTextDocument(doc, { preserveFocus: true, preview: false, selection: range });
			await doc.save();
			return { ok: true, content: `edited ${rel}` };
		} catch (e) {
			return { ok: false, content: `edit_file error: ${(e as Error).message}` };
		}
	},

	async search_codebase(args) {
		const pattern = String(args.pattern ?? '');
		const glob = typeof args.glob === 'string' ? args.glob : undefined;
		try {
			const results: string[] = [];
			const files = await vscode.workspace.findFiles(glob ?? '**/*', '**/node_modules/**', 500);
			const re = new RegExp(pattern, 'gm');
			for (const uri of files) {
				let bytes: Uint8Array | null = null;
				try { bytes = await vscode.workspace.fs.readFile(uri); } catch { bytes = null; }
				if (!bytes) continue;
				const text = Buffer.from(bytes).toString('utf8');
				const lines = text.split('\n');
				for (let i = 0; i < lines.length; i++) {
					if (re.test(lines[i])) {
						results.push(`${vscode.workspace.asRelativePath(uri)}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
						if (results.length >= 100) break;
					}
					re.lastIndex = 0;
				}
				if (results.length >= 100) break;
			}
			const truncated = results.length >= 100;
			const content = results.length
				? results.join('\n') + (truncated ? '\n\n(truncated at 100 matches — narrow the pattern or pass a more specific `glob`)' : '')
				: '(no matches)';
			return { ok: true, content };
		} catch (e) {
			return { ok: false, content: `search_codebase error: ${(e as Error).message}` };
		}
	},

	async update_memory(args) {
		const content = String(args.content ?? '').trim();
		const mode = (args.mode === 'replace' || args.mode === 'delete_section') ? args.mode : 'append';
		if (!content) return { ok: false, content: 'update_memory: content is required' };
		try {
			if (mode === 'append') {
				await appendMemory(content);
				return { ok: true, content: 'memory appended' };
			}
			if (mode === 'replace') {
				await writeMemory(content.endsWith('\n') ? content : content + '\n');
				return { ok: true, content: 'memory replaced' };
			}
			// delete_section
			const removed = await deleteMemorySection(content);
			return removed
				? { ok: true, content: `memory section "${content}" removed` }
				: { ok: false, content: `memory section "${content}" not found (current memory: ${(await readMemory()).length} chars)` };
		} catch (e) {
			return { ok: false, content: `update_memory error: ${(e as Error).message}` };
		}
	},

	async run_command(args, ctx) {
		const command = String(args.command ?? '');
		const timeoutMs = typeof args.timeout_ms === 'number' ? args.timeout_ms : 30000;
		// Remote-SSH awareness: when Hypex runs on the extension host of a
		// remote, `cp.exec` still runs on the remote (good). But when Hypex
		// runs LOCAL UI connected to a remote workspace, the command is
		// executed locally against the local fs, which is usually NOT what the
		// user wants. Prepend a warning so the model surfaces it in chat.
		const remoteName = vscode.env.remoteName;
		const isRemoteWorkspace = !!remoteName;
		const prefix = isRemoteWorkspace
			? `[hypex warning] You are in a remote workspace (${remoteName}). run_command executes on the extension host of that remote. If you expected a LOCAL shell, open a new terminal instead.\n`
			: '';
		return new Promise<ToolResult>(resolve => {
			cp.exec(command, { cwd: ctx.workspaceRoot, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
				const out = (stdout || '') + (stderr ? `\n[stderr]\n${stderr}` : '');
				if (err && !stdout && !stderr) {
					resolve({ ok: false, content: prefix + `run_command error: ${err.message}` });
					return;
				}
				resolve({ ok: !err, content: (prefix + out).slice(0, 100_000) });
			});
		});
	},

	async web_fetch(args) {
		const url = String(args.url ?? '').trim();
		const maxChars = typeof args.max_chars === 'number' && args.max_chars > 0 ? Math.min(args.max_chars, 500_000) : 50_000;
		if (!url) return { ok: false, content: 'web_fetch: url is required' };
		if (typeof (globalThis as any).fetch !== 'function') {
			return { ok: false, content: 'web_fetch: fetch() is not available in this Node runtime' };
		}
		try {
			const { status, contentType, body } = await fetchWithTimeout(url, 20_000, 5);
			if (status < 200 || status >= 300) {
				return { ok: false, content: `web_fetch: HTTP ${status} from ${url}` };
			}
			const isHtml = /text\/html|application\/xhtml/i.test(contentType) || /^\s*<!doctype html|<html/i.test(body);
			let text = isHtml ? htmlToText(body) : body;
			let truncated = false;
			if (text.length > maxChars) {
				text = text.slice(0, maxChars);
				truncated = true;
			}
			const header = `[web_fetch ${status} ${contentType || 'unknown'}] ${url}${truncated ? ` (truncated to ${maxChars} chars)` : ''}\n\n`;
			return { ok: true, content: header + text };
		} catch (e) {
			return { ok: false, content: `web_fetch error: ${(e as Error).message}` };
		}
	},

	async web_search(args) {
		const query = String(args.query ?? '').trim();
		const maxResults = typeof args.max_results === 'number' && args.max_results > 0 ? Math.min(args.max_results, 25) : 10;
		if (!query) return { ok: false, content: 'web_search: query is required' };
		if (typeof (globalThis as any).fetch !== 'function') {
			return { ok: false, content: 'web_search: fetch() is not available in this Node runtime' };
		}
		try {
			const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
			const { status, body } = await fetchWithTimeout(ddgUrl, 20_000, 5);
			if (status < 200 || status >= 300) {
				return { ok: false, content: `web_search: DuckDuckGo returned HTTP ${status}` };
			}
			// Parse results. DDG HTML layout: result blocks with <a class="result__a" href="...">title</a> and <a class="result__snippet">snippet</a>.
			const results: { title: string; url: string; snippet: string }[] = [];
			const blockRe = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>|<div[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/div>)/gi;
			let m: RegExpExecArray | null;
			while ((m = blockRe.exec(body)) !== null) {
				let rawUrl = m[1];
				// DDG wraps redirects like /l/?uddg=<encoded>
				const uddg = rawUrl.match(/[?&]uddg=([^&]+)/);
				if (uddg) {
					try { rawUrl = decodeURIComponent(uddg[1]); } catch { /* keep raw */ }
				}
				if (rawUrl.startsWith('//')) rawUrl = 'https:' + rawUrl;
				const title = htmlToText(m[2]).replace(/\s+/g, ' ').trim();
				const snippet = htmlToText(m[3] ?? m[4] ?? '').replace(/\s+/g, ' ').trim();
				if (title && rawUrl) {
					results.push({ title, url: rawUrl, snippet });
					if (results.length >= maxResults) break;
				}
			}
			if (results.length === 0) {
				return { ok: false, content: 'web_search: DuckDuckGo layout changed, please use web_fetch with a specific URL' };
			}
			const formatted = results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`).join('\n\n');
			return { ok: true, content: formatted };
		} catch (e) {
			return { ok: false, content: `web_search error: ${(e as Error).message}` };
		}
	},

	async read_sqlite(args, ctx) {
		const rel = String(args.db_path ?? '').trim();
		const query = String(args.query ?? '').trim();
		const maxRows = typeof args.max_rows === 'number' && args.max_rows > 0 ? Math.min(args.max_rows, 10_000) : 100;
		if (!rel) return { ok: false, content: 'read_sqlite: db_path is required' };
		if (!query) return { ok: false, content: 'read_sqlite: query is required' };
		if (!/^\s*SELECT\s/i.test(query)) {
			return { ok: false, content: 'read_sqlite: only SELECT queries are allowed' };
		}
		// crude guard against multi-statements
		const trimmed = query.replace(/;\s*$/, '');
		if (/;/.test(trimmed)) {
			return { ok: false, content: 'read_sqlite: multiple statements are not allowed' };
		}
		const abs = resolveInsideWorkspace(ctx, rel);
		if (!abs) return { ok: false, content: 'read_sqlite: db_path escapes workspace root' };
		if (!fs.existsSync(abs)) return { ok: false, content: `read_sqlite: file not found: ${rel}` };

		// Try better-sqlite3 via dynamic require.
		let rows: Record<string, unknown>[] | null = null;
		let columns: string[] = [];
		try {
			// eslint-disable-next-line @typescript-eslint/no-var-requires
			const mod = require('better-sqlite3');
			const db = new mod(abs, { readonly: true, fileMustExist: true });
			try {
				const stmt = db.prepare(trimmed);
				let rawRows: unknown[];
				try {
					rawRows = stmt.all() as unknown[];
				} catch (e) {
					// non-SELECT-returning prepared statement (shouldn't happen due to regex)
					return { ok: false, content: `read_sqlite: ${(e as Error).message}` };
				}
				rows = rawRows.slice(0, maxRows) as Record<string, unknown>[];
				if (rows.length > 0) {
					columns = Object.keys(rows[0]);
				} else {
					// try to infer columns
					try {
						columns = (stmt.columns() as { name: string }[]).map(c => c.name);
					} catch {
						columns = [];
					}
				}
			} finally {
				db.close();
			}
		} catch (modErr) {
			// Fallback: sqlite3 CLI
			const cliAvailable = await new Promise<boolean>(resolve => {
				cp.exec(process.platform === 'win32' ? 'where sqlite3' : 'which sqlite3', (err, stdout) => {
					resolve(!err && !!stdout.trim());
				});
			});
			if (!cliAvailable) {
				return {
					ok: false,
					content: 'read_sqlite: no SQLite engine available. Install `better-sqlite3` into the extension node_modules or add the `sqlite3` CLI to PATH.'
				};
			}
			// Use sqlite3 CLI with .mode json
			try {
				const output = await new Promise<string>((resolve, reject) => {
					const proc = cp.execFile(
						'sqlite3',
						['-json', '-readonly', abs, trimmed],
						{ timeout: 20_000, maxBuffer: 8 * 1024 * 1024 },
						(err, stdout, stderr) => {
							if (err) {
								reject(new Error(stderr || err.message));
								return;
							}
							resolve(stdout);
						}
					);
					proc.on('error', reject);
				});
				const trimmedOut = output.trim();
				if (!trimmedOut) {
					rows = [];
					columns = [];
				} else {
					try {
						rows = JSON.parse(trimmedOut) as Record<string, unknown>[];
						rows = rows.slice(0, maxRows);
						columns = rows.length > 0 ? Object.keys(rows[0]) : [];
					} catch (e) {
						return { ok: false, content: `read_sqlite: could not parse sqlite3 CLI output (${(e as Error).message})` };
					}
				}
			} catch (cliErr) {
				return { ok: false, content: `read_sqlite CLI error: ${(cliErr as Error).message}` };
			}
		}

		if (!rows || rows.length === 0) {
			return { ok: true, content: '(no rows)' };
		}
		// Format markdown table.
		const header = `| ${columns.join(' | ')} |`;
		const sep = `| ${columns.map(() => '---').join(' | ')} |`;
		const cell = (v: unknown): string => {
			if (v === null || v === undefined) return '';
			if (Buffer.isBuffer(v)) return `<BLOB ${v.length}B>`;
			const s = typeof v === 'string' ? v : JSON.stringify(v);
			return s.replace(/\|/g, '\\|').replace(/\n/g, ' ').slice(0, 500);
		};
		const body = rows.map(r => `| ${columns.map(c => cell(r[c])).join(' | ')} |`).join('\n');
		const footer = rows.length >= maxRows ? `\n\n(truncated at ${maxRows} rows)` : '';
		return { ok: true, content: `${header}\n${sep}\n${body}${footer}` };
	},

	async list_directory(args, ctx) {
		const rel = String(args.path ?? '.').trim() || '.';
		const maxEntries = typeof args.max_entries === 'number' && args.max_entries > 0 ? Math.min(args.max_entries, 2000) : 200;
		const abs = resolveInsideWorkspace(ctx, rel);
		if (!abs) return { ok: false, content: 'list_directory: path escapes workspace root' };
		try {
			const stat = await fs.promises.stat(abs);
			if (!stat.isDirectory()) {
				return { ok: false, content: `list_directory: not a directory: ${rel}` };
			}
			const entries = await fs.promises.readdir(abs, { withFileTypes: true });
			type Row = { name: string; kind: 'dir' | 'file' | 'other'; size: number; mtime: string };
			const rows: Row[] = [];
			for (const ent of entries) {
				const full = path.join(abs, ent.name);
				let size = 0;
				let mtime = '';
				try {
					const st = await fs.promises.lstat(full);
					size = st.size;
					mtime = st.mtime.toISOString();
				} catch { /* skip */ }
				let kind: Row['kind'] = 'other';
				if (ent.isDirectory()) kind = 'dir';
				else if (ent.isFile()) kind = 'file';
				rows.push({ name: ent.name, kind, size, mtime });
			}
			rows.sort((a, b) => {
				if (a.kind !== b.kind) {
					if (a.kind === 'dir') return -1;
					if (b.kind === 'dir') return 1;
				}
				return a.name.localeCompare(b.name);
			});
			const truncated = rows.length > maxEntries;
			const shown = truncated ? rows.slice(0, maxEntries) : rows;
			const lines = shown.map(r => {
				const marker = r.kind === 'dir' ? 'd' : r.kind === 'file' ? '-' : '?';
				const sizeStr = r.kind === 'dir' ? '-' : String(r.size);
				return `${marker}\t${sizeStr}\t${r.mtime}\t${r.name}${r.kind === 'dir' ? '/' : ''}`;
			});
			const header = `type\tsize\tmtime\tname\n---\t---\t---\t---`;
			const footer = truncated ? `\n(truncated at ${maxEntries} of ${rows.length} entries)` : '';
			return { ok: true, content: `${header}\n${lines.join('\n')}${footer}` };
		} catch (e) {
			return { ok: false, content: `list_directory error: ${(e as Error).message}` };
		}
	},
	...DESKTOP_TOOLS,
	...ARTIFACT_TOOLS
};
