/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hypex. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { EventEmitter } from 'events';
import { IMcpClient, McpServerConfig, McpServerInfo, McpStatus, McpToolSchema, resolveVariables } from './mcpTypes';
import { getMcpOutputChannel } from './mcpClient';

/**
 * MCP client over HTTP transport (Streamable HTTP per spec).
 *
 * Each JSON-RPC request is POSTed to the configured endpoint. Server
 * may respond with either:
 *   - application/json  → a single JSON-RPC response
 *   - text/event-stream → a short SSE stream carrying response + notifications
 *
 * Zero npm deps: we use the Node/WebKit global `fetch` (Node >= 18) plus a
 * minimal SSE parser for the streaming case.
 */

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_RETRIES = 2;

interface JsonRpcRequest {
	jsonrpc: '2.0';
	id?: number;
	method: string;
	params?: unknown;
}

interface JsonRpcResponse {
	jsonrpc: '2.0';
	id?: number;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
	method?: string;
	params?: unknown;
}

export class McpHttpClient extends EventEmitter implements IMcpClient {
	readonly transport = 'http' as const;

	private _nextId = 1;
	private _tools: McpToolSchema[] = [];
	private _status: McpStatus = 'idle';
	private _lastError: string | undefined;
	private _serverInfo: McpServerInfo | undefined;
	private _initPromise: Promise<void> | undefined;
	private _disposed = false;
	private _sessionId: string | undefined;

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
	get serverInfo(): McpServerInfo | undefined { return this._serverInfo; }

	private log(...parts: unknown[]): void {
		const line = parts.map(p => typeof p === 'string' ? p : JSON.stringify(p)).join(' ');
		this.output.appendLine(`[${new Date().toISOString()}] [${this.name}] (http) ${line}`);
	}

	private setStatus(s: McpStatus, err?: string): void {
		this._status = s;
		if (err) this._lastError = err;
		this.emit('status', s, err);
	}

