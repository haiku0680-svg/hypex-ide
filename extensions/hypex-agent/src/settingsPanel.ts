/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { getApiKey, setApiKey } from './keyManager';

/**
 * Hypex Settings Panel — a friendly visual settings surface, Hypex-specific.
 *
 * VS Code's raw JSON settings are powerful but intimidating for a new user.
 * This panel groups the Hypex knobs into four sections:
 *   - Provider: pick a BYOK provider and set its key
 *   - Model: pick a model with recommendations
 *   - Features: toggle ghost completions, checkpoints, hover explain, cost tracking
 *   - Advanced: escape-hatch to the JSON settings UI
 *
 * Opened via the `hypex-agent.settings.open` command.
 */

const VIEW_TYPE = 'hypex-agent.settings';

const PROVIDERS: Array<{ id: string; label: string; desc: string; needsKey: boolean }> = [
	{ id: 'hypex-managed', label: 'Hypex Managed ✦', desc: 'Sign in once — no API key needed. Claude via Hypex credits. Easiest setup.', needsKey: false },
	{ id: 'anthropic', label: 'Anthropic (Claude)', desc: 'Claude Opus 4.7, Sonnet 4.6, Haiku 4.5. Best reasoning + agentic. BYOK.', needsKey: true },
	{ id: 'openai', label: 'OpenAI', desc: 'GPT-5, GPT-4o. Broad capability, large ecosystem. BYOK.', needsKey: true },
	{ id: 'openrouter', label: 'OpenRouter', desc: 'Qwen3-Coder, DeepSeek, GLM, Kimi, and many more via one key. BYOK.', needsKey: true },
	{ id: 'xai', label: 'xAI (Grok)', desc: 'grok-4, grok-4-fast-reasoning. Fast, capable. BYOK.', needsKey: true },
	{ id: 'claude-cli', label: 'Claude Code CLI', desc: 'Use your Claude Max subscription via the `claude` CLI. No API key needed.', needsKey: false },
	{ id: 'ollama', label: 'Ollama (local)', desc: 'Run fully local models. No API key needed. No internet required.', needsKey: false }
];

