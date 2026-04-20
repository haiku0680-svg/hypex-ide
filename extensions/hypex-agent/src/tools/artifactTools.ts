/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Agent-facing tools to create and manage artifacts (HTML, SVG, JSX, TSX,
 * Mermaid). These wrap the existing `hypex-agent.artifact.preview` command
 * and also persist to `.hypex/artifacts/<id>/v<n>.<ext>` so the user can
 * reopen past artifacts after closing the panel.
 *
 * Minimal versioning: each artifact has a stable id (user-supplied or
 * auto-generated slug). Each `artifact_update` with the same id writes
 * a new v<n>.<ext> file. `artifact_list` enumerates saved artifacts.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as vscode from 'vscode';
import type { ToolHandler, ToolResult } from './tools';
import type { ToolSchema } from '../providers/IProvider';

type ArtifactKind = 'html' | 'svg' | 'jsx' | 'tsx' | 'mermaid';
const KINDS: ArtifactKind[] = ['html', 'svg', 'jsx', 'tsx', 'mermaid'];

function artifactsRoot(): string {
	const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.tmpdir();
	return path.join(root, '.hypex', 'artifacts');
}

function slugify(s: string): string {
	return s.toLowerCase()
		.replace(/[^a-z0-9\s-]/g, '')
		.trim()
		.replace(/\s+/g, '-')
		.slice(0, 64) || `artifact-${Date.now()}`;
}

function extFor(kind: ArtifactKind): string {
	if (kind === 'jsx') return 'jsx';
	if (kind === 'tsx') return 'tsx';
	if (kind === 'svg') return 'svg';
	if (kind === 'mermaid') return 'mmd';
	return 'html';
}

function nextVersion(dir: string, ext: string): number {
	try {
		const entries = fs.readdirSync(dir);
		const versions = entries
			.map((n) => n.match(new RegExp(`^v(\\d+)\\.${ext}$`)))
			.filter((m): m is RegExpMatchArray => !!m)
			.map((m) => parseInt(m[1], 10))
			.filter(Number.isFinite);
		return versions.length ? Math.max(...versions) + 1 : 1;
	} catch {
		return 1;
	}
}

/**
 * Write the artifact to disk and open the preview webview. Returns a
 * human-readable summary plus workspace-relative paths.
 */
async function createOrUpdate(
	id: string,
	kind: ArtifactKind,
	title: string,
	content: string
): Promise<ToolResult> {
	const ext = extFor(kind);
	const dir = path.join(artifactsRoot(), id);
	try {
		fs.mkdirSync(dir, { recursive: true });
	} catch (e) {
		return { ok: false, content: `could not create artifact dir: ${(e as Error).message}` };
	}

	const version = nextVersion(dir, ext);
	const file = path.join(dir, `v${version}.${ext}`);
	try {
		fs.writeFileSync(file, content, 'utf8');
		// Mirror the latest version to `latest.<ext>` for easy discovery.
		fs.writeFileSync(path.join(dir, `latest.${ext}`), content, 'utf8');
		// Update or create meta.json with title + kind.
		const metaPath = path.join(dir, 'meta.json');
		const meta = {
			id,
			kind,
			title,
			ext,
			updatedAt: Date.now(),
			versions: version,
		};
		fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');
	} catch (e) {
		return { ok: false, content: `could not write artifact: ${(e as Error).message}` };
	}

	// Open the preview panel beside the editor via the existing command.
	// Pass filePath so the preview uses asWebviewUri + <iframe src=...>
	// rather than <iframe srcdoc=...> — srcdoc renders unreliably with
	// external @import fonts and complex inline CSS.
	try {
		await vscode.commands.executeCommand('hypex-agent.artifact.preview', {
			code: content, lang: kind, title, filePath: file, id,
		});
	} catch (e) {
		// Preview is best-effort — the file is already saved.
		return {
			ok: true,
			content: `artifact saved but preview failed: ${(e as Error).message}. File: .hypex/artifacts/${id}/v${version}.${ext}`,
		};
	}

	const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.tmpdir();
	return {
		ok: true,
		content: `artifact ${version === 1 ? 'created' : `updated (v${version})`}: ${title} [${kind}] · ${path.relative(root, file).replace(/\\/g, '/')}`,
	};
}

/**
 * Detect and unescape HTML-entity-encoded content. Some LLMs (Grok-4,
 * certain local models) overzealously HTML-escape the content they pass
 * to artifact_create, producing &lt;!DOCTYPE html&gt; instead of
 * <!DOCTYPE html>. The file-URI iframe then renders plain text. Heuristic:
 * if the content begins with `&lt;` (ignoring leading whitespace), we
 * assume it's double-encoded and unescape common entities.
 */
function maybeUnescapeHtml(content: string): string {
	const head = content.trimStart().slice(0, 50);
	if (!head.startsWith('&lt;')) return content;
	return content
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&#39;/g, "'")
		.replace(/&amp;/g, '&'); // last, so we don't double-unescape
}

const createHandler: ToolHandler = async (args): Promise<ToolResult> => {
	const kindRaw = String(args.kind ?? '').toLowerCase() as ArtifactKind;
	if (!KINDS.includes(kindRaw)) {
		return { ok: false, content: `invalid kind '${args.kind}'. Must be one of: ${KINDS.join(', ')}` };
	}
	const rawContent = typeof args.content === 'string' ? args.content : '';
	if (!rawContent.trim()) {
		return { ok: false, content: 'content is required and must be non-empty' };
	}
	const content = maybeUnescapeHtml(rawContent);
	const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : `Artifact (${kindRaw})`;
	const id = typeof args.id === 'string' && args.id.trim() ? slugify(args.id) : slugify(title);
	return createOrUpdate(id, kindRaw, title, content);
};

