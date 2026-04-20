/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hypex. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { McpRegistry, McpServerView } from './mcpRegistry';

/**
 * Sidebar tree view listing connected MCP servers.
 * Each entry shows a status dot (green/yellow/red) and the tool count.
 */
export class McpServersTreeProvider implements vscode.TreeDataProvider<McpTreeItem> {
	private _onDidChangeTreeData = new vscode.EventEmitter<McpTreeItem | undefined | void>();
	readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

	constructor(private readonly registry: McpRegistry) {
		registry.on('changed', () => this._onDidChangeTreeData.fire());
	}

	getTreeItem(element: McpTreeItem): vscode.TreeItem {
		return element;
	}

	getChildren(element?: McpTreeItem): McpTreeItem[] {
		if (element) {
			return element.children ?? [];
		}
		const servers = this.registry.listView();
		if (servers.length === 0) {
			const empty = new McpTreeItem('No MCP servers configured', vscode.TreeItemCollapsibleState.None);
			empty.description = 'Click to edit .hypex/mcp.json';
			empty.command = {
				command: 'hypex-agent.mcp.editConfig',
				title: 'Edit MCP Config'
			};
			empty.iconPath = new vscode.ThemeIcon('add');
			return [empty];
		}
		return servers.map(s => this.buildServerItem(s));
	}

	private buildServerItem(s: McpServerView): McpTreeItem {
		const label = s.name;
		const item = new McpTreeItem(label, vscode.TreeItemCollapsibleState.None);
		item.description = `[${s.transport}] ${s.status}${s.toolCount ? ` • ${s.toolCount} tools` : ''}`;
		item.tooltip = this.tooltipFor(s);
		item.iconPath = this.iconFor(s.status);
		item.contextValue = `mcpServer:${s.status}`;
		return item;
	}

	private tooltipFor(s: McpServerView): vscode.MarkdownString {
		const md = new vscode.MarkdownString(undefined, true);
		md.appendMarkdown(`**${s.name}**\n\n`);
		md.appendMarkdown(`Transport: \`${s.transport}\`\n\n`);
		md.appendMarkdown(`Status: \`${s.status}\`\n\n`);
		if (s.serverInfo?.name) {
			md.appendMarkdown(`Server: ${s.serverInfo.name} ${s.serverInfo.version ?? ''}\n\n`);
		}
		md.appendMarkdown(`Tools: ${s.toolCount}\n\n`);
		if (s.error) {
			md.appendMarkdown(`Error: ${s.error}`);
		}
		return md;
	}

	private iconFor(status: string): vscode.ThemeIcon {
		// green = ready, yellow = starting/idle, red = error
		switch (status) {
			case 'ready':
				return new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor('testing.iconPassed'));
			case 'starting':
			case 'idle':
				return new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor('testing.iconQueued'));
			case 'error':
			case 'disposed':
				return new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor('testing.iconFailed'));
			default:
				return new vscode.ThemeIcon('circle-outline');
		}
	}
}

class McpTreeItem extends vscode.TreeItem {
	children?: McpTreeItem[];
}