	private resolve(v: string): string {
		return resolveVariables(v, vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
	}

	private getUrl(): string {
		if (!this.config.url) throw new Error('http transport requires a "url" field');
		return this.resolve(this.config.url);
	}

	private getHeaders(): Record<string, string> {
		const headers: Record<string, string> = {
			'Content-Type': 'application/json',
			'Accept': 'application/json, text/event-stream'
		};
		if (this.config.headers) {
			for (const [k, v] of Object.entries(this.config.headers)) {
				headers[k] = this.resolve(v);
			}
		}
		if (this.config.auth?.type === 'bearer') {
			headers['Authorization'] = `Bearer ${this.resolve(this.config.auth.token)}`;
		} else if (this.config.auth?.type === 'basic') {
			const u = this.resolve(this.config.auth.username);
			const p = this.resolve(this.config.auth.password);
			headers['Authorization'] = `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`;
		}
		if (this._sessionId) {
			headers['Mcp-Session-Id'] = this._sessionId;
		}
		return headers;
	}

	async initialize(timeoutMs = 15_000): Promise<void> {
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
		try {
			const result = await this.request('initialize', {
				protocolVersion: '2024-11-05',
				capabilities: { tools: {} },
				clientInfo: { name: 'hypex-agent', version: '0.8.1' }
			}, timeoutMs) as { serverInfo?: McpServerInfo } | undefined;
			this._serverInfo = result?.serverInfo;
			// Fire-and-forget notification — server expects no reply.
			void this.notify('notifications/initialized', {}).catch(() => { /* noop */ });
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

	private async postOnce(payload: JsonRpcRequest, timeoutMs: number): Promise<JsonRpcResponse | undefined> {
		const url = this.getUrl();
		const controller = new AbortController();
		const to = setTimeout(() => controller.abort(), timeoutMs);
		try {
			const res = await fetch(url, {
				method: 'POST',
				headers: this.getHeaders(),
				body: JSON.stringify(payload),
				signal: controller.signal
			});

			// Track session id if server set one.
			const sid = res.headers.get('Mcp-Session-Id');
			if (sid) this._sessionId = sid;

			if (!res.ok) {
				const text = await res.text().catch(() => '');
				throw new Error(`HTTP ${res.status} ${res.statusText}${text ? ': ' + text.slice(0, 200) : ''}`);
			}

			// No body case (notifications get 202 Accepted or 204).
			if (payload.id === undefined || res.status === 202 || res.status === 204) {
				return undefined;
			}

			const ct = res.headers.get('content-type') ?? '';
			if (ct.includes('text/event-stream') && res.body) {
				return await this.readSseResponse(res.body as unknown as ReadableStream<Uint8Array>, payload.id);
			}

			const data = await res.json() as JsonRpcResponse | JsonRpcResponse[];
			if (Array.isArray(data)) {
				return data.find(m => m.id === payload.id) ?? data[0];
			}
			return data;
		} finally {
			clearTimeout(to);
		}
	}

	private async readSseResponse(
		stream: ReadableStream<Uint8Array>,
		expectedId: number
	): Promise<JsonRpcResponse | undefined> {
		const reader = stream.getReader();
		const decoder = new TextDecoder('utf-8');
		let buffer = '';
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				// Split on double-newline (SSE event delimiter).
				let sepIdx: number;
				while ((sepIdx = buffer.indexOf('\n\n')) !== -1) {
					const rawEvent = buffer.slice(0, sepIdx);
					buffer = buffer.slice(sepIdx + 2);
					const dataLines: string[] = [];
					for (const line of rawEvent.split(/\r?\n/)) {
						if (line.startsWith('data:')) {
							dataLines.push(line.slice(5).trim());
						}
					}
					if (dataLines.length === 0) continue;
					try {
						const msg = JSON.parse(dataLines.join('\n')) as JsonRpcResponse;
						if (msg.id === expectedId) return msg;
						// Log server-initiated notifications; don't resolve.
						if (msg.method) this.log('server notif:', msg.method);
					} catch (e) {
						this.log('malformed SSE data:', (e as Error).message);
					}
				}
			}
		} finally {
			try { reader.releaseLock(); } catch { /* noop */ }
		}
		return undefined;
	}

	private async request<T = unknown>(method: string, params: unknown, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
		const id = this._nextId++;
		const payload: JsonRpcRequest = { jsonrpc: '2.0', id, method, params };
		let lastErr: Error | undefined;
		for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
			try {
				const resp = await this.postOnce(payload, timeoutMs);
				if (!resp) throw new Error(`${method}: empty response`);
				if (resp.error) throw new Error(`${method} failed: ${resp.error.message}`);
				return resp.result as T;
			} catch (e) {
				lastErr = e as Error;
				if (attempt < MAX_RETRIES) {
					const delay = 500 * Math.pow(2, attempt);
					this.log(`${method} attempt ${attempt + 1} failed (${lastErr.message}); retrying in ${delay}ms`);
					await new Promise<void>(r => setTimeout(r, delay));
				}
			}
		}
		throw lastErr ?? new Error(`${method}: unknown error`);
	}

	private async notify(method: string, params: unknown): Promise<void> {
		const payload: JsonRpcRequest = { jsonrpc: '2.0', method, params };
		try {
			await this.postOnce(payload, DEFAULT_TIMEOUT_MS);
		} catch (e) {
			this.log(`notify ${method} failed:`, (e as Error).message);
		}
	}

	async refreshTools(): Promise<McpToolSchema[]> {
		const result = await this.request<{ tools?: McpToolSchema[] }>('tools/list', {}, 15_000);
		this._tools = result?.tools ?? [];
		this.emit('tools', this._tools);
		return this._tools;
	}

	async listTools(): Promise<McpToolSchema[]> {
		return this._tools.length > 0 ? this._tools : this.refreshTools();
	}

	async callTool(name: string, args: Record<string, unknown>, timeoutMs = 60_000): Promise<string> {
		try {
			const result = await this.request<{
				content?: Array<{ type: string; text?: string }>;
				isError?: boolean;
			}>('tools/call', { name, arguments: args }, timeoutMs);
			const text = (result?.content ?? [])
				.map(c => c.type === 'text' ? (c.text ?? '') : `[${c.type}]`)
				.join('\n');
			if (result?.isError) return `ERROR: ${text || 'unknown tool error'}`;
			return text || '(no output)';
		} catch (e) {
			return `ERROR: ${(e as Error).message}`;
		}
	}

	dispose(): void {
		if (this._disposed) return;
		this._disposed = true;
		this.setStatus('disposed');
		this.removeAllListeners();
	}
}
