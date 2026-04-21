/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as path from 'path';

/**
 * Hypex inline documentation browser.
 *
 * Commands:
 *   - hypex-agent.docs.open: QuickPick to choose a doc, then open it as a
 *     markdown preview.
 */

interface DocEntry {
	id: string;
	title: string;
	description: string;
	file: string;
	webAnchor: string;
}

const DOCS_BASE_URL = 'https://hypex.pages.dev';

const DOCS: DocEntry[] = [
	{ id: 'index', title: 'Docs home', description: 'Start here — table of contents', file: 'index.md', webAnchor: '' },
	{ id: 'quickstart', title: 'Quickstart', description: 'Use Hypex in 5 minutes', file: 'quickstart.md', webAnchor: '#hero' },
	{ id: 'features', title: 'Every feature', description: 'Chat, inline AI, profiles, tools, MCP, skills, specs, checkpoints…', file: 'features.md', webAnchor: '#features' },
	{ id: 'providers', title: 'Providers + models', description: 'Compare Claude, OpenAI, Grok, OpenRouter, Ollama, Claude CLI', file: 'providers.md', webAnchor: '#models' },
	{ id: 'shortcuts', title: 'Keyboard shortcuts', description: 'Every Hypex binding', file: 'shortcuts.md', webAnchor: '#features' },
	{ id: 'profiles', title: 'Agent profiles', description: '12 profiles + how to write steering rules', file: 'profiles.md', webAnchor: '#features' },
	{ id: 'tools', title: 'Agent tools', description: 'File ops, shell, web, database + approval model', file: 'tools.md', webAnchor: '#features' },
	{ id: 'settings', title: 'Settings reference', description: 'Every hypex.* option', file: 'settings.md', webAnchor: '#features' },
	{ id: 'account', title: 'Account + billing', description: 'Magic-link sign-in, cross-device sync, plans', file: 'account.md', webAnchor: '' },
	{ id: 'pricing', title: 'Pricing', description: 'Free / Pro / Team plans', file: 'account.md', webAnchor: '/pricing' },
	{ id: 'remote', title: 'Remote Development (SSH)', description: 'Connect Hypex to a remote host via Open Remote SSH', file: 'remote.md', webAnchor: '#features' },
	{ id: 'compare', title: 'Compare vs Kiro / Cursor / Copilot', description: 'Side-by-side feature table', file: 'features.md', webAnchor: '#compare' },
	{ id: 'faq', title: 'FAQ', description: 'Common questions', file: 'features.md', webAnchor: '#faq' }
];

export async function openDocsCommand(context: vscode.ExtensionContext): Promise<void> {
	type Item = vscode.QuickPickItem & { docId?: string; docKind?: 'web' | 'local' | 'external' };
	const items: Item[] = [];
	items.push({ label: 'Online docs (recommended)', kind: vscode.QuickPickItemKind.Separator });
	for (const d of DOCS) {
		items.push({ label: `$(globe) ${d.title}`, description: d.description, docId: d.id, docKind: 'web' });
	}
	items.push({ label: 'Open in browser', kind: vscode.QuickPickItemKind.Separator });
	items.push({ label: '$(link-external) Full site \u00b7 hypex.pages.dev', description: 'Landing, comparison, pricing, waitlist', docKind: 'external', docId: 'site' });
	items.push({ label: 'Local copy (offline)', kind: vscode.QuickPickItemKind.Separator });
	for (const d of DOCS) {
		items.push({ label: `$(markdown) ${d.title} \u00b7 offline`, description: d.description, docId: d.id, docKind: 'local' });
	}

	const pick = await vscode.window.showQuickPick(items, { title: 'Hypex Docs', placeHolder: 'Pick a doc \u2014 web opens our site, offline opens the bundled markdown' });
	if (!pick || !pick.docId) return;

	if (pick.docKind === 'external') {
		await vscode.env.openExternal(vscode.Uri.parse(DOCS_BASE_URL));
		return;
	}
	if (pick.docKind === 'web') {
		await openDocOnWeb(pick.docId);
		return;
	}
	await openDocLocal(context, pick.docId);
}

export async function openDocOnWeb(id: string): Promise<void> {
	const entry = DOCS.find(d => d.id === id);
	const anchor = entry?.webAnchor ?? '';
	// webAnchor can be either a route path ('/pricing') or a hash fragment
	// ('#features'). Treat '/'-prefixed as path, anything else as hash.
	const url = anchor.startsWith('/')
		? `${DOCS_BASE_URL}${anchor}`
		: `${DOCS_BASE_URL}/${anchor}`;
	await vscode.env.openExternal(vscode.Uri.parse(url));
}

export async function openDocById(_context: vscode.ExtensionContext, id: string): Promise<void> {
	// Default the public command entry-point to the web doc — users want
	// "the whole site with our docs", not a bundled markdown preview.
	await openDocOnWeb(id);
}

export async function openDocLocal(context: vscode.ExtensionContext, id: string): Promise<void> {
	const entry = DOCS.find(d => d.id === id);
	if (!entry) {
		vscode.window.showWarningMessage(`Hypex: unknown doc "${id}".`);
		return;
	}
	const uri = vscode.Uri.file(path.join(context.extensionPath, 'docs', entry.file));
	try {
		await vscode.commands.executeCommand('markdown.showPreview', uri);
	} catch {
		await vscode.window.showTextDocument(uri);
	}
}
