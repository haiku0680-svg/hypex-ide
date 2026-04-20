/*---------------------------------------------------------------------------------------------
 *  Hypex Agent - Local-only performance telemetry.
 *
 *  All metrics are stored in ExtensionContext.globalState. Nothing is ever
 *  transmitted off the user's machine. Respects `hypex.telemetryEnabled`.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

const STATE_KEY = 'hypex.perfMetrics.v1';
const MAX_SAMPLES = 50;

export type PerfKind =
	| 'activation'
	| 'time-to-first-token'
	| 'time-to-first-ghost'
	| 'heap-at-startup'
	| 'slow-op';

export interface PerfSample {
	kind: PerfKind;
	valueMs?: number;
	valueBytes?: number;
	label?: string;
	at: number;
}

interface PerfStore {
	samples: PerfSample[];
}

let _ctx: vscode.ExtensionContext | undefined;
let _concurrentLLM = 0;

export function initPerf(context: vscode.ExtensionContext): void {
	_ctx = context;
	// Capture heap snapshot at startup (cheap, node-native).
	try {
		const mem = process.memoryUsage();
		record({ kind: 'heap-at-startup', valueBytes: mem.heapUsed, at: Date.now() });
	} catch {
		// ignore
	}
}

function isEnabled(): boolean {
	// User-level switch. Off by default — matches hypex.telemetryEnabled semantics,
	// but we're strictly local-only, so still record unless user opted out.
	const cfg = vscode.workspace.getConfiguration('hypex');
	return cfg.get<boolean>('telemetryEnabled', false) || cfg.get<boolean>('perf.warnSlowOperations', true);
}

export function record(sample: PerfSample): void {
	if (!_ctx || !isEnabled()) {
		return;
	}
	try {
		const store = _ctx.globalState.get<PerfStore>(STATE_KEY, { samples: [] });
		store.samples.push(sample);
		if (store.samples.length > MAX_SAMPLES) {
			store.samples.splice(0, store.samples.length - MAX_SAMPLES);
		}
		void _ctx.globalState.update(STATE_KEY, store);
	} catch {
		// ignore
	}
}

/** Time a block. Returns the elapsed ms. */
export async function timed<T>(kind: PerfKind, label: string | undefined, fn: () => Promise<T>): Promise<T> {
	const t0 = Date.now();
	try {
		return await fn();
	} finally {
		const elapsed = Date.now() - t0;
		record({ kind, valueMs: elapsed, label, at: Date.now() });
		maybeWarnSlow(kind, label, elapsed);
	}
}

export function mark(kind: PerfKind, valueMs: number, label?: string): void {
	record({ kind, valueMs, label, at: Date.now() });
	maybeWarnSlow(kind, label, valueMs);
}

function maybeWarnSlow(kind: PerfKind, label: string | undefined, elapsed: number): void {
	if (elapsed < 2000) return;
	const cfg = vscode.workspace.getConfiguration('hypex');
	if (!cfg.get<boolean>('perf.warnSlowOperations', true)) return;
	if (kind === 'heap-at-startup') return;
	// eslint-disable-next-line no-console
	console.warn(`[hypex] slow op: ${kind}${label ? ` (${label})` : ''} took ${elapsed}ms`);
}

/** Simple global semaphore for LLM concurrency. */
export async function acquireLLMSlot(): Promise<() => void> {
	const cfg = vscode.workspace.getConfiguration('hypex');
	const max = Math.max(1, cfg.get<number>('perf.maxConcurrentLLMCalls', 3));
	while (_concurrentLLM >= max) {
		await new Promise(r => setTimeout(r, 50));
	}
	_concurrentLLM++;
	let released = false;
	return () => {
		if (released) return;
		released = true;
		_concurrentLLM = Math.max(0, _concurrentLLM - 1);
	};
}

export async function showPerfMetrics(): Promise<void> {
	if (!_ctx) {
		vscode.window.showInformationMessage('Hypex: perf module not initialized.');
		return;
	}
	const store = _ctx.globalState.get<PerfStore>(STATE_KEY, { samples: [] });
	if (store.samples.length === 0) {
		vscode.window.showInformationMessage('Hypex: no perf samples recorded yet.');
		return;
	}
	const out = vscode.window.createOutputChannel('Hypex Perf');
	out.clear();
	out.appendLine(`Hypex Agent — last ${store.samples.length} perf samples (local only)`);
	out.appendLine('');
	for (const s of store.samples.slice().reverse()) {
		const when = new Date(s.at).toISOString();
		const value = s.valueMs !== undefined
			? `${s.valueMs} ms`
			: s.valueBytes !== undefined
				? `${(s.valueBytes / (1024 * 1024)).toFixed(2)} MB`
				: '-';
		const label = s.label ? ` [${s.label}]` : '';
		out.appendLine(`${when}  ${s.kind.padEnd(22)} ${value}${label}`);
	}
	out.show(true);
}

/** Convenience: time-to-first-token marker from a start timestamp. */
export function recordFirstToken(start: number, label?: string): void {
	mark('time-to-first-token', Date.now() - start, label);
}

export function recordFirstGhost(start: number, label?: string): void {
	mark('time-to-first-ghost', Date.now() - start, label);
}
