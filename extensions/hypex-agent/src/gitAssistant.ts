/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { spawn } from 'child_process';
import { createProvider } from './providers/factory';
import type { Message } from './providers/IProvider';

/**
 * Minimal typings for the built-in VS Code git extension API.
 * We only use a tiny subset so we keep our own interfaces to avoid pulling in types.
 */
interface GitRepositoryInputBox {
	value: string;
}
interface GitRepositoryState {
	readonly HEAD?: { name?: string; upstream?: { remote: string; name: string } };
	readonly indexChanges: unknown[];
	readonly workingTreeChanges: unknown[];
}
interface GitRepository {
	readonly rootUri: vscode.Uri;
	readonly inputBox: GitRepositoryInputBox;
	readonly state: GitRepositoryState;
}
interface GitExtensionAPI {
	readonly repositories: GitRepository[];
	getRepository(uri: vscode.Uri): GitRepository | null;
}
interface GitExtension {
	getAPI(version: 1): GitExtensionAPI;
}

const MAX_DIFF_CHARS = 24_000;

function getGitAPI(): GitExtensionAPI | undefined {
	const ext = vscode.extensions.getExtension<GitExtension>('vscode.git');
	if (!ext) {
		return undefined;
	}
	if (!ext.isActive) {
		// Activation is synchronous-ish when already loaded, but we can't await here; caller handles.
		return undefined;
	}
	try {
		return ext.exports.getAPI(1);
	} catch {
		return undefined;
	}
}

async function ensureGitAPI(): Promise<GitExtensionAPI | undefined> {
	const ext = vscode.extensions.getExtension<GitExtension>('vscode.git');
	if (!ext) {
		vscode.window.showWarningMessage('Hypex: built-in Git extension not found.');
		return undefined;
	}
	if (!ext.isActive) {
		await ext.activate();
	}
	try {
		return ext.exports.getAPI(1);
	} catch (e) {
		vscode.window.showErrorMessage(`Hypex: failed to load Git API (${(e as Error).message}).`);
		return undefined;
	}
}

function pickRepository(api: GitExtensionAPI): GitRepository | undefined {
	if (api.repositories.length === 0) {
		return undefined;
	}
	const editor = vscode.window.activeTextEditor;
	if (editor) {
		const repo = api.getRepository(editor.document.uri);
		if (repo) {
			return repo;
		}
	}
	const folder = vscode.workspace.workspaceFolders?.[0];
	if (folder) {
		const repo = api.getRepository(folder.uri);
		if (repo) {
			return repo;
		}
	}
	return api.repositories[0];
}

/** Run a git subcommand inside the given working directory and return stdout. */
export function runGitCommand(args: string[], cwd: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const proc = spawn('git', args, { cwd, shell: false });
		let stdout = '';
		let stderr = '';
		proc.stdout.on('data', d => { stdout += d.toString(); });
		proc.stderr.on('data', d => { stderr += d.toString(); });
		proc.on('error', reject);
		proc.on('close', code => {
			if (code === 0) {
				resolve(stdout);
			} else {
				reject(new Error(`git ${args.join(' ')} failed (${code}): ${stderr.trim() || stdout.trim()}`));
			}
		});
	});
}

export async function getStagedDiff(cwd: string): Promise<string> {
	return runGitCommand(['diff', '--cached', '--no-color'], cwd);
}

export async function getUnstagedDiff(cwd: string): Promise<string> {
	return runGitCommand(['diff', '--no-color'], cwd);
}

export async function getRecentCommits(cwd: string, n = 10): Promise<string[]> {
	const out = await runGitCommand(['log', `-n${n}`, '--oneline'], cwd);
	return out.split('\n').map(l => l.trim()).filter(Boolean);
}

export function getBranchName(repo: GitRepository): string {
	return repo.state.HEAD?.name ?? '';
}

async function detectBaseBranch(cwd: string): Promise<string> {
	// Try main first, then master, then origin/HEAD symbolic ref.
	for (const candidate of ['main', 'master']) {
		try {
			await runGitCommand(['rev-parse', '--verify', candidate], cwd);
			return candidate;
		} catch {
			// continue
		}
	}
	try {
		const out = await runGitCommand(['symbolic-ref', 'refs/remotes/origin/HEAD'], cwd);
		const m = out.trim().match(/refs\/remotes\/origin\/(.+)$/);
		if (m) { return `origin/${m[1]}`; }
	} catch {
		// ignore
	}
	return 'main';
}

function truncateDiff(diff: string): string {
	if (diff.length <= MAX_DIFF_CHARS) { return diff; }
	return diff.slice(0, MAX_DIFF_CHARS) + `\n\n[... truncated ${diff.length - MAX_DIFF_CHARS} chars ...]`;
}

