/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hypex. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as path from 'path';
import { EventEmitter } from 'events';
import { McpStdioClient, getMcpOutputChannel } from './mcpClient';
import { McpHttpClient } from './mcpHttpClient';
import { McpSseClient } from './mcpSseClient';
import {
	IMcpClient,
	McpServerConfig,
	McpToolSchema,
	McpTransport,
	inferTransport
} from './mcpTypes';

export interface McpServerView {
	name: string;
	status: string;
	error?: string;
	toolCount: number;
	transport: McpTransport;
	serverInfo?: { name?: string; version?: string };
}

export interface AggregatedTool {
	server: string;
	tool: McpToolSchema;
	/** Fully qualified agent-facing tool name, e.g. mcp_github_create_issue. */
	qualifiedName: string;
}

export const MCP_TOOL_PREFIX = 'mcp_';

/** Escape arbitrary server/tool names to a safe, unique agent tool identifier. */
export function qualifyToolName(server: string, tool: string): string {
	const norm = (s: string) => s.replace(/[^a-zA-Z0-9_]/g, '_');
	return `${MCP_TOOL_PREFIX}${norm(server)}_${norm(tool)}`;
}

interface McpConfigFile {
	servers?: Record<string, McpServerConfig>;
	// Also accept `mcpServers` key for compatibility with Claude Desktop format.
	mcpServers?: Record<string, McpServerConfig>;
}

const TEMPLATE_CONFIG = `{
  "$schema": "https://modelcontextprotocol.io/schema/mcp.json",
  "servers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "\${workspaceFolder}"]
    }
  }
}
`;

export class McpRegistry extends EventEmitter {
	private _clients = new Map<string, IMcpClient>();
	private _disposed = false;

	constructor(private readonly output = getMcpOutputChannel()) {
		super();
	}

	get clients(): ReadonlyMap<string, IMcpClient> { return this._clients; }

	/** Which transports are allowed (from hypex.mcp.enabledTransports). */
	private getAllowedTransports(): Set<McpTransport> {
		const cfg = vscode.workspace.getConfiguration('hypex');
		const raw = cfg.get<string[]>('mcp.enabledTransports', ['stdio', 'http', 'sse']);
		return new Set(raw.filter((t): t is McpTransport => t === 'stdio' || t === 'http' || t === 'sse'));
	}

	private createClient(name: string, cfg: McpServerConfig): IMcpClient | undefined {
		const transport = inferTransport(cfg);
		const allowed = this.getAllowedTransports();
		if (!allowed.has(transport)) {
			this.output.appendLine(`[registry] skipping ${name}: transport '${transport}' is disabled`);
			return undefined;
		}
		switch (transport) {
			case 'http': return new McpHttpClient(name, cfg);
			case 'sse': return new McpSseClient(name, cfg);
			case 'stdio':
			default: return new McpStdioClient(name, cfg);
		}
	}

	getConfigPath(): string | undefined {
		const ws = vscode.workspace.workspaceFolders?.[0];
		if (!ws) return undefined;
		const cfg = vscode.workspace.getConfiguration('hypex');
		const rel = cfg.get<string>('mcp.configPath', '.hypex/mcp.json');
		return path.join(ws.uri.fsPath, rel);
	}

	async ensureConfigFileExists(): Promise<vscode.Uri | undefined> {
		const p = this.getConfigPath();
		if (!p) {
			vscode.window.showWarningMessage('Hypex MCP: open a workspace folder first.');
			return undefined;
		}
		const uri = vscode.Uri.file(p);
		try {
			await vscode.workspace.fs.stat(uri);
		} catch {
			try {
				const dir = vscode.Uri.file(path.dirname(p));
				await vscode.workspace.fs.createDirectory(dir);
				await vscode.workspace.fs.writeFile(uri, Buffer.from(TEMPLATE_CONFIG, 'utf8'));
			} catch (e) {
				vscode.window.showErrorMessage(`Hypex MCP: failed to create config: ${(e as Error).message}`);
				return undefined;
			}
		}
		return uri;
	}

