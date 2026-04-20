/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { estimateCost } from './pricing';

/** Aggregated stats for a single day (or a single model). */
export interface CostBucket {
	tokens: number;
	inputTokens: number;
	outputTokens: number;
	cachedTokens: number;
	/** Tokens Anthropic charged us to WRITE into the prompt cache (1.25x input). */
	cacheWriteTokens: number;
	cost: number;
	calls: number;
}

interface DailyMap { [dayKey: string]: CostBucket }
interface ModelMap { [model: string]: CostBucket }

interface StoredCosts {
	daily: DailyMap;
	byModel: ModelMap;
	version: 1;
}

const STORAGE_KEY = 'hypex.costs';

function emptyBucket(): CostBucket {
	return { tokens: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, cost: 0, calls: 0 };
}

function dayKey(d = new Date()): string {
	// YYYY-MM-DD in local time. Daily budgets are a user-facing concept so
	// matching the user's calendar day is more intuitive than UTC.
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, '0');
	const day = String(d.getDate()).padStart(2, '0');
	return `${y}-${m}-${day}`;
}

/** Per-call usage payload forwarded to an optional remote sink. */
export interface UsageEvent {
	model: string;
	inputTokens: number;
	outputTokens: number;
	cachedTokens: number;
	cacheWriteTokens: number;
	estimatedCost: number;
	provider?: string;
	profile?: string;
}

export type UsageSink = (ev: UsageEvent) => void | Promise<void>;

export class CostTracker {
	private readonly _onCostUpdate = new vscode.EventEmitter<CostBucket>();
	/** Fires after each recorded call with the current day's bucket. */
	readonly onCostUpdate = this._onCostUpdate.event;

	private data: StoredCosts;
	private budgetWarnedFor: string | undefined;
	private budgetExceededFor: string | undefined;
	private usageSink: UsageSink | undefined;

	/**
	 * Register an optional remote sink invoked (best-effort) on every
	 * successful recordCall. Used by the Account layer to forward usage to
	 * the Hypex backend when the user is signed in. Errors are swallowed so a
	 * flaky network never blocks local cost accounting.
	 */
	setUsageSink(sink: UsageSink | undefined): void {
		this.usageSink = sink;
	}

	constructor(private readonly context: vscode.ExtensionContext) {
		const raw = context.globalState.get<StoredCosts>(STORAGE_KEY);
		this.data = raw && raw.version === 1
			? raw
			: { daily: {}, byModel: {}, version: 1 };
	}

	dispose(): void {
		this._onCostUpdate.dispose();
	}

	private async persist(): Promise<void> {
		await this.context.globalState.update(STORAGE_KEY, this.data);
	}

