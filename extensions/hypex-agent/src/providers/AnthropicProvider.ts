import * as vscode from 'vscode';
import type { IProvider, GenerateOptions, StreamChunk, Message, ToolSchema } from './IProvider';

interface AnthropicContentBlock {
	type: 'text' | 'tool_use' | 'tool_result';
	text?: string;
	id?: string;
	name?: string;
	input?: unknown;
	tool_use_id?: string;
	content?: string | Array<{ type: string; text: string }>;
	cache_control?: { type: 'ephemeral' };
}

interface AnthropicMessage {
	role: 'user' | 'assistant';
	content: string | AnthropicContentBlock[];
}

interface AnthropicSystemBlock {
	type: 'text';
	text: string;
	cache_control?: { type: 'ephemeral' };
}

interface AnthropicToolBlock {
	name: string;
	description: string;
	input_schema: ToolSchema['parameters'];
	cache_control?: { type: 'ephemeral' };
}

export class AnthropicProvider implements IProvider {
	readonly id = 'anthropic';
	readonly displayName = 'Anthropic';

	constructor(
		private readonly apiKey: string,
		private readonly model: string = 'claude-sonnet-4-6',
		private readonly baseUrl: string = 'https://api.anthropic.com/v1'
	) {}

	async *generate(options: GenerateOptions): AsyncIterable<StreamChunk> {
		const { messages, tools, maxTokens = 8192, temperature = 0.7, signal } = options;

		const cfg = vscode.workspace.getConfiguration('hypex');
		const cacheEnabled = cfg.get<boolean>('anthropic.enablePromptCaching', true);

		const systemText = messages.find(m => m.role === 'system')?.content ?? '';
		const convo = messages.filter(m => m.role !== 'system').map(toAnthropic);

		// System prompt: when caching is on we wrap in an array so we can attach
		// cache_control. The system block is the biggest stable chunk of every
		// turn (memory + steering + tools docs), so this is where caching pays
		// off the most.
		const system: string | AnthropicSystemBlock[] = cacheEnabled && systemText
			? [{ type: 'text', text: systemText, cache_control: { type: 'ephemeral' } }]
			: systemText;

		// Tools: mark the LAST tool with cache_control so the whole tool list
		// (which Anthropic treats as a single cacheable prefix up to that
		// breakpoint) gets cached.
		let toolsPayload: AnthropicToolBlock[] | undefined;
		if (tools && tools.length > 0) {
			toolsPayload = tools.map((t, i) => {
				const block: AnthropicToolBlock = {
					name: t.name,
					description: t.description,
					input_schema: t.parameters
				};
				if (cacheEnabled && i === tools.length - 1) {
					block.cache_control = { type: 'ephemeral' };
				}
				return block;
			});
		}

		// Messages: mark the most recent assistant/tool message with
		// cache_control so the entire prior conversation becomes a cacheable
		// prefix. Anthropic allows up to 4 cache breakpoints per request; we
		// use system + tools + history = 3, leaving headroom.
		if (cacheEnabled) {
			for (let i = convo.length - 1; i >= 0; i--) {
				const msg = convo[i];
				if (!Array.isArray(msg.content)) {
					// Convert trailing string content to a block array so we
					// can attach cache_control.
					msg.content = [{ type: 'text', text: msg.content }];
				}
				const blocks = msg.content;
				const last = blocks[blocks.length - 1];
				if (last) {
					last.cache_control = { type: 'ephemeral' };
					break;
				}
			}
		}

		const body: Record<string, unknown> = {
			model: this.model,
			max_tokens: maxTokens,
			temperature,
			system,
			messages: convo,
			stream: true
		};
		if (toolsPayload) {
			body.tools = toolsPayload;
		}

		const resp = await fetch(`${this.baseUrl}/messages`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'x-api-key': this.apiKey,
				'anthropic-version': '2023-06-01'
			},
			body: JSON.stringify(body),
			signal
		});

		if (!resp.ok || !resp.body) {
			const errText = await resp.text().catch(() => 'unknown error');
			yield { type: 'error', error: `Anthropic ${resp.status}: ${errText}` };
			return;
		}

		const reader = resp.body.getReader();
		const decoder = new TextDecoder();
		let buffer = '';
		const toolCalls = new Map<number, { id: string; name: string; argsBuffer: string }>();
		let inputTokens = 0;
		let outputTokens = 0;
		let cachedTokens = 0;
		let cacheWriteTokens = 0;

		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });

			const events = buffer.split('\n\n');
			buffer = events.pop() ?? '';

			for (const evt of events) {
				const dataLine = evt.split('\n').find(l => l.startsWith('data: '));
				if (!dataLine) continue;
				const data = dataLine.slice(6);
				if (data === '[DONE]') continue;

				let payload: Record<string, unknown>;
				try {
					payload = JSON.parse(data);
				} catch {
					continue;
				}

				const evtType = payload.type as string;

				if (evtType === 'content_block_start') {
					const block = payload.content_block as AnthropicContentBlock;
					const idx = payload.index as number;
					if (block.type === 'tool_use' && block.id && block.name) {
						toolCalls.set(idx, { id: block.id, name: block.name, argsBuffer: '' });
					}
				} else if (evtType === 'content_block_delta') {
					const delta = payload.delta as { type: string; text?: string; partial_json?: string };
					const idx = payload.index as number;
					if (delta.type === 'text_delta' && delta.text) {
						yield { type: 'text', text: delta.text };
					} else if (delta.type === 'input_json_delta' && delta.partial_json !== undefined) {
						const call = toolCalls.get(idx);
						if (call) call.argsBuffer += delta.partial_json;
					}
				} else if (evtType === 'content_block_stop') {
					const idx = payload.index as number;
					const call = toolCalls.get(idx);
					if (call) {
						let args: Record<string, unknown> = {};
						try {
							args = call.argsBuffer ? JSON.parse(call.argsBuffer) : {};
						} catch {
							args = { __parse_error: call.argsBuffer };
						}
						yield {
							type: 'tool_call',
							toolCall: { id: call.id, name: call.name, arguments: args }
						};
					}
				} else if (evtType === 'message_delta') {
					const usage = payload.usage as { output_tokens?: number } | undefined;
					if (usage?.output_tokens) outputTokens = usage.output_tokens;
				} else if (evtType === 'message_start') {
					const msg = payload.message as {
						usage?: {
							input_tokens?: number;
							cache_read_input_tokens?: number;
							cache_creation_input_tokens?: number;
						};
					};
					if (msg.usage?.input_tokens) inputTokens = msg.usage.input_tokens;
					if (msg.usage?.cache_read_input_tokens) cachedTokens = msg.usage.cache_read_input_tokens;
					if (msg.usage?.cache_creation_input_tokens) cacheWriteTokens = msg.usage.cache_creation_input_tokens;
				}
			}
		}

		yield {
			type: 'done',
			usage: { inputTokens, outputTokens, cachedTokens, cacheWriteTokens }
		};
	}
}

function toAnthropic(m: Message): AnthropicMessage {
	if (m.role === 'tool') {
		return {
			role: 'user',
			content: [{
				type: 'tool_result',
				tool_use_id: m.tool_call_id ?? '',
				content: m.content
			}]
		};
	}
	if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
		const blocks: AnthropicContentBlock[] = [];
		if (m.content) blocks.push({ type: 'text', text: m.content });
		for (const tc of m.tool_calls) {
			blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.arguments });
		}
		return { role: 'assistant', content: blocks };
	}
	return { role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content };
}

// Re-export to satisfy unused warning on ToolSchema import in strict isolatedModules consumers.
export type { ToolSchema };
