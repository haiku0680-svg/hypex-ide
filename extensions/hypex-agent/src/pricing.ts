/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Price per 1M tokens, USD. Static snapshot of public list prices. Best-effort —
 * OpenRouter and similar aggregators fluctuate; we keep only a rough baseline
 * so the UI has something to show. Users who care about exact billing should
 * check their provider dashboard.
 *
 * cached     = discount rate applied to input tokens served from prompt cache
 *              (Anthropic cache_read). Anthropic bills these at 10% of normal
 *              input rate. When not set, cached hits are billed as regular
 *              input.
 * cacheWrite = surcharge for tokens written into the cache. Anthropic bills
 *              these at 125% of normal input rate for ephemeral 5-minute
 *              cache entries. When not set, treated as regular input.
 */
export interface ModelPrice {
	input: number;
	output: number;
	cached?: number;
	cacheWrite?: number;
}

// Helper to derive default cache pricing from base input rate (Anthropic rule
// of thumb: read = 10%, write = 125%). Kept inline so the PRICING table stays
// self-documenting.
function withCache(input: number, output: number): ModelPrice {
	return {
		input,
		output,
		cached: +(input * 0.1).toFixed(4),
		cacheWrite: +(input * 1.25).toFixed(4)
	};
}

export const PRICING: Record<string, ModelPrice> = {
	// Anthropic Claude 4.x — cache pricing = input * 0.1 (read) / * 1.25 (write).
	'claude-opus-4-7': withCache(15, 75),
	'claude-opus-4-6': withCache(15, 75),
	'claude-sonnet-4-6': withCache(3, 15),
	'claude-sonnet-4-5': withCache(3, 15),
	'claude-haiku-4-5': withCache(0.25, 1.25),

	// OpenAI
	'gpt-5': { input: 5, output: 20 },
	'gpt-5-mini': { input: 0.25, output: 1 },
	'gpt-4o': { input: 2.5, output: 10 },
	'gpt-4o-mini': { input: 0.15, output: 0.6 },

	// OpenRouter (best-effort; many variants)
	'qwen/qwen3-coder': { input: 0.4, output: 1.6 },
	'deepseek/deepseek-chat-v3.1': { input: 0.27, output: 1.1 },
	'anthropic/claude-sonnet-4-6': withCache(3, 15),
	'anthropic/claude-opus-4-7': withCache(15, 75),
	'z-ai/glm-4.6': { input: 0.5, output: 2 },
	'moonshotai/kimi-k2': { input: 0.6, output: 2.5 },

	// xAI
	'grok-4': { input: 5, output: 15 },
	'grok-4-fast-reasoning': { input: 0.2, output: 0.5 }

	// Ollama = free (any ollama model falls through to {0,0})
};

const warnedUnknown = new Set<string>();

/**
 * Look up pricing for a model. Unknown models fall back to free, with a
 * single warn to the console so BYOK users see it once.
 */
export function getPricing(model: string): ModelPrice {
	const direct = PRICING[model];
	if (direct) {
		return direct;
	}
	// Prefix match for OpenRouter-style "org/model:variant" or Anthropic-style
	// "claude-haiku-4-5-20251022" date-stamped IDs.
	for (const key of Object.keys(PRICING)) {
		if (model.startsWith(key)) {
			return PRICING[key];
		}
	}
	if (!warnedUnknown.has(model)) {
		warnedUnknown.add(model);
		// eslint-disable-next-line no-console
		console.warn(`[hypex] no pricing for model "${model}", treating as free.`);
	}
	return { input: 0, output: 0 };
}

/**
 * Estimate cost in USD given token counts.
 *
 * Anthropic billing splits input into three buckets:
 *   - `cachedTokens`      : served from cache (read)  — billed at `cached` rate
 *   - `cacheWriteTokens`  : freshly written to cache  — billed at `cacheWrite` rate
 *   - everything else     : the remaining portion of `inputTokens`
 *
 * Note: Anthropic's `input_tokens` in usage EXCLUDES cache reads and cache
 * writes, so the three buckets are additive (not overlapping). We tolerate
 * callers that pass an aggregate `inputTokens` that already includes cache
 * reads (older usage patterns) by subtracting them before computing the
 * regular-input cost.
 */
export function estimateCost(
	model: string,
	inputTokens: number,
	outputTokens: number,
	cachedTokens?: number,
	cacheWriteTokens?: number
): number {
	const price = getPricing(model);
	const cached = Math.max(0, cachedTokens ?? 0);
	const cacheWrite = Math.max(0, cacheWriteTokens ?? 0);
	// Subtract cached tokens if they appear to be included in inputTokens
	// (legacy callers). If inputTokens < cached the cache reads are already
	// separate — just clamp.
	const regularIn = Math.max(0, inputTokens - (inputTokens >= cached ? cached : 0));
	const cachedCost = price.cached !== undefined
		? (cached / 1_000_000) * price.cached
		: (cached / 1_000_000) * price.input;
	const cacheWriteCost = price.cacheWrite !== undefined
		? (cacheWrite / 1_000_000) * price.cacheWrite
		: (cacheWrite / 1_000_000) * price.input;
	return (regularIn / 1_000_000) * price.input
		+ cachedCost
		+ cacheWriteCost
		+ (outputTokens / 1_000_000) * price.output;
}

/** Rough token estimate: ~4 chars per token. Good enough for pre-send quotes. */
export function roughTokens(text: string): number {
	if (!text) {
		return 0;
	}
	return Math.ceil(text.length / 4);
}

/** Format USD; sub-cent shows 4 digits, otherwise 2. */
export function formatUSD(n: number): string {
	if (!isFinite(n) || n <= 0) {
		return '$0.00';
	}
	if (n < 0.01) {
		return '$' + n.toFixed(4);
	}
	if (n < 1) {
		return '$' + n.toFixed(3);
	}
	return '$' + n.toFixed(2);
}