	/**
	 * Record usage from a completed LLM call. Silently no-ops if cost tracking
	 * is disabled. `outputTokens` of zero is tolerated (streaming aborts).
	 */
	async recordCall(
		model: string,
		inputTokens: number,
		outputTokens: number,
		cachedTokens?: number,
		cacheWriteTokens?: number,
		profile?: string
	): Promise<void> {
		const cfg = vscode.workspace.getConfiguration('hypex');
		if (!cfg.get<boolean>('costs.enabled', true)) {
			return;
		}

		const inTok = Math.max(0, Math.floor(inputTokens || 0));
		const outTok = Math.max(0, Math.floor(outputTokens || 0));
		const cacheTok = Math.max(0, Math.floor(cachedTokens || 0));
		const cacheWriteTok = Math.max(0, Math.floor(cacheWriteTokens || 0));
		// Defensive: some providers return a single chunk with zero usage when
		// the stream is cancelled mid-flight. Don't pollute stats with empties.
		if (inTok === 0 && outTok === 0 && cacheTok === 0 && cacheWriteTok === 0) {
			return;
		}

		const cost = estimateCost(model, inTok, outTok, cacheTok, cacheWriteTok);
		const key = dayKey();

		const daily = this.data.daily[key] ?? emptyBucket();
		// Migrate older buckets that predate cacheWriteTokens.
		if (daily.cacheWriteTokens === undefined) daily.cacheWriteTokens = 0;
		daily.inputTokens += inTok;
		daily.outputTokens += outTok;
		daily.cachedTokens += cacheTok;
		daily.cacheWriteTokens += cacheWriteTok;
		daily.tokens += inTok + outTok;
		daily.cost += cost;
		daily.calls += 1;
		this.data.daily[key] = daily;

		const m = this.data.byModel[model] ?? emptyBucket();
		if (m.cacheWriteTokens === undefined) m.cacheWriteTokens = 0;
		m.inputTokens += inTok;
		m.outputTokens += outTok;
		m.cachedTokens += cacheTok;
		m.cacheWriteTokens += cacheWriteTok;
		m.tokens += inTok + outTok;
		m.cost += cost;
		m.calls += 1;
		this.data.byModel[model] = m;

		await this.persist();
		this._onCostUpdate.fire(daily);

		if (this.usageSink) {
			try {
				const providerId = cfg.get<string>('provider');
				void this.usageSink({
					model,
					inputTokens: inTok,
					outputTokens: outTok,
					cachedTokens: cacheTok,
					cacheWriteTokens: cacheWriteTok,
					estimatedCost: cost,
					provider: providerId,
					profile
				});
			} catch {
				// sink failures never block local tracking
			}
		}

		// Daily budget warnings — two thresholds, fire-once per calendar day.
		// 80%: yellow warning. 100%: error-style modal so heavy runaways
		// don't silently keep spending.
		const budget = cfg.get<number>('costs.dailyBudget', 10);
		if (budget > 0) {
			if (daily.cost >= budget * 0.8 && this.budgetWarnedFor !== key) {
				this.budgetWarnedFor = key;
				const pct = Math.floor((daily.cost / budget) * 100);
				void vscode.window.showWarningMessage(
					`Hypex: you've used ${pct}% of today's $${budget} budget ($${daily.cost.toFixed(2)}).`,
					'Open cost report',
					'Raise budget'
				).then(pick => {
					if (pick === 'Open cost report') {
						void vscode.commands.executeCommand('hypex-agent.costs.show');
					} else if (pick === 'Raise budget') {
						void vscode.commands.executeCommand(
							'workbench.action.openSettings',
							'hypex.costs.dailyBudget'
						);
					}
				});
			}
			if (daily.cost >= budget && this.budgetExceededFor !== key) {
				this.budgetExceededFor = key;
				void vscode.window.showErrorMessage(
					`Hypex: daily budget EXCEEDED — you've spent $${daily.cost.toFixed(2)} / $${budget} today. Next turn will still run; consider pausing or raising the limit.`,
					{ modal: false },
					'Raise budget',
					'Pause agent'
				).then(pick => {
					if (pick === 'Raise budget') {
						void vscode.commands.executeCommand(
							'workbench.action.openSettings',
							'hypex.costs.dailyBudget'
						);
					} else if (pick === 'Pause agent') {
						void vscode.workspace.getConfiguration('hypex').update(
							'battery.save',
							true,
							vscode.ConfigurationTarget.Global
						);
					}
				});
			}
		}
	}

	getToday(): CostBucket {
		return this.data.daily[dayKey()] ?? emptyBucket();
	}

	/** Returns last N days in reverse chronological order, today first. */
	getLastN(n: number): Array<{ day: string; bucket: CostBucket }> {
		const out: Array<{ day: string; bucket: CostBucket }> = [];
		const now = new Date();
		for (let i = 0; i < n; i++) {
			const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
			const key = dayKey(d);
			out.push({ day: key, bucket: this.data.daily[key] ?? emptyBucket() });
		}
		return out;
	}

	getAllTime(): CostBucket {
		const total = emptyBucket();
		for (const b of Object.values(this.data.daily)) {
			total.inputTokens += b.inputTokens;
			total.outputTokens += b.outputTokens;
			total.cachedTokens += b.cachedTokens;
			total.cacheWriteTokens += b.cacheWriteTokens ?? 0;
			total.tokens += b.tokens;
			total.cost += b.cost;
			total.calls += b.calls;
		}
		return total;
	}

	getTopModels(limit = 5): Array<{ model: string; bucket: CostBucket }> {
		return Object.entries(this.data.byModel)
			.map(([model, bucket]) => ({ model, bucket }))
			.sort((a, b) => b.bucket.cost - a.bucket.cost || b.bucket.tokens - a.bucket.tokens)
			.slice(0, limit);
	}

	async reset(): Promise<void> {
		this.data = { daily: {}, byModel: {}, version: 1 };
		this.budgetWarnedFor = undefined;
		this.budgetExceededFor = undefined;
		await this.persist();
		this._onCostUpdate.fire(emptyBucket());
	}

	/**
	 * Reset only the daily budget alert flags so they fire fresh on the new
	 * provider/model. Called when the user switches provider or model so a
	 * switch from a cheap model to an expensive one re-triggers the warning.
	 */
	resetBudgetAlerts(): void {
		this.budgetWarnedFor = undefined;
		this.budgetExceededFor = undefined;
	}
}

let _tracker: CostTracker | undefined;

export function initCostTracker(context: vscode.ExtensionContext): CostTracker {
	if (!_tracker) {
		_tracker = new CostTracker(context);
		context.subscriptions.push(_tracker);
	}
	return _tracker;
}

export function getCostTracker(): CostTracker | undefined {
	return _tracker;
}
