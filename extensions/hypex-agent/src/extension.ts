/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { performance } from 'perf_hooks';
import { HypexChatViewProvider } from './webview/chatPanel';
import { initPerf, mark, showPerfMetrics } from './perf';
import { initCostTracker } from './costTracker';
import { AccountManager } from './account';
import { formatUSD } from './pricing';
import { showWelcomePanel } from './welcomePanel';
import { showManifesto } from './manifesto';
import { maybeShowTourOnFirstLaunch, showInteractiveTour } from './interactiveTour';
import { maybePromptRecommendedExtensions } from './recommendedExtensions';
import { showSettingsPanel } from './settingsPanel';
import { openDocsCommand } from './docs';
import { showFeaturedPanel } from './featuredExtensions';
import { DiscoverabilityTreeProvider } from './discoverability';
import { getApiKey, setApiKey, exportKeysToFile } from './keyManager';

// NOTE on imports:
// Only the chat webview (critical-path) and the perf module (lightweight, used
// throughout) are imported eagerly. Everything else is dynamically imported on
// first use to keep activation cheap.

const PROVIDER_LABELS: Record<string, string> = {
	anthropic: 'Claude',
	openai: 'OpenAI',
	openrouter: 'OpenRouter',
	xai: 'Grok',
	ollama: 'Ollama',
	'claude-cli': 'Claude Code CLI',
	'hypex-managed': 'Hypex'
};

type CommandFn = (...args: unknown[]) => unknown;

