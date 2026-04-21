/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { runAgent } from '../agent/agentLoop';
import { createProvider } from '../providers/factory';
import type { Message } from '../providers/IProvider';
import { recordFirstToken } from '../perf';
import { getApiKey } from '../keyManager';
import { queryFiles, querySymbols, resolveMentionsForPrompt } from '../mentions';
import { SessionManager, Session, sessionPreview, sessionToMarkdown } from '../sessions';
import { estimateCost, formatUSD, roughTokens } from '../pricing';

const PROVIDER_LABELS: Record<string, string> = {
	anthropic: 'Anthropic',
	openai: 'OpenAI',
	openrouter: 'OpenRouter',
	xai: 'xAI Grok',
	ollama: 'Ollama',
	'claude-cli': 'Claude Code CLI',
	'hypex-managed': 'Hypex Managed'
};

/**
 * Strip fragments that look like API keys from error messages before
 * displaying them in the chat UI. Provider APIs sometimes echo back part of
 * the key in 401/400 responses — we don't want that visible to the user.
 * Pattern: 4+ alphanum chars, any number of *, 1–6 alphanum chars (e.g. "7e***1e").
 */
function sanitizeErrorText(msg: string): string {
	return msg.replace(/[a-zA-Z0-9_\-]{3,}\*+[a-zA-Z0-9_\-]{1,8}/g, '[key-redacted]');
}

/** Lazy-initialized debug output channel. Shared across instances so logs are
 * easy to find in "Output > Hypex Debug" regardless of which provider created
 * the chat view. Surfaces issues that previously swallowed silently. */
let hypexDebugChannel: vscode.OutputChannel | undefined;
function debugLog(...parts: unknown[]): void {
	if (!hypexDebugChannel) {
		hypexDebugChannel = vscode.window.createOutputChannel('Hypex Debug');
	}
	const line = parts.map(p => {
		if (p instanceof Error) return p.message;   // no stack traces in output
		if (typeof p === 'string') return p;
		try { return JSON.stringify(p); } catch { return String(p); }
	}).join(' ');
	hypexDebugChannel.appendLine(`[${new Date().toISOString()}] ${line}`);
}

export class HypexChatViewProvider implements vscode.WebviewViewProvider {
	public static readonly viewType = 'hypex-agent.chat';

	private view?: vscode.WebviewView;
	private sessions: SessionManager;
	private activeSession?: Session;
	private currentAbort?: AbortController;
	private isSending = false;
	private pendingApprovals = new Map<string, (choice: 'allow' | 'always' | 'deny') => void>();

	constructor(private readonly context: vscode.ExtensionContext) {
		this.sessions = new SessionManager(context);
	}

