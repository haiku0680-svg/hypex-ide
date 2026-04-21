/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import type { HypexChatViewProvider } from './webview/chatPanel';
import { listPrompts, loadPrompt, savePrompt } from './promptLibrary';

export interface SlashContext {
	chatProvider: HypexChatViewProvider;
	activeEditor?: vscode.TextEditor;
	workspaceRoot?: string;
}

export interface SlashCommand {
	name: string;
	description: string;
	argsHint?: string;
	run(args: string, context: SlashContext): Promise<void>;
}

function activeFileMention(ed?: vscode.TextEditor): string {
	if (!ed) {
		return '@selection';
	}
	const uri = ed.document.uri;
	const ws = vscode.workspace.getWorkspaceFolder(uri);
	if (ws) {
		const rel = vscode.workspace.asRelativePath(uri, false);
		return '@' + rel.replace(/\\/g, '/');
	}
	return '@' + uri.fsPath.replace(/\\/g, '/');
}

const COMMANDS: SlashCommand[] = [
	{
		name: 'explain',
		description: 'Explain the active file',
		async run(_args, ctx) {
			const ref = activeFileMention(ctx.activeEditor);
			ctx.chatProvider.sendPrefilledMessage(
				`Explain ${ref}. Give me a concise architectural overview: purpose, main exports, notable patterns, and anything suspicious.`
			);
		}
	},
	{
		name: 'tests',
		description: 'Generate tests for the active file',
		async run(_args, _ctx) {
			await vscode.commands.executeCommand('hypex-agent.generateTests');
		}
	},
	{
		name: 'commit',
		description: 'Generate a commit message from the current diff',
		async run(_args, _ctx) {
			await vscode.commands.executeCommand('hypex-agent.git.commitMessage');
		}
	},
	{
		name: 'fix',
		description: 'Auto-fix diagnostics in the active file',
		async run(_args, _ctx) {
			await vscode.commands.executeCommand('hypex-agent.autoFix');
		}
	},
	{
		name: 'refactor',
		description: 'Refactor the active selection with an instruction',
		argsHint: '<instruction>',
		async run(args, ctx) {
			if (args && args.trim()) {
				// Launch inline edit with a prefilled instruction via clipboard-less path:
				// Fall back to sending a chat message referencing the active file + selection.
				const ref = activeFileMention(ctx.activeEditor);
				ctx.chatProvider.sendPrefilledMessage(
					`Refactor @selection in ${ref} with this instruction:\n\n${args.trim()}\n\nApply the change directly using the edit_file tool; don't just explain.`
				);
			} else {
				await vscode.commands.executeCommand('hypex-agent.inlineEdit');
			}
		}
	},
	{
		name: 'docs',
		description: 'Generate JSDoc / docstrings for the active file',
		async run(_args, ctx) {
			const ref = activeFileMention(ctx.activeEditor);
			ctx.chatProvider.sendPrefilledMessage(
				`Add JSDoc (or language-appropriate docstrings) for every exported function, class, and interface in ${ref}. Use the edit_file tool to apply changes; don't rewrite logic.`
			);
		}
	},
	{
		name: 'review',
		description: 'Code review (markdown) of the active file',
		async run(_args, ctx) {
			const ref = activeFileMention(ctx.activeEditor);
			ctx.chatProvider.sendPrefilledMessage(
				`Do a thorough code review of ${ref}. Output a markdown report with sections: Summary, Bugs, Security, Performance, Style, Suggested refactors. Cite line numbers.`
			);
		}
	},
	{
		name: 'clear',
		description: 'Clear chat history',
		async run(_args, ctx) {
			// Re-use the existing clear path by posting to the webview.
			ctx.chatProvider.clearHistory();
		}
	},
	{
		name: 'save',
		description: 'Save current chat as a prompt template',
		argsHint: '<name>',
		async run(args, ctx) {
			let name = args.trim();
			if (!name) {
				const picked = await vscode.window.showInputBox({
					title: 'Hypex: save prompt',
					prompt: 'Name for this prompt (no extension)',
					ignoreFocusOut: true
				});
				if (!picked) return;
				name = picked;
			}
			const content = ctx.chatProvider.getHistoryAsPromptMarkdown();
			if (!content.trim()) {
				vscode.window.showWarningMessage('Hypex: chat is empty, nothing to save.');
				return;
			}
			await savePrompt(name, content);
			vscode.window.showInformationMessage(`Hypex: prompt "${name}" saved to .hypex/prompts/.`);
		}
	},
	{
		name: 'run',
		description: 'Run a saved prompt by name',
		argsHint: '<name>',
		async run(args, ctx) {
			let name = args.trim();
			if (!name) {
				const all = await listPrompts();
				if (all.length === 0) {
					vscode.window.showInformationMessage('Hypex: no prompts saved yet. Use /save <name> first.');
					return;
				}
				const pick = await vscode.window.showQuickPick(
					all.map(p => ({ label: p.name, description: p.description ?? '' })),
					{ title: 'Hypex: run prompt', placeHolder: 'Pick a saved prompt' }
				);
				if (!pick) return;
				name = pick.label;
			}
			const prompt = await loadPrompt(name);
			if (!prompt) {
				vscode.window.showWarningMessage(`Hypex: prompt "${name}" not found.`);
				return;
			}
			ctx.chatProvider.sendPrefilledMessage(prompt.body);
		}
	},
	{
		name: 'artifact',
		description: 'Ask the agent to build a rendered artifact (HTML/SVG/Mermaid/React)',
		argsHint: '<description>',
		async run(args, ctx) {
			const desc = args?.trim() || 'a small HTML page showing what you can do';
			ctx.chatProvider.sendPrefilledMessage(
				`Create an artifact I can preview live: ${desc}\n\nUse the artifact_create tool directly (kind=html unless I asked for SVG/mermaid/jsx/tsx). Don't write to disk with write_file and don't suggest opening file:// URLs — artifact_create opens a sandboxed preview panel beside the editor.`
			);
		}
	},
	{
		name: 'plan',
		description: 'Ask the agent for a plan only, no tool calls yet',
		argsHint: '<goal>',
		async run(args, ctx) {
			const goal = args?.trim() || 'the next task we discussed';
			ctx.chatProvider.sendPrefilledMessage(
				`Give me a concise step-by-step plan for: ${goal}\n\nList: the steps in order, which tool each step uses, risks / irreversible ops, and anything ambiguous. Do NOT call any tools yet — just the plan. I'll say "go" when I'm ready.`
			);
		}
	},
	{
		name: 'help',
		description: 'Show everything the Hypex agent can do',
		async run(_args, ctx) {
			ctx.chatProvider.sendPrefilledMessage(
				`In ONE short block list: (1) the slash commands available (/explain, /tests, /commit, /fix, /refactor, /docs, /review, /artifact, /plan, /clear, /save, /run), (2) the built-in tools you have access to and what each is for, (3) the @ mentions I can use for context, and (4) the current mode/profile/provider. Keep it tight — user wants a cheatsheet, not prose.`
			);
		}
	}
];