export function activate(context: vscode.ExtensionContext): void {
	const tHi = performance.now();
	const t0 = Date.now();
	initPerf(context);

	// === FAST PATH: view + command registration only. ===
	const chatProvider = new HypexChatViewProvider(context);
	context.subscriptions.push(
		vscode.window.registerWebviewViewProvider(HypexChatViewProvider.viewType, chatProvider)
	);

	// Status bar items. Priority order (left-to-right when positive & same
	// alignment): Provider (100), Profile (99), Costs (98), Checkpoints (97),
	// MCP (96), Skills (95), Ghost (94).
	const statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
	statusItem.command = 'hypex-agent.selectProvider';
	context.subscriptions.push(statusItem);

	const profileStatusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
	profileStatusItem.command = 'hypex-agent.profile.pick';
	context.subscriptions.push(profileStatusItem);

	// === Cost tracker (cheap, needs to fire early so usage events are captured). ===
	const costTracker = initCostTracker(context);

	// === Account (signed-in user). Optional — IDE works BYOK without any
	// account. Surfaces as a status bar item and a few commands. ===
	const accountManager = new AccountManager(context);
	context.subscriptions.push(accountManager);

	const accountStatusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
	accountStatusItem.command = 'hypex-agent.account.show';
	context.subscriptions.push(accountStatusItem);

	async function refreshAccountStatus(): Promise<void> {
		const state = await accountManager.getState();
		if (state.signedIn) {
			const label = state.displayName || state.email || 'signed in';
			accountStatusItem.text = `$(account) ${label}`;
			accountStatusItem.tooltip = new vscode.MarkdownString(
				`**Hypex account**\n\n${state.email}\nPlan: ${state.plan ?? 'free'}\n\nClick to view your account.`
			);
		} else {
			accountStatusItem.text = '$(sign-in) Sign in';
			accountStatusItem.tooltip = 'Sign in to your Hypex account (optional — BYOK works without one).';
		}
		accountStatusItem.show();
	}
	void refreshAccountStatus();
	context.subscriptions.push(accountManager.onDidChange(() => void refreshAccountStatus()));

	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.account.signIn', () => accountManager.signIn())
	);
	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.account.signOut', () => accountManager.signOut())
	);
	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.account.show', () => accountManager.showAccount())
	);
	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.account.refresh', () => accountManager.refreshFromServer())
	);

	// Dispatcher for the chat-header account pill: route based on current
	// signed-in state so a single control handles both flows.
	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.account.click', async () => {
			const state = await accountManager.getState();
			if (state.signedIn) {
				const pick = await vscode.window.showInformationMessage(
					`Signed in as ${state.email}. Plan: ${state.plan ?? 'free'}.`,
					'Open account page',
					'Sign out',
					'Cancel'
				);
				if (pick === 'Open account page') await accountManager.showAccount();
				else if (pick === 'Sign out') await accountManager.signOut();
			} else {
				await accountManager.signIn();
			}
		})
	);

	// Push account state into the chat webview so the pill updates label
	// and style. Fires on activation + on every onDidChange.
	const pushAccountToChat = async () => {
		const state = await accountManager.getState();
		try {
			// Include credit balance so the chat panel can show a low-credits warning
			// when Hypex Managed is active. Best-effort — falls back gracefully.
			let creditsCents: number | undefined;
			if (state.signedIn) {
				const billing = await accountManager.fetchBillingStatus().catch(() => undefined);
				creditsCents = billing?.creditsCents;
			}
			chatProvider.postAccountState({ ...state, creditsCents });
		} catch {
			// webview not mounted yet — next onDidChange will retry
		}
	};
	context.subscriptions.push(accountManager.onDidChange(() => void pushAccountToChat()));
	setTimeout(() => { void pushAccountToChat(); }, 500);

	// hypex://auth?token=...&email=... deep link from the sign-in page.
	context.subscriptions.push(
		vscode.window.registerUriHandler({
			handleUri: (uri) => {
				if (uri.path === '/auth' || uri.authority === 'auth') {
					void accountManager.handleAuthUri(uri);
				}
			}
		})
	);

	// Best-effort token refresh at startup so /account/me bumps lastSeen.
	setTimeout(() => { void accountManager.refreshFromServer(); }, 2500);

	// Forward every recorded LLM call to the account backend. The sink does
	// nothing when the user is anonymous and swallows network errors so it
	// never blocks local cost accounting.
	costTracker.setUsageSink(ev => accountManager.recordUsage(ev));

	const costStatusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 98);
	costStatusItem.command = 'hypex-agent.costs.show';
	context.subscriptions.push(costStatusItem);

	const checkpointsStatusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 97);
	checkpointsStatusItem.command = 'hypex-agent.checkpoint.openTimeline';
	checkpointsStatusItem.tooltip = 'Open Hypex checkpoint timeline';
	context.subscriptions.push(checkpointsStatusItem);

	const mcpStatusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 96);
	mcpStatusItem.command = 'hypex-agent.mcp.marketplace';
	context.subscriptions.push(mcpStatusItem);

	const skillsStatusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 95);
	skillsStatusItem.command = 'hypex-agent.skills.list';
	context.subscriptions.push(skillsStatusItem);

	const ghostStatusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 94);
	ghostStatusItem.command = 'hypex-agent.toggleGhost';
	context.subscriptions.push(ghostStatusItem);

	function refreshCostStatus(): void {
		const cfg = vscode.workspace.getConfiguration('hypex');
		if (!cfg.get<boolean>('costs.enabled', true)) {
			costStatusItem.hide();
			return;
		}
		const today = costTracker.getToday();
		const budget = cfg.get<number>('costs.dailyBudget', 10);
		costStatusItem.text = `$(credit-card) ${formatUSD(today.cost)} today`;
		const tooltip = new vscode.MarkdownString(
			`**Hypex cost tracking**\n\n`
			+ `Today: ${formatUSD(today.cost)}`
			+ (budget > 0 ? ` / $${budget.toFixed(2)}` : '')
			+ `\n\nCalls: ${today.calls}\nTokens: ${today.tokens}\n\nClick to view the full report.`
		);
		costStatusItem.tooltip = tooltip;
		if (budget > 0 && today.cost >= budget) {
			costStatusItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
		} else {
			costStatusItem.backgroundColor = undefined;
		}
		costStatusItem.show();
	}
	refreshCostStatus();
	context.subscriptions.push(costTracker.onCostUpdate(() => refreshCostStatus()));

	async function refreshStatusBar(): Promise<void> {
		const cfg = vscode.workspace.getConfiguration('hypex');
		const providerId = cfg.get<string>('provider', 'anthropic');
		const model = cfg.get<string>('model', 'claude-sonnet-4-6');
		const label = PROVIDER_LABELS[providerId] ?? providerId;
		const hasKey = (providerId === 'ollama' || providerId === 'claude-cli')
			? true
			: providerId === 'hypex-managed'
				? !!(await context.secrets.get('hypex.account.session'))
				: !!(await getApiKey(context, providerId));
		// Avoid double-labeling (e.g. "Hypex: Claude claude-sonnet-4-6").
		// If the model id already carries the provider prefix (claude-*, grok-*, gpt-*),
		// show just the model. Otherwise show "${label}: ${model}".
		const providerInModel = /^(claude|grok|gpt|gemma|qwen|phi|llama|deepseek)[-_]/i.test(model);
		const display = providerInModel ? model : `${label}: ${model}`;
		statusItem.text = `$(sparkle) Hypex \u00b7 ${display}`;
		if (hasKey) {
			statusItem.tooltip = new vscode.MarkdownString(`**Hypex Agent**\n\nProvider: ${label}\nModel: ${model}\n\nClick to change provider.`);
			statusItem.color = undefined;
			statusItem.backgroundColor = undefined;
		} else {
			statusItem.tooltip = new vscode.MarkdownString(`**Hypex Agent**\n\nNo API key set for ${label}. Click to configure.`);
			statusItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
		}
		statusItem.show();

		const ghostOn = cfg.get<boolean>('ghost.enabled', true);
		ghostStatusItem.text = ghostOn ? '$(sparkle-filled) Ghost on' : '$(circle-slash) Ghost off';
		ghostStatusItem.tooltip = ghostOn
			? 'Hypex Ghost is ON. Click to disable inline completions.'
			: 'Hypex Ghost is OFF. Click to enable inline completions.';
		ghostStatusItem.show();

		// Profile status: show the currently-selected agent profile (or "Auto").
		try {
			const agentMode = cfg.get<string>('agent.mode', 'manual');
			if (agentMode === 'auto') {
				profileStatusItem.text = '$(sync) Auto profile';
				profileStatusItem.tooltip = 'Hypex agent mode: Auto (profile picked per message). Click to switch profile.';
			} else {
				const { getProfileById, getDefaultProfile } = await import('./agent/profiles');
				const configured = cfg.get<string>('agent.profile', 'default');
				const prof = getProfileById(configured) ?? getDefaultProfile();
				profileStatusItem.text = `$(${prof.icon}) ${prof.name}`;
				profileStatusItem.tooltip = new vscode.MarkdownString(`**Hypex profile**\n\n${prof.name} — ${prof.description}\n\nClick to change.`);
			}
			profileStatusItem.show();
		} catch {
			// Profile load failed — show a degraded label instead of hiding
			// entirely so the user knows something is off and can click to fix.
			profileStatusItem.text = '$(question) Profile';
			profileStatusItem.tooltip = 'Hypex: profile load failed — click to pick one.';
			profileStatusItem.show();
		}
	}

	// Cache the list of checkpoints + invalidate on save/create/rewind. This
	// keeps the status-bar refresh from shelling out to `git log` on every save.
	let checkpointsCountCache: { count: number; at: number } | undefined;
	const CHECKPOINTS_CACHE_TTL_MS = 5000;

	async function refreshCheckpointsStatus(force = false): Promise<void> {
		try {
			const now = Date.now();
			if (!force && checkpointsCountCache && (now - checkpointsCountCache.at) < CHECKPOINTS_CACHE_TTL_MS) {
				const c = checkpointsCountCache.count;
				checkpointsStatusItem.text = `$(history) ${c} checkpoint${c === 1 ? '' : 's'}`;
				checkpointsStatusItem.show();
				return;
			}
			const { ensureCheckpointManagerInitialized } = await import('./checkpoints');
			const mgr = await ensureCheckpointManagerInitialized();
			if (!mgr) {
				checkpointsStatusItem.hide();
				return;
			}
			const list = await mgr.listCheckpoints(500);
			checkpointsCountCache = { count: list.length, at: Date.now() };
			checkpointsStatusItem.text = `$(history) ${list.length} checkpoint${list.length === 1 ? '' : 's'}`;
			checkpointsStatusItem.show();
		} catch {
			checkpointsStatusItem.hide();
		}
	}

	function invalidateCheckpointsCache(): void {
		checkpointsCountCache = undefined;
	}

	void refreshStatusBar();

	context.subscriptions.push(
		vscode.workspace.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration('hypex')) {
				void refreshStatusBar();
				refreshCostStatus();
				void refreshPinsStatus();
			}
			// Reset budget alert flags when the user switches provider or model
			// so the warning fires fresh on the new cost profile.
			if (e.affectsConfiguration('hypex.provider') || e.affectsConfiguration('hypex.model')) {
				costTracker.resetBudgetAlerts();
			}
		})
	);

	// Single save listener that debounces checkpoint-status refresh and the
	// checkpoints panel notifyChanged. The panel reference is set in
	// initServices.
	let saveDebounce: NodeJS.Timeout | undefined;
	context.subscriptions.push(
		vscode.workspace.onDidSaveTextDocument(() => {
			invalidateCheckpointsCache();
			if (saveDebounce) clearTimeout(saveDebounce);
			saveDebounce = setTimeout(() => {
				void refreshCheckpointsStatus();
				_checkpointsProviderRef?.notifyChanged();
			}, 250);
		})
	);

	// === Helper: register a command whose implementation is lazy-loaded. ===
	function registerLazyCommand(name: string, loader: () => Promise<CommandFn>): void {
		context.subscriptions.push(
			vscode.commands.registerCommand(name, async (...args: unknown[]) => {
				const fn = await loader();
				return fn(...args);
			})
		);
	}

	// === Eager commands (cheap, no heavy module load). ===
	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.focus', async () => {
			await vscode.commands.executeCommand('hypex-agent.chat.focus');
		})
	);

	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.setApiKey', async () => {
			const cfg = vscode.workspace.getConfiguration('hypex');
			const providerId = cfg.get<string>('provider', 'anthropic');
			const key = await vscode.window.showInputBox({
				title: `Set ${providerId} API key`,
				prompt: 'Stored securely in OS secret store. Never sent to Hypex servers.',
				password: true,
				ignoreFocusOut: true
			});
			if (key && key.trim()) {
				await setApiKey(context, providerId, key.trim());
				vscode.window.showInformationMessage(`Hypex: ${providerId} key saved.`);
				await refreshStatusBar();
			}
		})
	);

	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.exportKeysToFile', async () => {
			const confirm = await vscode.window.showWarningMessage(
				'This will write your API keys in plaintext to ~/.hypex/keys.json (chmod 600). Copy that file to SSH remotes so Hypex can find your keys there. Continue?',
				{ modal: true },
				'Export'
			);
			if (confirm !== 'Export') {
				return;
			}
			try {
				const n = await exportKeysToFile(context);
				vscode.window.showInformationMessage(
					`Hypex: ${n} key(s) exported to ~/.hypex/keys.json. Copy this file to your SSH remote's home directory.`
				);
			} catch (e) {
				vscode.window.showErrorMessage(`Hypex: Export failed — ${(e as Error).message}`);
			}
		})
	);

	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.selectProvider', async () => {
			const pick = await vscode.window.showQuickPick(
				[
					{ label: '✦ Hypex Managed', description: 'Sign in — no API key needed, Claude via Hypex credits', value: 'hypex-managed' },
					{ label: 'Anthropic', description: 'Claude Opus / Sonnet / Haiku (BYOK)', value: 'anthropic' },
					{ label: 'OpenAI', description: 'GPT-5 / GPT-4o (BYOK)', value: 'openai' },
					{ label: 'OpenRouter', description: 'Qwen3-Coder / DeepSeek / GLM / Kimi / many more (BYOK)', value: 'openrouter' },
					{ label: 'xAI (Grok)', description: 'grok-4 / grok-4-fast-reasoning (BYOK)', value: 'xai' },
					{ label: 'Ollama', description: 'Local models — no API key, no internet', value: 'ollama' },
					{ label: 'Claude Code CLI', description: 'Uses your Claude Max subscription (requires `claude` installed)', value: 'claude-cli' }
				],
				{ title: 'Select Hypex model provider' }
			);
			if (pick) {
				const cfg = vscode.workspace.getConfiguration('hypex');
				const prevModel = cfg.get<string>('model', '');
				await cfg.update('provider', pick.value, vscode.ConfigurationTarget.Global);

				// Auto-reset model if the previous one is not valid for the
				// new provider. Prevents the "provider says xAI but model is
				// claude-sonnet-4-6" mismatch that surfaced as silent 404s /
				// "Unknown model" errors on the next turn.
				const defaults: Record<string, string> = {
					'hypex-managed': 'claude-sonnet-4-6',
					anthropic: 'claude-sonnet-4-6',
					openai: 'gpt-5',
					openrouter: 'qwen/qwen3-coder',
					xai: 'grok-4-fast-reasoning',
					ollama: cfg.get<string>('model.ollamaDefault', 'gemma3:4b'),
					'claude-cli': 'claude-sonnet-4-6'
				};
				const looksRight = (p: string, m: string): boolean => {
					if (!m) return false;
					if (p === 'anthropic' || p === 'claude-cli' || p === 'hypex-managed') return m.startsWith('claude-');
					if (p === 'openai') return m.startsWith('gpt-');
					if (p === 'xai') return m.startsWith('grok-');
					if (p === 'openrouter') return m.includes('/');
					return true;
				};
				if (!looksRight(pick.value, prevModel) && defaults[pick.value]) {
					await cfg.update('model', defaults[pick.value], vscode.ConfigurationTarget.Global);
				}

				if (pick.value === 'claude-cli') {
					void verifyClaudeCliInstalled();
				}
				vscode.window.showInformationMessage(`Hypex: provider set to ${pick.label}. Model: ${cfg.get<string>('model', '(none)')}.`);
				await refreshStatusBar();
			}
		})
	);

	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.toggleGhost', async () => {
			const cfg = vscode.workspace.getConfiguration('hypex');
			const current = cfg.get<boolean>('ghost.enabled', true);
			await cfg.update('ghost.enabled', !current, vscode.ConfigurationTarget.Global);
			vscode.window.showInformationMessage(`Hypex Ghost: ${!current ? 'enabled' : 'disabled'}.`);
		})
	);

	// Three-way run-mode status bar: Plan → Approve → Auto (cycles on click).
	// Plan  = agent proposes a plan, tool calls blocked until user types /approve.
	// Approve = default; tools outside autoApproveTools prompt for approval.
	// Auto  = every tool call runs without asking.
	const autoModeStatusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 93);
	function getRunMode(): 'plan' | 'approve' | 'auto' {
		const cfg = vscode.workspace.getConfiguration('hypex');
		if (cfg.get<boolean>('agent.planMode', false)) return 'plan';
		if (cfg.get<boolean>('agent.fullAutoMode', false)) return 'auto';
		return 'approve';
	}
	function refreshAutoModeStatus() {
		const mode = getRunMode();
		if (mode === 'plan') {
			autoModeStatusItem.text = '$(checklist) Plan';
			autoModeStatusItem.tooltip = 'Plan mode — agent proposes a plan, write/edit/shell tools blocked until you approve. Click to cycle mode.';
			autoModeStatusItem.backgroundColor = new vscode.ThemeColor('statusBarItem.prominentBackground');
		} else if (mode === 'auto') {
			autoModeStatusItem.text = '$(rocket) Auto';
			autoModeStatusItem.tooltip = 'Full Auto mode — every tool call runs without approval. Click to cycle mode.';
			autoModeStatusItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
		} else {
			autoModeStatusItem.text = '$(shield) Approve';
			autoModeStatusItem.tooltip = 'Approve mode — tools outside hypex.autoApproveTools prompt for approval. Click to cycle mode.';
			autoModeStatusItem.backgroundColor = undefined;
		}
		autoModeStatusItem.command = 'hypex-agent.cycleRunMode';
		autoModeStatusItem.show();
	}
	refreshAutoModeStatus();
	context.subscriptions.push(autoModeStatusItem);
	context.subscriptions.push(
		vscode.workspace.onDidChangeConfiguration((e) => {
			if (
				e.affectsConfiguration('hypex.agent.fullAutoMode') ||
				e.affectsConfiguration('hypex.agent.planMode')
			) refreshAutoModeStatus();
		}),
		vscode.commands.registerCommand('hypex-agent.toggleFullAutoMode', async () => {
			const cfg = vscode.workspace.getConfiguration('hypex');
			const current = cfg.get<boolean>('agent.fullAutoMode', false);
			if (!current) {
				const pick = await vscode.window.showWarningMessage(
					'Turn on Full Auto Mode? Every tool call — including file writes, shell commands, and destructive ops — will run without asking.',
					{ modal: true }, 'Enable'
				);
				if (pick !== 'Enable') return;
			}
			await cfg.update('agent.fullAutoMode', !current, vscode.ConfigurationTarget.Global);
			// Clear plan mode if turning auto on (they're mutually exclusive).
			if (!current) await cfg.update('agent.planMode', false, vscode.ConfigurationTarget.Global);
			vscode.window.showInformationMessage(`Hypex Full Auto Mode: ${!current ? 'ON' : 'OFF'}.`);
		}),
		vscode.commands.registerCommand('hypex-agent.togglePlanMode', async () => {
			const cfg = vscode.workspace.getConfiguration('hypex');
			const current = cfg.get<boolean>('agent.planMode', false);
			await cfg.update('agent.planMode', !current, vscode.ConfigurationTarget.Global);
			// Plan mode overrides Auto mode; clear it.
			if (!current) await cfg.update('agent.fullAutoMode', false, vscode.ConfigurationTarget.Global);
			vscode.window.showInformationMessage(`Hypex Plan Mode: ${!current ? 'ON — agent will propose a plan before acting' : 'OFF'}.`);
		}),
		vscode.commands.registerCommand('hypex-agent.cycleRunMode', async () => {
			const cfg = vscode.workspace.getConfiguration('hypex');
			const mode = getRunMode();
			// Cycle: approve → auto → plan → approve
			if (mode === 'approve') {
				const pick = await vscode.window.showWarningMessage(
					'Switch to Full Auto Mode? Tool calls run without approval.',
					{ modal: true }, 'Enable Auto'
				);
				if (pick !== 'Enable Auto') return;
				await cfg.update('agent.fullAutoMode', true, vscode.ConfigurationTarget.Global);
				await cfg.update('agent.planMode', false, vscode.ConfigurationTarget.Global);
			} else if (mode === 'auto') {
				await cfg.update('agent.fullAutoMode', false, vscode.ConfigurationTarget.Global);
				await cfg.update('agent.planMode', true, vscode.ConfigurationTarget.Global);
			} else {
				// plan → approve
				await cfg.update('agent.planMode', false, vscode.ConfigurationTarget.Global);
				await cfg.update('agent.fullAutoMode', false, vscode.ConfigurationTarget.Global);
			}
		})
	);

	// Desktop control: enable toggle + global Ctrl+Shift+Esc panic-stop.
	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.desktop.toggle', async () => {
			const cfg = vscode.workspace.getConfiguration('hypex');
			const current = cfg.get<boolean>('desktop.enabled', false);
			if (!current) {
				const pick = await vscode.window.showWarningMessage(
					'Enable Desktop Control? Hypex will be able to move your mouse, click, and type anywhere on your primary display via the agent. Only enable this for trusted workspaces. You can panic-stop any time with Ctrl+Shift+Esc.',
					{ modal: true }, 'Enable'
				);
				if (pick !== 'Enable') return;
			}
			await cfg.update('desktop.enabled', !current, vscode.ConfigurationTarget.Global);
			vscode.window.showInformationMessage(`Hypex Desktop Control: ${!current ? 'enabled' : 'disabled'}.`);
		}),
		vscode.commands.registerCommand('hypex-agent.desktop.panicStop', async () => {
			const { setDesktopPanicStopped } = await import('./tools/desktopControl');
			setDesktopPanicStopped(true);
			vscode.window.showWarningMessage('Hypex Desktop Control panic-stopped. Send a new message in chat to resume.');
		})
	);

	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.toggleHover', async () => {
			const cfg = vscode.workspace.getConfiguration('hypex');
			const current = cfg.get<boolean>('hover.enabled', false);
			await cfg.update('hover.enabled', !current, vscode.ConfigurationTarget.Global);
			vscode.window.showInformationMessage(`Hypex Hover Explain: ${!current ? 'enabled' : 'disabled'}.`);
		})
	);

	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.showPerfMetrics', () => showPerfMetrics())
	);

	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.profile.pick', () => vscode.commands.executeCommand('hypex-agent.profile.select'))
	);

	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.profile.select', async () => {
			const { PROFILES } = await import('./agent/profiles');
			const cfg = vscode.workspace.getConfiguration('hypex');
			const current = cfg.get<string>('agent.profile', 'default');
			const mode = cfg.get<string>('agent.mode', 'manual');
			type ProfileQuickPickItem = vscode.QuickPickItem & { value?: string; toggleAuto?: boolean };
			const items: ProfileQuickPickItem[] = [
				{
					label: `$(sync) Mode: ${mode === 'auto' ? 'Auto' : 'Manual'}`,
					description: mode === 'auto' ? 'Switch to Manual (pick a profile explicitly)' : 'Switch to Auto (regex-classify each message)',
					toggleAuto: true
				},
				{ label: '', kind: vscode.QuickPickItemKind.Separator },
				...PROFILES.map(p => ({
					label: `$(${p.icon}) ${p.name}`,
					description: p.id === current ? '(current)' : undefined,
					detail: p.description,
					value: p.id
				}))
			];
			const pick = await vscode.window.showQuickPick(items, { title: 'Hypex: Select Agent Profile', placeHolder: `Current: ${current} (${mode} mode)` });
			if (!pick) return;
			if (pick.toggleAuto) {
				await cfg.update('agent.mode', mode === 'auto' ? 'manual' : 'auto', vscode.ConfigurationTarget.Global);
				vscode.window.showInformationMessage(`Hypex agent mode: ${mode === 'auto' ? 'manual' : 'auto'}.`);
				return;
			}
			if (pick.value) {
				await cfg.update('agent.profile', pick.value, vscode.ConfigurationTarget.Global);
				// Flip out of auto-mode when the user picks a profile explicitly.
				if (mode === 'auto') {
					await cfg.update('agent.mode', 'manual', vscode.ConfigurationTarget.Global);
				}
				vscode.window.showInformationMessage(`Hypex profile: ${pick.value}.`);
			}
		})
	);

	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.profile.toggleAuto', async () => {
			const cfg = vscode.workspace.getConfiguration('hypex');
			const mode = cfg.get<string>('agent.mode', 'manual');
			const next = mode === 'auto' ? 'manual' : 'auto';
			await cfg.update('agent.mode', next, vscode.ConfigurationTarget.Global);
			vscode.window.showInformationMessage(`Hypex agent mode: ${next}.`);
		})
	);

	registerLazyCommand('hypex-agent.costs.show', async () => {
		const mod = await import('./costsReport');
		return () => mod.showCostReport(context);
	});
	registerLazyCommand('hypex-agent.costs.reset', async () => {
		const mod = await import('./costsReport');
		return async () => {
			await mod.resetCostsCommand();
			refreshCostStatus();
		};
	});

	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.checkpoint.openTimeline', async () => {
			await vscode.commands.executeCommand('hypex-agent.checkpoints.focus');
		})
	);

	// === Lazy commands ===
	registerLazyCommand('hypex-agent.inlineEdit', async () => {
		const mod = await import('./inlineEdit');
		return () => mod.runInlineEdit(context);
	});

	registerLazyCommand('hypex-agent.autoFix', async () => {
		const mod = await import('./autoFix');
		return () => mod.runAutoFix(context);
	});

	registerLazyCommand('hypex-agent.selectOllamaModel', async () => {
		const mod = await import('./ollamaPicker');
		return () => mod.runOllamaPicker(refreshStatusBar);
	});

	registerLazyCommand('hypex-agent.generateTests', async () => {
		const mod = await import('./testGenerator');
		return (argUri?: unknown) => mod.runGenerateTests(context, argUri as vscode.Uri | undefined);
	});

	registerLazyCommand('hypex-agent.git.commitMessage', async () => {
		const mod = await import('./gitAssistant');
		return () => mod.runCommitMessage(context);
	});
	registerLazyCommand('hypex-agent.git.prDescription', async () => {
		const mod = await import('./gitAssistant');
		return () => mod.runPrDescription(context);
	});
	registerLazyCommand('hypex-agent.git.branchName', async () => {
		const mod = await import('./gitAssistant');
		return () => mod.runBranchName(context);
	});
	registerLazyCommand('hypex-agent.git.explainDiff', async () => {
		const mod = await import('./gitAssistant');
		return () => mod.runExplainDiff(context);
	});

	// Checkpoint commands — lazy-load the manager.
	registerLazyCommand('hypex-agent.checkpoint.create', async () => {
		const mod = await import('./checkpoints');
		return async () => {
			const mgr = await mod.ensureCheckpointManagerInitialized();
			if (!mgr) {
				vscode.window.showWarningMessage('Hypex: checkpoints unavailable (no workspace, git missing, or disabled).');
				return;
			}
			const sha = await mgr.createCheckpoint('manual checkpoint');
			if (sha) {
				vscode.window.showInformationMessage(`Hypex: checkpoint created (${sha.slice(0, 7)}).`);
				invalidateCheckpointsCache();
				void refreshCheckpointsStatus(true);
				_checkpointsProviderRef?.notifyChanged();
			} else {
				vscode.window.showErrorMessage('Hypex: checkpoint failed. Check the extension host log.');
			}
		};
	});

	registerLazyCommand('hypex-agent.checkpoint.rewindLast', async () => {
		const mod = await import('./checkpoints');
		return async () => {
			const mgr = await mod.ensureCheckpointManagerInitialized();
			if (!mgr) {
				vscode.window.showWarningMessage('Hypex: checkpoints unavailable.');
				return;
			}
			const list = await mgr.listCheckpoints(5);
			const target = list[1] ?? list[0];
			if (!target) {
				vscode.window.showInformationMessage('Hypex: no checkpoint to rewind to.');
				return;
			}
			const dirty = await mgr.hasUncommittedChanges();
			const warn = dirty
				? `You have uncommitted manual changes. Rewind to ${target.sha.slice(0, 7)} (${target.label}) will overwrite them. Continue?`
				: `Rewind to ${target.sha.slice(0, 7)} (${target.label})?`;
			const pick = await vscode.window.showWarningMessage(warn, { modal: true }, 'Rewind');
			if (pick !== 'Rewind') return;
			await mgr.createCheckpoint('pre-rewind safety');
			const result = await mgr.rewind(target.sha);
			if (result.ok) {
				vscode.window.showInformationMessage(`Hypex: ${result.message}`);
			} else {
				vscode.window.showErrorMessage(`Hypex: ${result.message}`);
			}
			invalidateCheckpointsCache();
			void refreshCheckpointsStatus(true);
			_checkpointsProviderRef?.notifyChanged();
		};
	});

	// Terminal AI — lazy singleton.
	let terminalAIInstance: { explainLast(): Promise<void>; suggestCommand(): Promise<void> } | undefined;
	async function getTerminalAI() {
		if (!terminalAIInstance) {
			const mod = await import('./terminalAI');
			const instance = new mod.TerminalAI(context, chatProvider);
			context.subscriptions.push(instance);
			terminalAIInstance = instance;
		}
		return terminalAIInstance;
	}
	registerLazyCommand('hypex-agent.terminal.explainLast', async () => {
		const ai = await getTerminalAI();
		return () => ai.explainLast();
	});
	registerLazyCommand('hypex-agent.terminal.suggestCommand', async () => {
		const ai = await getTerminalAI();
		return () => ai.suggestCommand();
	});

	registerLazyCommand('hypex-agent.importClaudeCode', async () => {
		const mod = await import('./claudeCodeBridge');
		return () => mod.importClaudeCodeCommand(context, chatProvider);
	});

	// === Session commands (multi-chat management) ===
	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.session.new', async () => {
			await chatProvider.newSession();
			await vscode.commands.executeCommand('hypex-agent.focus');
		})
	);
	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.session.list', async () => {
			await chatProvider.listAndSwitch();
		})
	);
	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.session.rename', async () => {
			await chatProvider.renameCurrent();
		})
	);
	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.session.delete', async () => {
			await chatProvider.deleteCurrent();
		})
	);
	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.session.export', async () => {
			await chatProvider.exportCurrent();
		})
	);
	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.session.exportCurrent', async () => {
			await chatProvider.exportCurrent();
		})
	);
	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.session.exportAll', async () => {
			await chatProvider.exportAll();
		})
	);
	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.session.import', async () => {
			await chatProvider.importSessions();
		})
	);

	// === Shortcut overlay (Ctrl+?) ===
	registerLazyCommand('hypex-agent.shortcuts.show', async () => {
		const mod = await import('./shortcutOverlay');
		return () => mod.showShortcutOverlay(context);
	});

	// === Slash command helpers (palette entrypoints) ===
	registerLazyCommand('hypex-agent.chat.slashHelp', async () => {
		const mod = await import('./slashCommands');
		return () => mod.showSlashHelp(chatProvider);
	});
	registerLazyCommand('hypex-agent.chat.savePrompt', async () => {
		const mod = await import('./slashCommands');
		return () => mod.savePromptCommand(chatProvider);
	});

	// === MCP commands ===
	registerLazyCommand('hypex-agent.mcp.reload', async () => {
		const { getMcpRegistry } = await import('./mcp/mcpRegistry');
		return async () => {
			const reg = getMcpRegistry();
			await reg.reload();
			vscode.window.showInformationMessage('Hypex MCP: config reloaded.');
		};
	});
	registerLazyCommand('hypex-agent.mcp.showLogs', async () => {
		const { getMcpOutputChannel } = await import('./mcp/mcpClient');
		return () => {
			getMcpOutputChannel().show(true);
		};
	});
	registerLazyCommand('hypex-agent.mcp.editConfig', async () => {
		const { getMcpRegistry } = await import('./mcp/mcpRegistry');
		return async () => {
			const reg = getMcpRegistry();
			const uri = await reg.ensureConfigFileExists();
			if (uri) {
				await vscode.window.showTextDocument(uri);
			}
		};
	});
	registerLazyCommand('hypex-agent.mcp.marketplace', async () => {
		const mod = await import('./mcp/mcpMarketplace');
		return () => mod.openMcpMarketplace(context);
	});
	registerLazyCommand('hypex-agent.mcp.install', async () => {
		const mod = await import('./mcp/mcpMarketplace');
		const { MCP_CATALOG } = await import('./mcp/mcpCatalog');
		return async (arg?: unknown) => {
			let id = typeof arg === 'string' ? arg : undefined;
			if (!id) {
				const pick = await vscode.window.showQuickPick(
					MCP_CATALOG.map(e => ({
						label: `${e.icon} ${e.name}`,
						description: e.transport,
						detail: e.description,
						id: e.id
					})),
					{ title: 'Install MCP Server', placeHolder: 'Pick a server to install', matchOnDetail: true }
				);
				if (!pick) return;
				id = pick.id;
			}
			await mod.installCatalogEntry(id);
		};
	});
	registerLazyCommand('hypex-agent.mcp.uninstall', async () => {
		const mod = await import('./mcp/mcpMarketplace');
		return () => mod.uninstallInteractive();
	});

	// === Spec-driven workflow commands ===
	registerLazyCommand('hypex-agent.spec.new', async () => {
		const mod = await import('./spec/specDriven');
		return async (arg?: unknown) => {
			const desc = typeof arg === 'string' ? arg : undefined;
			await mod.startSpec(context, desc);
			_specsProviderRef?.notifyChanged();
		};
	});
	registerLazyCommand('hypex-agent.spec.open', async () => {
		const mod = await import('./spec/specDriven');
		return () => mod.openSpecCommand();
	});
	registerLazyCommand('hypex-agent.spec.implementTask', async () => {
		const mod = await import('./spec/specDriven');
		return (arg?: unknown) => mod.implementTaskCommand(
			chatProvider,
			arg as { folder: string; taskText: string } | undefined
		);
	});

	// === Context pins (always-on context injection) ===
	const pinsStatusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 96);
	pinsStatusItem.command = 'hypex-agent.pins.list';
	context.subscriptions.push(pinsStatusItem);

	async function refreshPinsStatus(): Promise<void> {
		const cfg = vscode.workspace.getConfiguration('hypex');
		if (!cfg.get<boolean>('pins.enabled', true)) {
			pinsStatusItem.hide();
			return;
		}
		try {
			const { getPinsManager } = await import('./contextPins');
			const count = getPinsManager(context).list().length;
			if (count === 0) {
				pinsStatusItem.hide();
				return;
			}
			pinsStatusItem.text = `$(pin) ${count} pinned`;
			pinsStatusItem.tooltip = new vscode.MarkdownString(
				`**Hypex context pins**\n\n${count} item(s) always included in the agent prompt.\n\nClick to manage.`
			);
			pinsStatusItem.show();
		} catch {
			pinsStatusItem.hide();
		}
	}

	// Initialize manager and wire change event → status-bar refresh.
	void (async () => {
		try {
			const { getPinsManager } = await import('./contextPins');
			const mgr = getPinsManager(context);
			context.subscriptions.push(mgr.onDidChange(() => void refreshPinsStatus()));
			void refreshPinsStatus();
		} catch (e) {
			// eslint-disable-next-line no-console
			console.warn('[hypex] pins init failed:', (e as Error).message);
		}
	})();

	registerLazyCommand('hypex-agent.pins.add', async () => {
		const mod = await import('./contextPins');
		return (arg?: unknown) => mod.addPinCommand(context, arg);
	});
	registerLazyCommand('hypex-agent.pins.addFile', async () => {
		const mod = await import('./contextPins');
		return (arg?: unknown) => mod.addFileCommand(context, arg);
	});
	registerLazyCommand('hypex-agent.pins.list', async () => {
		const mod = await import('./contextPins');
		return () => mod.listPinsCommand(context);
	});
	registerLazyCommand('hypex-agent.pins.clear', async () => {
		const mod = await import('./contextPins');
		return () => mod.clearPinsCommand(context);
	});

	// === Steering + memory commands ===
	registerLazyCommand('hypex-agent.steering.create', async () => {
		const mod = await import('./steering');
		return () => mod.createSteeringFileCommand();
	});
	registerLazyCommand('hypex-agent.memory.view', async () => {
		const mod = await import('./memory');
		return () => mod.viewMemoryCommand();
	});
	registerLazyCommand('hypex-agent.memory.clear', async () => {
		const mod = await import('./memory');
		return () => mod.clearMemoryCommand();
	});

	// Initialize steering watcher in the background.
	void (async () => {
		try {
			const mod = await import('./steering');
			await mod.initSteering(context);
		} catch (e) {
			// eslint-disable-next-line no-console
			console.warn('[hypex] steering init failed:', (e as Error).message);
		}
	})();

	// Initialize skills (watches .hypex/skills/*/SKILL.md + user-level).
	void (async () => {
		try {
			const mod = await import('./skills');
			const mgr = await mod.initSkills(context);
			const treeProvider = new mod.SkillsTreeProvider(mgr);
			context.subscriptions.push(
				treeProvider,
				vscode.window.registerTreeDataProvider('hypex-agent.skills', treeProvider)
			);
		} catch (e) {
			// eslint-disable-next-line no-console
			console.warn('[hypex] skills init failed:', (e as Error).message);
		}
	})();

	// === Skills commands ===
	registerLazyCommand('hypex-agent.skills.list', async () => {
		const mod = await import('./skills');
		return () => mod.listSkillsCommand();
	});
	registerLazyCommand('hypex-agent.skills.create', async () => {
		const mod = await import('./skills');
		return () => mod.createSkillCommand();
	});
	registerLazyCommand('hypex-agent.skills.reload', async () => {
		const mod = await import('./skills');
		return () => mod.reloadSkillsCommand();
	});
	registerLazyCommand('hypex-agent.skills.delete', async () => {
		const mod = await import('./skills');
		return (arg?: unknown) => mod.deleteSkillCommand(arg);
	});

	// Initialize agent hooks (watches .hypex/hooks/*.md) in the background.
	void (async () => {
		try {
			const mod = await import('./hooks');
			await mod.initHooks(context);
		} catch (e) {
			// eslint-disable-next-line no-console
			console.warn('[hypex] hooks init failed:', (e as Error).message);
		}
	})();

	// === Agent hook commands ===
	registerLazyCommand('hypex-agent.hooks.create', async () => {
		const mod = await import('./hooks');
		return () => mod.createHookCommand();
	});
	registerLazyCommand('hypex-agent.hooks.list', async () => {
		const mod = await import('./hooks');
		return () => mod.listHooksCommand();
	});
	registerLazyCommand('hypex-agent.hooks.logs', async () => {
		const mod = await import('./hooks');
		return () => mod.showHooksLogsCommand();
	});
	registerLazyCommand('hypex-agent.hooks.pauseAll', async () => {
		const mod = await import('./hooks');
		return () => mod.pauseAllHooksCommand();
	});

	// === API Tester ===
	registerLazyCommand('hypex-agent.api.open', async () => {
		const mod = await import('./apiTester');
		return () => mod.openCommand(context);
	});
	registerLazyCommand('hypex-agent.api.new', async () => {
		const mod = await import('./apiTester');
		return () => mod.newRequestCommand(context);
	});
	registerLazyCommand('hypex-agent.api.runFromFile', async () => {
		const mod = await import('./apiTester');
		return () => mod.runFromFileCommand(context);
	});

	// === Live Preview commands ===
	registerLazyCommand('hypex-agent.preview.toggle', async () => {
		const mod = await import('./livePreview');
		return () => mod.togglePreviewCommand(context);
	});
	registerLazyCommand('hypex-agent.preview.refresh', async () => {
		const mod = await import('./livePreview');
		return () => mod.refreshPreviewCommand(context);
	});

	// === Code Screenshot commands ===
	registerLazyCommand('hypex-agent.screenshot.activeFile', async () => {
		const mod = await import('./screenshot');
		return () => mod.screenshotActiveFileCommand(context);
	});
	registerLazyCommand('hypex-agent.screenshot.annotate', async () => {
		const mod = await import('./screenshot');
		return () => mod.screenshotAnnotateCommand(context);
	});

	// === Artifact preview / share (from chat code blocks) ===
	registerLazyCommand('hypex-agent.artifact.preview', async () => {
		const mod = await import('./artifactPreview');
		return (payload: unknown) => mod.previewArtifactCommand(context, payload);
	});
	registerLazyCommand('hypex-agent.artifact.share', async () => {
		const mod = await import('./artifactPreview');
		return (payload: unknown) => mod.shareArtifactCommand(context, payload);
	});

	// === Remote Development (SSH) commands ===
	registerLazyCommand('hypex-agent.remote.connectSSH', async () => {
		const mod = await import('./remoteDev');
		return () => mod.connectSshCommand();
	});
	registerLazyCommand('hypex-agent.remote.listHosts', async () => {
		const mod = await import('./remoteDev');
		return () => mod.listSshHostsCommand();
	});
	registerLazyCommand('hypex-agent.remote.addHost', async () => {
		const mod = await import('./remoteDev');
		return () => mod.addSshHostCommand();
	});

	// Remote SSH status bar indicator (cheap, no-op when not on a remote).
	void (async () => {
		try {
			const mod = await import('./remoteDev');
			mod.registerRemoteStatusBar(context);
			mod.primeSshHostCache();
		} catch (e) {
			// eslint-disable-next-line no-console
			console.warn('[hypex] remote-dev init failed:', (e as Error).message);
		}
	})();

	// === DEFERRED: non-critical services loaded after activation returns. ===
	void initServices(context, chatProvider, refreshCheckpointsStatus);

	// === First-time interactive tour ===
	// Opens a 6-slide orientation walkthrough the very first time Hypex activates,
	// so a new user lands on something concrete instead of an empty IDE.
	maybeShowTourOnFirstLaunch(context);

	// === First-launch recommended extensions prompt ===
	// Invites the user to install a small curated set of Open-VSX-compatible
	// extensions (Python, Rust, Prettier, ESLint, Vim, shell-format, Docker).
	maybePromptRecommendedExtensions(context);

	// === First-run smart default: if Ollama is running locally, flip the
	// default provider/model/profile to Gemma (permissive local) before the
	// user has to hunt through settings. Only runs ONCE per install (marker
	// in globalState). Never overrides a user's explicit choice.
	void (async () => {
		const MARK = 'hypex.firstRunDefaultApplied';
		if (context.globalState.get<boolean>(MARK)) return;
		const cfg = vscode.workspace.getConfiguration('hypex');
		// If the user already set a provider explicitly in settings.json, skip.
		const inspected = cfg.inspect('provider');
		const userSet = inspected?.globalValue !== undefined || inspected?.workspaceValue !== undefined;
		if (userSet) {
			await context.globalState.update(MARK, true);
			return;
		}
		// Default new users to Hypex Managed — sign-in flow, no API key needed.
		// If Ollama is running locally, offer it as an alternative but keep
		// Hypex Managed as the primary choice (Kiro-style experience).
		await cfg.update('provider', 'hypex-managed', vscode.ConfigurationTarget.Global);
		await cfg.update('model', 'claude-sonnet-4-6', vscode.ConfigurationTarget.Global);

		// Check for Ollama in the background and nudge — but don't override.
		const base = cfg.get<string>('ollamaBaseUrl', 'http://localhost:11434/v1')
			.replace(/\/v1\/?$/, '').replace(/\/+$/, '');
		try {
			const ctrl = new AbortController();
			const t = setTimeout(() => ctrl.abort(), 1500);
			const res = await fetch(`${base}/api/tags`, { signal: ctrl.signal });
			clearTimeout(t);
			if (res.ok) {
				const pick = await vscode.window.showInformationMessage(
					'Hypex detected Ollama running locally. Use Hypex Managed (sign-in, no API key) or Ollama (local, free)?',
					'Hypex Managed', 'Use Ollama'
				);
				if (pick === 'Use Ollama') {
					await cfg.update('provider', 'ollama', vscode.ConfigurationTarget.Global);
					await cfg.update('model', 'gemma3:4b', vscode.ConfigurationTarget.Global);
					await cfg.update('agent.profile', 'gemma', vscode.ConfigurationTarget.Global);
				}
			}
		} catch { /* no Ollama — stay on Hypex Managed default */ }

		vscode.window.showInformationMessage(
			'Welcome to Hypex! Sign in to start coding — no API key needed.',
			'Sign in'
		).then(pick => {
			if (pick === 'Sign in') {
				vscode.commands.executeCommand('hypex-agent.account.signIn');
			}
		});

		await context.globalState.update(MARK, true);
	})();

	// === Setup status bar (first-run nudge) ===
	// Shows "Set up Hypex ->" in teal until the user has set an API key for
	// their active provider. Pulses softly by using a prominent color.
	const setupStatusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 1000);
	setupStatusItem.command = 'hypex-agent.welcome.show';
	context.subscriptions.push(setupStatusItem);

	async function refreshSetupStatus(): Promise<void> {
		const cfg = vscode.workspace.getConfiguration('hypex');
		const providerId = cfg.get<string>('provider', 'anthropic');
		const noKeyNeeded = providerId === 'ollama' || providerId === 'claude-cli';
		const managedOk = providerId === 'hypex-managed'
			&& !!(await context.secrets.get('hypex.account.session'));
		const hasKey = noKeyNeeded || managedOk
			|| !!(await getApiKey(context, providerId));
		if (hasKey) {
			setupStatusItem.hide();
			return;
		}
		setupStatusItem.text = '$(sparkle) Set up Hypex \u2192';
		setupStatusItem.tooltip = 'Hypex is not configured yet. Click to open the welcome panel.';
		setupStatusItem.color = new vscode.ThemeColor('statusBarItem.prominentForeground');
		setupStatusItem.backgroundColor = new vscode.ThemeColor('statusBarItem.prominentBackground');
		setupStatusItem.show();
	}
	void refreshSetupStatus();
	context.subscriptions.push(
		vscode.workspace.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration('hypex')) {
				void refreshSetupStatus();
			}
		})
	);

	// === Welcome / Settings / Docs commands ===
	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.welcome.show', () => {
			// Prefer the interactive tour; `welcomePanel` kept as legacy fallback.
			showInteractiveTour(context);
		})
	);
	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.quickstart', () => {
			showInteractiveTour(context);
		})
	);
	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.welcome.showLegacy', () => {
			showWelcomePanel(context);
		})
	);
	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.manifesto.show', () => {
			showManifesto();
		})
	);

	// === Command palette filter shortcut ===
	// `Hypex: Browse All Hypex Commands` pre-filters the palette with `>Hypex `.
	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.help.browseCommands', async () => {
			await vscode.commands.executeCommand('workbench.action.quickOpen', '>Hypex ');
		})
	);

	// === Discoverability tree view ("What can Hypex do?") ===
	const discoverProvider = new DiscoverabilityTreeProvider();
	context.subscriptions.push(
		vscode.window.registerTreeDataProvider('hypex-agent.discoverability', discoverProvider)
	);
	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.settings.open', () => {
			showSettingsPanel(context);
		})
	);
	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.docs.open', () => {
			return openDocsCommand(context);
		})
	);
	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.featured.open', () => {
			showFeaturedPanel(context);
		})
	);

	mark('activation', Date.now() - t0, 'fast-path');
	// eslint-disable-next-line no-console
	console.log('Hypex activate: ' + (performance.now() - tHi).toFixed(1) + 'ms');
}