	resolveWebviewView(view: vscode.WebviewView): void {
		this.view = view;
		view.webview.options = {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')]
		};
		view.webview.html = this.getHtml();

		view.webview.onDidReceiveMessage(async msg => {
			if (msg.type === 'send') {
				// Clear any lingering desktop panic-stop now that the user is
				// back in the driver's seat.
				try {
					const { setDesktopPanicStopped } = await import('../tools/desktopControl');
					setDesktopPanicStopped(false);
				} catch { /* optional */ }
				await this.handleSend(String(msg.text ?? ''));
			} else if (msg.type === 'cancel') {
				this.currentAbort?.abort();
			} else if (msg.type === 'ready') {
				// Each step is independently guarded so a single failure can't
				// leave the header stuck on "Loading...". Seen in the wild when
				// the session store or a dynamic import breaks on first launch.
				try { await this.ensureActiveLoaded(); } catch (e) { debugLog('ready: ensureActiveLoaded threw', e as Error); }
				try { this.replayActiveSession(); } catch (e) { debugLog('ready: replay threw', e as Error); }
				{
					// Read provider BEFORE the async pushState so the fallback
					// reflects the real setting, not a hardcoded default.
					const fallbackProviderId = vscode.workspace.getConfiguration('hypex').get<string>('provider', 'anthropic');
					void this.pushState().catch(e => {
						debugLog('ready: pushState threw', e as Error);
						this.post({
							type: 'state',
							providerId: fallbackProviderId,
							providerLabel: PROVIDER_LABELS[fallbackProviderId] ?? fallbackProviderId,
							model: vscode.workspace.getConfiguration('hypex').get<string>('model', 'claude-sonnet-4-6'),
							hasKey: false,
							sessionId: this.activeSession?.id,
							sessionTitle: this.activeSession?.title ?? 'New chat',
							agentMode: 'manual',
							profileId: 'default',
							profileName: 'Default',
							profileIcon: 'sparkle'
						});
					});
				}
				void this.pushSessionsList().catch(e => debugLog('ready: pushSessionsList threw', e as Error));
			} else if (msg.type === 'openSettings') {
				await vscode.commands.executeCommand('hypex-agent.settings.open');
			} else if (msg.type === 'selectProvider') {
				await vscode.commands.executeCommand('hypex-agent.selectProvider');
				void this.pushState().catch(e => debugLog('selectProvider: pushState failed', e as Error));
			} else if (msg.type === 'selectProfile') {
				try {
					await vscode.commands.executeCommand('hypex-agent.profile.select');
				} catch (e) {
					debugLog('profile select failed', e as Error);
				}
				void this.pushState().catch(e => debugLog('selectProfile: pushState failed', e as Error));
			} else if (msg.type === 'selectModel') {
				await this.pickModelForCurrentProvider();
				void this.pushState().catch(e => debugLog('selectModel: pushState failed', e as Error));
			} else if (msg.type === 'setApiKey') {
				if (typeof msg.provider === 'string' && msg.provider) {
					await vscode.workspace.getConfiguration('hypex').update('provider', msg.provider, vscode.ConfigurationTarget.Global);
				}
				await vscode.commands.executeCommand('hypex-agent.setApiKey');
				void this.pushState().catch(e => debugLog('setApiKey: pushState failed', e as Error));
			} else if (msg.type === 'mentionQuery') {
				const kind = String(msg.kind ?? 'file');
				const query = String(msg.query ?? '');
				try {
					let items: unknown[] = [];
					if (kind === 'any') {
						const [files, symbols] = await Promise.all([
							queryFiles(query).catch(() => []),
							query ? querySymbols(query).catch(() => []) : Promise.resolve([])
						]);
						items = [...files, ...symbols];
					} else if (kind === 'file') {
						items = await queryFiles(query);
					} else if (kind === 'symbol') {
						items = await querySymbols(query);
					}
					const specials = [
						{ kind: 'workspace', label: 'workspace', detail: 'Whole workspace summary', insert: '@workspace', ref: 'workspace' },
						{ kind: 'selection', label: 'selection', detail: 'Current editor selection', insert: '@selection', ref: 'selection' }
					].filter(s => !query || s.label.includes(query.toLowerCase()));
					this.post({ type: 'mentionResults', kind, query, items: [...specials, ...items] });
				} catch (e) {
					this.post({ type: 'mentionResults', kind, query, items: [], error: (e as Error).message });
				}
			} else if (msg.type === 'approval_response') {
				const requestId = String(msg.requestId ?? '');
				const choice = msg.choice as 'allow' | 'always' | 'deny';
				const resolver = this.pendingApprovals.get(requestId);
				if (resolver) {
					this.pendingApprovals.delete(requestId);
					resolver(choice);
				}
			} else if (msg.type === 'session.list') {
				this.pushSessionsList();
			} else if (msg.type === 'session.new') {
				await this.newSession();
			} else if (msg.type === 'rewind') {
				await this.rewindLastTurn();
			} else if (msg.type === 'account.click') {
				// Signed in → open /account in the browser (or let the user
				// sign out via the status bar). Anonymous → start the
				// magic-link flow. The command routes through the
				// AccountManager registered in extension.ts.
				await vscode.commands.executeCommand('hypex-agent.account.click');
			} else if (msg.type === 'session.switch') {
				if (typeof msg.id === 'string') {
					await this.switchTo(msg.id);
				}
			} else if (msg.type === 'session.rename') {
				if (typeof msg.id === 'string' && typeof msg.title === 'string') {
					await this.sessions.rename(msg.id, msg.title);
					if (this.activeSession && this.activeSession.id === msg.id) {
						this.activeSession.title = msg.title.trim() || 'Untitled';
					}
					void this.pushState().catch(e => debugLog('session.rename: pushState failed', e as Error));
					void this.pushSessionsList().catch(e => debugLog('session.rename: pushSessionsList failed', e as Error));
				}
			} else if (msg.type === 'session.delete') {
				if (typeof msg.id === 'string') {
					await this.deleteSession(msg.id);
				}
			} else if (msg.type === 'estimate') {
				await this.pushEstimate(String(msg.text ?? ''));
			} else if (msg.type === 'showCosts') {
				await vscode.commands.executeCommand('hypex-agent.costs.show');
			} else if (msg.type === 'showAllCommands') {
				await vscode.commands.executeCommand('workbench.action.quickOpen', '>Hypex: ');
			} else if (msg.type === 'showShortcuts') {
				await vscode.commands.executeCommand('hypex-agent.shortcuts.show');
			} else if (msg.type === 'artifact.preview') {
				await vscode.commands.executeCommand('hypex-agent.artifact.preview', {
					code: String(msg.code ?? ''),
					lang: String(msg.lang ?? ''),
					title: this.activeSession?.title
				});
			} else if (msg.type === 'artifact.share') {
				await vscode.commands.executeCommand('hypex-agent.artifact.share', {
					code: String(msg.code ?? ''),
					lang: String(msg.lang ?? ''),
					title: this.activeSession?.title
				});
			} else if (msg.type === 'artifact.saveToFile') {
				await this.saveArtifactToFile(String(msg.code ?? ''), String(msg.lang ?? ''));
			} else if (msg.type === '_webview_error') {
				debugLog('webview runtime error', String(msg.text ?? ''));
			}
		});

		vscode.workspace.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration('hypex')) {
				void this.pushState().catch(e2 => debugLog('onDidChangeConfiguration: pushState failed', e2 as Error));
			}
		});
	}

	private async ensureActiveLoaded(): Promise<Session> {
		if (!this.activeSession) {
			this.activeSession = await this.sessions.getActive();
		}
		return this.activeSession;
	}

	/**
	 * Re-render the active session's messages in the webview after a load or
	 * switch. The webview log is cleared first, then each message replayed.
	 */
	private replayActiveSession(): void {
		const s = this.activeSession;
		if (!s) return;
		this.post({ type: 'cleared' });
		for (const m of s.messages) {
			if (m.role === 'user') {
				this.post({ type: 'user', text: m.content });
			} else if (m.role === 'assistant') {
				this.post({ type: 'assistant_start' });
				if (m.content) {
					this.post({ type: 'assistant_chunk', text: m.content });
				}
				this.post({ type: 'assistant_done' });
			}
		}
	}

	private async pushSessionsList(): Promise<void> {
		const list = await this.sessions.list();
		this.post({
			type: 'sessions',
			activeId: this.activeSession?.id,
			items: list.map(s => ({
				id: s.id,
				title: s.title,
				updatedAt: s.updatedAt,
				preview: sessionPreview(s),
				messageCount: s.messages.length
			}))
		});
	}

	private async pickModelForCurrentProvider(): Promise<void> {
		const cfg = vscode.workspace.getConfiguration('hypex');
		const providerId = cfg.get<string>('provider', 'anthropic');
		if (providerId === 'ollama') {
			await vscode.commands.executeCommand('hypex-agent.selectOllamaModel');
			return;
		}
		const suggestions: Record<string, Array<{ label: string; description?: string }>> = {
			anthropic: [
				{ label: 'claude-opus-4-7', description: 'largest, best reasoning' },
				{ label: 'claude-sonnet-4-6', description: 'balanced default' },
				{ label: 'claude-haiku-4-5', description: 'fast & cheap' }
			],
			openai: [
				{ label: 'gpt-5', description: 'frontier' },
				{ label: 'gpt-5-mini', description: 'fast' },
				{ label: 'gpt-4o', description: 'multimodal' }
			],
			openrouter: [
				{ label: 'qwen/qwen3-coder', description: 'Alibaba code model' },
				{ label: 'deepseek/deepseek-chat-v3.1', description: 'strong reasoning' },
				{ label: 'anthropic/claude-sonnet-4-6', description: 'Claude via OpenRouter' },
				{ label: 'z-ai/glm-4.6', description: 'Zhipu GLM' },
				{ label: 'moonshotai/kimi-k2', description: 'Kimi' }
			],
			xai: [
				{ label: 'grok-4', description: 'flagship' },
				{ label: 'grok-4-fast-reasoning', description: 'fast' }
			]
		};
		const items = [
			...(suggestions[providerId] ?? []).map(s => ({ label: s.label, description: s.description })),
			{ label: '$(edit) Enter model ID manually...', description: 'any id your provider supports' }
		];
		const pick = await vscode.window.showQuickPick(items, {
			title: `Hypex: select ${providerId} model`,
			placeHolder: cfg.get<string>('model', '')
		});
		if (!pick) return;
		let modelId: string | undefined;
		if (pick.label.startsWith('$(edit)')) {
			modelId = await vscode.window.showInputBox({
				title: `Enter ${providerId} model ID`,
				value: cfg.get<string>('model', ''),
				ignoreFocusOut: true
			});
		} else {
			modelId = pick.label;
		}
		if (modelId) {
			await cfg.update('model', modelId, vscode.ConfigurationTarget.Global);
			vscode.window.showInformationMessage(`Hypex: model set to ${modelId}.`);
		}
	}

	private async pushEstimate(draftText: string): Promise<void> {
		const cfg = vscode.workspace.getConfiguration('hypex');
		if (!cfg.get<boolean>('costs.enabled', true)) {
			this.post({ type: 'estimate', estimate: '' });
			return;
		}
		const model = cfg.get<string>('model', 'claude-sonnet-4-6');
		const session = this.activeSession;
		let historyChars = 0;
		if (session) {
			for (const m of session.messages) {
				historyChars += (m.content ?? '').length;
			}
		}
		const inputTokens = roughTokens(draftText) + Math.ceil(historyChars / 4) + 500; // system prompt slack
		const outputTokens = Math.max(256, cfg.get<number>('maxTokens', 8192) / 4); // assume ~25% of cap
		const cost = estimateCost(model, inputTokens, outputTokens);
		this.post({ type: 'estimate', estimate: `~${formatUSD(cost)} for this turn`, cost });
	}

	private async pushState(): Promise<void> {
		const cfg = vscode.workspace.getConfiguration('hypex');
		const providerId = cfg.get<string>('provider', 'anthropic');
		const model = cfg.get<string>('model', 'claude-sonnet-4-6');
		const hasKey = (providerId === 'ollama' || providerId === 'claude-cli')
			? true
			: !!(await getApiKey(this.context, providerId));
		const agentMode = cfg.get<string>('agent.mode', 'manual');
		// Resolve the profile statically (without a user message) for the idle
		// header pill. When auto mode is on we label it "Auto" because the
		// actual profile is picked per message.
		let profileId: string;
		let profileName: string;
		let profileIcon: string;
		if (agentMode === 'auto') {
			profileId = 'auto';
			profileName = 'Auto';
			profileIcon = 'sync';
		} else {
			const { getProfileById, getDefaultProfile } = await import('../agent/profiles');
			const configured = cfg.get<string>('agent.profile', 'default');
			const ollamaDefault = cfg.get<string>('agent.ollamaDefaultProfile', 'permissive');
			const resolvedId = (providerId === 'ollama' && configured === 'default') ? ollamaDefault : configured;
			const prof = getProfileById(resolvedId) ?? getDefaultProfile();
			profileId = prof.id;
			profileName = prof.name;
			profileIcon = prof.icon;
		}
		this.post({
			type: 'state',
			providerId,
			providerLabel: PROVIDER_LABELS[providerId] ?? providerId,
			model,
			hasKey,
			sessionId: this.activeSession?.id,
			sessionTitle: this.activeSession?.title ?? 'New chat',
			agentMode,
			profileId,
			profileName,
			profileIcon
		});
	}

	private async handleSend(text: string): Promise<void> {
		if (!text.trim()) {
			return;
		}
		// Guard against rapid double-sends firing two concurrent agent loops.
		// The cancel button or a new message after the current run finishes
		// are both fine — this only blocks overlapping simultaneous sends.
		if (this.isSending) {
			return;
		}
		this.isSending = true;
		try {
		// ── main send body ────────────────────────────────────────────────────

		debugLog('handleSend start', { textPreview: text.slice(0, 80), len: text.length });

		// Plan-limit check: if the user is signed in on a capped plan and has
		// hit their daily cloud-sync turn cap, surface an upgrade modal and
		// bail. Fail-open on network errors — BYOK turns should never be
		// blocked by account infra.
		try {
			const { AccountManager } = await import('../account');
			const am = new AccountManager(this.context);
			const gate = await am.checkUsageAllowed();
			if (!gate.allowed) {
				const planLabel = gate.plan === 'pro' ? 'Pro' : gate.plan === 'team' ? 'Team' : 'Free';
				const pick = await vscode.window.showWarningMessage(
					`Hypex ${planLabel}: you've hit today's cloud-sync limit (${gate.used}/${gate.limit}). ` +
					`Local Ollama turns still work. Upgrade to keep cloud sync going, or wait until ${gate.resetAt ? new Date(gate.resetAt).toLocaleString() : 'midnight UTC'}.`,
					{ modal: true },
					'Upgrade plan',
					'Use Ollama instead',
					'Wait'
				);
				if (pick === 'Upgrade plan') {
					await am.openUpgrade();
				} else if (pick === 'Use Ollama instead') {
					await vscode.workspace.getConfiguration('hypex').update('provider', 'ollama', vscode.ConfigurationTarget.Global);
					vscode.window.showInformationMessage('Hypex: provider switched to Ollama. Local models stay unlimited.');
				}
				this.post({ type: 'assistant_done' });
				return;
			}
		} catch {
			// Never block on account check failures.
		}

		// Route recognized slash commands (/explain, /tests, /commit, /fix, /refactor,
		// /clear, /export, /save, etc) to the slash command executor instead of
		// sending the literal "/foo" text to the model.
		const trimmed = text.trim();
		if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
			const firstSpace = trimmed.indexOf(' ');
			const name = (firstSpace > 0 ? trimmed.slice(1, firstSpace) : trimmed.slice(1)).toLowerCase();
			const args = firstSpace > 0 ? trimmed.slice(firstSpace + 1) : '';
			try {
				const mod = await import('../slashCommands');
				const cmd = mod.findSlashCommand(name);
				if (cmd) {
					this.post({ type: 'user', text });
					await mod.executeSlashCommand(name, args, this);
					return;
				}
			} catch (e) {
				debugLog('slash command routing failed', e as Error);
			}
		}

		let session: Session;
		try {
			session = await this.ensureActiveLoaded();
		} catch (e) {
			debugLog('handleSend ensureActiveLoaded failed', e as Error);
			this.post({ type: 'error', text: `Session load failed: ${(e as Error).message}` });
			return;
		}

		let provider;
		try {
			provider = await createProvider(this.context);
		} catch (e) {
			debugLog('createProvider threw', e as Error);
			this.post({ type: 'error', text: `Provider init failed: ${(e as Error).message}` });
			return;
		}
		if (!provider) {
			const cfg0 = vscode.workspace.getConfiguration('hypex');
			const pid = cfg0.get<string>('provider', 'anthropic');
			debugLog('createProvider returned undefined', { providerId: pid });
			this.post({ type: 'error', text: `No API key set for "${pid}". Run: Hypex: Set Provider API Key, then retry. (Current provider setting: "${pid}" — change via Hypex: Select Model Provider if needed.)` });
			return;
		}
		debugLog('provider created', { id: (provider as { id?: string }).id });

		this.post({ type: 'user', text });
		this.post({ type: 'assistant_start' });

		this.currentAbort = new AbortController();
		const cfg = vscode.workspace.getConfiguration('hypex');
		const autoApprove = new Set<string>(cfg.get<string[]>('autoApproveTools', ['read_file', 'search_codebase', 'list_directory', 'web_search', 'web_fetch', 'read_sqlite']));
		// Full auto mode: every tool is pre-approved. Sentinel '*' tells the
		// agent loop to skip the approval prompt entirely.
		const fullAutoMode = cfg.get<boolean>('agent.fullAutoMode', false);
		if (fullAutoMode) {
			autoApprove.add('*');
		}

		let prompt = text;
		try {
			prompt = await resolveMentionsForPrompt(text);
		} catch (e) {
			debugLog('[hypex] mention resolution failed:', e as Error);
		}

		// Warn if this turn is likely to cost more than the configured threshold.
		if (cfg.get<boolean>('costs.enabled', true)) {
			const warnAbove = cfg.get<number>('costs.warnAbove', 1.0);
			if (warnAbove > 0) {
				const model = cfg.get<string>('model', 'claude-sonnet-4-6');
				let historyChars = 0;
				for (const m of session.messages) {
					historyChars += (m.content ?? '').length;
				}
				const rawIn = roughTokens(prompt) + Math.ceil(historyChars / 4) + 500;
				const rawOut = Math.max(256, cfg.get<number>('maxTokens', 8192) / 4);
				const cost = estimateCost(model, rawIn, rawOut);
				if (cost >= warnAbove) {
					const pick = await vscode.window.showWarningMessage(
						`This turn may cost ~${formatUSD(cost)} (threshold ${formatUSD(warnAbove)}). Proceed?`,
						{ modal: true },
						'Send anyway',
						'Cancel'
					);
					if (pick !== 'Send anyway') {
						this.post({ type: 'error', text: 'send cancelled by user (cost guard)' });
						this.post({ type: 'assistant_done' });
						return;
					}
				}
			}
		}

		const sendStart = Date.now();
		let firstTokenRecorded = false;
		let assistantText = '';

		// Capture the session ID at send-time so that if the user switches
		// sessions mid-stream we write the reply back to the right one.
		const streamSessionId = session.id;

		let streamError: Error | undefined;
		let sawDone = false;
		try {
			debugLog('runAgent about to iterate');
			for await (const evt of runAgent({
				userMessage: prompt,
				history: session.messages,
				provider,
				signal: this.currentAbort.signal,
				autoApprove,
				onHistoryCompressed: (compacted) => {
					// Replace the in-memory session history with the condensed
					// transcript so the next turn (and any reload) starts from
					// the summary instead of replaying raw tokens. The outer
					// handler will still append the CURRENT user/assistant
					// pair after this turn finishes.
					const target = this.activeSession;
					if (target && target.id === streamSessionId) {
						target.messages = compacted.filter(m => !(m.role === 'user' && m.content === prompt));
					}
				},
				onApproval: async (name, args) => {
					const requestId = `appr_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
					this.post({ type: 'approval_request', requestId, toolName: name, args });
					const choice = await new Promise<'allow' | 'always' | 'deny'>(resolve => {
						this.pendingApprovals.set(requestId, resolve);
					});
					if (choice === 'always') {
						// Guard: for high-risk tools (write/edit/shell/memory/etc),
						// "Always allow" blindly one-clicked is a footgun. Confirm
						// with a modal before persisting so the user can back out.
						const HIGH_RISK = new Set(['run_command', 'write_file', 'edit_file', 'update_memory']);
						if (HIGH_RISK.has(name)) {
							const confirm = await vscode.window.showWarningMessage(
								`Always allow "${name}" without prompting? This grants every future turn permission to run ${name} on your machine with no confirmation.`,
								{ modal: true },
								'Always allow',
								'Just this once'
							);
							if (confirm !== 'Always allow') {
								return true; // still allow this one, but don't persist
							}
						}
						const current = cfg.get<string[]>('autoApproveTools', []);
						if (!current.includes(name)) {
							await cfg.update('autoApproveTools', [...current, name], vscode.ConfigurationTarget.Global);
						}
						autoApprove.add(name);
						return true;
					}
					return choice === 'allow';
				}
			})) {
				debugLog('agent evt', evt.type, evt.type === 'text' ? (evt.text ?? '').slice(0, 40) : evt.type === 'error' ? evt.error : '');
				if (evt.type === 'text') {
					if (!firstTokenRecorded) {
						firstTokenRecorded = true;
						recordFirstToken(sendStart, cfg.get<string>('provider', 'anthropic'));
					}
					assistantText += evt.text ?? '';
					this.post({ type: 'assistant_chunk', text: evt.text });
				} else if (evt.type === 'tool_start') {
					this.post({ type: 'tool_start', toolName: evt.toolName, args: evt.toolArgs });
				} else if (evt.type === 'tool_end') {
					this.post({ type: 'tool_end', toolName: evt.toolName, result: evt.toolResult });
				} else if (evt.type === 'usage' && evt.usage) {
					this.post({
						type: 'usage',
						cost: evt.usage.cost ?? 0,
						inputTokens: evt.usage.inputTokens,
						outputTokens: evt.usage.outputTokens,
						cachedTokens: evt.usage.cachedTokens ?? 0,
						cacheWriteTokens: evt.usage.cacheWriteTokens ?? 0,
						model: evt.usage.model ?? ''
					});
				} else if (evt.type === 'info') {
					this.post({ type: 'info', text: evt.text ?? '' });
				} else if (evt.type === 'compressed' && evt.compression) {
					this.post({
						type: 'compressed',
						beforeTokens: evt.compression.beforeTokens,
						afterTokens: evt.compression.afterTokens,
						compressedCount: evt.compression.compressedCount
					});
				} else if (evt.type === 'profile' && evt.profile) {
					this.post({
						type: 'profile',
						profileId: evt.profile.id,
						profileName: evt.profile.name,
						profileIcon: evt.profile.icon,
						autoSwitched: evt.profile.autoSwitched
					});
				} else if (evt.type === 'done') {
					sawDone = true;
					this.post({ type: 'assistant_done' });
				} else if (evt.type === 'error') {
					this.post({ type: 'error', text: sanitizeErrorText(evt.error ?? 'unknown error') });
				}
			}
			debugLog('runAgent iteration finished', { sawDone, assistantLen: assistantText.length });
		} catch (e) {
			streamError = e as Error;
			debugLog('runAgent threw', streamError);
			this.post({ type: 'error', text: `Agent error: ${sanitizeErrorText(streamError.message)}` });
		} finally {
			this.currentAbort = undefined;
			// Always ensure the assistant bubble closes so the cursor doesn't
			// blink forever. `error` does not implicitly close it.
			if (!sawDone) {
				this.post({ type: 'assistant_done' });
			}
		}

		// Persist to the session that owned this exchange (even if the user
		// switched away while the agent was streaming).
		const target = await this.sessions.get(streamSessionId);
		if (target) {
			target.messages.push({ role: 'user', content: prompt });
			if (assistantText) {
				target.messages.push({ role: 'assistant', content: assistantText });
			}
			target.providerId = cfg.get<string>('provider', 'anthropic');
			target.model = cfg.get<string>('model');
			await this.sessions.save(target);
			if (this.activeSession && this.activeSession.id === target.id) {
				this.activeSession = target;
			}
			if (target.title === 'New chat' && target.messages.some(m => m.role === 'user')) {
				void this.autoTitle(target.id);
			}
			void this.pushSessionsList().catch(e => debugLog('handleSend: pushSessionsList failed', e as Error));
		}

		// Best-effort: bump the server-side daily counter. Skipped when
		// anonymous, swallowed on network failure — local tracking is
		// authoritative. Only counts when we actually produced an
		// assistant reply so aborted streams don't consume quota.
		if (assistantText) {
			try {
				const { AccountManager } = await import('../account');
				void new AccountManager(this.context).incrementUsage();
			} catch { /* ignore */ }
		}

		// ── end main send body ────────────────────────────────────────────────
		} finally {
			this.isSending = false;
		}
	}

	/**
	 * Generate a short 3-5 word title from the first user message. Best-effort:
	 * on any error we silently keep "New chat".
	 */
	private async autoTitle(sessionId: string): Promise<void> {
		try {
			const target = await this.sessions.get(sessionId);
			if (!target || target.title !== 'New chat') return;
			const firstUser = target.messages.find(m => m.role === 'user');
			if (!firstUser) return;

			const provider = await createProvider(this.context);
			if (!provider) return;

			const prompt =
				`Summarize this chat in 3-5 words for a tab title. No quotes, no trailing punctuation, Title Case, under 40 chars.\n\nMessage:\n${firstUser.content.slice(0, 500)}`;

			let out = '';
			const ac = new AbortController();
			const timeout = setTimeout(() => ac.abort(), 8000);
			try {
				for await (const chunk of provider.generate({
					messages: [{ role: 'user', content: prompt }],
					maxTokens: 30,
					temperature: 0.3,
					signal: ac.signal
				})) {
					if (chunk.type === 'text' && chunk.text) out += chunk.text;
					if (chunk.type === 'done' || chunk.type === 'error') break;
				}
			} finally {
				clearTimeout(timeout);
			}

			let title = out.trim().split('\n')[0].replace(/^["'`]+|["'`]+$/g, '').replace(/[.!?]+$/g, '').trim();
			if (!title) return;
			if (title.length > 40) title = title.slice(0, 40).trim();
			await this.sessions.rename(sessionId, title);
			const fresh = await this.sessions.get(sessionId);
			if (fresh && this.activeSession && this.activeSession.id === sessionId) {
				this.activeSession = fresh;
			}
			this.pushState();
			this.pushSessionsList();
		} catch (e) {
			debugLog('[hypex] autoTitle failed:', e as Error);
		}
	}

	private post(msg: Record<string, unknown>): void {
		this.view?.webview.postMessage(msg);
	}

	/**
	 * Save a code block from the chat to a workspace file. Prompts for the
	 * relative path, picking a sensible default extension from the fence's
	 * language tag. Opens the saved file after writing.
	 */
	private async saveArtifactToFile(code: string, lang: string): Promise<void> {
		if (!code) return;
		const extMap: Record<string, string> = {
			html: '.html', htm: '.html', svg: '.svg',
			jsx: '.jsx', tsx: '.tsx',
			javascriptreact: '.jsx', typescriptreact: '.tsx',
			js: '.js', ts: '.ts', json: '.json', css: '.css',
			md: '.md', markdown: '.md', mermaid: '.mmd', mmd: '.mmd',
			py: '.py', rs: '.rs', go: '.go', sh: '.sh'
		};
		const ext = extMap[lang.toLowerCase()] ?? '.txt';
		const defaultName = `artifact-${Date.now()}${ext}`;
		const input = await vscode.window.showInputBox({
			prompt: 'Save artifact as (workspace-relative path)',
			value: defaultName
		});
		if (!input) return;
		const ws = vscode.workspace.workspaceFolders?.[0];
		const uri = ws
			? vscode.Uri.joinPath(ws.uri, input)
			: vscode.Uri.file(input);
		try {
			await vscode.workspace.fs.writeFile(uri, Buffer.from(code, 'utf8'));
			await vscode.window.showTextDocument(uri);
		} catch (e) {
			vscode.window.showErrorMessage(`Hypex: failed to save artifact: ${(e as Error).message}`);
		}
	}

	/**
	 * Public entry point used by Terminal AI (and other integrations) to inject
	 * a user message and kick off the agent loop, as if the user had typed it
	 * in the chat box. Fire-and-forget.
	 */
	public sendPrefilledMessage(text: string): void {
		if (!text || !text.trim()) {
			return;
		}
		void this.handleSend(text);
	}

	/**
	 * Push the current account state (signed in + email + display name) into
	 * the webview so the header account pill can re-label. No-op when the
	 * view isn't yet mounted — the caller can retry via the AccountManager
	 * onDidChange event.
	 */
	public postAccountState(state: { signedIn: boolean; email?: string; displayName?: string; plan?: string; creditsCents?: number }): void {
		this.post({ type: 'account.state', ...state });
	}

	/**
	 * Replace the active session's messages with an imported set and re-render
	 * in the webview. Used by the Claude Code session bridge. A new session is
	 * created so the user doesn't lose their previous chat.
	 */
	public async importMessages(messages: Message[]): Promise<void> {
		const session = await this.sessions.create();
		session.messages = messages.slice();
		session.title = 'Imported chat';
		await this.sessions.save(session);
		this.activeSession = session;
		await this.sessions.setActive(session.id);

		this.post({ type: 'cleared' });
		for (const m of messages) {
			if (m.role === 'user') {
				this.post({ type: 'user', text: m.content });
			} else if (m.role === 'assistant') {
				this.post({ type: 'assistant_start' });
				if (m.content) {
					this.post({ type: 'assistant_chunk', text: m.content });
				}
				this.post({ type: 'assistant_done' });
			}
		}
		this.post({ type: 'assistant_start' });
		this.post({
			type: 'assistant_chunk',
			text: `\uD83D\uDCE5 Imported ${messages.length} messages from Claude Code session.`
		});
		this.post({ type: 'assistant_done' });
		this.pushState();
		this.pushSessionsList();
	}

	// ===== Public session API (used by command handlers + webview). =====

	public async newSession(): Promise<Session> {
		// If a generation is in-flight we let it finish into the session it
		// was writing to (captured at send-time); we just switch the foreground.
		const s = await this.sessions.create();
		this.activeSession = s;
		this.replayActiveSession();
		this.pushState();
		this.pushSessionsList();
		return s;
	}

	public async switchTo(id: string): Promise<void> {
		const s = await this.sessions.get(id);
		if (!s) return;
		await this.sessions.setActive(id);
		this.activeSession = s;
		this.replayActiveSession();
		this.pushState();
		this.pushSessionsList();
	}

	public async renameCurrent(): Promise<void> {
		await this.ensureActiveLoaded();
		if (!this.activeSession) return;
		const title = await vscode.window.showInputBox({
			title: 'Rename chat session',
			value: this.activeSession.title,
			ignoreFocusOut: true
		});
		if (!title) return;
		await this.sessions.rename(this.activeSession.id, title);
		this.activeSession.title = title.trim() || 'Untitled';
		this.pushState();
		this.pushSessionsList();
	}

	public async deleteCurrent(): Promise<void> {
		await this.ensureActiveLoaded();
		if (!this.activeSession) return;
		await this.deleteSession(this.activeSession.id);
	}

	/**
	 * Rewind the last turn: remove the final assistant reply and its preceding
	 * user message from the session, then put the user text back in the input
	 * so it can be edited and resent. Aborts any in-flight stream first.
	 */
	private async rewindLastTurn(): Promise<void> {
		this.currentAbort?.abort();
		const s = await this.ensureActiveLoaded();
		if (!s.messages.length) return;

		// Strip trailing assistant messages, then strip the user message that
		// preceded them. If the tail is only a user message (streaming aborted
		// before any assistant reply), strip that alone.
		while (s.messages.length && s.messages[s.messages.length - 1].role === 'assistant') {
			s.messages.pop();
		}
		let restored = '';
		if (s.messages.length && s.messages[s.messages.length - 1].role === 'user') {
			restored = s.messages.pop()!.content;
		}

		await this.sessions.save(s);
		this.replayActiveSession();
		if (restored) {
			this.post({ type: 'rewind_restore', text: restored });
		}
		this.pushSessionsList();
	}

	private async deleteSession(id: string): Promise<void> {
		const target = await this.sessions.get(id);
		if (!target) return;
		const pick = await vscode.window.showWarningMessage(
			`Delete session "${target.title}"? This cannot be undone.`,
			{ modal: true },
			'Delete'
		);
		if (pick !== 'Delete') return;

		const wasActive = this.activeSession?.id === id;
		if (wasActive) {
			// Abort any running stream — the session it was writing to is gone.
			this.currentAbort?.abort();
		}
		await this.sessions.delete(id);

		if (wasActive) {
			const list = await this.sessions.list();
			if (list.length > 0) {
				await this.switchTo(list[0].id);
			} else {
				await this.newSession();
			}
		} else {
			this.pushSessionsList();
		}
	}

	public async listAndSwitch(): Promise<void> {
		const list = await this.sessions.list();
		if (list.length === 0) {
			vscode.window.showInformationMessage('Hypex: no sessions yet. Start a chat to create one.');
			return;
		}
		const items = list.map(s => ({
			label: s.title,
			description: s.id === this.activeSession?.id ? '(current)' : '',
			detail: sessionPreview(s),
			id: s.id
		}));
		const pick = await vscode.window.showQuickPick(items, {
			title: 'Hypex: switch chat session',
			placeHolder: 'Pick a session'
		});
		if (pick) {
			await this.switchTo(pick.id);
			await vscode.commands.executeCommand('hypex-agent.focus');
		}
	}

	/** Back-compat shim for slash commands: /clear creates a new session. */
	public clearHistory(): void {
		void this.newSession();
	}

	/** Back-compat shim for slash commands: render the current session as markdown. */
	public getHistoryAsPromptMarkdown(): string {
		if (!this.activeSession) return '';
		return sessionToMarkdown(this.activeSession);
	}

	public async exportCurrent(): Promise<void> {
		await this.ensureActiveLoaded();
		if (!this.activeSession) return;
		const md = sessionToMarkdown(this.activeSession);
		const safeName = this.activeSession.title.replace(/[^a-zA-Z0-9-_ ]+/g, '_').trim() || 'session';
		const uri = await vscode.window.showSaveDialog({
			title: 'Export chat session',
			filters: { Markdown: ['md'] },
			defaultUri: vscode.Uri.file(`${safeName}.md`)
		});
		if (!uri) return;
		await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(md));
		vscode.window.showInformationMessage(`Hypex: session exported to ${uri.fsPath}`);
	}

	/** Export every session as a single round-trippable markdown bundle. */
	public async exportAll(): Promise<void> {
		const md = await this.sessions.exportAll();
		const list = await this.sessions.list();
		if (list.length === 0) {
			vscode.window.showInformationMessage('Hypex: no sessions to export.');
			return;
		}
		const uri = await vscode.window.showSaveDialog({
			title: 'Export all chat sessions',
			filters: { Markdown: ['md'] },
			defaultUri: vscode.Uri.file(`hypex-sessions-${new Date().toISOString().slice(0, 10)}.md`)
		});
		if (!uri) return;
		await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(md));
		vscode.window.showInformationMessage(`Hypex: ${list.length} session(s) exported to ${uri.fsPath}`);
	}

	/** Import a markdown bundle (or single-session file) into the session store. */
	public async importSessions(): Promise<void> {
		const picks = await vscode.window.showOpenDialog({
			title: 'Import chat sessions',
			canSelectMany: false,
			filters: { Markdown: ['md'] }
		});
		if (!picks || picks.length === 0) return;
		const bytes = await vscode.workspace.fs.readFile(picks[0]);
		const text = new TextDecoder('utf-8').decode(bytes);
		try {
			const n = await this.sessions.importFromMarkdown(text);
			if (n === 0) {
				vscode.window.showWarningMessage('Hypex: no sessions found in that file.');
			} else {
				vscode.window.showInformationMessage(`Hypex: imported ${n} session(s).`);
				void this.pushSessionsList();
			}
		} catch (e) {
			vscode.window.showErrorMessage(`Hypex: import failed — ${(e as Error).message}`);
		}
	}

	private getHtml(): string {
		const nonce = getNonce();
		// Allow CDN (jsdelivr + unpkg) for diagram libs (mermaid / viz.js) plus
		// data: / blob: URIs so SVG and PNG previews render inline.
		const diagramsAutoRender = vscode.workspace.getConfiguration('hypex').get<boolean>('diagrams.autoRender', true) ? 'true' : 'false';
		void diagramsAutoRender;
		// Inject slash command catalog so the webview can show an autocomplete
		// popup on `/` without a round-trip to the extension host. Static list
		// matching slashCommands.ts — duplicated here on purpose to avoid a
		// runtime require() chain that also pulls vscode in (we're inside a
		// template builder that gets called eagerly; a missing import would
		// leave SLASH_COMMANDS as '[]' and show "No matching command" on /).
		const slashCommands = JSON.stringify([
			{ name: 'artifact', description: 'Build a rendered artifact (HTML/SVG/Mermaid/React)',  argsHint: '<description>' },
			{ name: 'plan',     description: 'Ask for a plan only — no tool calls yet',             argsHint: '<goal>' },
			{ name: 'explain',  description: 'Explain the currently open file',                     argsHint: '' },
			{ name: 'tests',    description: 'Generate tests for the active file',                  argsHint: '' },
			{ name: 'commit',   description: 'Write a commit message from the staged diff',         argsHint: '' },
			{ name: 'fix',      description: 'Auto-fix all diagnostics in the active file',         argsHint: '' },
			{ name: 'refactor', description: 'Refactor the selection (small, behavior-pres.)',      argsHint: '<goal>' },
			{ name: 'docs',     description: 'Add / update JSDoc / docstrings in the file',         argsHint: '' },
			{ name: 'review',   description: 'Review the active file for bugs + style',             argsHint: '' },
			{ name: 'help',     description: 'Show everything the Hypex agent can do',              argsHint: '' },
			{ name: 'clear',    description: 'Start a new chat session (archive current)',          argsHint: '' },
			{ name: 'save',     description: 'Save the current prompt to .hypex/prompts/',          argsHint: '<name>' },
			{ name: 'run',      description: 'Run a shell command through the agent',               argsHint: '<cmd>' }
		]);
		const csp = [
			`default-src 'none'`,
			`img-src ${this.view?.webview.cspSource ?? ''} data: blob:`,
			`script-src 'nonce-${nonce}' https://cdn.jsdelivr.net https://unpkg.com`,
			`style-src 'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com`,
			`font-src https://cdn.jsdelivr.net https://unpkg.com data:`,
			`connect-src https://cdn.jsdelivr.net https://unpkg.com`,
			`worker-src 'self' blob:`
		].join('; ') + ';';
		return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<style>
  :root {
    --hypex-accent: #3b82f6;
    --hypex-accent-cyan: #6366f1;
    --hypex-accent-dim: rgba(20, 184, 166, 0.15);
    --hypex-accent-border: rgba(20, 184, 166, 0.35);
    --hypex-bg-subtle: color-mix(in srgb, var(--vscode-sideBar-background) 92%, white 8%);
    --hypex-surface: color-mix(in srgb, var(--vscode-editor-background) 80%, transparent);
  }

  .ico {
    font-family: 'Segoe UI Symbol', 'Apple Symbols', 'Symbola', sans-serif;
    font-style: normal;
    font-weight: normal;
    line-height: 1;
    display: inline-block;
    text-align: center;
    min-width: 1em;
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body {
    font-family: var(--vscode-font-family);
    color: var(--vscode-foreground);
    background: var(--vscode-sideBar-background);
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    font-size: 13px;
    line-height: 1.55;
  }

  header {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 8px 10px;
    border-bottom: 1px solid var(--vscode-panel-border);
    background: var(--vscode-sideBar-background);
    flex-shrink: 0;
    position: relative;
  }
  .logo {
    display: flex;
    align-items: center;
    gap: 6px;
    font-weight: 600;
    letter-spacing: 0.2px;
  }
  .logo-mark {
    color: var(--hypex-accent);
    font-size: 14px;
  }
  .provider-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 10px;
    border-radius: 999px;
    background: var(--hypex-accent-dim);
    border: 1px solid var(--hypex-accent-border);
    color: var(--hypex-accent);
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
    transition: background 120ms ease;
    max-width: 160px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .provider-pill:hover { background: color-mix(in srgb, var(--hypex-accent-dim) 150%, transparent); }
  .provider-pill .dot {
    width: 6px; height: 6px;
    border-radius: 50%;
    background: var(--hypex-accent);
    box-shadow: 0 0 6px var(--hypex-accent);
  }
  .provider-pill.warn {
    background: rgba(234, 179, 8, 0.15);
    border-color: rgba(234, 179, 8, 0.4);
    color: #EAB308;
  }
  .provider-pill.warn .dot { background: #EAB308; box-shadow: 0 0 6px #EAB308; }

  .profile-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 10px;
    border-radius: 999px;
    background: rgba(140, 100, 220, 0.15);
    border: 1px solid rgba(140, 100, 220, 0.4);
    color: #b09bff;
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
    transition: background 120ms ease;
    max-width: 160px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .profile-pill:hover { background: rgba(140, 100, 220, 0.25); }
  .profile-pill.auto {
    background: rgba(80, 160, 220, 0.15);
    border-color: rgba(80, 160, 220, 0.4);
    color: #7ec4ff;
  }
  .profile-switch-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    align-self: flex-start;
    padding: 3px 10px;
    margin: 4px 12px;
    border-radius: 999px;
    background: rgba(80, 160, 220, 0.12);
    border: 1px solid rgba(80, 160, 220, 0.3);
    color: #7ec4ff;
    font-size: 10.5px;
    font-weight: 500;
  }
  .cli-badge {
    font-size: 9px;
    font-weight: 700;
    letter-spacing: 0.5px;
    padding: 1px 5px;
    border-radius: 4px;
    background: rgba(120, 160, 255, 0.2);
    border: 1px solid rgba(120, 160, 255, 0.4);
    color: #89b4ff;
    margin-left: 2px;
  }

  .session-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 10px;
    border-radius: 999px;
    background: var(--hypex-surface);
    border: 1px solid var(--vscode-panel-border);
    color: var(--vscode-foreground);
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
    max-width: 140px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .session-pill:hover {
    border-color: var(--hypex-accent-border);
    color: var(--hypex-accent);
  }
  .session-pill .caret { opacity: 0.6; }

  .spacer { flex: 1; }

  .icon-btn {
    background: transparent;
    border: none;
    color: var(--vscode-icon-foreground, var(--vscode-foreground));
    padding: 5px 6px;
    cursor: pointer;
    border-radius: 4px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    opacity: 0.75;
    transition: opacity 120ms ease, background 120ms ease;
  }
  .icon-btn:hover { opacity: 1; background: var(--vscode-toolbar-hoverBackground, rgba(255,255,255,0.06)); }

  .account-pill {
    padding: 4px 10px 4px 8px !important;
    gap: 6px;
    border: 1px solid color-mix(in srgb, var(--hypex-accent) 35%, transparent);
    background: color-mix(in srgb, var(--hypex-accent) 10%, transparent);
    color: var(--hypex-accent) !important;
    opacity: 0.95 !important;
  }
  .account-pill:hover {
    background: color-mix(in srgb, var(--hypex-accent) 18%, transparent) !important;
    opacity: 1 !important;
  }
  .account-label {
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.01em;
    max-width: 140px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .account-pill.signed-in {
    border-color: color-mix(in srgb, var(--hypex-accent-cyan) 40%, transparent);
    background: color-mix(in srgb, var(--hypex-accent-cyan) 12%, transparent);
    color: var(--hypex-accent-cyan) !important;
  }

  #session-popup {
    position: absolute;
    top: 100%;
    left: 8px;
    right: 8px;
    margin-top: 4px;
    background: var(--vscode-dropdown-background, var(--vscode-editor-background));
    border: 1px solid var(--hypex-accent-border);
    border-radius: 8px;
    box-shadow: 0 8px 28px rgba(0,0,0,0.4);
    z-index: 40;
    max-height: 360px;
    overflow-y: auto;
    display: none;
  }
  #session-popup.visible { display: block; }
  #session-popup .sp-new {
    display: flex; align-items: center; gap: 8px;
    padding: 8px 12px;
    border-bottom: 1px solid var(--vscode-panel-border);
    cursor: pointer;
    color: var(--hypex-accent);
    font-weight: 500;
  }
  #session-popup .sp-new:hover { background: var(--hypex-accent-dim); }
  #session-popup .sp-item {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 8px 12px;
    border-bottom: 1px solid var(--vscode-panel-border);
    cursor: pointer;
  }
  #session-popup .sp-item:last-child { border-bottom: none; }
  #session-popup .sp-item:hover { background: var(--hypex-accent-dim); }
  #session-popup .sp-item.active { background: color-mix(in srgb, var(--hypex-accent) 10%, transparent); border-left: 2px solid var(--hypex-accent); padding-left: 10px; }
  #session-popup .sp-item .sp-title { font-weight: 500; font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; padding-right: 50px; }
  #session-popup .sp-item .sp-meta { font-size: 10.5px; color: var(--vscode-descriptionForeground); }
  #session-popup .sp-item .sp-preview { font-size: 11px; color: var(--vscode-descriptionForeground); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #session-popup .sp-actions {
    position: absolute;
    right: 8px;
    top: 6px;
    display: none;
    gap: 2px;
  }
  #session-popup .sp-item:hover .sp-actions { display: inline-flex; }
  #session-popup .sp-actions button {
    background: transparent;
    border: none;
    color: var(--vscode-foreground);
    padding: 3px 6px;
    font-size: 12px;
    cursor: pointer;
    border-radius: 3px;
    opacity: 0.7;
  }
  #session-popup .sp-actions button:hover { opacity: 1; background: var(--vscode-toolbar-hoverBackground, rgba(255,255,255,0.08)); color: var(--hypex-accent); }

  #log {
    flex: 1;
    overflow-y: auto;
    overflow-x: hidden;
    padding: 14px 12px 6px;
    scroll-behavior: smooth;
    min-width: 0;
  }
  #log, #log * { max-width: 100%; }
  #log pre, #log code { overflow-wrap: anywhere; word-break: break-word; }

  .msg { margin-bottom: 14px; animation: fadeIn 200ms ease-out; }
  @keyframes fadeIn {
    from { opacity: 0; transform: translateY(3px); }
    to { opacity: 1; transform: translateY(0); }
  }

  .msg.user { display: flex; justify-content: flex-end; }
  .msg.user .bubble {
    background: color-mix(in srgb, var(--vscode-input-background) 75%, var(--hypex-accent) 10%);
    border: 1px solid var(--vscode-panel-border);
    border-radius: 12px 4px 12px 12px;
    padding: 8px 12px;
    max-width: 85%;
    white-space: pre-wrap;
    word-wrap: break-word;
  }

  .msg.assistant {
    display: flex;
    gap: 10px;
    padding: 2px 0 2px 0;
    border-left: 2px solid var(--hypex-accent-border);
    padding-left: 10px;
  }
  .msg.assistant .avatar {
    flex-shrink: 0;
    width: 20px;
    height: 20px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--hypex-accent);
    font-size: 14px;
    margin-top: 1px;
  }
  .msg.assistant .bubble {
    flex: 1;
    white-space: pre-wrap;
    word-wrap: break-word;
  }
  .msg.assistant .bubble .cursor {
    display: inline-block;
    width: 8px;
    color: var(--hypex-accent);
    animation: blink 1s steps(2, start) infinite;
  }
  @keyframes blink { to { visibility: hidden; } }

  .tool-card {
    margin: 8px 0 8px 8px;
    border: 1px solid var(--vscode-panel-border);
    border-radius: 6px;
    background: var(--hypex-surface);
    overflow: hidden;
    font-family: var(--vscode-editor-font-family);
    font-size: 12px;
  }
  .tool-card .tool-head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 10px;
    cursor: pointer;
    user-select: none;
  }
  .tool-card .tool-head:hover { background: rgba(255,255,255,0.03); }
  .tool-card .tool-name { font-weight: 600; }
  .tool-card .tool-status {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    padding: 1px 7px;
    border-radius: 10px;
  }
  .tool-status.running { background: rgba(234, 179, 8, 0.15); color: #EAB308; }
  .tool-status.done    { background: rgba(34, 197, 94, 0.15); color: #22C55E; }
  .tool-status.error   { background: rgba(239, 68, 68, 0.15); color: #EF4444; }
  .tool-status .dot {
    width: 6px; height: 6px; border-radius: 50%; background: currentColor;
  }
  .tool-status.running .dot { animation: pulse 1s infinite; }
  @keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: 0.35; } }
  .tool-card .tool-body {
    display: none;
    padding: 8px 10px 10px;
    border-top: 1px solid var(--vscode-panel-border);
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 260px;
    overflow-y: auto;
    color: var(--vscode-descriptionForeground);
  }
  .tool-card.expanded .tool-body { display: block; }
  .tool-card .chevron { margin-left: auto; opacity: 0.6; transition: transform 150ms ease; }
  .tool-card.expanded .chevron { transform: rotate(90deg); }

  .code-wrap {
    position: relative;
    margin: 8px 0;
    border-radius: 6px;
    overflow: hidden;
    border: 1px solid var(--vscode-panel-border);
    background: var(--vscode-editor-background);
  }
  .code-wrap .code-head {
    display: flex;
    align-items: center;
    padding: 4px 8px 4px 10px;
    background: color-mix(in srgb, var(--vscode-editor-background) 60%, black 40%);
    font-size: 10.5px;
    font-family: var(--vscode-editor-font-family);
    color: var(--vscode-descriptionForeground);
    text-transform: lowercase;
    letter-spacing: 0.5px;
  }
  .code-wrap .code-head .lang { flex: 1; }
  .code-wrap .copy-btn {
    background: transparent;
    border: 1px solid transparent;
    color: var(--vscode-descriptionForeground);
    padding: 2px 6px;
    font-size: 10.5px;
    cursor: pointer;
    border-radius: 3px;
    font-family: var(--vscode-font-family);
  }
  .code-wrap .copy-btn:hover { color: var(--hypex-accent); border-color: var(--hypex-accent-border); }
  .code-wrap pre {
    margin: 0;
    padding: 10px 12px;
    font-family: var(--vscode-editor-font-family);
    font-size: 12.5px;
    overflow-x: auto;
    color: var(--vscode-editor-foreground);
  }

  .msg.error {
    color: var(--vscode-errorForeground);
    background: rgba(239, 68, 68, 0.08);
    border: 1px solid rgba(239, 68, 68, 0.25);
    border-radius: 6px;
    padding: 8px 10px;
  }

  #empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    padding: 28px 20px;
    height: 100%;
    gap: 6px;
  }
  #empty.hidden { display: none; }
  #empty .splash-logo {
    font-size: 40px;
    color: var(--hypex-accent);
    margin-bottom: 4px;
    filter: drop-shadow(0 0 14px color-mix(in srgb, var(--hypex-accent) 40%, transparent));
  }
  #empty h2 {
    margin: 4px 0 2px;
    font-size: 18px;
    font-weight: 600;
    background: linear-gradient(135deg, var(--hypex-accent), var(--hypex-accent-cyan));
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
  }
  #empty .tag {
    color: var(--vscode-descriptionForeground);
    font-size: 12px;
    margin-bottom: 14px;
  }
  .suggest-grid {
    display: grid;
    grid-template-columns: 1fr;
    gap: 8px;
    width: 100%;
    max-width: 420px;
  }
  #empty .empty-footer {
    margin-top: 14px;
    font-size: 11px;
  }
  #empty .empty-footer a {
    color: var(--hypex-accent);
    text-decoration: none;
    cursor: pointer;
  }
  #empty .empty-footer a:hover { text-decoration: underline; }
  .suggest-card {
    text-align: left;
    padding: 10px 12px;
    border: 1px solid var(--vscode-panel-border);
    background: var(--hypex-surface);
    border-radius: 8px;
    cursor: pointer;
    font-size: 12px;
    color: var(--vscode-foreground);
    transition: all 150ms ease;
    display: flex;
    gap: 8px;
    align-items: flex-start;
  }
  .suggest-card:hover {
    border-color: var(--hypex-accent-border);
    background: var(--hypex-accent-dim);
    transform: translateY(-1px);
  }

  .slash-hints {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 10px;
    justify-content: center;
    margin-top: 14px;
    padding: 0 16px;
  }
  .kbd-tip {
    font-size: 11px;
    color: var(--vscode-descriptionForeground);
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .kbd-tip .kbd {
    font-family: var(--vscode-editor-font-family);
    font-size: 10.5px;
    padding: 1px 6px;
    border-radius: 4px;
    background: color-mix(in srgb, var(--hypex-accent) 10%, transparent);
    border: 1px solid color-mix(in srgb, var(--hypex-accent) 25%, transparent);
    color: var(--hypex-accent);
  }
  .dot-sep { color: var(--vscode-panel-border); margin: 0 8px; }

  #onboarding {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    padding: 28px 20px;
    height: 100%;
    gap: 8px;
  }
  #onboarding.hidden { display: none; }
  #onboarding h2 { margin: 4px 0 2px; font-size: 17px; }
  #onboarding .tag { color: var(--vscode-descriptionForeground); font-size: 12px; margin-bottom: 14px; }
  .provider-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px;
    width: 100%;
    max-width: 320px;
  }
  .provider-btn {
    padding: 8px 10px;
    background: var(--vscode-button-secondaryBackground, var(--hypex-surface));
    border: 1px solid var(--vscode-panel-border);
    color: var(--vscode-foreground);
    border-radius: 6px;
    cursor: pointer;
    font-size: 12px;
    font-weight: 500;
    transition: all 120ms ease;
  }
  .provider-btn:hover {
    border-color: var(--hypex-accent-border);
    background: var(--hypex-accent-dim);
    color: var(--hypex-accent);
  }
  #onboarding .learn {
    margin-top: 14px;
    font-size: 11px;
    color: var(--vscode-descriptionForeground);
  }
  #onboarding .learn a { color: var(--hypex-accent); text-decoration: none; }

  #composer {
    border-top: 1px solid var(--vscode-panel-border);
    background: var(--vscode-sideBar-background);
    padding: 8px 10px 6px;
    flex-shrink: 0;
  }
  .input-wrap {
    position: relative;
    border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
    border-radius: 8px;
    background: var(--vscode-input-background);
    transition: border-color 150ms ease, box-shadow 150ms ease;
  }
  .input-wrap:focus-within {
    border-color: var(--hypex-accent);
    box-shadow: 0 0 0 1px var(--hypex-accent-dim);
  }
  #input {
    width: 100%;
    background: transparent;
    color: var(--vscode-input-foreground);
    border: none;
    padding: 9px 40px 9px 11px;
    font-family: inherit;
    font-size: 13px;
    line-height: 1.45;
    resize: none;
    outline: none;
    min-height: 40px;
    max-height: 180px;
    display: block;
  }
  #send {
    position: absolute;
    right: 6px;
    bottom: 6px;
    width: 28px;
    height: 28px;
    border-radius: 6px;
    border: none;
    background: var(--hypex-accent);
    color: #0A0B0D;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transition: all 150ms ease;
    opacity: 0.4;
  }
  #send.active { opacity: 1; animation: sendPulse 2s ease-in-out infinite; }
  #send:hover.active { background: color-mix(in srgb, var(--hypex-accent) 85%, white 15%); }
  @keyframes sendPulse {
    0%, 100% { box-shadow: 0 0 0 0 var(--hypex-accent-dim); }
    50%      { box-shadow: 0 0 0 4px transparent; }
  }
  #send.streaming {
    background: var(--vscode-errorForeground, #EF4444);
    color: white;
    opacity: 1;
    animation: none;
  }
  /* Battery-friendly: kill all looping animations when the user has asked
     the OS for reduced motion (e.g. laptop power-saver mode). Static UI
     still communicates state via color + iconography. */
  @media (prefers-reduced-motion: reduce) {
    .msg { animation: none !important; }
    .cursor { animation: none !important; visibility: visible !important; }
    .tool-status.running .dot { animation: none !important; }
    #send.active { animation: none !important; }
  }

  .footer {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 4px 2px 0;
    font-size: 10.5px;
    color: var(--vscode-descriptionForeground);
  }
  .footer .tokens { flex: 1; }
  .footer .model {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    cursor: pointer;
    padding: 2px 6px;
    border-radius: 4px;
  }
  .footer .model:hover { color: var(--hypex-accent); }
  .footer .kbd {
    font-family: var(--vscode-editor-font-family);
    padding: 1px 4px;
    border-radius: 3px;
    background: rgba(255,255,255,0.06);
    border: 1px solid var(--vscode-panel-border);
    font-size: 10px;
  }
  .footer .cost-estimate {
    color: var(--hypex-accent, #4fd1c5);
    opacity: 0.85;
    cursor: pointer;
    font-variant-numeric: tabular-nums;
  }
  .footer .cost-estimate:hover { opacity: 1; text-decoration: underline; }
  .msg.assistant .turn-cost {
    display: inline-block;
    margin-top: 4px;
    font-size: 10.5px;
    color: var(--hypex-accent, #4fd1c5);
    opacity: 0.8;
    font-variant-numeric: tabular-nums;
  }

  #mention-popup {
    position: absolute;
    left: 10px;
    right: 10px;
    bottom: 100%;
    margin-bottom: 6px;
    max-height: 240px;
    overflow-y: auto;
    background: var(--vscode-dropdown-background, var(--vscode-editor-background));
    border: 1px solid var(--hypex-accent-border);
    border-radius: 8px;
    box-shadow: 0 6px 22px rgba(0,0,0,0.35);
    z-index: 30;
    display: none;
    font-size: 12px;
  }
  #mention-popup.visible { display: block; }
  #mention-popup .mention-item {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 10px;
    cursor: pointer;
    border-left: 2px solid transparent;
  }
  #mention-popup .mention-item.active {
    background: var(--hypex-accent-dim);
    border-left-color: var(--hypex-accent);
    color: var(--hypex-accent);
  }
  #mention-popup .mention-item .m-icon { width: 14px; text-align: center; opacity: 0.8; }
  #mention-popup .mention-item .m-label { font-weight: 500; }
  #mention-popup .mention-item .m-detail {
    margin-left: auto;
    color: var(--vscode-descriptionForeground);
    font-size: 10.5px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 55%;
  }
  #mention-popup .mention-empty {
    padding: 8px 10px;
    color: var(--vscode-descriptionForeground);
    font-style: italic;
  }

  #slash-popup {
    position: absolute;
    left: 10px;
    right: 10px;
    bottom: 100%;
    margin-bottom: 6px;
    max-height: 280px;
    overflow-y: auto;
    background: var(--vscode-dropdown-background, var(--vscode-editor-background));
    border: 1px solid var(--hypex-accent-border);
    border-radius: 8px;
    box-shadow: 0 6px 22px rgba(0,0,0,0.35);
    z-index: 30;
    display: none;
    font-size: 12px;
  }
  #slash-popup.visible { display: block; }
  #slash-popup .slash-head {
    padding: 6px 10px;
    font-size: 10.5px;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--vscode-descriptionForeground);
    border-bottom: 1px solid var(--hypex-accent-border);
  }
  #slash-popup .slash-item {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 6px 10px;
    cursor: pointer;
    border-left: 2px solid transparent;
  }
  #slash-popup .slash-item.active {
    background: var(--hypex-accent-dim);
    border-left-color: var(--hypex-accent);
  }
  #slash-popup .slash-item .s-name {
    font-family: var(--vscode-editor-font-family, monospace);
    color: var(--hypex-accent);
    font-weight: 600;
    min-width: 90px;
  }
  #slash-popup .slash-item .s-desc {
    color: var(--vscode-descriptionForeground);
    font-size: 11px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 1;
  }
  #slash-popup .slash-item .s-args {
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 10.5px;
    color: var(--vscode-descriptionForeground);
    opacity: 0.7;
  }

  .mention-pill {
    display: inline-block;
    padding: 0 4px;
    margin: 0 1px;
    border-radius: 4px;
    background: var(--hypex-accent-dim);
    color: var(--hypex-accent);
    font-weight: 500;
    border: 1px solid var(--hypex-accent-border);
  }
  #mention-hint {
    position: absolute;
    left: 11px;
    top: 9px;
    right: 40px;
    bottom: 9px;
    pointer-events: none;
    white-space: pre-wrap;
    word-wrap: break-word;
    font-family: inherit;
    font-size: 13px;
    line-height: 1.45;
    color: transparent;
    overflow: hidden;
  }

  .approval-card {
    margin: 10px 0;
    border: 1px solid var(--hypex-accent-border);
    border-radius: 8px;
    background: color-mix(in srgb, var(--hypex-accent) 6%, var(--vscode-editor-background));
    overflow: hidden;
    max-width: 100%;
    min-width: 0;
  }
  .approval-header { min-width: 0; }
  .approval-path { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 40%; }
  .approval-preview { max-width: 100%; overflow-x: hidden; }
  .approval-preview pre, .approval-preview .diff-block {
    max-width: 100%;
    overflow-wrap: anywhere;
  }
  .approval-card.resolved { opacity: 0.65; border-color: var(--vscode-panel-border); background: var(--vscode-editor-background); }
  .approval-header {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    background: color-mix(in srgb, var(--hypex-accent) 10%, transparent);
    border-bottom: 1px solid var(--hypex-accent-border);
    font-size: 12px;
    font-weight: 600;
  }
  .approval-icon { color: var(--hypex-accent); }
  .approval-title { color: var(--vscode-foreground); }
  .approval-path { margin-left: auto; font-family: var(--vscode-editor-font-family); font-size: 11px; color: var(--vscode-descriptionForeground); font-weight: normal; }
  .approval-preview { padding: 8px 12px; max-height: 260px; overflow-y: auto; }
  .approval-preview pre {
    margin: 0;
    padding: 6px 8px;
    font-family: var(--vscode-editor-font-family);
    font-size: 11.5px;
    line-height: 1.45;
    white-space: pre-wrap;
    word-break: break-all;
    border-radius: 4px;
    background: var(--vscode-editor-background);
  }
  .approval-preview .diff-block { display: flex; flex-direction: column; gap: 4px; }
  .approval-preview .diff-minus { color: #f48771; background: rgba(244,135,113,0.08); border-left: 3px solid #f48771; display: flex; flex-direction: column; }
  .approval-preview .diff-plus { color: #73c991; background: rgba(115,201,145,0.08); border-left: 3px solid #73c991; display: flex; flex-direction: column; }
  .approval-preview .dl { display: block; padding: 0 2px; }
  .approval-preview .dl.minus:hover { background: rgba(244,135,113,0.16); }
  .approval-preview .dl.plus:hover { background: rgba(115,201,145,0.16); }
  .approval-preview .diff-stats {
    display: inline-block;
    margin-bottom: 4px;
    padding: 2px 8px;
    font-family: var(--vscode-editor-font-family);
    font-size: 10.5px;
    color: var(--vscode-descriptionForeground);
    background: var(--hypex-surface);
    border-radius: 4px;
    letter-spacing: 0.02em;
  }
  .approval-preview .write-preview[data-lines] {
    position: relative;
  }
  .approval-preview .cmd-preview { color: var(--hypex-accent); border-left: 3px solid var(--hypex-accent); }
  .approval-actions {
    display: flex;
    gap: 8px;
    padding: 8px 12px;
    border-top: 1px solid var(--vscode-panel-border);
    background: var(--vscode-editor-background);
    justify-content: flex-end;
  }
  .approval-actions button {
    padding: 5px 12px;
    border-radius: 5px;
    font-size: 11.5px;
    cursor: pointer;
    border: 1px solid var(--vscode-panel-border);
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-foreground);
    transition: all 120ms ease;
  }
  .approval-actions .btn-allow {
    background: var(--hypex-accent);
    border-color: var(--hypex-accent);
    color: #0b0d0f;
    font-weight: 600;
  }
  .approval-actions .btn-allow:hover { filter: brightness(1.1); }
  .approval-actions .btn-always:hover { border-color: var(--hypex-accent-border); color: var(--hypex-accent); }
  .approval-actions .btn-deny { color: #f48771; }
  .approval-actions .btn-deny:hover { background: rgba(244,135,113,0.1); border-color: #f48771; }
  .approval-resolved {
    padding: 4px 12px;
    font-size: 11.5px;
    color: var(--vscode-descriptionForeground);
    margin-left: auto;
  }

  /* ---- Inline diagram preview (mermaid / graphviz) -------------------- */
  .diagram-preview {
    margin: 6px 0 10px 0;
    border: 1px solid var(--hypex-accent-border);
    border-radius: 8px;
    background: var(--hypex-surface);
    overflow: hidden;
  }
  .diagram-toolbar {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 4px 8px;
    background: var(--hypex-bg-subtle);
    border-bottom: 1px solid var(--hypex-accent-border);
    font-size: 11px;
  }
  .diagram-toolbar .dg-title {
    color: var(--hypex-accent);
    font-weight: 500;
  }
  .diagram-toolbar .dg-sp { flex: 1; }
  .diagram-toolbar .dg-btn {
    background: transparent;
    color: var(--vscode-descriptionForeground);
    border: 1px solid transparent;
    border-radius: 4px;
    padding: 2px 6px;
    cursor: pointer;
    font-size: 11px;
    font-family: var(--vscode-font-family);
  }
  .diagram-toolbar .dg-btn:hover {
    color: var(--hypex-accent);
    border-color: var(--hypex-accent-border);
  }
  .diagram-stage {
    padding: 12px;
    overflow: auto;
    max-height: 520px;
    text-align: center;
  }
  .diagram-host {
    display: inline-block;
    transform-origin: top center;
    transition: transform 120ms ease-out;
    color: var(--vscode-descriptionForeground);
    font-size: 12px;
  }
  .diagram-host svg { max-width: 100%; height: auto; }
  .diagram-host.error {
    color: #f48771;
    font-family: var(--vscode-editor-font-family);
    white-space: pre-wrap;
    text-align: left;
  }
</style>
</head>
<body>

<header>
  <div class="logo"><span class="logo-mark ico">\u2728</span><span>Hypex</span></div>
  <div id="providerPill" class="provider-pill" title="Switch provider (Anthropic, OpenAI, Grok, OpenRouter, Ollama local)">
    <span class="dot"></span>
    <span id="providerLabel">Loading...</span>
    <span id="cliBadge" class="cli-badge" style="display:none" title="Uses your Max subscription via claude CLI. Hypex tools (read_file, edit_file) are disabled — Claude Code handles them.">CLI</span>
  </div>
  <div id="profilePill" class="profile-pill" title="Agent profile (click to switch, Ctrl+Alt+B)">
    <span id="profileIcon" class="ico">\u{1F3AD}</span>
    <span id="profileLabel">Profile</span>
  </div>
  <div id="sessionPill" class="session-pill" title="Multiple chats. Click to switch or create new.">
    <span class="ico">\u{1F4AC}</span>
    <span id="sessionTitle">New chat</span>
    <span class="caret ico">\u25BE</span>
  </div>
  <div class="spacer"></div>
  <button class="icon-btn account-pill" id="btnAccount" title="Sign in to your Hypex account — sync usage across devices"><span class="ico">\u{1F464}</span><span id="accountLabel" class="account-label">Sign in</span></button>
  <button class="icon-btn" id="btnRewind" title="Rewind — undo last exchange and put your message back in the input" disabled><span class="ico">\u21B6</span></button>
  <button class="icon-btn" id="btnNew" title="Start a new chat session (Ctrl+Alt+N)"><span class="ico">\u{1F5D1}</span></button>
  <button class="icon-btn" id="btnSettings" title="Open Hypex settings"><span class="ico">\u2699</span></button>
  <button class="icon-btn" id="btnMaximize" title="Maximize panel"><span class="ico">\u26F6</span></button>

  <div id="session-popup"></div>
</header>

<div id="log">
  <div id="onboarding" class="hidden">
    <div class="splash-logo ico" style="font-size:40px;">\u2728</div>
    <h2>Welcome to Hypex Agent</h2>
    <div class="tag">Choose your model provider to get started.</div>
    <div class="provider-grid">
      <button class="provider-btn" data-provider="anthropic">Anthropic</button>
      <button class="provider-btn" data-provider="openai">OpenAI</button>
      <button class="provider-btn" data-provider="openrouter">OpenRouter</button>
      <button class="provider-btn" data-provider="xai">xAI Grok</button>
      <button class="provider-btn" data-provider="ollama" style="grid-column:1 / -1;">Ollama (local, no key)</button>
    </div>
    <div class="learn">Learn more at <a href="https://hypex.pages.dev" target="_blank" rel="noopener">hypex.pages.dev</a></div>
  </div>

  <div id="empty">
    <div class="splash-logo ico">\u2728</div>
    <h2>Ask Hypex anything</h2>
    <div class="tag">Natural language works. Type <span class="kbd">/</span> for commands, <span class="kbd">@</span> for context.</div>
    <div class="suggest-grid">
      <button class="suggest-card" data-prompt="Explain this file to me">
        <span class="ico">\u{1F4A1}</span>
        <span>Explain this file to me</span>
      </button>
      <button class="suggest-card" data-prompt="Why is this failing?">
        <span class="ico">\u{1F41B}</span>
        <span>Why is this failing?</span>
      </button>
      <button class="suggest-card" data-prompt="Add error handling to this function">
        <span class="ico">\u2728</span>
        <span>Add error handling to this function</span>
      </button>
      <button class="suggest-card" data-prompt="Write tests for this file">
        <span class="ico">\u{1F9EA}</span>
        <span>Write tests for this file</span>
      </button>
      <button class="suggest-card" data-prompt="Refactor this to be more readable">
        <span class="ico">\u{1F9F9}</span>
        <span>Refactor for readability</span>
      </button>
      <button class="suggest-card" data-prompt="Add type annotations">
        <span class="ico">\u{1F4DD}</span>
        <span>Add type annotations</span>
      </button>
    </div>
    <div class="slash-hints">
      <span class="kbd-tip"><span class="kbd">/explain</span> describe active file</span>
      <span class="kbd-tip"><span class="kbd">/tests</span> generate tests</span>
      <span class="kbd-tip"><span class="kbd">/commit</span> commit message from diff</span>
      <span class="kbd-tip"><span class="kbd">/fix</span> auto-fix diagnostics</span>
    </div>
    <div class="empty-footer">
      <a href="#" id="showAllCommands">Show all commands</a>
      <span class="dot-sep">\u00b7</span>
      <a href="#" id="showShortcuts">Keyboard shortcuts</a>
    </div>
  </div>
</div>

<div id="composer">
  <div class="input-wrap" style="position:relative;">
    <div id="mention-hint"></div>
    <div id="mention-popup"></div>
    <div id="slash-popup"></div>
    <textarea id="input" rows="2" placeholder="Ask Hypex... (type @ for context, / for commands)"></textarea>
    <button id="send" title="Send (Enter)"><span class="ico send-ico">\u27A4</span></button>
  </div>
  <div class="footer">
    <span class="tokens" id="tokenCount">0 / 200k</span>
    <span class="model" id="modelPicker" title="Change model">
      <span class="ico" style="font-size:11px;">\u25A3</span>
      <span id="modelName">...</span>
    </span>
    <span class="kbd">Enter</span><span>to send</span>
    <span class="cost-estimate" id="costEstimate" title="Click to open Hypex cost report"></span>
  </div>
</div>

<script nonce="${nonce}">
(function(){
  const vscode = acquireVsCodeApi();
  const DIAGRAMS_AUTO_RENDER = ${diagramsAutoRender};
  const SLASH_COMMANDS = ${slashCommands};
  // ---- Diagram rendering (mermaid / graphviz) -------------------------
  // Libraries are loaded lazily the first time a diagram appears — this keeps
  // cold start snappy when the chat doesn't contain any diagrams.
  let _mermaidP = null;
  function loadScript(src) {
    return new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = () => res();
      s.onerror = () => rej(new Error('Failed to load ' + src));
      document.head.appendChild(s);
    });
  }
  function loadMermaid() {
    if (_mermaidP) return _mermaidP;
    _mermaidP = loadScript('https://cdn.jsdelivr.net/npm/mermaid@10/dist/mermaid.min.js').then(() => {
      if (window.mermaid && window.mermaid.initialize) {
        window.mermaid.initialize({ startOnLoad: false, theme: 'dark', securityLevel: 'strict' });
      }
      return window.mermaid;
    });
    return _mermaidP;
  }
  let _vizP = null;
  function loadViz() {
    if (_vizP) return _vizP;
    _vizP = loadScript('https://cdn.jsdelivr.net/npm/viz.js@2.1.2/viz.js')
      .then(() => loadScript('https://cdn.jsdelivr.net/npm/viz.js@2.1.2/full.render.js'))
      .then(() => new window.Viz());
    return _vizP;
  }
  let _dgId = 0;
  async function renderDiagram(host, kind, src) {
    try {
      if (kind === 'mermaid') {
        const mermaid = await loadMermaid();
        const id = 'mmd-' + (++_dgId);
        const out = await mermaid.render(id, src);
        host.innerHTML = (out && out.svg) || String(out);
      } else {
        const viz = await loadViz();
        const svg = await viz.renderString(src);
        host.innerHTML = svg;
      }
      host.classList.remove('error');
    } catch (e) {
      host.classList.add('error');
      host.textContent = 'Diagram error: ' + ((e && e.message) || e);
    }
  }
  function scanDiagrams(root) {
    if (!DIAGRAMS_AUTO_RENDER) return;
    const list = (root || document).querySelectorAll('.diagram-preview:not([data-rendered])');
    list.forEach(el => {
      el.setAttribute('data-rendered', '1');
      const host = el.querySelector('.diagram-host');
      const kind = el.getAttribute('data-kind') || 'mermaid';
      let src = '';
      try { src = decodeURIComponent(escape(atob(el.getAttribute('data-src') || ''))); } catch (_) { src = ''; }
      renderDiagram(host, kind, src);
    });
  }
  function svgElForHost(host) { return host && host.querySelector('svg'); }
  function diagramClick(el, action) {
    const host = el.querySelector('.diagram-host');
    if (!host) return;
    if (action === 'zoom-in' || action === 'zoom-out' || action === 'zoom-reset') {
      const cur = parseFloat(host.getAttribute('data-zoom') || '1') || 1;
      const next = action === 'zoom-reset' ? 1 : Math.min(4, Math.max(0.25, cur + (action === 'zoom-in' ? 0.2 : -0.2)));
      host.setAttribute('data-zoom', String(next));
      host.style.transform = 'scale(' + next + ')';
    } else if (action === 'export-svg') {
      const svg = svgElForHost(host);
      if (!svg) return;
      const ser = new XMLSerializer().serializeToString(svg);
      const blob = new Blob(['<?xml version="1.0"?>\\n' + ser], { type: 'image/svg+xml' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = 'diagram.svg'; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } else if (action === 'export-png') {
      const svg = svgElForHost(host);
      if (!svg) return;
      const ser = new XMLSerializer().serializeToString(svg);
      const img = new Image();
      const svgBlob = new Blob([ser], { type: 'image/svg+xml;charset=utf-8' });
      const svgUrl = URL.createObjectURL(svgBlob);
      img.onload = () => {
        const scale = 2;
        const w = (svg.viewBox && svg.viewBox.baseVal && svg.viewBox.baseVal.width) || svg.clientWidth || 800;
        const h = (svg.viewBox && svg.viewBox.baseVal && svg.viewBox.baseVal.height) || svg.clientHeight || 600;
        const canvas = document.createElement('canvas');
        canvas.width = w * scale;
        canvas.height = h * scale;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        URL.revokeObjectURL(svgUrl);
        canvas.toBlob(b => {
          if (!b) return;
          const url = URL.createObjectURL(b);
          const a = document.createElement('a');
          a.href = url; a.download = 'diagram.png'; a.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        }, 'image/png');
      };
      img.onerror = () => URL.revokeObjectURL(svgUrl);
      img.src = svgUrl;
    }
  }
  // Surface any uncaught webview errors to the extension host so the user
  // sees them in "Hypex Debug" output channel instead of them vanishing.
  window.addEventListener('error', e => {
    try { vscode.postMessage({ type: '_webview_error', text: e.message || String(e) }); } catch (_) {}
  });
  window.addEventListener('unhandledrejection', e => {
    try { vscode.postMessage({ type: '_webview_error', text: (e.reason instanceof Error ? e.reason.message : String(e.reason)) }); } catch (_) {}
  });
  const log = document.getElementById('log');
  const input = document.getElementById('input');
  const sendBtn = document.getElementById('send');
  const empty = document.getElementById('empty');
  const onboarding = document.getElementById('onboarding');
  const providerPill = document.getElementById('providerPill');
  const providerLabel = document.getElementById('providerLabel');
  const profilePill = document.getElementById('profilePill');
  const profileLabel = document.getElementById('profileLabel');
  const profileIconEl = document.getElementById('profileIcon');
  const modelName = document.getElementById('modelName');
  const modelPicker = document.getElementById('modelPicker');
  const tokenCount = document.getElementById('tokenCount');
  const costEstimate = document.getElementById('costEstimate');
  const sessionPill = document.getElementById('sessionPill');
  const sessionTitle = document.getElementById('sessionTitle');
  const sessionPopup = document.getElementById('session-popup');

  let currentAssistantBubble = null;
  let currentAssistantText = '';
  let streaming = false;
  let messageCount = 0;
  let approxTokens = 0;
  let hasKey = false;
  let activeSessionId = null;
  let sessionsCache = [];
  const toolCardsByName = {};

  const placeholders = [
    'Ask Hypex...',
    'Refactor this function...',
    'Debug this error...',
    'Generate tests for...',
    'Explain this code...'
  ];
  let phIdx = 0;
  // Pause the placeholder rotation when the webview is hidden — otherwise
  // this interval drains battery while the user is working in another editor.
  let phTimer = null;
  function startPhRotation() {
    if (phTimer) return;
    phTimer = setInterval(() => {
      if (document.hidden || document.activeElement === input || input.value) return;
      phIdx = (phIdx + 1) % placeholders.length;
      input.placeholder = placeholders[phIdx];
    }, 4000);
  }
  function stopPhRotation() {
    if (phTimer) { clearInterval(phTimer); phTimer = null; }
  }
  if (!document.hidden) startPhRotation();
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopPhRotation(); else startPhRotation();
  });

  function refreshEmptyStates() {
    const chatEmpty = messageCount === 0;
    if (chatEmpty && !hasKey) {
      onboarding.classList.remove('hidden');
      empty.classList.add('hidden');
    } else if (chatEmpty) {
      onboarding.classList.add('hidden');
      empty.classList.remove('hidden');
    } else {
      onboarding.classList.add('hidden');
      empty.classList.add('hidden');
    }
  }

  function autoGrow() {
    input.style.height = 'auto';
    const max = 180;
    input.style.height = Math.min(input.scrollHeight, max) + 'px';
    sendBtn.classList.toggle('active', !!input.value.trim() && !streaming);
    const drafted = Math.ceil((input.value || '').length / 4);
    const k = Math.floor((approxTokens + drafted) / 1000);
    if (tokenCount) {
      tokenCount.textContent = (k > 0 ? k + 'k' : (approxTokens + drafted)) + ' / 200k';
    }
  }
  input.addEventListener('input', autoGrow);

  let estimateTimer = null;
  function scheduleEstimate() {
    if (estimateTimer) clearTimeout(estimateTimer);
    estimateTimer = setTimeout(() => {
      vscode.postMessage({ type: 'estimate', text: input.value });
    }, 250);
  }
  input.addEventListener('input', scheduleEstimate);
  if (costEstimate) {
    costEstimate.addEventListener('click', () => vscode.postMessage({ type: 'showCosts' }));
  }

  let stickToBottom = true;
  log.addEventListener('scroll', () => {
    const dist = log.scrollHeight - log.scrollTop - log.clientHeight;
    stickToBottom = dist < 40;
  });
  function scrollIfSticky() {
    if (stickToBottom) log.scrollTop = log.scrollHeight;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  }
  var MAX_CODE_BLOCK_LINES_FANCY = 500;
  function renderMarkdown(text) {
    const parts = text.split(/(\`\`\`[\\s\\S]*?\`\`\`)/g);
    return parts.map(chunk => {
      if (chunk.startsWith('\`\`\`')) {
        const m = chunk.match(/^\`\`\`([\\w-]*)\\n?([\\s\\S]*?)\`\`\`$/);
        if (m) {
          const lang = m[1] || 'text';
          const code = escapeHtml(m[2].replace(/\\n$/, ''));
          if (m[2].split('\\n').length > MAX_CODE_BLOCK_LINES_FANCY) {
            return '<pre class="big-code">' + code + '</pre>';
          }
          const langLower = String(lang).toLowerCase();
          const previewable = (langLower === 'html' || langLower === 'svg' || langLower === 'jsx' || langLower === 'tsx' || langLower === 'mermaid' || langLower === 'mmd');
          const codeLines = m[2].split('\\n').length;
          const shareable = codeLines >= 20 || previewable;
          let toolbar = '<button class="copy-btn" data-copy title="Copy">\u{1F4CB} Copy</button>';
          toolbar += '<button class="copy-btn" data-copy-file title="Save to file">\u{2398} To file</button>';
          if (previewable) {
            toolbar += '<button class="copy-btn" data-preview title="Preview in sandbox">\u25B6 Preview</button>';
          }
          if (shareable) {
            toolbar += '<button class="copy-btn" data-share title="Upload and get short URL">\u{1F517} Share</button>';
          }
          const codeBlockHtml = '<div class="code-wrap" data-lang="' + escapeHtml(langLower) + '"><div class="code-head"><span class="lang">' + escapeHtml(lang) + '</span>' + toolbar + '</div><pre>' + code + '</pre></div>';
          // Inline diagram preview: render mermaid / graphviz output directly
          // under the code fence so the user can see the graph without running
          // a sandbox. Gated by the \`hypex.diagrams.autoRender\` setting.
          if (DIAGRAMS_AUTO_RENDER && (langLower === 'mermaid' || langLower === 'mmd' || langLower === 'graphviz' || langLower === 'dot')) {
            const kind = (langLower === 'graphviz' || langLower === 'dot') ? 'graphviz' : 'mermaid';
            const src = m[2].replace(/\\n$/, '');
            // data-src is base64-encoded to keep the attribute safe; we decode
            // before passing to mermaid/viz.
            const enc = btoa(unescape(encodeURIComponent(src)));
            return codeBlockHtml + '<div class="diagram-preview" data-kind="' + kind + '" data-src="' + enc + '">' +
              '<div class="diagram-toolbar">' +
              '<span class="dg-title">' + (kind === 'mermaid' ? 'Mermaid diagram' : 'Graphviz diagram') + '</span>' +
              '<span class="dg-sp"></span>' +
              '<button class="dg-btn" data-dg="zoom-out" title="Zoom out">\u2212</button>' +
              '<button class="dg-btn" data-dg="zoom-reset" title="Reset">100%</button>' +
              '<button class="dg-btn" data-dg="zoom-in" title="Zoom in">+</button>' +
              '<button class="dg-btn" data-dg="export-svg" title="Export SVG">SVG</button>' +
              '<button class="dg-btn" data-dg="export-png" title="Export PNG">PNG</button>' +
              '</div>' +
              '<div class="diagram-stage"><div class="diagram-host">Loading diagram\u2026</div></div>' +
              '</div>';
          }
          return codeBlockHtml;
        }
      }
      let s = escapeHtml(chunk);
      s = s.replace(/\`([^\`\\n]+)\`/g, '<code style="background:var(--vscode-textBlockQuote-background);padding:1px 5px;border-radius:3px;font-family:var(--vscode-editor-font-family);font-size:12px;">$1</code>');
      return s;
    }).join('');
  }

  function addUser(text) {
    messageCount++;
    refreshEmptyStates();
    const div = document.createElement('div');
    div.className = 'msg user';
    div.innerHTML = '<div class="bubble"></div>';
    div.querySelector('.bubble').textContent = text;
    log.appendChild(div);
    approxTokens += Math.ceil(text.length / 4);
    updateTokens();
    scrollIfSticky();
    updateRewindEnabled();
  }

  function updateRewindEnabled() {
    const btn = document.getElementById('btnRewind');
    if (!btn) return;
    const hasUser = !!log.querySelector('.msg.user');
    btn.disabled = !hasUser;
  }

  function startAssistant() {
    messageCount++;
    refreshEmptyStates();
    const div = document.createElement('div');
    div.className = 'msg assistant';
    div.innerHTML = '<div class="avatar ico">\u2728</div><div class="bubble"><span class="text"></span><span class="cursor">\u258A</span></div>';
    log.appendChild(div);
    currentAssistantBubble = div.querySelector('.bubble');
    currentAssistantText = '';
    scrollIfSticky();
  }

  function appendAssistantChunk(chunk) {
    if (!currentAssistantBubble) startAssistant();
    currentAssistantText += chunk;
    const textEl = currentAssistantBubble.querySelector('.text');
    textEl.innerHTML = renderMarkdown(currentAssistantText);
    scrollIfSticky();
  }

  function finishAssistant() {
    if (currentAssistantBubble) {
      const cur = currentAssistantBubble.querySelector('.cursor');
      if (cur) cur.remove();
      approxTokens += Math.ceil(currentAssistantText.length / 4);
      updateTokens();
      // Trigger diagram rendering once the message is complete so we don't
      // attempt to parse a half-streamed mermaid fence mid-stream.
      scanDiagrams(currentAssistantBubble);
    }
    currentAssistantBubble = null;
    currentAssistantText = '';
    streaming = false;
    sendBtn.classList.remove('streaming');
    sendBtn.querySelector('.send-ico').textContent = '\u27A4';
    autoGrow();
  }

  function addError(text) {
    const div = document.createElement('div');
    div.className = 'msg error';
    div.textContent = 'Error: ' + text;
    log.appendChild(div);
    finishAssistant();
    scrollIfSticky();
  }

  let toolKeyCounter = 0;
  function startTool(name, args) {
    const key = 'tool-' + (++toolKeyCounter);
    const div = document.createElement('div');
    div.className = 'tool-card';
    div.dataset.key = key;
    const argsText = (() => { try { return JSON.stringify(args, null, 2); } catch { return String(args); } })();
    div.innerHTML =
      '<div class="tool-head">' +
        '<span class="ico">\u2699</span>' +
        '<span class="tool-name"></span>' +
        '<span class="tool-status running"><span class="dot"></span>running</span>' +
        '<span class="chevron ico">\u276F</span>' +
      '</div>' +
      '<div class="tool-body"></div>';
    div.querySelector('.tool-name').textContent = name;
    div.querySelector('.tool-body').textContent = argsText;
    div.querySelector('.tool-head').addEventListener('click', () => {
      div.classList.toggle('expanded');
    });
    log.appendChild(div);
    toolCardsByName[name] = div;
    scrollIfSticky();
  }

  function finishTool(name, result, isError) {
    const card = toolCardsByName[name];
    if (!card) return;
    delete toolCardsByName[name];
    const status = card.querySelector('.tool-status');
    status.className = 'tool-status ' + (isError ? 'error' : 'done');
    status.innerHTML = '<span class="dot"></span>' + (isError ? 'error' : 'done');
    const body = card.querySelector('.tool-body');
    const resultText = typeof result === 'string' ? result : (() => { try { return JSON.stringify(result, null, 2); } catch { return String(result); } })();
    body.textContent = body.textContent + '\\n\\n— result —\\n' + resultText.slice(0, 4000);
    scrollIfSticky();
  }

  function updateTokens() {
    if (!tokenCount) return;
    const k = Math.floor(approxTokens / 1000);
    tokenCount.textContent = (k > 0 ? k + 'k' : approxTokens) + ' / 200k';
  }

  function renderApprovalCard(requestId, toolName, args) {
    const card = document.createElement('div');
    card.className = 'approval-card';
    const safeArgs = args || {};
    const filePath = safeArgs.path || safeArgs.file_path || '';
    const headerLabel = toolName === 'edit_file' ? 'Edit file'
      : toolName === 'write_file' ? 'Write file'
      : toolName === 'run_command' ? 'Run command'
      : toolName;

    let previewHtml = '';
    if (toolName === 'edit_file' && safeArgs.old_string !== undefined && safeArgs.new_string !== undefined) {
      const oldLines = String(safeArgs.old_string).split('\\n');
      const newLines = String(safeArgs.new_string).split('\\n');
      const minusLines = oldLines.map(l => '<span class="dl minus">- ' + escapeHtml(l) + '</span>').join('');
      const plusLines = newLines.map(l => '<span class="dl plus">+ ' + escapeHtml(l) + '</span>').join('');
      previewHtml = '<div class="diff-block">'
        + '<div class="diff-stats">\u2212' + oldLines.length + ' \u2044 +' + newLines.length + '</div>'
        + '<pre class="diff-minus">' + minusLines + '</pre>'
        + '<pre class="diff-plus">' + plusLines + '</pre>'
        + '</div>';
    } else if (toolName === 'write_file' && safeArgs.content !== undefined) {
      const contentStr = String(safeArgs.content);
      const totalLines = contentStr.split('\\n').length;
      previewHtml = '<pre class="write-preview" data-lines="' + totalLines + '">'
        + escapeHtml(contentStr.slice(0, 800))
        + (contentStr.length > 800 ? '\\n\\n\u2026 (' + (contentStr.length - 800) + ' more chars, ' + totalLines + ' total lines)' : '')
        + '</pre>';
    } else if (toolName === 'run_command' && safeArgs.command !== undefined) {
      previewHtml = '<pre class="cmd-preview">$ ' + escapeHtml(String(safeArgs.command)) + '</pre>';
    } else {
      previewHtml = '<pre class="args-preview">' + escapeHtml(JSON.stringify(safeArgs, null, 2).slice(0, 800)) + '</pre>';
    }

    card.innerHTML =
      '<div class="approval-header">'
      + '<span class="approval-icon">⚙</span>'
      + '<span class="approval-title">' + escapeHtml(headerLabel) + '</span>'
      + (filePath ? '<span class="approval-path">' + escapeHtml(String(filePath)) + '</span>' : '')
      + '</div>'
      + '<div class="approval-preview">' + previewHtml + '</div>'
      + '<div class="approval-actions">'
      + '<button class="btn-deny">Deny</button>'
      + '<button class="btn-always">Always allow ' + escapeHtml(toolName) + '</button>'
      + '<button class="btn-allow">Allow</button>'
      + '</div>';

    log.appendChild(card);
    scrollIfSticky();

    const finalize = choice => {
      vscode.postMessage({ type: 'approval_response', requestId, choice });
      card.classList.add('resolved');
      const actions = card.querySelector('.approval-actions');
      if (actions) actions.innerHTML = '<span class="approval-resolved">' + (choice === 'deny' ? '✗ Denied' : '✓ Allowed' + (choice === 'always' ? ' (always)' : '')) + '</span>';
    };
    card.querySelector('.btn-allow').addEventListener('click', () => finalize('allow'));
    card.querySelector('.btn-always').addEventListener('click', () => finalize('always'));
    card.querySelector('.btn-deny').addEventListener('click', () => finalize('deny'));
  }

  function timeAgo(ts) {
    const s = Math.max(1, Math.floor((Date.now() - ts) / 1000));
    if (s < 60) return s + 's ago';
    const m = Math.floor(s / 60);
    if (m < 60) return m + 'm ago';
    const h = Math.floor(m / 60);
    if (h < 24) return h + 'h ago';
    const d = Math.floor(h / 24);
    return d + 'd ago';
  }
  function renderSessionPopup() {
    let html = '<div class="sp-new" data-action="new"><span class="ico">\u2795</span><span>New chat</span></div>';
    if (!sessionsCache || sessionsCache.length === 0) {
      html += '<div class="sp-item"><span class="sp-meta">No sessions yet.</span></div>';
    } else {
      for (const s of sessionsCache) {
        html += '<div class="sp-item' + (s.id === activeSessionId ? ' active' : '') + '" data-id="' + escapeHtml(s.id) + '">'
          + '<div class="sp-title">' + escapeHtml(s.title) + '</div>'
          + '<div class="sp-meta">' + escapeHtml(timeAgo(s.updatedAt)) + ' \u00B7 ' + s.messageCount + ' msgs</div>'
          + '<div class="sp-preview">' + escapeHtml(s.preview || '') + '</div>'
          + '<div class="sp-actions">'
            + '<button data-act="rename" title="Rename"><span class="ico">\u270E</span></button>'
            + '<button data-act="delete" title="Delete"><span class="ico">\u{1F5D1}</span></button>'
          + '</div>'
          + '</div>';
      }
    }
    sessionPopup.innerHTML = html;
  }
  function toggleSessionPopup(force) {
    const visible = sessionPopup.classList.contains('visible');
    const next = typeof force === 'boolean' ? force : !visible;
    if (next) {
      vscode.postMessage({ type: 'session.list' });
      renderSessionPopup();
      sessionPopup.classList.add('visible');
    } else {
      sessionPopup.classList.remove('visible');
    }
  }
  sessionPill.addEventListener('click', e => { e.stopPropagation(); toggleSessionPopup(); });
  document.addEventListener('click', e => {
    if (!sessionPopup.contains(e.target) && e.target !== sessionPill && !sessionPill.contains(e.target)) {
      toggleSessionPopup(false);
    }
  });
  sessionPopup.addEventListener('click', e => {
    const newEl = e.target.closest('[data-action="new"]');
    if (newEl) {
      vscode.postMessage({ type: 'session.new' });
      toggleSessionPopup(false);
      return;
    }
    const actionBtn = e.target.closest('.sp-actions button');
    if (actionBtn) {
      e.stopPropagation();
      const item = actionBtn.closest('.sp-item');
      const id = item && item.dataset.id;
      if (!id) return;
      const act = actionBtn.dataset.act;
      if (act === 'delete') {
        vscode.postMessage({ type: 'session.delete', id });
      } else if (act === 'rename') {
        const row = sessionsCache.find(s => s.id === id);
        const current = row ? row.title : '';
        const next = prompt('Rename session:', current);
        if (next && next.trim() && next !== current) {
          vscode.postMessage({ type: 'session.rename', id, title: next.trim() });
        }
      }
      return;
    }
    const itemEl = e.target.closest('.sp-item[data-id]');
    if (itemEl) {
      const id = itemEl.dataset.id;
      if (id && id !== activeSessionId) {
        vscode.postMessage({ type: 'session.switch', id });
      }
      toggleSessionPopup(false);
    }
  });

  function doSend() {
    const text = input.value.trim();
    if (!text) return;
    if (streaming) return;
    streaming = true;
    sendBtn.classList.add('streaming');
    sendBtn.querySelector('.send-ico').textContent = '\u25A0';
    vscode.postMessage({ type: 'send', text });
    input.value = '';
    autoGrow();
    if (typeof hideMentionPopup === 'function') hideMentionPopup();
    if (typeof renderMentionHint === 'function') renderMentionHint();
  }
  function doStop() {
    vscode.postMessage({ type: 'cancel' });
  }
  sendBtn.addEventListener('click', () => streaming ? doStop() : doSend());

  const mentionPopup = document.getElementById('mention-popup');
  const mentionHint = document.getElementById('mention-hint');
  let mentionState = null;
  let mentionReqId = 0;

  function getMentionContext() {
    const caret = input.selectionStart || 0;
    const upto = input.value.slice(0, caret);
    const m = upto.match(/(^|\\s)@([^\\s@]*)$/);
    if (!m) return null;
    const start = caret - m[2].length - 1;
    const query = m[2];
    // Always ask the backend for BOTH files and symbols. The old heuristic
    // (query contains / or . => file, else symbol) meant a plain "@bug"
    // returned no file matches even though buggy.ts existed. "any" = return
    // both kinds merged.
    return { start, query, kind: 'any' };
  }

  function hideMentionPopup() {
    mentionState = null;
    mentionPopup.classList.remove('visible');
    mentionPopup.innerHTML = '';
  }

  function renderMentionPopup(items) {
    if (!mentionState) return;
    mentionState.items = items;
    if (items.length === 0) {
      mentionPopup.innerHTML = '<div class="mention-empty">No matches. Type more or Esc to cancel.</div>';
      mentionPopup.classList.add('visible');
      return;
    }
    mentionState.active = Math.min(mentionState.active, items.length - 1);
    if (mentionState.active < 0) mentionState.active = 0;
    const iconFor = k => k === 'file' ? '\u{1F4C4}' : k === 'symbol' ? '{}' : k === 'workspace' ? '#' : k === 'selection' ? '\u2702' : '\u00B7';
    mentionPopup.innerHTML = items.map((it, i) =>
      '<div class="mention-item' + (i === mentionState.active ? ' active' : '') + '" data-idx="' + i + '">'
      + '<span class="m-icon ico">' + iconFor(it.kind) + '</span>'
      + '<span class="m-label">' + escapeHtml(it.label) + '</span>'
      + (it.detail ? '<span class="m-detail">' + escapeHtml(it.detail) + '</span>' : '')
      + '</div>'
    ).join('');
    mentionPopup.classList.add('visible');
    mentionPopup.querySelectorAll('.mention-item').forEach(el => {
      el.addEventListener('mousedown', ev => {
        ev.preventDefault();
        const idx = Number(el.dataset.idx);
        commitMention(idx);
      });
    });
    const activeEl = mentionPopup.querySelector('.mention-item.active');
    if (activeEl) activeEl.scrollIntoView({ block: 'nearest' });
  }

  function requestMentionResults() {
    if (!mentionState) return;
    const reqId = ++mentionReqId;
    const { kind, query } = mentionState;
    vscode.postMessage({ type: 'mentionQuery', kind, query, reqId });
  }

  function commitMention(idx) {
    if (!mentionState || !mentionState.items || !mentionState.items[idx]) return;
    const item = mentionState.items[idx];
    const before = input.value.slice(0, mentionState.start);
    const after = input.value.slice(input.selectionStart || 0);
    const insert = item.insert + ' ';
    input.value = before + insert + after;
    const pos = before.length + insert.length;
    input.selectionStart = input.selectionEnd = pos;
    hideMentionPopup();
    autoGrow();
    renderMentionHint();
    input.focus();
  }

  function renderMentionHint() {
    const raw = input.value;
    if (!raw) { mentionHint.innerHTML = ''; return; }
    const html = escapeHtml(raw).replace(/(^|\\s)(@[^\\s@]+)/g, (_m, pre, tok) =>
      pre + '<span class="mention-pill">' + tok + '</span>'
    );
    mentionHint.innerHTML = html;
    mentionHint.style.color = 'transparent';
  }

  // ---- Slash command popup ------------------------------------------------
  const slashPopup = document.getElementById('slash-popup');
  let slashState = null; // { items: [...], active: number } | null

  function getSlashContext() {
    // Only show when the input starts with "/" and the user hasn't yet typed
    // a space or newline (argsHint only appears after the name is picked).
    const v = input.value;
    if (!v.startsWith('/')) return null;
    const firstWhitespace = v.search(/\s/);
    if (firstWhitespace !== -1) return null;
    const query = v.slice(1).toLowerCase();
    // Fuzzy-ish: prefer prefix match, then substring, then character-subsequence.
    const items = SLASH_COMMANDS
      .map(c => {
        const name = c.name.toLowerCase();
        let score = -1;
        if (!query) score = 100;
        else if (name.startsWith(query)) score = 100 - (name.length - query.length);
        else if (name.includes(query)) score = 60 - (name.length - query.length);
        else {
          // subsequence
          let qi = 0;
          for (let i = 0; i < name.length && qi < query.length; i++) {
            if (name[i] === query[qi]) qi++;
          }
          if (qi === query.length) score = 30 - (name.length - query.length);
        }
        return { c, score };
      })
      .filter(x => x.score >= 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 20)
      .map(x => x.c);
    return { query, items };
  }

  function hideSlashPopup() {
    slashState = null;
    slashPopup.classList.remove('visible');
    slashPopup.innerHTML = '';
  }

  function renderSlashPopup() {
    if (!slashState) return;
    if (!slashState.items.length) {
      slashPopup.innerHTML = '<div class="slash-head">No matching command.</div>';
      slashPopup.classList.add('visible');
      return;
    }
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;' })[c]);
    slashPopup.innerHTML = '<div class="slash-head">Slash commands \u2014 Enter to insert, Esc to cancel</div>' +
      slashState.items.map((c, i) =>
        '<div class="slash-item' + (i === slashState.active ? ' active' : '') + '" data-i="' + i + '">' +
          '<span class="s-name">/' + esc(c.name) + '</span>' +
          '<span class="s-desc">' + esc(c.description) + '</span>' +
          (c.argsHint ? '<span class="s-args">' + esc(c.argsHint) + '</span>' : '') +
        '</div>'
      ).join('');
    slashPopup.classList.add('visible');
    slashPopup.querySelectorAll('.slash-item').forEach((el) => {
      el.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        const i = parseInt(el.getAttribute('data-i') || '0', 10);
        commitSlash(i);
      });
    });
  }

  function commitSlash(i) {
    if (!slashState || !slashState.items[i]) return;
    const cmd = slashState.items[i];
    input.value = '/' + cmd.name + ' ';
    hideSlashPopup();
    input.focus();
    // Place caret at end
    input.setSelectionRange(input.value.length, input.value.length);
    // Let estimator + grow react
    input.dispatchEvent(new Event('input'));
  }

  input.addEventListener('input', () => {
    renderMentionHint();
    // Mention popup takes priority (@ in the middle of a line).
    const ctx = getMentionContext();
    if (ctx) {
      hideSlashPopup();
      mentionState = { ...ctx, items: [], active: 0 };
      requestMentionResults();
      return;
    }
    hideMentionPopup();

    // Slash popup only when input starts with "/".
    const sctx = getSlashContext();
    if (sctx) {
      slashState = { ...sctx, active: 0 };
      renderSlashPopup();
    } else {
      hideSlashPopup();
    }
  });

  input.addEventListener('click', () => {
    const ctx = getMentionContext();
    if (!ctx) hideMentionPopup();
    const sctx = getSlashContext();
    if (!sctx) hideSlashPopup();
  });

  input.addEventListener('keydown', e => {
    if (slashState && slashPopup.classList.contains('visible')) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        slashState.active = Math.min((slashState.items.length || 1) - 1, slashState.active + 1);
        renderSlashPopup();
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        slashState.active = Math.max(0, slashState.active - 1);
        renderSlashPopup();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        hideSlashPopup();
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        if (slashState.items && slashState.items.length > 0) {
          e.preventDefault();
          commitSlash(slashState.active);
          return;
        }
      }
    }
    if (mentionState && mentionPopup.classList.contains('visible')) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        mentionState.active = Math.min((mentionState.items.length || 1) - 1, mentionState.active + 1);
        renderMentionPopup(mentionState.items);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        mentionState.active = Math.max(0, mentionState.active - 1);
        renderMentionPopup(mentionState.items);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        hideMentionPopup();
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        if (mentionState.items && mentionState.items.length > 0) {
          e.preventDefault();
          commitMention(mentionState.active);
          return;
        }
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      doSend();
      return;
    }
    // VS Code's webview host swallows Ctrl/Cmd+A, +C, +V, +X, +Z, +Y at the
    // parent iframe level — stopPropagation here lets the textarea's native
    // behavior handle them inside the input.
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.shiftKey && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'a' || k === 'c' || k === 'v' || k === 'x' || k === 'z' || k === 'y') {
        e.stopPropagation();
      }
    }
  });

  document.getElementById('btnNew').addEventListener('click', () => {
    vscode.postMessage({ type: 'session.new' });
  });
  document.getElementById('btnRewind').addEventListener('click', () => {
    vscode.postMessage({ type: 'rewind' });
  });
  document.getElementById('btnAccount').addEventListener('click', () => {
    vscode.postMessage({ type: 'account.click' });
  });
  document.getElementById('btnSettings').addEventListener('click', () => {
    vscode.postMessage({ type: 'openSettings' });
  });
  document.getElementById('btnMaximize').addEventListener('click', () => {
    vscode.postMessage({ type: 'openSettings' });
  });
  providerPill.addEventListener('click', () => vscode.postMessage({ type: 'selectProvider' }));
  modelPicker.addEventListener('click', () => vscode.postMessage({ type: 'selectModel' }));
  if (profilePill) profilePill.addEventListener('click', () => vscode.postMessage({ type: 'selectProfile' }));

  // Map codicon id -> unicode emoji used in the pill. The webview does not
  // load the codicon font, so we substitute an approximate glyph. 'auto' and
  // unknown ids fall back to a generic badge.
  var PROFILE_GLYPHS = {
    'symbol-misc': '\u{2728}',       // sparkle
    'unlock': '\u{1F511}',            // key (permissive)
    'type-hierarchy': '\u{1F3DB}',    // classical building (architect)
    'debug': '\u{1F41E}',             // bug
    'beaker': '\u{2697}',             // alembic
    'symbol-method': '\u{1F527}',     // wrench (refactor)
    'book': '\u{1F4D6}',              // open book
    'shield': '\u{1F6E1}',            // shield
    'file-binary': '\u{1F50D}',       // magnifying glass (RE)
    'chip': '\u{1F4BE}',              // floppy / chip
    'sync': '\u{1F504}',              // circular arrows (auto)
    'person': '\u{1F464}'
  };

  document.querySelectorAll('.suggest-card').forEach(card => {
    card.addEventListener('click', () => {
      input.value = card.dataset.prompt || '';
      autoGrow();
      input.focus();
    });
  });

  const showAllCommands = document.getElementById('showAllCommands');
  if (showAllCommands) {
    showAllCommands.addEventListener('click', (e) => {
      e.preventDefault();
      vscode.postMessage({ type: 'showAllCommands' });
    });
  }
  const showShortcuts = document.getElementById('showShortcuts');
  if (showShortcuts) {
    showShortcuts.addEventListener('click', (e) => {
      e.preventDefault();
      vscode.postMessage({ type: 'showShortcuts' });
    });
  }

  document.querySelectorAll('#onboarding .provider-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      vscode.postMessage({ type: 'setApiKey', provider: btn.dataset.provider });
    });
  });

  log.addEventListener('click', e => {
    const t = e.target;
    if (!(t && t.matches)) return;
    // Diagram toolbar (zoom / export) — handled before the code-wrap path so
    // the toolbar buttons take priority over the enclosing code block.
    if (t.matches('[data-dg]')) {
      const dg = t.closest && t.closest('.diagram-preview');
      if (dg) diagramClick(dg, t.getAttribute('data-dg'));
      return;
    }
    const wrap = t.closest && t.closest('.code-wrap');
    if (!wrap) return;
    const pre = wrap.querySelector('pre');
    if (!pre) return;
    const text = pre.textContent || '';
    const lang = wrap.getAttribute('data-lang') || 'text';

    if (t.matches('[data-copy]')) {
      navigator.clipboard?.writeText(text);
      const prev = t.textContent;
      t.textContent = 'Copied!';
      setTimeout(() => { t.textContent = prev; }, 1200);
    } else if (t.matches('[data-copy-file]')) {
      vscode.postMessage({ type: 'artifact.saveToFile', code: text, lang: lang });
    } else if (t.matches('[data-preview]')) {
      vscode.postMessage({ type: 'artifact.preview', code: text, lang: lang });
    } else if (t.matches('[data-share]')) {
      vscode.postMessage({ type: 'artifact.share', code: text, lang: lang });
    }
  });

  window.addEventListener('message', evt => {
    const m = evt.data;
    if (m.type === 'user') addUser(m.text);
    else if (m.type === 'assistant_start') startAssistant();
    else if (m.type === 'assistant_chunk') appendAssistantChunk(m.text);
    else if (m.type === 'assistant_done') finishAssistant();
    else if (m.type === 'tool_start') startTool(m.toolName, m.args);
    else if (m.type === 'tool_end') finishTool(m.toolName, m.result, false);
    else if (m.type === 'approval_request') renderApprovalCard(m.requestId, m.toolName, m.args);
    else if (m.type === 'mentionResults') {
      if (mentionState) renderMentionPopup(m.items || []);
    }
    else if (m.type === 'error') addError(m.text);
    else if (m.type === 'cleared') {
      log.querySelectorAll('.msg, .tool-card, .approval-card').forEach(el => el.remove());
      messageCount = 0;
      approxTokens = 0;
      updateTokens();
      finishAssistant();
      refreshEmptyStates();
      updateRewindEnabled();
    }
    else if (m.type === 'rewind_restore') {
      if (input && typeof m.text === 'string') {
        input.value = m.text;
        input.focus();
        autoGrow();
      }
    }
    else if (m.type === 'account.state') {
      const pill = document.getElementById('btnAccount');
      const label = document.getElementById('accountLabel');
      if (pill && label) {
        if (m.signedIn) {
          const name = m.displayName || (m.email ? m.email.split('@')[0] : 'signed in');
          label.textContent = name;
          pill.classList.add('signed-in');
          pill.title = 'Signed in as ' + (m.email || '') + ' (' + (m.plan || 'free') + ') — click for account actions';
        } else {
          label.textContent = 'Sign in';
          pill.classList.remove('signed-in');
          pill.title = 'Sign in to your Hypex account — sync usage across devices';
        }
      }
      // Low-credits warning banner (only relevant when Hypex Managed is selected)
      let bannerEl = document.getElementById('hypex-low-credits-banner');
      if (m.signedIn && typeof m.creditsCents === 'number' && m.creditsCents < 100) {
        const cfg_providerId = document.querySelector('#providerPill')?.dataset?.provider;
        if (!bannerEl) {
          bannerEl = document.createElement('div');
          bannerEl.id = 'hypex-low-credits-banner';
          bannerEl.style.cssText = 'background:#92400e22;border:1px solid #f59e0b44;border-radius:8px;color:#fbbf24;font-size:11px;padding:8px 12px;margin:8px 8px 0;display:flex;align-items:center;gap:8px';
          const msg = document.createElement('span');
          msg.textContent = '\u26A0 Hypex Managed credits low ($' + (m.creditsCents / 100).toFixed(2) + ' remaining). ';
          const link = document.createElement('a');
          link.textContent = 'Top up \u2192';
          link.href = 'https://hypex.pages.dev/account';
          link.style.cssText = 'color:#fbbf24;text-decoration:underline;cursor:pointer';
          link.onclick = (e) => { e.preventDefault(); vscode.postMessage({ type: 'openUrl', url: 'https://hypex.pages.dev/account' }); };
          bannerEl.appendChild(msg);
          bannerEl.appendChild(link);
          const chat = document.getElementById('messages');
          chat?.parentElement?.insertBefore(bannerEl, chat);
        }
        bannerEl.style.display = 'flex';
      } else if (bannerEl) {
        bannerEl.style.display = 'none';
      }
    }
    else if (m.type === 'state') {
      hasKey = !!m.hasKey;
      const isCli = m.providerId === 'claude-cli';
      providerLabel.textContent = isCli
        ? m.providerLabel
        : m.providerLabel + (m.model ? ' \u00B7 ' + m.model : '');
      modelName.textContent = m.model || m.providerLabel;
      providerPill.classList.toggle('warn', !hasKey);
      providerPill.title = hasKey ? 'Switch provider (Anthropic, OpenAI, Grok, OpenRouter, Ollama local)' : 'No API key set. Click to configure.';
      const cliBadge = document.getElementById('cliBadge');
      if (cliBadge) cliBadge.style.display = isCli ? 'inline-block' : 'none';
      activeSessionId = m.sessionId || null;
      sessionTitle.textContent = m.sessionTitle || 'New chat';
      if (profilePill && profileLabel && profileIconEl) {
        var glyph = PROFILE_GLYPHS[m.profileIcon] || '\u{1F3AD}';
        profileIconEl.textContent = glyph;
        profileLabel.textContent = m.agentMode === 'auto' ? 'Auto' : (m.profileName || 'Default');
        profilePill.classList.toggle('auto', m.agentMode === 'auto');
        profilePill.title = m.agentMode === 'auto'
          ? 'Auto mode: profile picked per message (Ctrl+Alt+B to switch)'
          : 'Profile: ' + (m.profileName || 'Default') + ' (Ctrl+Alt+B to switch)';
      }
      refreshEmptyStates();
    }
    else if (m.type === 'profile') {
      // Live update from the agent: show the actual profile for this turn and,
      // if auto-mode fired a switch, drop a one-line chip in the log.
      if (profilePill && profileLabel && profileIconEl) {
        var g = PROFILE_GLYPHS[m.profileIcon] || '\u{1F3AD}';
        profileIconEl.textContent = g;
        profileLabel.textContent = m.profileName || 'Default';
      }
      if (m.autoSwitched) {
        var chip = document.createElement('div');
        chip.className = 'profile-switch-chip';
        chip.textContent = '\u2192 switched to ' + (m.profileName || m.profileId) + ' profile';
        log.appendChild(chip);
        scrollIfSticky();
      }
    }
    else if (m.type === 'estimate') {
      if (costEstimate) costEstimate.textContent = m.estimate || '';
    }
    else if (m.type === 'usage') {
      if (currentAssistantBubble) {
        const label = document.createElement('div');
        label.className = 'turn-cost';
        const parts = [];
        parts.push(m.cost > 0 ? ('$' + Number(m.cost).toFixed(m.cost < 0.01 ? 4 : m.cost < 1 ? 3 : 2)) : 'free');
        parts.push((m.inputTokens || 0) + ' in / ' + (m.outputTokens || 0) + ' out' + (m.cachedTokens ? ' (' + m.cachedTokens + ' cached)' : ''));
        label.textContent = parts.join(' \u00B7 ');
        currentAssistantBubble.appendChild(label);
      }
    }
    else if (m.type === 'sessions') {
      activeSessionId = m.activeId || activeSessionId;
      sessionsCache = m.items || [];
      if (sessionPopup.classList.contains('visible')) renderSessionPopup();
    }
  });

  vscode.postMessage({ type: 'ready' });
  refreshEmptyStates();
  autoGrow();
  input.focus();
})();
</script>
</body>
</html>`;
	}
}

function getNonce(): string {
	const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
	let out = '';
	for (let i = 0; i < 32; i++) {
		out += chars.charAt(Math.floor(Math.random() * chars.length));
	}
	return out;
}