export function getSlashCommands(): readonly SlashCommand[] {
	return COMMANDS;
}

export function findSlashCommand(name: string): SlashCommand | undefined {
	const lower = name.toLowerCase();
	return COMMANDS.find(c => c.name === lower);
}

/**
 * Filter matching commands for a given raw prefix (typed after the leading `/`).
 * Returns slim DTOs safe to post to the webview.
 */
export function matchSlashCommands(query: string): Array<{ name: string; description: string; argsHint?: string }> {
	const q = query.toLowerCase();
	return COMMANDS
		.filter(c => c.name.startsWith(q))
		.map(c => ({ name: c.name, description: c.description, argsHint: c.argsHint }));
}

/**
 * Execute a slash command by name with raw args. Builds a SlashContext from
 * the current editor/workspace state.
 */
export async function executeSlashCommand(
	name: string,
	args: string,
	chatProvider: HypexChatViewProvider
): Promise<void> {
	const cmd = findSlashCommand(name);
	if (!cmd) {
		vscode.window.showWarningMessage(`Hypex: unknown slash command /${name}.`);
		return;
	}
	const ctx: SlashContext = {
		chatProvider,
		activeEditor: vscode.window.activeTextEditor,
		workspaceRoot: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
	};
	await cmd.run(args, ctx);
}

/** Show all slash commands as a QuickPick for discoverability. */
export async function showSlashHelp(chatProvider: HypexChatViewProvider): Promise<void> {
	const items = COMMANDS.map(c => ({
		label: '/' + c.name + (c.argsHint ? ' ' + c.argsHint : ''),
		description: c.description,
		name: c.name
	}));
	const pick = await vscode.window.showQuickPick(items, {
		title: 'Hypex slash commands',
		placeHolder: 'Pick a slash command to run'
	});
	if (!pick) return;
	const cmd = findSlashCommand(pick.name);
	if (!cmd) return;
	let args = '';
	if (cmd.argsHint) {
		const typed = await vscode.window.showInputBox({
			title: `Hypex: /${cmd.name} ${cmd.argsHint}`,
			prompt: cmd.description,
			ignoreFocusOut: true
		});
		if (typed === undefined) return;
		args = typed;
	}
	await executeSlashCommand(cmd.name, args, chatProvider);
}

/** Prompt the user for a name, then save the current chat history. */
export async function savePromptCommand(chatProvider: HypexChatViewProvider): Promise<void> {
	await executeSlashCommand('save', '', chatProvider);
}
