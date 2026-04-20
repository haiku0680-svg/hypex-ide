import type { IProvider, GenerateOptions, StreamChunk, Message } from './IProvider';

/**
 * OpenAI-compatible provider. Works for:
 * - OpenAI (api.openai.com/v1)
 * - OpenRouter (openrouter.ai/api/v1) — routes to Qwen, DeepSeek, GLM, Kimi, etc.
 * - Ollama (localhost:11434/v1)
 * - Any other OpenAI-compatible endpoint
 */
export class OpenAICompatibleProvider implements IProvider {
	constructor(
		readonly id: string,
		readonly displayName: string,
		private readonly apiKey: string,
		private readonly model: string,
		private readonly baseUrl: string,
		private readonly extraHeaders: Record<string, string> = {}
	) {}

	async *generate(options: GenerateOptions): AsyncIterable<StreamChunk> {
		const { messages, tools, maxTokens = 8192, temperature = 0.7, signal } = options;

		const body: Record<string, unknown> = {
			model: this.model,
			messages: messages.map(toOpenAI),
			max_tokens: maxTokens,
			temperature,
			stream: true,
			stream_options: { include_usage: true }
		};

		if (tools && tools.length > 0) {
			body.tools = tools.map(t => ({
				type: 'function',
				function: {
					name: t.name,
					description: t.description,
					parameters: t.parameters
				}
			}));
		}

		const resp = await fetch(`${this.baseUrl}/chat/completions`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'authorization': `Bearer ${this.apiKey}`,
				...this.extraHeaders
			},
			body: JSON.stringify(body),
			signal
		});

		if (!resp.ok || !resp.body) {
			const errText = await resp.text().catch(() => 'unknown error');
			yield { type: 'error', error: `${this.displayName} ${resp.status}: ${errText}` };
			return;
		}

		const reader = resp.body.getReader();
		const decoder = new TextDecoder();
		let buffer = '';
		const toolAcc = new Map<number, { id: string; name: string; argsBuffer: string }>();
		let inputTokens = 0;
		let outputTokens = 0;
		let cachedTokens = 0;

		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			const lines = buffer.split('\n');
			buffer = lines.pop() ?? '';

			for (const line of lines) {
				if (!line.startsWith('data: ')) continue;
				const data = line.slice(6).trim();
				if (!data || data === '[DONE]') continue;

				let payload: Record<string, unknown>;
				try {
					payload = JSON.parse(data);
				} catch {
					continue;
				}

				const choices = payload.choices as Array<{
					delta?: { content?: string; tool_calls?: Array<{ index: number; id?: string; function?: { name?: string; arguments?: string } }> };
					finish_reason?: string;
				}> | undefined;

				const usage = payload.usage as {
					prompt_tokens?: number;
					completion_tokens?: number;
					// xAI / OpenRouter / DeepSeek expose cache hits here
					prompt_tokens_details?: { cached_tokens?: number };
					// Anthropic-via-OpenRouter exposes cache hits here
					cache_read_input_tokens?: number;
				} | undefined;
				if (usage) {
					if (usage.prompt_tokens) inputTokens = usage.prompt_tokens;
					if (usage.completion_tokens) outputTokens = usage.completion_tokens;
					const cached = usage.prompt_tokens_details?.cached_tokens ?? usage.cache_read_input_tokens;
					if (typeof cached === 'number' && cached > 0) cachedTokens = cached;
				}

				if (!choices || choices.length === 0) continue;
				const choice = choices[0];

				if (choice.delta?.content) {
					yield { type: 'text', text: choice.delta.content };
				}

				if (choice.delta?.tool_calls) {
					for (const tc of choice.delta.tool_calls) {
						const existing = toolAcc.get(tc.index) ?? { id: '', name: '', argsBuffer: '' };
						if (tc.id) existing.id = tc.id;
						if (tc.function?.name) existing.name = tc.function.name;
						if (tc.function?.arguments) existing.argsBuffer += tc.function.arguments;
						toolAcc.set(tc.index, existing);
					}
				}

				if (choice.finish_reason) {
					for (const call of toolAcc.values()) {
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
					toolAcc.clear();
				}
			}
		}

		yield { type: 'done', usage: { inputTokens, outputTokens, cachedTokens: cachedTokens || undefined } };
	}
}

function toOpenAI(m: Message): Record<string, unknown> {
	if (m.role === 'tool') {
		return { role: 'tool', tool_call_id: m.tool_call_id, content: m.content };
	}
	if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
		return {
			role: 'assistant',
			content: m.content || null,
			tool_calls: m.tool_calls.map(tc => ({
				id: tc.id,
				type: 'function',
				function: { name: tc.name, arguments: JSON.stringify(tc.arguments) }
			}))
		};
	}
	return { role: m.role, content: m.content };
}
