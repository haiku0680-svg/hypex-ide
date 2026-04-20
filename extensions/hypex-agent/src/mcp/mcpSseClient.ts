/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hypex. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { EventEmitter } from 'events';
import { IMcpClient, McpServerConfig, McpServerInfo, McpStatus, McpToolSchema, resolveVariables } from './mcpTypes';
import { getMcpOutputChannel } from './mcpClient';

/**
 * MCP client over legacy SSE transport (pre-Streamable-HTTP spec).
 *
 * Flow:
 *   1. GET <url>    with Accept: text/event-stream      → persistent event stream
 *   2. First event (named `endpoint`) carries the POST URL for JSON-RPC requests
 *   3. Responses + notifications come back on the original event stream, matched by id
 *
 * Zero npm deps — a tiny hand-rolled SSE parser over `fetch` + ReadableStream.
 */

const DEFAULT_TIMEOUT_MS = 30_000;

interface Pending {
	resolve: (v: unknown) => void;
	reject: (e: unknown) => void;
	method: string;
	timeout: NodeJS.Timeout;
}

export class McpSseClient extends EventEmitter implements IMcpClient {
	readonly transport = 'sse' as const;

	private _nextId = 1;
	private _tools: McpToolSchema[] = [];
	private _status: McpStatus = 'idle';
	private _lastError: string | undefined;
	private _serverInfo: McpServerInfo | undefined;
	private _initPromise: Promise<void> | undefined;
	private _disposed = false;

	private _postUrl: string | undefined;
	private _abort: AbortController | undefined;
	private _pending = new Map<number, Pending>();
	private _endpointReady: Promise<void> | undefined;
	private _endpointReadyResolve: (() => void) | undefined;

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
		this.output.appendLine(`[${new Date().toISOString()}] [${this.name}] (sse) ${line}`);
	}

	private setStatus(s: McpStatus, err?: string): void {
		this._status = s;
		if (err) this._lastError = err;
		this.emit('status', s, err);
	}

	private resolve(v: string): string {
		return resolveVariables(v, vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
	}

	private getStreamUrl(): string {
		if (!this.config.url) throw new Error('sse transport requires a "url" field');
		return this.resolve(this.config.url);
	}

	private getHeaders(accept: string): Record<string, string> {
		const headers: Record<string, string> = { Accept: accept };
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
			await this.openStream();
			// Wait for the `endpoint` event (or timeout).
			await Promise.race([
				this._endpointReady!,
				new Promise<void>((_, reject) =>
					setTimeout(() => reject(new Error('timed out waiting for SSE endpoint event')), timeoutMs)
				)
			]);
			const result = await this.request('initialize', {
				protocolVersion: '2024-11-05',
				capabilities: { tools: {} },
				clientInfo: { name: 'hypex-agent', version: '0.8.1' }
			}, timeoutMs) as { serverInfo?: McpServerInfo } | undefined;
			this._serverInfo = result?.serverInfo;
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

	private async openStream(): Promise<void> {
		const url = this.getStreamUrl();
		this._abort = new AbortController();
		this._endpointReady = new Promise<void>(r => { this._endpointReadyResolve = r; });

		this.log('opening SSE stream:', url);
		const res = await fetch(url, {
			method: 'GET',
			headers: this.getHeaders('text/event-stream'),
			signal: this._abort.signal
		});
		if (!res.ok || !res.body) {
			throw new Error(`SSE open failed: HTTP ${res.status} ${res.statusText}`);
		}
		// Pump events in the background.
		void this.pumpStream(res.body as unknown as ReadableStream<Uint8Array>, new URL(url));
	}

	private async pumpStream(stream: ReadableStream<Uint8Array>, baseUrl: URL): Promise<void> {
		const reader = stream.getReader();
		const decoder = new TextDecoder('utf-8');
		let buffer = '';
		try {
			while (!this._disposed) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				let sepIdx: number;
				while ((sepIdx = buffer.indexOf('\n\n')) !== -1) {
					const rawEvent = buffer.slice(0, sepIdx);
					buffer = buffer.slice(sepIdx + 2);
					this.handleSseEvent(rawEvent, baseUrl);
				}
			}
		} catch (e) {
			if (!this._disposed) {
				this.log('stream error:', (e as Error).message);
				this.setStatus('error', (e as Error).message);
				this.failAllPending('stream closed');
			}
		} finally {
			try { reader.releaseLock(); } catch { /* noop */ }
		}
	}

	private handleSseEvent(raw: string, baseUrl: URL): void {
		let eventType = 'message';
		const dataLines: string[] = [];
		for (const line of raw.split(/\r?\n/)) {
			if (line.startsWith('event:')) eventType = line.slice(6).trim();
			else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
		}
		if (dataLines.length === 0) return;
		const data = dataLines.join('\n');

		if (eventType === 'endpoint') {
			// Server sends the POST URL (absolute or relative).
			try {
				const abs = new URL(data, baseUrl).toString();
				this._postUrl = abs;
				this.log('got POST endpoint:', abs);
				this._endpointReadyResolve?.();
			} catch (e) {
				this.log('invalid endpoint URL:', data, (e as Error).message);
			}
			return;
		}

		// Default: JSON-RPC message.
		try {
			const msg = JSON.parse(data) as {
				id?: number;
				result?: unknown;
				error?: { code: number; message: string };
				method?: string;
			};
			if (typeof msg.id === 'number' && (msg.result !== undefined || msg.error !== undefined)) {
				const p = this._pending.get(msg.id);
				if (!p) return;
				clearTimeout(p.timeout);
				this._pending.delete(msg.id);
				if (msg.error) p.reject(new Error(`${p.method} failed: ${msg.error.message}`));
				else p.resolve(msg.result);
			} else if (msg.method) {
				this.log('server notif:', msg.method);
			}
		} catch (e) {
			this.log('malformed SSE data:', (e as Error).message);
		}
	}

	private async postJson(payload: unknown): Promise<void> {
		if (!this._postUrl) throw new Error('SSE endpoint not ready');
		const headers = this.getHeaders('application/json');
		headers['Content-Type'] = 'application/json';
		const res = await fetch(this._postUrl, {
			method: 'POST',
			headers,
			body: JSON.stringify(payload)
		});
		if (!res.ok && res.status !== 202) {
			const text = await res.text().catch(() => '');
			throw new Error(`POST ${res.status}: ${text.slice(0, 200)}`);
		}
	}

	private request<T = unknown>(method: string, params: unknown, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			const id = this._nextId++;
			const timeout = setTimeout(() => {
				if (this._pending.has(id)) {
					this._pending.delete(id);
					reject(new Error(`${method} timed out after ${timeoutMs}ms`));
				}
			}, timeoutMs);
			this._pending.set(id, {
				resolve: resolve as (v: unknown) => void,
				reject,
				method,
				timeout
			});
			this.postJson({ jsonrpc: '2.0', id, method, params }).catch(e => {
				clearTimeout(timeout);
				this._pending.delete(id);
				reject(e);
			});
		});
	}

	private notify(method: string, params: unknown): void {
		this.postJson({ jsonrpc: '2.0', method, params }).catch(e => {
			this.log(`notify ${method} failed:`, (e as Error).message);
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
		this.failAllPending('client disposed');
		try { this._abort?.abort(); } catch { /* noop */ }
		this._abort = undefined;
		this.removeAllListeners();
	}
}
