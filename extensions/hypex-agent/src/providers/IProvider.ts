export interface Message {
	role: 'system' | 'user' | 'assistant' | 'tool';
	content: string;
	tool_calls?: ToolCall[];
	tool_call_id?: string;
	name?: string;
}

export interface ToolCall {
	id: string;
	name: string;
	arguments: Record<string, unknown>;
}

export interface ToolSchema {
	name: string;
	description: string;
	parameters: {
		type: 'object';
		properties: Record<string, unknown>;
		required?: string[];
	};
}

export interface GenerateOptions {
	messages: Message[];
	tools?: ToolSchema[];
	maxTokens?: number;
	temperature?: number;
	signal?: AbortSignal;
}

export interface StreamChunk {
	type: 'text' | 'tool_call' | 'done' | 'error';
	text?: string;
	toolCall?: ToolCall;
	error?: string;
	usage?: {
		inputTokens: number;
		outputTokens: number;
		/** Tokens served from Anthropic's prompt cache (billed at ~10% of input). */
		cachedTokens?: number;
		/** Tokens freshly written to Anthropic's prompt cache (billed at ~125% of input). */
		cacheWriteTokens?: number;
	};
}

export interface IProvider {
	readonly id: string;
	readonly displayName: string;
	generate(options: GenerateOptions): AsyncIterable<StreamChunk>;
}