const MODELS_BY_PROVIDER: Record<string, Array<{ id: string; label: string; star?: boolean }>> = {
	'claude-cli': [
		{ id: 'sonnet', label: 'Sonnet (via Claude CLI)', star: true },
		{ id: 'opus', label: 'Opus (via Claude CLI)' },
		{ id: 'haiku', label: 'Haiku (via Claude CLI)' }
	],
	anthropic: [
		{ id: 'claude-opus-4-7', label: 'Claude Opus 4.7', star: true },
		{ id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', star: true },
		{ id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5' }
	],
	openai: [
		{ id: 'gpt-5', label: 'GPT-5', star: true },
		{ id: 'gpt-4o', label: 'GPT-4o' },
		{ id: 'gpt-4o-mini', label: 'GPT-4o mini' }
	],
	openrouter: [
		{ id: 'qwen/qwen3-coder', label: 'Qwen3-Coder', star: true },
		{ id: 'deepseek/deepseek-chat-v3.1', label: 'DeepSeek v3.1' },
		{ id: 'z-ai/glm-4.6', label: 'GLM 4.6' },
		{ id: 'moonshotai/kimi-k2', label: 'Kimi K2' }
	],
	xai: [
		{ id: 'grok-4-fast-reasoning', label: 'Grok-4 fast reasoning', star: true },
		{ id: 'grok-4', label: 'Grok-4' }
	],
	ollama: [
		{ id: 'qwen3-coder:7b', label: 'qwen3-coder:7b', star: true },
		{ id: 'qwen3:4b', label: 'qwen3:4b' },
		{ id: 'phi4-mini:latest', label: 'phi4-mini' },
		{ id: 'gemma3:4b', label: 'gemma3:4b' },
		{ id: 'llama3.3:latest', label: 'llama3.3' }
	]
};

const FEATURE_TOGGLES: Array<{ key: string; label: string; desc: string; default: boolean }> = [
	{ key: 'ghost.enabled', label: 'Ghost completions', desc: 'Inline AI suggestions while you type.', default: true },
	{ key: 'checkpoints.enabled', label: 'Automatic checkpoints', desc: 'Snapshot before every agent edit. Ctrl+Alt+Z rewinds.', default: true },
	{ key: 'hover.enabled', label: 'Hover explain', desc: 'AI explanation when hovering a symbol. Off by default (latency).', default: false },
	{ key: 'costs.enabled', label: 'Cost tracking', desc: 'Track token spend per provider in the status bar.', default: true }
];

let _current: vscode.WebviewPanel | undefined;

export function showSettingsPanel(context: vscode.ExtensionContext): void {
	if (_current) {
		_current.reveal(vscode.ViewColumn.One);
		return;
	}

	const panel = vscode.window.createWebviewPanel(
		VIEW_TYPE,
		'Hypex Settings',
		vscode.ViewColumn.One,
		{
			enableScripts: true,
			retainContextWhenHidden: true
		}
	);

	_current = panel;
	panel.onDidDispose(() => { _current = undefined; });

	const render = async () => {
		panel.webview.html = await renderHtml(panel.webview, context);
	};
	void render();

	const configSub = vscode.workspace.onDidChangeConfiguration(e => {
		if (e.affectsConfiguration('hypex')) {
			void render();
		}
	});
	panel.onDidDispose(() => configSub.dispose());

	panel.webview.onDidReceiveMessage(async (msg: { type: string; key?: string; value?: unknown }) => {
		const cfg = vscode.workspace.getConfiguration('hypex');
		switch (msg.type) {
			case 'setProvider':
				if (typeof msg.value === 'string') {
					await cfg.update('provider', msg.value, vscode.ConfigurationTarget.Global);
					// Also reset model to the provider's first (starred) entry so the
					// status bar doesn't end up showing "Grok claude-sonnet-4-6" etc.
					const models = MODELS_BY_PROVIDER[msg.value];
					if (models && models.length > 0) {
						const preferred = models.find(m => m.star) ?? models[0];
						await cfg.update('model', preferred.id, vscode.ConfigurationTarget.Global);
					}
				}
				break;
			case 'setModel':
				if (typeof msg.value === 'string') {
					await cfg.update('model', msg.value, vscode.ConfigurationTarget.Global);
				}
				break;
			case 'setApiKey': {
				// msg.value carries the provider ID from the button's data-provider attr.
				// Fall back to the current provider for backwards compatibility.
				const targetProvider = (typeof msg.value === 'string' && msg.value)
					? msg.value
					: cfg.get<string>('provider', 'anthropic');
				const providerLabel = PROVIDERS.find(p => p.id === targetProvider)?.label ?? targetProvider;
				const key = await vscode.window.showInputBox({
					title: `Set ${providerLabel} API key`,
					prompt: 'Stored securely in OS secret store. Never sent to Hypex servers.',
					password: true,
					ignoreFocusOut: true
				});
				if (key && key.trim()) {
					await setApiKey(context, targetProvider, key.trim());
					vscode.window.showInformationMessage(`Hypex: ${providerLabel} key saved.`);
					void render(); // refresh the "Key saved" pill
				}
				break;
			}
			case 'toggleFeature':
				if (typeof msg.key === 'string' && typeof msg.value === 'boolean') {
					await cfg.update(msg.key, msg.value, vscode.ConfigurationTarget.Global);
				}
				break;
			case 'openJson':
				await vscode.commands.executeCommand('workbench.action.openSettingsJson');
				break;
			case 'openCommandPalette':
				await vscode.commands.executeCommand('workbench.action.quickOpen', '>Hypex: ');
				break;
			case 'openFeatured':
				await vscode.commands.executeCommand('hypex-agent.featured.open');
				break;
			case 'accountSignIn':
				await vscode.commands.executeCommand('hypex-agent.account.signIn');
				break;
			case 'accountSignOut':
				await vscode.commands.executeCommand('hypex-agent.account.signOut');
				break;
			case 'accountShow':
				await vscode.commands.executeCommand('hypex-agent.account.show');
				break;
		}
	});
}

async function renderHtml(webview: vscode.Webview, context: vscode.ExtensionContext): Promise<string> {
	const cfg = vscode.workspace.getConfiguration('hypex');
	const currentProvider = cfg.get<string>('provider', 'anthropic');
	const currentModel = cfg.get<string>('model', 'claude-sonnet-4-6');

	// Account state for the "Signed in as" section. Lazy-required to avoid a
	// top-level circular import loop (settingsPanel → account → extension).
	let accountSection = '';
	try {
		const accountToken = await context.secrets.get('hypex.account.token');
		if (accountToken) {
			const email = context.globalState.get<string>('hypex.account.email') || '(unknown)';
			const plan = context.globalState.get<string>('hypex.account.plan') || 'free';
			const displayName = context.globalState.get<string>('hypex.account.displayName') || '';
			accountSection = `
	<h2 class="section">Account</h2>
	<div class="advanced">
		<div class="advanced-title">Signed in as ${escapeHtml(displayName || email)}</div>
		<div class="advanced-desc">Plan: <strong>${escapeHtml(plan)}</strong> \u00b7 ${escapeHtml(email)}. Usage syncs to your Hypex account across devices. BYOK costs stay the same — nothing is charged centrally.</div>
		<div class="row">
			<button class="btn" data-action="accountShow">Open account page</button>
			<button class="btn" data-action="accountSignOut">Sign out</button>
		</div>
	</div>
			`;
		} else {
			accountSection = `
	<h2 class="section">Account <span style="font-size:11px;opacity:0.6;font-weight:400;">(optional)</span></h2>
	<div class="advanced">
		<div class="advanced-title">Not signed in</div>
		<div class="advanced-desc">Sign in to sync your usage stats across devices and reach the same chat history from multiple machines. BYOK works fully without an account — this is purely additive.</div>
		<div class="row">
			<button class="btn" data-action="accountSignIn">Sign in with email</button>
		</div>
	</div>
			`;
		}
	} catch {
		// secrets API not available for some reason — skip the section silently.
	}

	// Look up whether a key is saved for each provider.
	const providerRows = await Promise.all(PROVIDERS.map(async p => {
		const hasKey = p.needsKey
			? !!(await getApiKey(context, p.id))
			: true;
		return { ...p, hasKey };
	}));

	const models = MODELS_BY_PROVIDER[currentProvider] ?? [];

	const nonce = makeNonce();
	const csp = `default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';`;

	const providerCards = providerRows.map(p => `
		<label class="provider-card ${p.id === currentProvider ? 'active' : ''}">
			<input type="radio" name="provider" value="${escapeAttr(p.id)}" ${p.id === currentProvider ? 'checked' : ''} />
			<div class="provider-body">
				<div class="provider-head">
					<span class="provider-name">${escapeHtml(p.label)}</span>
					${p.needsKey
			? (p.hasKey
				? '<span class="pill ok">Key saved</span>'
				: '<span class="pill warn">No key</span>')
			: '<span class="pill ok">Local</span>'}
				</div>
				<div class="provider-desc">${escapeHtml(p.desc)}</div>
				${p.needsKey
			? `<button class="btn tiny" data-action="setApiKey" data-provider="${escapeAttr(p.id)}">${p.hasKey ? 'Replace key' : 'Set API key'}</button>`
			: ''}
			</div>
		</label>
	`).join('');

	const modelOptions = models.map(m => `
		<option value="${escapeAttr(m.id)}" ${m.id === currentModel ? 'selected' : ''}>
			${m.star ? '\u2B50 ' : ''}${escapeHtml(m.label)}
		</option>
	`).join('');

	const featureRows = FEATURE_TOGGLES.map(f => {
		const on = cfg.get<boolean>(f.key, f.default);
		return `
		<div class="feature-row">
			<div class="feature-text">
				<div class="feature-name">${escapeHtml(f.label)}</div>
				<div class="feature-desc">${escapeHtml(f.desc)}</div>
			</div>
			<label class="switch">
				<input type="checkbox" data-feature="${escapeAttr(f.key)}" ${on ? 'checked' : ''} />
				<span class="slider"></span>
			</label>
		</div>
		`;
	}).join('');

	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<title>Hypex Settings</title>
<style>
:root {
  --hypex-accent: #5eead4;
  --hypex-accent-dim: rgba(94, 234, 212, 0.12);
  --hypex-accent-border: rgba(94, 234, 212, 0.45);
  --hypex-accent-cyan: #6366f1;
  --hypex-surface: var(--vscode-sideBar-background);
  --hypex-warn: #f59e0b;
}
* { box-sizing: border-box; }
body {
  font-family: var(--vscode-font-family);
  color: var(--vscode-foreground);
  background: var(--vscode-editor-background);
  margin: 0;
  padding: 0;
  line-height: 1.5;
}
.wrap { max-width: 820px; margin: 0 auto; padding: 36px 32px 64px; }
h1 {
  margin: 0 0 4px;
  font-size: 26px;
  font-weight: 700;
  background: linear-gradient(135deg, var(--hypex-accent), var(--hypex-accent-cyan));
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
}
.subtitle { color: var(--vscode-descriptionForeground); font-size: 13px; margin-bottom: 30px; }
h2.section {
  font-size: 12px;
  text-transform: uppercase;
  letter-spacing: 1px;
  color: var(--vscode-descriptionForeground);
  margin: 28px 0 12px;
  font-weight: 600;
}
.btn {
  border: 1px solid var(--vscode-panel-border);
  background: var(--hypex-surface);
  color: var(--vscode-foreground);
  padding: 8px 14px;
  font-size: 13px;
  border-radius: 6px;
  cursor: pointer;
  font-family: inherit;
  transition: all 150ms ease;
}
.btn:hover {
  border-color: var(--hypex-accent-border);
  background: var(--hypex-accent-dim);
  color: var(--hypex-accent);
}
.btn.tiny { padding: 5px 10px; font-size: 11px; margin-top: 8px; }
.provider-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 10px;
}
.provider-card {
  display: flex;
  gap: 12px;
  padding: 14px;
  border: 1px solid var(--vscode-panel-border);
  border-radius: 10px;
  background: var(--hypex-surface);
  cursor: pointer;
  transition: all 150ms ease;
}
.provider-card:hover { border-color: var(--hypex-accent-border); }
.provider-card.active {
  border-color: var(--hypex-accent);
  background: var(--hypex-accent-dim);
}
.provider-card input[type="radio"] { margin-top: 3px; accent-color: var(--hypex-accent); }
.provider-body { flex: 1; }
.provider-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.provider-name { font-weight: 600; font-size: 13px; }
.provider-desc { font-size: 12px; color: var(--vscode-descriptionForeground); margin-top: 3px; }
.pill {
  font-size: 10px;
  padding: 2px 8px;
  border-radius: 10px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}
.pill.ok { background: var(--hypex-accent-dim); color: var(--hypex-accent); }
.pill.warn { background: rgba(245,158,11,0.15); color: var(--hypex-warn); }
.model-row {
  display: flex;
  gap: 10px;
  align-items: center;
  border: 1px solid var(--vscode-panel-border);
  border-radius: 10px;
  padding: 14px 16px;
  background: var(--hypex-surface);
}
.model-row label { font-size: 12px; color: var(--vscode-descriptionForeground); }
.model-row select {
  flex: 1;
  padding: 6px 10px;
  background: var(--vscode-dropdown-background);
  color: var(--vscode-dropdown-foreground);
  border: 1px solid var(--vscode-dropdown-border, var(--vscode-panel-border));
  border-radius: 6px;
  font-size: 13px;
}
.feature-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  border: 1px solid var(--vscode-panel-border);
  border-radius: 10px;
  background: var(--hypex-surface);
  overflow: hidden;
}
.feature-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 16px;
  padding: 14px 16px;
  border-bottom: 1px solid var(--vscode-panel-border);
}
.feature-row:last-child { border-bottom: none; }
.feature-name { font-size: 13px; font-weight: 600; }
.feature-desc { font-size: 12px; color: var(--vscode-descriptionForeground); margin-top: 2px; }
.switch { position: relative; width: 40px; height: 22px; flex-shrink: 0; }
.switch input { opacity: 0; width: 0; height: 0; }
.slider {
  position: absolute; inset: 0;
  background: var(--vscode-input-background);
  border: 1px solid var(--vscode-panel-border);
  border-radius: 22px;
  cursor: pointer;
  transition: all 180ms;
}
.slider::before {
  content: "";
  position: absolute;
  top: 2px; left: 2px;
  width: 16px; height: 16px;
  background: var(--vscode-foreground);
  border-radius: 50%;
  transition: all 180ms;
  opacity: 0.7;
}
.switch input:checked + .slider {
  background: var(--hypex-accent);
  border-color: var(--hypex-accent);
}
.switch input:checked + .slider::before {
  transform: translateX(18px);
  background: #0b0f13;
  opacity: 1;
}
.advanced {
  margin-top: 16px;
  padding: 14px 16px;
  border: 1px dashed var(--vscode-panel-border);
  border-radius: 10px;
}
.advanced-title { font-size: 13px; font-weight: 600; margin-bottom: 4px; }
.advanced-desc { font-size: 12px; color: var(--vscode-descriptionForeground); margin-bottom: 10px; }
.advanced .row { display: flex; gap: 8px; flex-wrap: wrap; }
@media (max-width: 600px) { .wrap { padding: 24px 16px; } }
</style>
</head>
<body>
<div class="wrap">
  <h1>Hypex Settings</h1>
  <div class="subtitle">Everything Hypex, in one place.</div>

  <h2 class="section">Provider</h2>
  <div class="provider-grid">
	${providerCards}
  </div>

  <h2 class="section">Model</h2>
  <div class="model-row">
	<label for="model">Model for ${escapeHtml(currentProvider)}:</label>
	<select id="model">${modelOptions}</select>
  </div>

  <h2 class="section">Features</h2>
  <div class="feature-list">
	${featureRows}
  </div>

  ${accountSection}

  <h2 class="section">Recommended extensions</h2>
  <div class="advanced">
	<div class="advanced-title">Discover curated extensions</div>
	<div class="advanced-desc">Browse Hypex Featured — a marketplace view that groups extensions by use case (Web, Python, Rust, DevOps, Game Dev, and more). Install whole collections in one click.</div>
	<div class="row">
	  <button class="btn" data-action="openFeatured">Open Featured Extensions</button>
	</div>
  </div>

  <h2 class="section">Advanced</h2>
  <div class="advanced">
	<div class="advanced-title">Need more control?</div>
	<div class="advanced-desc">All Hypex options live under the <code>hypex.*</code> namespace in settings.json. You can also browse every command in the Command Palette.</div>
	<div class="row">
	  <button class="btn" data-action="openJson">Edit settings.json</button>
	  <button class="btn" data-action="openCommandPalette">Show Hypex commands</button>
	</div>
  </div>
</div>

<script nonce="${nonce}">
(function(){
  const vscode = acquireVsCodeApi();
  document.addEventListener('change', (e) => {
	const t = e.target;
	if (t.name === 'provider') {
	  vscode.postMessage({ type: 'setProvider', value: t.value });
	} else if (t.id === 'model') {
	  vscode.postMessage({ type: 'setModel', value: t.value });
	} else if (t.dataset && t.dataset.feature) {
	  vscode.postMessage({ type: 'toggleFeature', key: t.dataset.feature, value: t.checked });
	}
  });
  document.addEventListener('click', (e) => {
	const btn = e.target.closest('[data-action]');
	if (!btn) return;
	const action = btn.getAttribute('data-action');
	const provider = btn.getAttribute('data-provider') || undefined;
	vscode.postMessage({ type: action, value: provider });
  });
})();
</script>
</body>
</html>`;
}

function escapeHtml(s: string): string {
	return s.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] as string));
}
function escapeAttr(s: string): string { return escapeHtml(s); }
function makeNonce(): string {
	const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
	let s = '';
	for (let i = 0; i < 32; i++) { s += chars.charAt(Math.floor(Math.random() * chars.length)); }
	return s;
}
