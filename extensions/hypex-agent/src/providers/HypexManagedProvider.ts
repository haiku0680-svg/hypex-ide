/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Hypex Managed provider — Cursor/Kiro-style "sign in and just use models".
 *
 * Routes requests through the Hypex worker instead of the provider's API
 * directly. The worker injects its own master key, so the user never has
 * to set an API key. Daily turn limits enforced by plan.
 *
 * Shape: AnthropicProvider with baseUrl pointing at the worker's proxy.
 * No API key required on the user side — the user's SESSION TOKEN
 * authenticates the request. We swap x-api-key for Authorization: Bearer
 * <session>, the worker validates + forwards with the real key.
 */

import type { IProvider, GenerateOptions, StreamChunk, ToolCall } from './IProvider';

const WORKER_BASE = 'https://hypex-waitlist.haiku0680.workers.dev';

export class HypexManagedProvider implements IProvider {
	readonly id = 'hypex-managed';
	readonly displayName = 'Hypex Managed (Claude)';

	constructor(
		private readonly sessionToken: string,
		private readonly model: string = 'claude-sonnet-4-6',
	) {}

	async *generate(options: GenerateOptions): AsyncIterable<StreamChunk> {
		// Delegate body shaping to AnthropicProvider via a custom fetch: we
		// intercept the x-api-key header and replace with Authorization.
		// Easiest to just call AnthropicProvider directly — it builds the right
		// body, and the worker's /proxy/anthropic/messages endpoint accepts a
		// Bearer token in the same position AnthropicProvider puts the key.
		//
		// Override via monkey patch: we pass sessionToken as the apiKey; the
		// worker accepts ONLY session-token auth on the proxy path, so any
		// other key would 401. x-api-key header sent by AnthropicProvider is
		// harmless to the proxy (it reads Authorization: Bearer instead) —
		// we add the Authorization header via a fetch middleware below.
		//
		// Simpler approach: build the request here and stream like AnthropicProvider.
		const { messages, tools, maxTokens = 8192, temperature = 0.7, signal } = options;
		const systemText = messages.find(m => m.role === 'system')?.content ?? '';
		const convo = messages.filter(m => m.role !== 'system').map((m) => ({
			role: m.role === 'tool' ? 'user' : m.role,
			content: m.content,
		}));

		const body: Record<string, unknown> = {
			model: this.model,
			max_tokens: maxTokens,
			temperature,
			system: systemText,
			messages: convo,
			stream: true,
		};
		if (tools && tools.length > 0) {
			body.tools = tools.map((t) => ({
				name: t.name,
				description: t.description,
				input_schema: t.parameters,
			}));
		}

		// Compose the user's abort signal with a connection-time-to-first-byte
		// timeout. Without this, a network hang leaves the agent spinner
		// running forever with no way to reach the cancel button.
		const CONNECT_TIMEOUT_MS = 30_000;
		const connectAbort = new AbortController();
		const connectTimer = setTimeout(() => connectAbort.abort(), CONNECT_TIMEOUT_MS);
		const onUserAbort = () => connectAbort.abort();
		if (signal) {
			if (signal.aborted) { connectAbort.abort(); }
			else { signal.addEventListener('abort', onUserAbort, { once: true }); }
		}

		let resp: Response;
		try {
			resp = await fetch(`${WORKER_BASE}/proxy/anthropic/messages`, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					'authorization': `Bearer ${this.sessionToken}`,
				},
				body: JSON.stringify(body),
				signal: connectAbort.signal,
			});
		} catch (e) {
			clearTimeout(connectTimer);
			signal?.removeEventListener('abort', onUserAbort);
			const err = e as Error;
			if (err.name === 'AbortError' && !signal?.aborted) {
				yield { type: 'error', error: `Hypex Managed timed out after ${CONNECT_TIMEOUT_MS / 1000}s trying to reach the worker. Check your connection or switch to BYOK.` };
			} else if (err.name === 'AbortError') {
				yield { type: 'error', error: 'aborted' };
			} else {
				yield { type: 'error', error: `Network error reaching Hypex Managed: ${err.message}` };
			}
			return;
		}
		clearTimeout(connectTimer);
		if (!resp.ok) {
			let errBody = '';
			try { errBody = await resp.text(); } catch { /* skip */ }
			if (resp.status === 503) {
				yield { type: 'error', error: 'Hypex Managed is not yet enabled on this workspace (ANTHROPIC_MASTER_KEY not set). Ask your admin, or switch to BYOK via "Hypex: Select Model Provider".' };
				return;
			}
			if (resp.status === 401) {
				yield { type: 'error', error: 'Your Hypex session has expired. Sign in again at hypex.pages.dev/signin?from=ide.' };
				return;
			}
			if (resp.status === 429) {
				let j: { error?: string; limit?: number; plan?: string } = {};
				try { j = JSON.parse(errBody); } catch { /* skip */ }
				yield { type: 'error', error: `Daily limit reached (${j.limit ?? '?'} turns on ${j.plan ?? 'your'} plan). Upgrade at hypex.pages.dev/pricing or use BYOK.` };
				return;
			}
			yield { type: 'error', error: `Hypex Managed returned ${resp.status}: ${errBody.slice(0, 200)}` };
			return;
		}
		if (!resp.body) {
			yield { type: 'error', error: 'empty response body from Hypex Managed' };
			return;
		}

		// SSE parser: accumulate tool-call args deltas, emit one tool_call per
		// complete block. Yield text deltas as they arrive.
		const decoder = new TextDecoder();
		const reader = resp.body.getReader();
		let buf = '';
		const toolCalls: Map<number, { id: string; name: string; args: string }> = new Map();
		let usage: StreamChunk['usage'];

		// Inactivity watchdog: if no bytes arrive for this long, assume the
		// stream is wedged and cancel. Without this, a stalled SSE leaves the
		// chat spinner running with no resolution.
		const INACTIVITY_TIMEOUT_MS = 90_000;
		let watchdog: ReturnType<typeof setTimeout> | undefined;
		let timedOut = false;
		const armWatchdog = () => {
			if (watchdog) { clearTimeout(watchdog); }
			watchdog = setTimeout(() => {
				timedOut = true;
				try { reader.cancel('inactivity timeout'); } catch { /* ignore */ }
			}, INACTIVITY_TIMEOUT_MS);
		};
		armWatchdog();

		try {
		while (true) {
			let readResult: { done: boolean; value?: Uint8Array };
			try {
				readResult = await reader.read();
			} catch (e) {
				if (timedOut) {
					yield { type: 'error', error: `Hypex Managed stream went silent for ${INACTIVITY_TIMEOUT_MS / 1000}s. Try again, or switch provider.` };
					return;
				}
				const err = e as Error;
				yield { type: 'error', error: `Stream read failed: ${err.message}` };
				return;
			}
			const { value, done } = readResult;
			if (done) break;
			armWatchdog();
			buf += decoder.decode(value, { stream: true });
			const lines = buf.split(/\r?\n/);
			buf = lines.pop() ?? '';
			for (const line of lines) {
				if (!line.startsWith('data:')) continue;
				const data = line.slice(5).trim();
				if (!data || data === '[DONE]') continue;
				try {
					const ev = JSON.parse(data);
					if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
						toolCalls.set(ev.index, {
							id: ev.content_block.id,
							name: ev.content_block.name,
							args: '',
						});
					} else if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
						yield { type: 'text', text: ev.delta.text };
					} else if (ev.type === 'content_block_delta' && ev.delta?.type === 'input_json_delta') {
						const tc = toolCalls.get(ev.index);
						if (tc) tc.args += ev.delta.partial_json ?? '';
					} else if (ev.type === 'content_block_stop') {
						const tc = toolCalls.get(ev.index);
						if (tc) {
							let parsed: Record<string, unknown> = {};
							try { parsed = tc.args ? JSON.parse(tc.args) : {}; } catch { /* partial */ }
							const call: ToolCall = { id: tc.id, name: tc.name, arguments: parsed };
							yield { type: 'tool_call', toolCall: call };
							toolCalls.delete(ev.index);
						}
					} else if (ev.type === 'message_delta' && ev.usage) {
						usage = {
							inputTokens: ev.usage.input_tokens ?? 0,
							outputTokens: ev.usage.output_tokens ?? 0,
							cachedTokens: ev.usage.cache_read_input_tokens ?? 0,
							cacheWriteTokens: ev.usage.cache_creation_input_tokens ?? 0,
						};
					}
				} catch { /* skip malformed sse line */ }
			}
		}
		} finally {
			if (watchdog) { clearTimeout(watchdog); }
			signal?.removeEventListener('abort', onUserAbort);
		}
		yield { type: 'done', ...(usage ? { usage } : {}) };
	}
}

/**
 * Call `/proxy/status` to discover which managed providers the worker has keys for.
 * Cached per-session so the provider picker doesn't hit the worker on every render.
 */
let statusCache: { anthropic: boolean; openai: boolean; fetchedAt: number } | null = null;
const STATUS_TTL_MS = 5 * 60 * 1000;

export async function getManagedProviderStatus(): Promise<{ anthropic: boolean; openai: boolean }> {
	const now = Date.now();
	if (statusCache && now - statusCache.fetchedAt < STATUS_TTL_MS) {
		return { anthropic: statusCache.anthropic, openai: statusCache.openai };
	}
	try {
		const res = await fetch(`${WORKER_BASE}/proxy/status`);
		if (!res.ok) return { anthropic: false, openai: false };
		const j = await res.json() as { anthropic?: boolean; openai?: boolean };
		statusCache = {
			anthropic: !!j.anthropic,
			openai: !!j.openai,
			fetchedAt: now,
		};
		return { anthropic: statusCache.anthropic, openai: statusCache.openai };
	} catch {
		return { anthropic: false, openai: false };
	}
}
