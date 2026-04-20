/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import type { IProvider, Message, StreamChunk } from '../providers/IProvider';
import { roughTokens } from '../pricing';

/**
 * Rough-count tokens in a message list. Uses the same char/4 heuristic as
 * pricing.roughTokens — good enough to decide WHEN to compress.
 */
export function countTokens(messages: Message[]): number {
	let total = 0;
	for (const m of messages) {
		total += roughTokens(m.content ?? '');
		if (m.tool_calls) {
			for (const tc of m.tool_calls) {
				total += roughTokens(JSON.stringify(tc.arguments ?? {}));
				total += roughTokens(tc.name);
			}
		}
	}
	return total;
}

export interface CompressResult {
	/** New message list, with the head replaced by a single summary message. */
	messages: Message[];
	/** Approx tokens before compression. */
	beforeTokens: number;
	/** Approx tokens after compression. */
	afterTokens: number;
	/** Number of messages that were folded into the summary. */
	compressedCount: number;
	/** The summary text inserted into the conversation. */
	summary: string;
}

const COMPRESSION_PROMPT = [
	'You are summarizing the older turns of a coding-agent conversation so the',
	'agent can continue without losing context. Produce a dense, plain-text',
	'summary that preserves:',
	'',
	'- The user\'s goals and current task.',
	'- Key decisions and their rationale.',
	'- File paths touched, function/class names referenced, commands run.',
	'- Open questions, blockers, TODOs.',
	'- Any code snippets small enough to repeat verbatim (max ~10 lines each).',
	'',
	'Drop chit-chat, redundant tool output, and anything already superseded.',
	'Write in terse paragraphs + bullet lists. No preamble — start directly.'
].join('\n');

/**
 * Compress conversation history when it gets too long.
 *
 * Strategy:
 *   - Always keep system messages verbatim (they include memory + steering + pins).
 *   - Always keep the last `keepLastN` user/assistant TURNS verbatim.
 *   - Everything between is collapsed into a single synthetic `system` summary
 *     message, produced by an LLM call on the active provider.
 *
 * If the LLM call fails, returns `undefined` — callers should log and continue
 * without compressing (graceful degradation). Never throws.
 */
export async function compressHistory(
	messages: Message[],
	provider: IProvider,
	keepLastN: number
): Promise<CompressResult | undefined> {
	const beforeTokens = countTokens(messages);

	// Split out system messages (kept as-is at the top) vs. the chat body.
	const systemMsgs: Message[] = [];
	const chatBody: Message[] = [];
	for (const m of messages) {
		if (m.role === 'system') {
			systemMsgs.push(m);
		} else {
			chatBody.push(m);
		}
	}

	// Identify "turn boundaries". A turn starts at each user message. We want
	// to keep the last `keepLastN` turns intact — i.e. everything from the Nth
	// most-recent user message onward.
	const userIdxs: number[] = [];
	for (let i = 0; i < chatBody.length; i++) {
		if (chatBody[i].role === 'user') userIdxs.push(i);
	}
	if (userIdxs.length <= keepLastN) {
		// Nothing to compress — there aren't enough prior turns. Return the
		// messages untouched so callers can still check `beforeTokens === afterTokens`.
		return {
			messages,
			beforeTokens,
			afterTokens: beforeTokens,
			compressedCount: 0,
			summary: ''
		};
	}

	const cutoff = userIdxs[userIdxs.length - keepLastN];
	const toCompress = chatBody.slice(0, cutoff);
	const toKeep = chatBody.slice(cutoff);

	if (toCompress.length === 0) {
		return {
			messages,
			beforeTokens,
			afterTokens: beforeTokens,
			compressedCount: 0,
			summary: ''
		};
	}

	// Render the slice as plain text for the summarizer. Tool calls/results
	// are included since they often carry decisions (file writes, command output).
	const transcript = toCompress.map(m => {
		const header = `[${m.role}]`;
		let body = m.content ?? '';
		if (m.tool_calls && m.tool_calls.length > 0) {
			const callsText = m.tool_calls.map(tc =>
				`  -> tool_call ${tc.name}(${JSON.stringify(tc.arguments ?? {}).slice(0, 400)})`
			).join('\n');
			body = body ? `${body}\n${callsText}` : callsText;
		}
		if (m.role === 'tool') {
			body = `[tool_result ${m.tool_call_id ?? ''}] ${body.slice(0, 2000)}`;
		}
		return `${header}\n${body}`;
	}).join('\n\n');

	// Run the compression call. We reuse the active provider so any model
	// (including local Ollama) can drive compression. Temperature low, output
	// budget modest — summary should be << original.
	const ctrl = new AbortController();
	const timeout = setTimeout(() => ctrl.abort(), 60_000);
	let summary = '';
	try {
		const iterable: AsyncIterable<StreamChunk> = provider.generate({
			messages: [
				{ role: 'system', content: COMPRESSION_PROMPT },
				{ role: 'user', content: `Conversation to summarize:\n\n${transcript}` }
			],
			maxTokens: 2048,
			temperature: 0.2,
			signal: ctrl.signal
		});
		for await (const chunk of iterable) {
			if (chunk.type === 'text' && chunk.text) {
				summary += chunk.text;
			} else if (chunk.type === 'error') {
				// eslint-disable-next-line no-console
				console.warn('[hypex] compression provider error:', chunk.error);
				return undefined;
			}
		}
	} catch (e) {
		// eslint-disable-next-line no-console
		console.warn('[hypex] compression call failed:', (e as Error).message);
		return undefined;
	} finally {
		clearTimeout(timeout);
	}

	summary = summary.trim();
	if (!summary) {
		return undefined;
	}

	const summaryMessage: Message = {
		role: 'system',
		content: `[CONTEXT SUMMARY — older ${toCompress.length} messages were condensed]\n\n${summary}`
	};

	const newMessages: Message[] = [...systemMsgs, summaryMessage, ...toKeep];
	const afterTokens = countTokens(newMessages);
	return {
		messages: newMessages,
		beforeTokens,
		afterTokens,
		compressedCount: toCompress.length,
		summary
	};
}

export interface CompressionThresholds {
	enabled: boolean;
	triggerAt: number;
	keepLastN: number;
}

/** Read the compression settings from VS Code config with defaults. */
export function readCompressionConfig(): CompressionThresholds {
	const cfg = vscode.workspace.getConfiguration('hypex');
	return {
		enabled: cfg.get<boolean>('context.autoCompress', true),
		triggerAt: cfg.get<number>('context.compressAtTokens', 150_000),
		keepLastN: Math.max(1, cfg.get<number>('context.keepLastNTurns', 5))
	};
}
