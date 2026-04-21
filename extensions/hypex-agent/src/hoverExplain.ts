/*---------------------------------------------------------------------------------------------
 *  Hypex Agent - AI Hover Explain. Tiny AI explanation when hovering a symbol.
 *  Cheap model (Haiku-class) with short output, cache + timeout.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { AnthropicProvider } from './providers/AnthropicProvider';
import { OpenAICompatibleProvider } from './providers/OpenAICompatibleProvider';
import { HypexManagedProvider } from './providers/HypexManagedProvider';
import type { IProvider, Message } from './providers/IProvider';
import { getApiKey } from './keyManager';

const SYSTEM_PROMPT = 'You are a code explainer. Answer in 1-2 short sentences. Use markdown sparingly (bold, inline code). No preamble. No fluff.';
const TIMEOUT_MS = 2000;
const CACHE_MAX = 100;
const CONTEXT_LINES = 10;

interface CacheEntry {
	text: string;
	timestamp: number;
}

function hash(s: string): string {
	let h = 5381;
	for (let i = 0; i < s.length; i++) {
		h = ((h << 5) + h) ^ s.charCodeAt(i);
	}
	return (h >>> 0).toString(36);
}

export class HypexHoverProvider implements vscode.HoverProvider, vscode.Disposable {

	private readonly cache = new Map<string, CacheEntry>();
	private readonly inFlight = new Map<string, Promise<string | undefined>>();
	private readonly editSub: vscode.Disposable;

	constructor(private readonly context: vscode.ExtensionContext) {
		// Invalidate cache on any edit — hover keys don't include URI, and the
		// most common staleness is the user editing the file they're hovering
		// over. Cache size is small (100), so wiping is cheap.
		this.editSub = vscode.workspace.onDidChangeTextDocument(() => {
			if (this.cache.size > 0) {
				this.cache.clear();
			}
		});
		// Also clear cache on provider/model switch — cached explanations from
		// a previous model must not bleed into the new one.
		vscode.workspace.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration('hypex.provider') || e.affectsConfiguration('hypex.model')) {
				this.cache.clear();
			}
		});
	}

	async provideHover(
		document: vscode.TextDocument,
		position: vscode.Position,
		token: vscode.CancellationToken
	): Promise<vscode.Hover | undefined> {
		const cfg = vscode.workspace.getConfiguration('hypex');
		if (!cfg.get<boolean>('hover.enabled', false)) {
			return undefined;
		}

		// Skip giant files.
		if (document.lineCount > 20000) {
			return undefined;
		}

		const range = document.getWordRangeAtPosition(position);
		if (!range) {
			return undefined;
		}
		const symbolName = document.getText(range);
		if (!symbolName || symbolName.length < 2) {
			return undefined;
		}
		// Skip common keywords/noise to save tokens.
		if (/^(if|else|for|while|do|return|const|let|var|function|class|def|import|from|type|interface|public|private|protected|static|true|false|null|undefined|None|self|this)$/.test(symbolName)) {
			return undefined;
		}

		// Modifier gate. VS Code's HoverProvider doesn't expose whether a modifier
		// is pressed. So if a modifier is required, we short-circuit to a tiny
		// instructional hover instead of spending an LLM call on every hover.
		// When the user explicitly invokes the hover command (e.g. Ctrl+K Ctrl+I)
		// native mouseover without modifier will see the hint — which matches the
		// setting's intent.
		const modifier = cfg.get<string>('hover.modifier', 'ctrl');
		if (modifier && modifier !== 'none') {
			const keyLabel = modifier.charAt(0).toUpperCase() + modifier.slice(1);
			const hint = new vscode.MarkdownString(`**Hypex:** Hold **${keyLabel}** and hover for AI explanation.`);
			hint.isTrusted = false;
			hint.supportHtml = false;
			return new vscode.Hover(hint);
		}

		const startLine = Math.max(0, position.line - CONTEXT_LINES);
		const endLine = Math.min(document.lineCount - 1, position.line + CONTEXT_LINES);
		const endCol = document.lineAt(endLine).text.length;
		const contextText = document.getText(new vscode.Range(startLine, 0, endLine, endCol));

		const languageId = document.languageId;
		const key = `${languageId}::${symbolName}::${hash(contextText)}`;

		// Cache hit.
		const cached = this.cache.get(key);
		if (cached) {
			return new vscode.Hover(new vscode.MarkdownString('**Hypex:** ' + cached.text));
		}

		// Dedupe concurrent hovers on same symbol.
		let pending = this.inFlight.get(key);
		if (!pending) {
			pending = this.fetchExplanation(languageId, symbolName, contextText, token);
			this.inFlight.set(key, pending);
			pending.finally(() => this.inFlight.delete(key));
		}

		const text = await pending;
		if (!text) {
			return undefined;
		}

		this.storeInCache(key, text);

		const md = new vscode.MarkdownString('**Hypex:** ' + text);
		md.isTrusted = false;
		md.supportHtml = false;
		return new vscode.Hover(md);
	}

	private storeInCache(key: string, text: string): void {
		if (this.cache.size >= CACHE_MAX) {
			// Drop the oldest entry.
			const first = this.cache.keys().next().value;
			if (first !== undefined) {
				this.cache.delete(first);
			}
		}
		this.cache.set(key, { text, timestamp: Date.now() });
	}

	private async fetchExplanation(
		languageId: string,
		symbolName: string,
		context: string,
		token: vscode.CancellationToken
	): Promise<string | undefined> {
		const provider = await this.buildHoverProvider();
		if (!provider) {
			return undefined;
		}

		const prompt = `Briefly explain this ${languageId} symbol: ${symbolName}

Context:
\`\`\`
${context}
\`\`\`

Respond with 1-2 sentences max (markdown allowed for bold/code).`;

		const messages: Message[] = [
			{ role: 'system', content: SYSTEM_PROMPT },
			{ role: 'user', content: prompt }
		];

		const ac = new AbortController();
		const timeoutHandle = setTimeout(() => ac.abort(), TIMEOUT_MS);
		token.onCancellationRequested(() => ac.abort());

		let text = '';
		try {
			for await (const chunk of provider.generate({ messages, maxTokens: 120, temperature: 0.2, signal: ac.signal })) {
				if (ac.signal.aborted || token.isCancellationRequested) {
					return undefined;
				}
				if (chunk.type === 'text' && chunk.text) {
					text += chunk.text;
					if (text.length > 500) {
						ac.abort();
						break;
					}
				} else if (chunk.type === 'error') {
					return undefined;
				} else if (chunk.type === 'done') {
					break;
				}
			}
		} catch {
			return undefined;
		} finally {
			clearTimeout(timeoutHandle);
		}

		const trimmed = text.trim();
		if (!trimmed) {
			return undefined;
		}
		return trimmed;
	}

	private async buildHoverProvider(): Promise<IProvider | undefined> {
		const cfg = vscode.workspace.getConfiguration('hypex');
		const mainProvider = cfg.get<string>('provider', 'anthropic');
		const providerId = mainProvider; // re-use main provider to leverage existing API key
		const model = cfg.get<string>('hover.model', 'claude-haiku-4-5');

		// Hypex Managed — keyless, uses session token instead.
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
				const rawBase = cfg.get<string>('ollamaBaseUrl', 'http://localhost:11434/v1');
				const baseUrl = rawBase.replace(/\/+$/, '').endsWith('/v1')
					? rawBase.replace(/\/+$/, '')
					: rawBase.replace(/\/+$/, '') + '/v1';
				return new OpenAICompatibleProvider('ollama', 'Ollama', apiKey ?? 'ollama-local', model, baseUrl);
			}
			default:
				return undefined;
		}
	}

	dispose(): void {
		this.cache.clear();
		this.inFlight.clear();
		this.editSub.dispose();
	}
}