async function callLLM(
	context: vscode.ExtensionContext,
	system: string,
	user: string,
	title: string,
	maxTokens = 800,
	temperature = 0.2
): Promise<string | undefined> {
	const provider = await createProvider(context);
	if (!provider) { return undefined; }
	const messages: Message[] = [
		{ role: 'system', content: system },
		{ role: 'user', content: user }
	];
	const abort = new AbortController();
	let result = '';
	try {
		await vscode.window.withProgress(
			{ location: vscode.ProgressLocation.Notification, title, cancellable: true },
			async (_progress, token) => {
				token.onCancellationRequested(() => abort.abort());
				for await (const chunk of provider.generate({ messages, maxTokens, temperature, signal: abort.signal })) {
					if (chunk.type === 'text' && chunk.text) {
						result += chunk.text;
					} else if (chunk.type === 'error') {
						throw new Error(chunk.error ?? 'unknown error');
					} else if (chunk.type === 'done') {
						return;
					}
				}
			}
		);
	} catch (e) {
		vscode.window.showErrorMessage(`Hypex git: ${(e as Error).message}`);
		return undefined;
	}
	return result.trim();
}

function stripCodeFence(s: string): string {
	const trimmed = s.trim();
	const m = trimmed.match(/^```[a-zA-Z0-9+\-]*\n?([\s\S]*?)\n?```$/);
	return m ? m[1].trim() : trimmed;
}

function getLanguagePref(): string {
	return vscode.workspace.getConfiguration('hypex').get<string>('git.commitLanguage', 'english');
}

function getCommitStyle(): 'conventional' | 'gitmoji' | 'plain' {
	const v = vscode.workspace.getConfiguration('hypex').get<string>('git.commitStyle', 'conventional');
	if (v === 'gitmoji' || v === 'plain') { return v; }
	return 'conventional';
}

// ===================== Commands =====================

export async function runCommitMessage(context: vscode.ExtensionContext): Promise<void> {
	const api = await ensureGitAPI();
	if (!api) { return; }
	const repo = pickRepository(api);
	if (!repo) {
		vscode.window.showWarningMessage('Hypex: no git repository found in workspace.');
		return;
	}

	const cwd = repo.rootUri.fsPath;
	let diff: string;
	try {
		diff = await getStagedDiff(cwd);
	} catch (e) {
		vscode.window.showErrorMessage(`Hypex: ${(e as Error).message}`);
		return;
	}
	if (!diff.trim()) {
		vscode.window.showWarningMessage('Hypex: stage some changes first (nothing in the index).');
		return;
	}

	const style = getCommitStyle();
	const language = getLanguagePref();
	let recent = '';
	try {
		const commits = await getRecentCommits(cwd, 10);
		recent = commits.join('\n');
	} catch {
		// ignore — not fatal
	}

	const styleInstruction = style === 'gitmoji'
		? 'Start with a gitmoji (e.g. ✨ for feat, 🐛 for fix, 📝 for docs, ♻️ for refactor). Format: "<emoji> <short subject>".'
		: style === 'plain'
			? 'Plain short subject line, no type prefix.'
			: 'Use Conventional Commits: "type(scope): short description". Valid types: feat, fix, docs, chore, refactor, test, perf, style, build, ci.';

	const system = `You generate git commit messages for a diff. Output ONLY the commit message — no preamble, no quotes, no code fences.

Rules:
- Subject line ≤ 72 chars
- ${styleInstruction}
- Imperative mood ("add X", not "added X")
- Language: ${language}
- Optional body after a blank line, wrapped at ~72 cols, explaining WHY not WHAT
- No body if the change is trivial`;

	const user = `Recent commits for style reference:
${recent || '(none)'}

Staged diff:
\`\`\`diff
${truncateDiff(diff)}
\`\`\`

Write the commit message now.`;

	const message = await callLLM(context, system, user, 'Hypex: writing commit message…', 600, 0.3);
	if (!message) { return; }

	const clean = stripCodeFence(message);
	repo.inputBox.value = clean;

	// Reveal the SCM view so the user sees it immediately.
	await vscode.commands.executeCommand('workbench.view.scm');
	vscode.window.showInformationMessage('Hypex: commit message ready — review and press Commit.');
}

