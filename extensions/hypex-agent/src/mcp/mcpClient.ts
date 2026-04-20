/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hypex. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as cp from 'child_process';
import * as vscode from 'vscode';
import { EventEmitter } from 'events';
import { IMcpClient, McpServerConfig, McpStatus, McpToolSchema, resolveVariables } from './mcpTypes';

/**
 * Minimal MCP (Model Context Protocol) stdio client.
 *
 * Speaks JSON-RPC 2.0 over a child process's stdin/stdout using the
 * line-delimited framing that MCP servers use by default.
 *
 * Zero npm dependencies: we hand-roll the protocol.
 */

// Re-export from mcpTypes for backwards compatibility with existing imports.
export type { McpToolSchema, McpServerConfig, McpStatus } from './mcpTypes';

type PendingRequest = {
	resolve: (value: unknown) => void;
	reject: (reason: unknown) => void;
	method: string;
	timeout: NodeJS.Timeout;
};

let _sharedOutputChannel: vscode.OutputChannel | undefined;
export function getMcpOutputChannel(): vscode.OutputChannel {
	if (!_sharedOutputChannel) {
		_sharedOutputChannel = vscode.window.createOutputChannel('Hypex MCP');
	}
	return _sharedOutputChannel;
}

export class McpStdioClient extends EventEmitter implements IMcpClient {
	readonly transport = 'stdio' as const;
	private _child: cp.ChildProcessWithoutNullStreams | undefined;
	private _nextId = 1;
	private _pending = new Map<number, PendingRequest>();
	private _stdoutBuffer = '';
	private _stderrBuffer = '';
	private _tools: McpToolSchema[] = [];
	private _status: McpStatus = 'idle';
	private _lastError: string | undefined;
	private _reconnectAttempts = 0;
	private _disposed = false;
	private _serverInfo: { name?: string; version?: string } | undefined;
	private _initPromise: Promise<void> | undefined;

	constructor(
		public readonly name: string,
		private readonly config: McpServerConfig,
		private readonly output = getMcpOutputChannel()
	) {
		super();
	}

	get status(): McpStatus { return this._status; }
	get lastError(): string | undefined { return this._lastError; }
	get tools(): McpToolSchema[] { return this._tools.slice(); }
	get serverInfo(): { name?: string; version?: string } | undefined { return this._serverInfo; }

