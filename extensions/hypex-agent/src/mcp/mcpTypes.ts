/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hypex. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

/**
 * Shared MCP types used across transports (stdio / http / sse).
 */

export type McpTransport = 'stdio' | 'http' | 'sse';

export interface McpToolSchema {
	name: string;
	description?: string;
	inputSchema?: {
		type?: string;
		properties?: Record<string, unknown>;
		required?: string[];
	};
}

/** Server entry in .hypex/mcp.json. */
export interface McpServerConfig {
	/** Optional explicit transport. Defaults to 'stdio' if `command` is set,
	 *  'http' if `url` looks like http(s)://, 'sse' if `url` ends with /sse. */
	transport?: McpTransport;
	// --- stdio ---
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	cwd?: string;
	// --- http / sse ---
	url?: string;
	headers?: Record<string, string>;
	/** Reserved for future auth helpers (oauth, etc.). For now headers cover bearer tokens. */
	auth?: { type: 'bearer'; token: string } | { type: 'basic'; username: string; password: string };
}

export type McpStatus = 'idle' | 'starting' | 'ready' | 'error' | 'disposed';

export interface McpServerInfo {
	name?: string;
	version?: string;
}

/**
 * Uniform client interface implemented by every transport.
 * Allows the registry to hold a heterogeneous map of clients.
 */
export interface IMcpClient {
	readonly name: string;
	readonly status: McpStatus;
	readonly lastError: string | undefined;
	readonly tools: McpToolSchema[];
	readonly serverInfo: McpServerInfo | undefined;
	readonly transport: McpTransport;

	initialize(timeoutMs?: number): Promise<void>;
	listTools(): Promise<McpToolSchema[]>;
	callTool(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<string>;
	refreshTools(): Promise<McpToolSchema[]>;
	dispose(): void;

	on(ev: 'status' | 'tools' | 'error' | 'disconnect', listener: (...args: unknown[]) => void): this;
}

/** Resolve `${env:NAME}` and `${workspaceFolder}` placeholders. */
export function resolveVariables(value: string, workspaceFolder?: string): string {
	return value
		.replace(/\$\{env:([^}]+)\}/g, (_, k) => process.env[k] ?? '')
		.replace(/\$\{workspaceFolder\}/g, workspaceFolder ?? '');
}

/** Infer transport when the user didn't set it explicitly. */
export function inferTransport(cfg: McpServerConfig): McpTransport {
	if (cfg.transport) return cfg.transport;
	if (cfg.url) {
		if (/\/sse\b|\/events\b/i.test(cfg.url)) return 'sse';
		return 'http';
	}
	return 'stdio';
}