export async function runPrDescription(context: vscode.ExtensionContext): Promise<void> {
	const api = await ensureGitAPI();
	if (!api) { return; }
	const repo = pickRepository(api);
	if (!repo) {
		vscode.window.showWarningMessage('Hypex: no git repository found.');
		return;
	}
	const cwd = repo.rootUri.fsPath;
	const branch = getBranchName(repo);
	const base = await detectBaseBranch(cwd);

	let commits: string;
	let diff: string;
	try {
		commits = await runGitCommand(['log', `${base}..HEAD`, '--pretty=format:%h %s%n%b%n---'], cwd);
		diff = await runGitCommand(['diff', `${base}...HEAD`, '--no-color'], cwd);
	} catch (e) {
		vscode.window.showErrorMessage(`Hypex: ${(e as Error).message}`);
		return;
	}
	if (!commits.trim()) {
		vscode.window.showWarningMessage(`Hypex: no commits between ${base} and HEAD.`);
		return;
	}

	const language = getLanguagePref();
	const system = `You write pull request descriptions. Output clean Markdown with the following sections and nothing else:

## Summary
<1-3 short bullets on what this PR does and why>

## Changes
<bulleted list of key changes, grouped if useful>

## Test plan
<checklist with "- [ ]" items for how to verify>

## Breaking changes
<list breaking changes, or write "None">

Language: ${language}. Be concise. No fluff. No preamble.`;

	const user = `Branch: ${branch} (base: ${base})

Commits:
${commits}

Aggregate diff:
\`\`\`diff
${truncateDiff(diff)}
\`\`\``;

	const body = await callLLM(context, system, user, 'Hypex: writing PR description…', 1500, 0.3);
	if (!body) { return; }

	const clean = stripCodeFence(body);
	await vscode.env.clipboard.writeText(clean);

	// Show a preview webview.
	const panel = vscode.window.createWebviewPanel(
		'hypex.prPreview',
		`PR: ${branch}`,
		vscode.ViewColumn.Active,
		{ enableScripts: false }
	);
	panel.webview.html = renderMarkdownHtml(clean, `PR description — ${branch}`);

	vscode.window.showInformationMessage('Hypex: PR description copied to clipboard.');
}