	/** Resolve placeholders like ${env:FOO} / ${workspaceFolder}. */
	private resolveValue(v: string): string {
		return resolveVariables(v, vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
	}

	private log(...parts: unknown[]): void {
		const line = parts.map(p => typeof p === 'string' ? p : JSON.stringify(p)).join(' ');
		this.output.appendLine(`[${new Date().toISOString()}] [${this.name}] ${line}`);
	}

	private setStatus(s: McpStatus, err?: string): void {
		this._status = s;
		if (err) this._lastError = err;
		this.emit('status', s, err);
	}

	async initialize(timeoutMs = 15000): Promise<void> {
		if (this._initPromise) return this._initPromise;
		this._initPromise = this._doInitialize(timeoutMs).catch(e => {
			this._initPromise = undefined;
			throw e;
		});
		return this._initPromise;
	}

	private async _doInitialize(timeoutMs: number): Promise<void> {
		if (this._disposed) throw new Error('client disposed');
		this.setStatus('starting');
		await this.spawn();
		try {
			const result = await this.request('initialize', {
				protocolVersion: '2024-11-05',
				capabilities: { tools: {} },
				clientInfo: { name: 'hypex-agent', version: '0.8.1' }
			}, timeoutMs) as { serverInfo?: { name?: string; version?: string } } | undefined;
			this._serverInfo = result?.serverInfo;
			// MCP spec: client sends 'notifications/initialized' after initialize succeeds.
			this.notify('notifications/initialized', {});
			await this.refreshTools();
			this.setStatus('ready');
			this.log('initialized; tools =', this._tools.map(t => t.name).join(', ') || '(none)');
		} catch (e) {
			const msg = (e as Error).message;
			this.log('initialize failed:', msg);
			this.setStatus('error', msg);
			throw e;
		}
	}

	private spawn(): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			const command = this.config.command;
			if (!command) {
				reject(new Error('stdio transport requires a "command" field'));
				return;
			}
			const args = (this.config.args ?? []).map(a => this.resolveValue(a));
			const env: NodeJS.ProcessEnv = { ...process.env };
			if (this.config.env) {
				for (const [k, v] of Object.entries(this.config.env)) {
					env[k] = this.resolveValue(v);
				}
			}
			const cwd = this.config.cwd
				? this.resolveValue(this.config.cwd)
				: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();

			this.log('spawning:', command, args.join(' '));

			let child: cp.ChildProcessWithoutNullStreams;
			try {
				child = cp.spawn(command, args, {
					cwd,
					env,
					stdio: ['pipe', 'pipe', 'pipe'],
					shell: process.platform === 'win32'
				});
			} catch (e) {
				reject(e);
				return;
			}
			this._child = child;

			child.on('error', err => {
				this.log('process error:', err.message);
				this.failAllPending(`process error: ${err.message}`);
				this.setStatus('error', err.message);
				this.emit('error', err);
			});

			child.on('exit', (code, signal) => {
				this.log(`process exited code=${code} signal=${signal}`);
				this.failAllPending(`process exited (code=${code})`);
				if (!this._disposed) {
					this.setStatus('error', `exit ${code}`);
					this.emit('disconnect', { code, signal });
					this.scheduleReconnect();
				}
			});

			child.stdout.setEncoding('utf8');
			child.stdout.on('data', (chunk: string) => this.onStdout(chunk));

			child.stderr.setEncoding('utf8');
			child.stderr.on('data', (chunk: string) => {
				this._stderrBuffer += chunk;
				// Keep last 64k only.
				if (this._stderrBuffer.length > 65536) {
					this._stderrBuffer = this._stderrBuffer.slice(-65536);
				}
				for (const line of chunk.split(/\r?\n/)) {
					if (line.trim()) this.log('stderr:', line);
				}
			});

			// Resolve quickly once the process is running; the request() below
			// will surface any startup errors via rejection or timeout.
			setImmediate(() => resolve());
		});
	}

	private onStdout(chunk: string): void {
		this._stdoutBuffer += chunk;
		// JSON-RPC messages are delimited by newlines (MCP default stdio framing).
		let idx: number;
		while ((idx = this._stdoutBuffer.indexOf('\n')) !== -1) {
			const raw = this._stdoutBuffer.slice(0, idx).trim();
			this._stdoutBuffer = this._stdoutBuffer.slice(idx + 1);
			if (!raw) continue;
			try {
				const msg = JSON.parse(raw) as {
					jsonrpc?: string;
					id?: number;
					result?: unknown;
					error?: { code: number; message: string; data?: unknown };
					method?: string;
					params?: unknown;
				};
				this.handleMessage(msg);
			} catch (e) {
				this.log('malformed message:', raw.slice(0, 200), '->', (e as Error).message);
			}
		}
	}

	private handleMessage(msg: {
		jsonrpc?: string;
		id?: number;
		result?: unknown;
		error?: { code: number; message: string; data?: unknown };
		method?: string;
		params?: unknown;
	}): void {
		if (typeof msg.id === 'number' && (msg.result !== undefined || msg.error !== undefined)) {
			const pending = this._pending.get(msg.id);
			if (!pending) return;
			clearTimeout(pending.timeout);
			this._pending.delete(msg.id);
			if (msg.error) {
				pending.reject(new Error(`${pending.method} failed: ${msg.error.message}`));
			} else {
				pending.resolve(msg.result);
			}
			return;
		}
		// Notifications / server-initiated requests — log and ignore for MVP.
		if (msg.method) {
			this.log('incoming', msg.method, msg.id !== undefined ? `(id=${msg.id})` : '(notif)');
			// If the server sent a request expecting a reply, send a generic error
			// to avoid leaving it hanging.
			if (typeof msg.id === 'number') {
				this.sendRaw({
					jsonrpc: '2.0',
					id: msg.id,
					error: { code: -32601, message: 'method not implemented by client' }
				});
			}
		}
	}

	private sendRaw(obj: unknown): void {
		if (!this._child || this._child.stdin.destroyed) return;
		try {
			this._child.stdin.write(JSON.stringify(obj) + '\n');
		} catch (e) {
			this.log('write error:', (e as Error).message);
		}
	}

	private notify(method: string, params: unknown): void {
		this.sendRaw({ jsonrpc: '2.0', method, params });
	}

	private request<T = unknown>(method: string, params: unknown, timeoutMs = 30000): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			if (!this._child || this._child.stdin.destroyed) {
				reject(new Error('transport not ready'));
				return;
			}
			const id = this._nextId++;
			const timeout = setTimeout(() => {
				if (this._pending.has(id)) {
					this._pending.delete(id);
					reject(new Error(`${method} timed out after ${timeoutMs}ms`));
				}
			}, timeoutMs);
			this._pending.set(id, { resolve: resolve as (v: unknown) => void, reject, method, timeout });
			this.sendRaw({ jsonrpc: '2.0', id, method, params });
		});
	}

	private failAllPending(reason: string): void {
		for (const [, p] of this._pending) {
			clearTimeout(p.timeout);
			p.reject(new Error(reason));
		}
		this._pending.clear();
	}

	async refreshTools(): Promise<McpToolSchema[]> {
		const result = await this.request<{ tools?: McpToolSchema[] }>('tools/list', {}, 15000);
		this._tools = result?.tools ?? [];
		this.emit('tools', this._tools);
		return this._tools;
	}

	async listTools(): Promise<McpToolSchema[]> {
		return this._tools.length > 0 ? this._tools : this.refreshTools();
	}

	async callTool(name: string, args: Record<string, unknown>, timeoutMs = 60000): Promise<string> {
		try {
			const result = await this.request<{
				content?: Array<{ type: string; text?: string }>;
				isError?: boolean;
			}>('tools/call', { name, arguments: args }, timeoutMs);
			const text = (result?.content ?? [])
				.map(c => c.type === 'text' ? (c.text ?? '') : `[${c.type}]`)
				.join('\n');
			if (result?.isError) {
				return `ERROR: ${text || 'unknown tool error'}`;
			}
			return text || '(no output)';
		} catch (e) {
			return `ERROR: ${(e as Error).message}`;
		}
	}

	private scheduleReconnect(): void {
		if (this._disposed) return;
		if (this._reconnectAttempts >= 5) {
			this.log('max reconnect attempts reached; giving up');
			return;
		}
		this._reconnectAttempts++;
		const delay = Math.min(30000, 1000 * Math.pow(2, this._reconnectAttempts));
		this.log(`reconnecting in ${delay}ms (attempt ${this._reconnectAttempts})`);
		setTimeout(() => {
			if (this._disposed) return;
			this._initPromise = undefined;
			this._child = undefined;
			this._pending.clear();
			this._stdoutBuffer = '';
			this.initialize().catch(e => this.log('reconnect failed:', (e as Error).message));
		}, delay);
	}

	dispose(): void {
		if (this._disposed) return;
		this._disposed = true;
		this.setStatus('disposed');
		this.failAllPending('client disposed');
		if (this._child) {
			try { this._child.stdin.end(); } catch { /* noop */ }
			try { this._child.kill(); } catch { /* noop */ }
			// Hard kill after 2s if still alive.
			const child = this._child;
			setTimeout(() => {
				try { if (!child.killed) child.kill('SIGKILL'); } catch { /* noop */ }
			}, 2000);
		}
		this._child = undefined;
		this.removeAllListeners();
	}
}