// Shared reference to the checkpoints webview provider. Set by initServices()
// and consumed by command handlers that need to refresh it.
let _checkpointsProviderRef: { notifyChanged(): void } | undefined;
let _specsProviderRef: { notifyChanged(): void } | undefined;

/**
 * Services that do NOT need to be ready before the user interacts with the
 * chat panel. We load these asynchronously so the main thread isn't blocked
 * during activation.
 */
async function initServices(
	context: vscode.ExtensionContext,
	chatProvider: HypexChatViewProvider,
	refreshCheckpointsStatus: () => Promise<void>
): Promise<void> {
	const t0 = Date.now();

	// === Ghost Assistant (inline completions) ===
	// The LLM client is already lazy inside HypexInlineCompletionProvider
	// (built per-request in buildGhostProvider). Registering the hook is cheap.
	try {
		const { HypexInlineCompletionProvider } = await import('./ghostCompletions');
		const ghost = new HypexInlineCompletionProvider(context);
		context.subscriptions.push(ghost);
		context.subscriptions.push(
			vscode.languages.registerInlineCompletionItemProvider({ pattern: '**' }, ghost)
		);
	} catch (e) {
		// eslint-disable-next-line no-console
		console.warn('[hypex] ghost completions init failed:', (e as Error).message);
	}

	// === Hover Explain ===
	// Feature is off by default (hover.enabled=false). Register the hook anyway
	// so toggling the config takes effect without a reload.
	try {
		const { HypexHoverProvider } = await import('./hoverExplain');
		const hoverProvider = new HypexHoverProvider(context);
		context.subscriptions.push(hoverProvider);
		context.subscriptions.push(
			vscode.languages.registerHoverProvider({ pattern: '**' }, hoverProvider)
		);
	} catch (e) {
		// eslint-disable-next-line no-console
		console.warn('[hypex] hover provider init failed:', (e as Error).message);
	}

	// === MCP servers tree view + auto-start ===
	try {
		const { getMcpRegistry } = await import('./mcp/mcpRegistry');
		const { McpServersTreeProvider } = await import('./mcp/mcpView');
		const registry = getMcpRegistry();
		const treeProvider = new McpServersTreeProvider(registry);
		context.subscriptions.push(
			vscode.window.registerTreeDataProvider('hypex-agent.mcp', treeProvider)
		);
		context.subscriptions.push({ dispose: () => registry.dispose() });

		const cfg = vscode.workspace.getConfiguration('hypex');
		if (cfg.get<boolean>('mcp.autoStart', true)) {
			void registry.reload();
		}

		// Reload when the user saves .hypex/mcp.json.
		const configPath = registry.getConfigPath();
		if (configPath) {
			context.subscriptions.push(
				vscode.workspace.onDidSaveTextDocument(doc => {
					if (doc.uri.fsPath === configPath) {
						void registry.reload();
					}
				})
			);
		}
	} catch (e) {
		// eslint-disable-next-line no-console
		console.warn('[hypex] mcp init failed:', (e as Error).message);
	}

	// === Dev Server Launcher tree view + commands ===
	try {
		const { registerDevServers } = await import('./devServers');
		context.subscriptions.push(registerDevServers(context));
	} catch (e) {
		// eslint-disable-next-line no-console
		console.warn('[hypex] devservers init failed:', (e as Error).message);
	}

	// === Checkpoints webview provider ===
	try {
		const { HypexCheckpointsViewProvider } = await import('./webview/checkpointsPanel');
		const checkpointsProvider = new HypexCheckpointsViewProvider(context);
		_checkpointsProviderRef = checkpointsProvider;
		context.subscriptions.push(
			vscode.window.registerWebviewViewProvider(HypexCheckpointsViewProvider.viewType, checkpointsProvider)
		);
		void refreshCheckpointsStatus();
	} catch (e) {
		// eslint-disable-next-line no-console
		console.warn('[hypex] checkpoints panel init failed:', (e as Error).message);
	}

	// === Specs webview provider (spec-driven workflow) ===
	try {
		const { HypexSpecsViewProvider } = await import('./webview/specsPanel');
		const specsProvider = new HypexSpecsViewProvider(context, chatProvider);
		_specsProviderRef = specsProvider;
		context.subscriptions.push(
			vscode.window.registerWebviewViewProvider(HypexSpecsViewProvider.viewType, specsProvider)
		);
		// Refresh when tasks.md is edited.
		context.subscriptions.push(
			vscode.workspace.onDidSaveTextDocument(doc => {
				if (/[\\\/]\.hypex[\\\/]specs[\\\/].+\.(md|json)$/i.test(doc.uri.fsPath)) {
					specsProvider.notifyChanged();
				}
			})
		);
	} catch (e) {
		// eslint-disable-next-line no-console
		console.warn('[hypex] specs panel init failed:', (e as Error).message);
	}

	// === Claude Code bridge: background scan with a delay so it doesn't
	// fight for I/O at startup. ===
	setTimeout(() => {
		void (async () => {
			try {
				const mod = await import('./claudeCodeBridge');
				context.subscriptions.push(mod.registerClaudeCodeBridge(context, chatProvider));
			} catch (e) {
				// eslint-disable-next-line no-console
				console.warn('[hypex] claude code bridge init failed:', (e as Error).message);
			}
		})();
	}, 3000);

	// === Hardware diag: probe RAM / CPU / GPU once per install, recommend a
	// local Ollama model adapted to the machine. Deferred so it never blocks
	// UI. No-op if the user has already seen the prompt or disabled the diag.
	setTimeout(() => {
		void (async () => {
			try {
				const mod = await import('./hardwareProbe');
				mod.runStartupDiagIfNeeded(context);
			} catch (e) {
				// eslint-disable-next-line no-console
				console.warn('[hypex] hardware diag init failed:', (e as Error).message);
			}
		})();
	}, 5000);

	context.subscriptions.push(
		vscode.commands.registerCommand('hypex-agent.hardwareDiag', async () => {
			const mod = await import('./hardwareProbe');
			const hw = await mod.probeHardware();
			const rec = mod.recommendModel(hw);
			const summary = mod.describeHardware(hw);
			const pick = await vscode.window.showInformationMessage(
				`Hypex detected: ${summary}. Recommended model: ${rec.model} \u2014 ${rec.why}`,
				{ modal: false },
				'Install & use',
				'Change pick'
			);
			if (pick === 'Install & use') {
				// Delegate to applyRecommendation so the install gate +
				// resolveOllamaCommand fallback actually run — this path used
				// to blind-send `ollama pull X` to a terminal which crashed
				// with "ollama: term not recognized" when Ollama was missing
				// or PATH was stale.
				await mod.applyRecommendation(rec);
			} else if (pick === 'Change pick') {
				await vscode.commands.executeCommand('hypex-agent.selectOllamaModel');
			}
		})
	);

	mark('activation', Date.now() - t0, 'deferred-services');
}