export async function runBranchName(context: vscode.ExtensionContext): Promise<void> {
	const api = await ensureGitAPI();
	if (!api) { return; }
	const repo = pickRepository(api);
	if (!repo) {
		vscode.window.showWarningMessage('Hypex: no git repository found.');
		return;
	}
	const cwd = repo.rootUri.fsPath;

	const source = await vscode.window.showQuickPick(
		[
			{ label: 'From current diff', description: 'Use staged + unstaged changes', value: 'diff' },
			{ label: 'From description', description: 'Describe what you will work on', value: 'desc' }
		],
		{ title: 'Hypex: generate branch name' }
	);
	if (!source) { return; }

	let userContent: string;
	if (source.value === 'diff') {
		let staged = '';
		let unstaged = '';
		try {
			staged = await getStagedDiff(cwd);
			unstaged = await getUnstagedDiff(cwd);
		} catch (e) {
			vscode.window.showErrorMessage(`Hypex: ${(e as Error).message}`);
			return;
		}
		const combined = (staged + '\n' + unstaged).trim();
		if (!combined) {
			vscode.window.showWarningMessage('Hypex: no changes found to summarize.');
			return;
		}
		userContent = `Diff:\n\`\`\`diff\n${truncateDiff(combined)}\n\`\`\``;
	} else {
		const desc = await vscode.window.showInputBox({
			title: 'Describe the work',
			placeHolder: 'e.g. add user authentication with OAuth',
			ignoreFocusOut: true
		});
		if (!desc || !desc.trim()) { return; }
		userContent = `Description: ${desc.trim()}`;
	}

	const system = `You generate short git branch names. Output ONLY the branch name, nothing else.

Rules:
- Format: "<type>/<kebab-case-slug>" where type is one of: feat, fix, chore, docs, refactor, test, perf
- kebab-case, lowercase, no spaces, no underscores, no trailing punctuation
- ≤ 50 chars total
- No code fences, no quotes, no explanation`;

	const name = await callLLM(context, system, userContent, 'Hypex: generating branch name…', 60, 0.3);
	if (!name) { return; }

	const clean = stripCodeFence(name).split('\n')[0].trim().replace(/^["'`]|["'`]$/g, '');
	if (!clean) {
		vscode.window.showWarningMessage('Hypex: empty branch name.');
		return;
	}

	const edited = await vscode.window.showInputBox({
		title: 'Hypex: branch name',
		value: clean,
		prompt: 'Edit if you want, then confirm to create the branch.',
		ignoreFocusOut: true
	});
	if (!edited) { return; }

	const pick = await vscode.window.showInformationMessage(
		`Create branch "${edited}" now?`,
		{ modal: false },
		'Run in terminal',
		'Copy only',
		'Cancel'
	);
	if (pick === 'Run in terminal') {
		const term = vscode.window.createTerminal({ name: 'hypex: new branch', cwd });
		term.show(true);
		term.sendText(`git checkout -b ${edited}`);
	} else if (pick === 'Copy only') {
		await vscode.env.clipboard.writeText(edited);
		vscode.window.showInformationMessage('Hypex: branch name copied.');
	}
}

export async function runExplainDiff(context: vscode.ExtensionContext): Promise<void> {
	const api = await ensureGitAPI();
	if (!api) { return; }
	const repo = pickRepository(api);
	if (!repo) {
		vscode.window.showWarningMessage('Hypex: no git repository found.');
		return;
	}
	const cwd = repo.rootUri.fsPath;

	let staged = '';
	let unstaged = '';
	try {
		staged = await getStagedDiff(cwd);
		unstaged = await getUnstagedDiff(cwd);
	} catch (e) {
		vscode.window.showErrorMessage(`Hypex: ${(e as Error).message}`);
		return;
	}
	const combined = [staged && `=== STAGED ===\n${staged}`, unstaged && `=== UNSTAGED ===\n${unstaged}`]
		.filter(Boolean)
		.join('\n\n');
	if (!combined.trim()) {
		vscode.window.showInformationMessage('Hypex: no changes to explain.');
		return;
	}

	const language = getLanguagePref();
	const system = `You summarize code diffs for a developer in a hurry. Output Markdown with:

## Summary
<2-4 sentences on what changed overall>

## Per-file notes
<bulleted list: **path** — short description of change>

## Risks / things to review
<bulleted list, or "Nothing obvious">

Language: ${language}. Be terse and technical.`;
	const user = `Diff:\n\`\`\`diff\n${truncateDiff(combined)}\n\`\`\``;

	const body = await callLLM(context, system, user, 'Hypex: explaining diff…', 1200, 0.3);
	if (!body) { return; }
	const clean = stripCodeFence(body);

	const panel = vscode.window.createWebviewPanel(
		'hypex.diffExplain',
		'Hypex: diff explained',
		vscode.ViewColumn.Active,
		{ enableScripts: false }
	);
	panel.webview.html = renderMarkdownHtml(clean, 'Diff explained');
}

// ===================== Webview rendering =====================

function escapeHtml(s: string): string {
	return s
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

/** Extremely lightweight markdown -> HTML. Good enough for preview. */
function renderMarkdownHtml(md: string, title: string): string {
	const lines = md.split('\n');
	const out: string[] = [];
	let inCode = false;
	let inList = false;
	for (const rawLine of lines) {
		const line = rawLine.replace(/\r$/, '');
		if (/^```/.test(line)) {
			if (inList) { out.push('</ul>'); inList = false; }
			if (inCode) { out.push('</code></pre>'); inCode = false; } else { out.push('<pre><code>'); inCode = true; }
			continue;
		}
		if (inCode) { out.push(escapeHtml(line)); continue; }
		if (/^#{1,6}\s/.test(line)) {
			if (inList) { out.push('</ul>'); inList = false; }
			const level = line.match(/^(#+)/)![1].length;
			const text = line.replace(/^#+\s*/, '');
			out.push(`<h${level}>${escapeHtml(text)}</h${level}>`);
			continue;
		}
		if (/^\s*[-*]\s/.test(line)) {
			if (!inList) { out.push('<ul>'); inList = true; }
			const text = line.replace(/^\s*[-*]\s/, '');
			out.push(`<li>${inlineMd(text)}</li>`);
			continue;
		}
		if (inList) { out.push('</ul>'); inList = false; }
		if (!line.trim()) { out.push(''); continue; }
		out.push(`<p>${inlineMd(line)}</p>`);
	}
	if (inList) { out.push('</ul>'); }
	if (inCode) { out.push('</code></pre>'); }

	return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<title>${escapeHtml(title)}</title>
<style>
body { font-family: var(--vscode-font-family, sans-serif); color: var(--vscode-foreground); padding: 16px 24px; max-width: 900px; line-height: 1.5; }
h1, h2, h3 { border-bottom: 1px solid var(--vscode-panel-border); padding-bottom: 4px; }
code { background: var(--vscode-textBlockQuote-background); padding: 2px 4px; border-radius: 3px; }
pre { background: var(--vscode-textBlockQuote-background); padding: 12px; border-radius: 4px; overflow-x: auto; }
pre code { background: none; padding: 0; }
ul { padding-left: 22px; }
li { margin: 2px 0; }
</style>
</head>
<body>
${out.join('\n')}
</body>
</html>`;
}

function inlineMd(s: string): string {
	// Escape first, then apply tiny inline formatting for **bold**, *italic*, `code`.
	let h = escapeHtml(s);
	h = h.replace(/`([^`]+)`/g, '<code>$1</code>');
	h = h.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
	h = h.replace(/(^|\s)\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
	// Checkbox list items "[ ]" / "[x]"
	h = h.replace(/^\[ \]\s*/, '<input type="checkbox" disabled> ');
	h = h.replace(/^\[x\]\s*/i, '<input type="checkbox" disabled checked> ');
	return h;
}

// Silence unused warning on re-export helper
void getGitAPI;