const updateHandler: ToolHandler = async (args): Promise<ToolResult> => {
	const id = typeof args.id === 'string' ? slugify(args.id) : '';
	if (!id) return { ok: false, content: 'update requires the artifact id (same value passed to create)' };
	const rawContent = typeof args.content === 'string' ? args.content : '';
	if (!rawContent.trim()) return { ok: false, content: 'content is required and must be non-empty' };
	const content = maybeUnescapeHtml(rawContent);

	const dir = path.join(artifactsRoot(), id);
	let metaTitle = id;
	let metaKind: ArtifactKind = 'html';
	try {
		const raw = fs.readFileSync(path.join(dir, 'meta.json'), 'utf8');
		const meta = JSON.parse(raw) as { title?: string; kind?: ArtifactKind };
		if (meta.title) metaTitle = meta.title;
		if (meta.kind && KINDS.includes(meta.kind)) metaKind = meta.kind;
	} catch {
		return { ok: false, content: `no artifact with id '${id}'. Call artifact_create first.` };
	}
	return createOrUpdate(id, metaKind, metaTitle, content);
};

const listHandler: ToolHandler = async (): Promise<ToolResult> => {
	const root = artifactsRoot();
	let entries: string[];
	try {
		entries = fs.readdirSync(root);
	} catch {
		return { ok: true, content: '(no artifacts yet)' };
	}
	const rows: string[] = [];
	for (const id of entries) {
		try {
			const raw = fs.readFileSync(path.join(root, id, 'meta.json'), 'utf8');
			const meta = JSON.parse(raw) as {
				id?: string; kind?: string; title?: string; versions?: number; updatedAt?: number;
			};
			const when = meta.updatedAt ? new Date(meta.updatedAt).toISOString().replace('T', ' ').slice(0, 16) : '';
			rows.push(`${meta.id}\t${meta.kind}\tv${meta.versions}\t${when}\t${meta.title}`);
		} catch {
			/* skip malformed dir */
		}
	}
	if (!rows.length) return { ok: true, content: '(no artifacts yet)' };
	rows.sort();
	return { ok: true, content: `id\tkind\tversion\tupdated\ttitle\n---\t---\t---\t---\t---\n${rows.join('\n')}` };
};

export const ARTIFACT_TOOL_SCHEMAS: ToolSchema[] = [
	{
		name: 'artifact_create',
		description: `[artifacts] **PREFER THIS over write_file + run_command** when the user wants to SEE something rendered — a page, a chart, a diagram, a mockup, a UI clone, a prototype.

Opens a sandboxed preview panel BESIDE the editor instantly — no terminal, no server, no Python, no file:// trick. The artifact is saved to .hypex/artifacts/<id>/v1.<ext> for later reopen.

Use artifact_create when the user says anything like:
- "render this page / HTML / component"
- "show me / preview / lance l'artefact / lance-moi ça"
- "draw me a chart / diagram / flowchart"
- "make a mockup / UI clone of <site>"
- "visualise / affiche / preview"

Do NOT use write_file + python -m http.server for these. That path is broken on machines without Python and requires the user to fiddle with ports. artifact_create just works.

kind options:
- html     — any full HTML document (with/without inline CSS+JS)
- svg      — raw SVG markup
- jsx/tsx  — a React component (must export "App") — bundled via esbuild-wasm
- mermaid  — mermaid.js text

Pass the FULL body. For html, include <!DOCTYPE html>, <head>, <body>.

**CRITICAL: pass RAW HTML with literal < and > characters, NEVER HTML-encoded (&lt;, &gt;, &quot; are wrong).**
Example correct content for kind=html:
  "<!DOCTYPE html><html><head><title>X</title></head><body><h1>Hi</h1></body></html>"
NOT:
  "&lt;!DOCTYPE html&gt;&lt;html&gt;&lt;head&gt;&lt;title&gt;X&lt;/title&gt;..."
The server DOES defensively auto-unescape obvious HTML-entity content, but you should just pass raw HTML.`,
		parameters: {
			type: 'object',
			properties: {
				kind: { type: 'string', enum: KINDS, description: 'Artifact type' },
				title: { type: 'string', description: 'Short human-readable title (also used to derive the id if none given)' },
				id: { type: 'string', description: 'Stable slug identifying this artifact. Pass the same id to artifact_update later to version it. Defaults to slug(title).' },
				content: { type: 'string', description: 'Full artifact body (HTML document, SVG markup, JSX/TSX source, Mermaid text).' }
			},
			required: ['kind', 'content']
		}
	},
	{
		name: 'artifact_update',
		description: '[artifacts] Replace an existing artifact with a new version. Same id as the earlier artifact_create. Writes v<n+1>.<ext> in .hypex/artifacts/<id>/ and reopens the preview.',
		parameters: {
			type: 'object',
			properties: {
				id: { type: 'string', description: 'Artifact id from the earlier artifact_create' },
				content: { type: 'string', description: 'Full new body (replaces old, not a patch)' }
			},
			required: ['id', 'content']
		}
	},
	{
		name: 'artifact_list',
		description: '[artifacts] List all saved artifacts in the current workspace.',
		parameters: { type: 'object', properties: {} }
	}
];

export const ARTIFACT_TOOLS: Record<string, ToolHandler> = {
	artifact_create: createHandler,
	artifact_update: updateHandler,
	artifact_list: listHandler,
};
