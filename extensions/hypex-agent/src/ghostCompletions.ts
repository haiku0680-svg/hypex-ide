/*---------------------------------------------------------------------------------------------
 *  Hypex Agent - Ghost Assistant (inline AI completions, Cursor Tab-style).
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { AnthropicProvider } from './providers/AnthropicProvider';
import { OpenAICompatibleProvider } from './providers/OpenAICompatibleProvider';
import { HypexManagedProvider } from './providers/HypexManagedProvider';
import type { IProvider } from './providers/IProvider';
import { acquireLLMSlot, recordFirstGhost } from './perf';
import { getApiKey } from './keyManager';

interface CacheEntry {
	uri: string;
	line: number;
	character: number;
	prefixHash: string;
	completion: string;
	timestamp: number;
}

const MAX_LINES = 20000;
const BEFORE_LINES = 80;
const AFTER_LINES = 20;
const CACHE_TTL_MS = 2000;

export class HypexInlineCompletionProvider implements vscode.InlineCompletionItemProvider, vscode.Disposable {

	private readonly pendingByUri = new Map<string, NodeJS.Timeout>();
	private readonly abortersByUri = new Map<string, AbortController>();
	private lastCache: CacheEntry | undefined;
	private readonly disposables: vscode.Disposable[] = [];

	constructor(private readonly context: vscode.ExtensionContext) {
		// Clear completion cache on provider/model change — stale completions
		// from the old model should never be served to the new one.
		this.disposables.push(
			vscode.workspace.onDidChangeConfiguration(e => {
				if (e.affectsConfiguration('hypex.provider') || e.affectsConfiguration('hypex.model')) {
					this.lastCache = undefined;
				}
			})
		);
	}

	async provideInlineCompletionItems(
		document: vscode.TextDocument,
		position: vscode.Position,
		context: vscode.InlineCompletionContext,
		token: vscode.CancellationToken
	): Promise<vscode.InlineCompletionItem[]> {

		const cfg = vscode.workspace.getConfiguration('hypex');
		if (!cfg.get<boolean>('ghost.enabled', true)) {
			return [];
		}

		// Battery-saver mode: skip auto-trigger entirely so the LLM isn't
		// hammered every 300ms on a train. Manual trigger (user pressed
		// the shortcut) still goes through.
		const batterySave = cfg.get<boolean>('battery.save', false);
		const isManualTrigger = context.triggerKind === vscode.InlineCompletionTriggerKind.Invoke;
		if (batterySave && !isManualTrigger) {
			return [];
		}

		// Skip huge files.
		if (document.lineCount > MAX_LINES) {
			return [];
		}

		const uriKey = document.uri.toString();
		const isManual = context.triggerKind === vscode.InlineCompletionTriggerKind.Invoke;

		// Current line text up to cursor.
		const currentLine = document.lineAt(position.line).text;
		const linePrefix = currentLine.substring(0, position.character);
		const minChars = cfg.get<number>('ghost.minCharsBeforeTrigger', 3);

		// Skip automatic triggers on empty-ish lines.
		if (!isManual) {
			if (linePrefix.trim().length < minChars) {
				return [];
			}
		}

		// Build before/after context blocks.
		const before = this.sliceBefore(document, position, BEFORE_LINES);
		const after = this.sliceAfter(document, position, AFTER_LINES);
		const prefixHash = hashString(before + '\x00' + after);

		// Cache hit.
		const now = Date.now();
		if (
			this.lastCache &&
			this.lastCache.uri === uriKey &&
			this.lastCache.line === position.line &&
			this.lastCache.character === position.character &&
			this.lastCache.prefixHash === prefixHash &&
			(now - this.lastCache.timestamp) < CACHE_TTL_MS &&
			this.lastCache.completion.length > 0
		) {
			return [new vscode.InlineCompletionItem(
				this.lastCache.completion,
				new vscode.Range(position, position)
			)];
		}

		// Cancel any in-flight request for this document.
		this.cancelFor(uriKey);

		const rawDebounce = Math.max(0, cfg.get<number>('ghost.debounceMs', 500));
		const debounceMs = isManual ? 0 : (batterySave ? rawDebounce * 3 : rawDebounce);
		const languageId = document.languageId;
		const relPath = vscode.workspace.asRelativePath(document.uri);

		// Wait out debounce; cancel on token.
		if (debounceMs > 0) {
			const waited = await new Promise<boolean>(resolve => {
				const t = setTimeout(() => {
					this.pendingByUri.delete(uriKey);
					resolve(true);
				}, debounceMs);
				this.pendingByUri.set(uriKey, t);
				token.onCancellationRequested(() => {
					clearTimeout(t);
					this.pendingByUri.delete(uriKey);
					resolve(false);
				});
			});
			if (!waited || token.isCancellationRequested) {
				return [];
			}
		}

		const provider = await this.buildGhostProvider();
		if (!provider) {
			return [];
		}

		const ac = new AbortController();
		this.abortersByUri.set(uriKey, ac);
		token.onCancellationRequested(() => ac.abort());

		const prompt = buildPrompt(languageId, relPath, before, after);

		// Respect global LLM concurrency limit so a flurry of keystrokes
		// doesn't slam the provider with parallel requests.
		const release = await acquireLLMSlot();
		if (token.isCancellationRequested || ac.signal.aborted) {
			release();
			return [];
		}

		let text = '';
		const streamStart = Date.now();
		let firstChunk = true;
		try {
			const stream = provider.generate({
				messages: [
					{ role: 'system', content: 'You are a precise code completion engine. Return ONLY raw completion text.' },
					{ role: 'user', content: prompt }
				],
				maxTokens: 150,
				temperature: 0,
				signal: ac.signal
			});

			for await (const chunk of stream) {
				if (token.isCancellationRequested || ac.signal.aborted) {
					return [];
				}
				if (chunk.type === 'text' && chunk.text) {
					if (firstChunk) {
						firstChunk = false;
						recordFirstGhost(streamStart, languageId);
					}
					text += chunk.text;
					// Early abort if we hit 3 newlines or plenty of chars.
					const nlCount = (text.match(/\n/g) || []).length;
					if (nlCount >= 3 || text.length > 400) {
						ac.abort();
						break;
					}
				} else if (chunk.type === 'error') {
					return [];
				}
			}
		} catch {
			return [];
		} finally {
			release();
			if (this.abortersByUri.get(uriKey) === ac) {
				this.abortersByUri.delete(uriKey);
			}
		}

		const cleaned = cleanCompletion(text);
		if (!cleaned) {
			return [];
		}

		this.lastCache = {
			uri: uriKey,
			line: position.line,
			character: position.character,
			prefixHash,
			completion: cleaned,
			timestamp: Date.now()
		};

		return [new vscode.InlineCompletionItem(cleaned, new vscode.Range(position, position))];
	}

	private sliceBefore(doc: vscode.TextDocument, pos: vscode.Position, lines: number): string {
		const startLine = Math.max(0, pos.line - lines);
		const range = new vscode.Range(new vscode.Position(startLine, 0), pos);
		return doc.getText(range);
	}

	private sliceAfter(doc: vscode.TextDocument, pos: vscode.Position, lines: number): string {
		const endLine = Math.min(doc.lineCount - 1, pos.line + lines);
		const endCol = doc.lineAt(endLine).text.length;
		const range = new vscode.Range(pos, new vscode.Position(endLine, endCol));
		return doc.getText(range);
	}

	private cancelFor(uriKey: string): void {
		const t = this.pendingByUri.get(uriKey);
		if (t) {
			clearTimeout(t);
			this.pendingByUri.delete(uriKey);
		}
		const ac = this.abortersByUri.get(uriKey);
		if (ac) {
			ac.abort();
			this.abortersByUri.delete(uriKey);
		}
	}

	private async buildGhostProvider(): Promise<IProvider | undefined> {
		const cfg = vscode.workspace.getConfiguration('hypex');
		let providerId = cfg.get<string>('ghost.provider', 'same-as-main');
		if (providerId === 'same-as-main') {
			providerId = cfg.get<string>('provider', 'anthropic');
		}
		const model = cfg.get<string>('ghost.model', 'claude-haiku-4-5');

		// Hypex Managed — no API key, uses session token.
		if (providerId === 'hypex-managed') {
			const sess = await this.context.secrets.get('hypex.account.session');
			if (!sess) { return undefined; }
			return new HypexManagedProvider(sess, model || 'claude-haiku-4-5');
		}

		const apiKey = await getApiKey(this.context, providerId);
		if (!apiKey && providerId !== 'ollama') {
			return undefined;
		}

		switch (providerId) {
			case 'anthropic':
				return new AnthropicProvider(apiKey!, model);
			case 'openai':
				return new OpenAICompatibleProvider('openai', 'OpenAI', apiKey!, model, 'https://api.openai.com/v1');
			case 'openrouter': {
				const baseUrl = cfg.get<string>('openrouterBaseUrl', 'https://openrouter.ai/api/v1');
				return new OpenAICompatibleProvider('openrouter', 'OpenRouter', apiKey!, model, baseUrl, {
					'HTTP-Referer': 'https://hypex.pages.dev',
					'X-Title': 'Hypex'
				});
			}
			case 'xai': {
				const baseUrl = cfg.get<string>('xaiBaseUrl', 'https://api.x.ai/v1');
				return new OpenAICompatibleProvider('xai', 'xAI (Grok)', apiKey!, model, baseUrl);
			}
			case 'ollama': {
				const baseUrl = cfg.get<string>('ollamaBaseUrl', 'http://localhost:11434/v1');
				return new OpenAICompatibleProvider('ollama', 'Ollama', apiKey ?? 'ollama', model, baseUrl);
			}
			default:
				return undefined;
		}
	}

	dispose(): void {
		for (const t of this.pendingByUri.values()) {
			clearTimeout(t);
		}
		this.pendingByUri.clear();
		for (const ac of this.abortersByUri.values()) {
			ac.abort();
		}
		this.abortersByUri.clear();
		for (const d of this.disposables) {
			d.dispose();
		}
	}
}

function buildPrompt(languageId: string, path: string, before: string, after: string): string {
	return `You are completing code in a ${languageId} file: ${path}

Code BEFORE the cursor:
\`\`\`
${before}
\`\`\`

Cursor is at end of BEFORE.

Code AFTER the cursor:
\`\`\`
${after}
\`\`\`

Complete the code from the cursor position. Return ONLY the completion text (no explanation, no fences). Stop at a natural boundary (end of line, end of expression, end of block). Keep completions SHORT (1-3 lines max). If uncertain, return empty string.`;
}

function cleanCompletion(raw: string): string {
	let t = raw;

	// Strip leading whitespace-only lines from the very top? No -- keep as-is,
	// but strip fenced code blocks if the model ignored instructions.
	const fenceMatch = t.match(/^```[^\n]*\n([\s\S]*?)\n```\s*$/);
	if (fenceMatch) {
		t = fenceMatch[1];
	} else {
		// Remove an opening fence only.
		t = t.replace(/^```[^\n]*\n/, '');
		// Remove a trailing fence.
		t = t.replace(/\n```\s*$/, '');
	}

	// Drop a leading newline (common model quirk).
	if (t.startsWith('\n')) {
		t = t.slice(1);
	}

	// Trim trailing whitespace/newlines only.
	t = t.replace(/\s+$/, '');

	return t;
}

function hashString(s: string): string {
	// Tiny FNV-1a; fine for cache keying.
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
	}
	return h.toString(16);
}