	private async readConfig(): Promise<Record<string, McpServerConfig>> {
		const p = this.getConfigPath();
		if (!p) return {};
		try {
			const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(p));
			const text = Buffer.from(bytes).toString('utf8');
			if (!text.trim()) return {};
			// Strip trailing commas and // line comments to be forgiving.
			const cleaned = text
				.replace(/\/\/.*$/gm, '')
				.replace(/,(\s*[}\]])/g, '$1');
			const parsed = JSON.parse(cleaned) as McpConfigFile;
			return parsed.servers ?? parsed.mcpServers ?? {};
		} catch (e) {
			this.output.appendLine(`[registry] readConfig error: ${(e as Error).message}`);
			return {};
		}
	}

	async reload(): Promise<void> {
		if (this._disposed) return;
		const servers = await this.readConfig();
		const next = new Set(Object.keys(servers));

		// Dispose removed servers.
		for (const [name, client] of this._clients) {
			if (!next.has(name)) {
				this.output.appendLine(`[registry] removing server: ${name}`);
				client.dispose();
				this._clients.delete(name);
			}
		}

		// Start/update servers.
		for (const [name, cfg] of Object.entries(servers)) {
			const existing = this._clients.get(name);
			if (existing) {
				// For MVP we don't diff configs; a reload always replaces.
				existing.dispose();
				this._clients.delete(name);
			}
			const client = this.createClient(name, cfg);
			if (!client) continue;
			client.on('status', () => this.emit('changed'));
			client.on('tools', () => this.emit('changed'));
			client.on('error', () => this.emit('changed'));
			this._clients.set(name, client);
			// Fire-and-forget; initialization errors are stored on the client
			// and surfaced via the UI / output channel. Never crash.
			client.initialize().catch(e => {
				this.output.appendLine(`[registry] ${name} initialize failed: ${(e as Error).message}`);
			});
		}

		this.emit('changed');
	}

	async getAllTools(): Promise<AggregatedTool[]> {
		const out: AggregatedTool[] = [];
		for (const [name, client] of this._clients) {
			if (client.status !== 'ready') continue;
			for (const tool of client.tools) {
				out.push({
					server: name,
					tool,
					qualifiedName: qualifyToolName(name, tool.name)
				});
			}
		}
		return out;
	}

	async callTool(server: string, toolName: string, args: Record<string, unknown>): Promise<string> {
		const client = this._clients.get(server);
		if (!client) return `ERROR: MCP server '${server}' not found`;
		if (client.status !== 'ready') return `ERROR: MCP server '${server}' not ready (status=${client.status})`;
		return client.callTool(toolName, args);
	}

	listView(): McpServerView[] {
		const out: McpServerView[] = [];
		for (const [name, client] of this._clients) {
			out.push({
				name,
				status: client.status,
				error: client.lastError,
				toolCount: client.tools.length,
				transport: client.transport,
				serverInfo: client.serverInfo
			});
		}
		return out;
	}

	/** Read the raw servers section of .hypex/mcp.json. */
	async readRawConfig(): Promise<Record<string, McpServerConfig>> {
		return this.readConfig();
	}

	/**
	 * Merge one or more server entries into `.hypex/mcp.json` and reload.
	 * Existing keys are overwritten.
	 */
	async upsertServers(entries: Record<string, McpServerConfig>): Promise<void> {
		const p = this.getConfigPath();
		if (!p) throw new Error('no workspace open');
		await this.ensureConfigFileExists();
		const existing = await this.readConfig();
		const merged = { ...existing, ...entries };
		const body = JSON.stringify({
			$schema: 'https://modelcontextprotocol.io/schema/mcp.json',
			servers: merged
		}, null, 2) + '\n';
		await vscode.workspace.fs.writeFile(vscode.Uri.file(p), Buffer.from(body, 'utf8'));
		await this.reload();
	}

	async removeServer(name: string): Promise<void> {
		const p = this.getConfigPath();
		if (!p) throw new Error('no workspace open');
		const existing = await this.readConfig();
		if (!(name in existing)) return;
		delete existing[name];
		const body = JSON.stringify({
			$schema: 'https://modelcontextprotocol.io/schema/mcp.json',
			servers: existing
		}, null, 2) + '\n';
		await vscode.workspace.fs.writeFile(vscode.Uri.file(p), Buffer.from(body, 'utf8'));
		await this.reload();
	}

	dispose(): void {
		if (this._disposed) return;
		this._disposed = true;
		for (const client of this._clients.values()) {
			client.dispose();
		}
		this._clients.clear();
		this.removeAllListeners();
	}
}

// Extension-wide singleton. Lazily created.
let _registry: McpRegistry | undefined;

export function getMcpRegistry(): McpRegistry {
	if (!_registry) {
		_registry = new McpRegistry();
	}
	return _registry;
}

export function disposeMcpRegistry(): void {
	if (_registry) {
		_registry.dispose();
		_registry = undefined;
	}
}
