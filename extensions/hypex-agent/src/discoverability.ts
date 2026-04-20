/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hypex. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

/**
 * "What can Hypex do?" tree view.
 *
 * A flat, always-visible list of the headline features. Clicking an item
 * either executes the relevant command or opens a doc. Intended as a
 * discoverability panel for first-time users.
 */

interface Item {
	emoji: string;
	label: string;
	description: string;
	command: string;
	/** Optional arguments to pass to the command. */
	args?: unknown[];
}

const ITEMS: Item[] = [
	{ emoji: '\u{1F4AC}', label: 'Chat with your code', description: 'Ctrl+Shift+L', command: 'hypex-agent.focus' },
	{ emoji: '\u2728', label: 'Inline edit', description: 'Ctrl+I', command: 'hypex-agent.inlineEdit' },
	{ emoji: '\u{1F50D}', label: 'Preview HTML / Markdown / Mermaid', description: 'Ctrl+Alt+V', command: 'hypex-agent.preview.toggle' },
	{ emoji: '\u{1F4F8}', label: 'Screenshot active file', description: 'Ctrl+Alt+Shift+S', command: 'hypex-agent.screenshot.activeFile' },
	{ emoji: '\u{1F50C}', label: 'MCP Marketplace', description: 'Install servers', command: 'hypex-agent.mcp.marketplace' },
	{ emoji: '\u{1F9E0}', label: 'Skills', description: 'Agent playbooks', command: 'hypex-agent.skills.list' },
	{ emoji: '\u{1F310}', label: 'Connect via SSH', description: 'Remote dev', command: 'hypex-agent.remote.connectSSH' },
	{ emoji: '\u23EA', label: 'Rewind to last checkpoint', description: 'Ctrl+Alt+Z', command: 'hypex-agent.checkpoint.rewindLast' },
	{ emoji: '\u2328', label: 'All shortcuts', description: 'Ctrl+?', command: 'hypex-agent.shortcuts.show' }
];

class DiscoverabilityItem extends vscode.TreeItem {
	constructor(item: Item) {
		super(`${item.emoji}  ${item.label}`, vscode.TreeItemCollapsibleState.None);
		this.description = item.description;
		this.tooltip = new vscode.MarkdownString(
			`**${item.label}**\n\n${item.description}\n\nClick to run \`${item.command}\`.`
		);
		this.command = {
			command: item.command,
			title: item.label,
			arguments: item.args
		};
		this.contextValue = 'hypex.discoverabilityItem';
	}
}

export class DiscoverabilityTreeProvider implements vscode.TreeDataProvider<Item> {
	private readonly emitter = new vscode.EventEmitter<Item | undefined>();
	readonly onDidChangeTreeData = this.emitter.event;

	getTreeItem(element: Item): vscode.TreeItem {
		return new DiscoverabilityItem(element);
	}

	getChildren(element?: Item): Item[] {
		if (element) return [];
		return ITEMS;
	}
}