export function deactivate(): void {
	// no-op
}

/**
 * Lightweight health check for the Claude Code CLI. Spawns `claude --version`
 * and either confirms the install via status bar / info message, or warns the
 * user with a link to install docs. Non-fatal — the provider itself will
 * produce a clear error at first-use if the CLI is still missing.
 */
async function verifyClaudeCliInstalled(): Promise<void> {
	const cfg = vscode.workspace.getConfiguration('hypex');
	const binaryPath = cfg.get<string>('claudeCli.binaryPath', 'claude') || 'claude';
	try {
		const { spawn } = await import('child_process');
		const version = await new Promise<string>((resolve, reject) => {
			const child = spawn(binaryPath, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true });
			let out = '';
			child.stdout.on('data', d => { out += d.toString(); });
			child.on('error', reject);
			child.on('close', code => code === 0 ? resolve(out.trim()) : reject(new Error(`exit ${code}`)));
		});
		vscode.window.setStatusBarMessage(`Hypex: Claude Code CLI ${version} detected`, 5000);
	} catch {
		const action = await vscode.window.showWarningMessage(
			`Claude Code CLI not found ("${binaryPath}"). Install it to use the claude-cli provider.`,
			'Open install docs'
		);
		if (action === 'Open install docs') {
			void vscode.env.openExternal(vscode.Uri.parse('https://docs.anthropic.com/claude-code'));
		}
	}
}
