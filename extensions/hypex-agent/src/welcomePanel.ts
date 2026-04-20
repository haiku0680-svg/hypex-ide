/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

/**
 * Hypex Welcome Panel — first-launch orientation webview.
 *
 * Shown automatically the first time the extension activates (tracked via
 * globalState flag `hypex.welcomeShown`). Can be reopened any time via the
 * `hypex-agent.welcome.show` command or `Hypex: Show Quickstart`.
 *
 * Design goal: a developer who just installed Hypex should understand what
 * it is and how to start in under 30 seconds.
 */

const WELCOME_SHOWN_KEY = 'hypex.welcomeShown';
const VIEW_TYPE = 'hypex-agent.welcome';

let _current: vscode.WebviewPanel | undefined;

export function maybeShowWelcomeOnFirstLaunch(context: vscode.ExtensionContext): void {
	const shown = context.globalState.get<boolean>(WELCOME_SHOWN_KEY, false);
	if (shown) {
		return;
	}
	// Defer so the rest of activation isn't blocked by webview creation.
	// Flip the "shown" flag AFTER showWelcomePanel succeeds so a crash during
	// webview creation doesn't orphan the user without ever seeing the panel.
	setTimeout(() => {
		try {
			showWelcomePanel(context);
			void context.globalState.update(WELCOME_SHOWN_KEY, true);
		} catch {
			// leave flag unset so next launch retries
		}
	}, 600);
}

export function showWelcomePanel(_context: vscode.ExtensionContext): void {
	if (_current) {
		_current.reveal(vscode.ViewColumn.One);
		return;
	}

	const panel = vscode.window.createWebviewPanel(
		VIEW_TYPE,
		'Welcome to Hypex',
		vscode.ViewColumn.One,
		{
			enableScripts: true,
			retainContextWhenHidden: true
		}
	);

	panel.webview.html = renderHtml(panel.webview);
	_current = panel;

	panel.onDidDispose(() => {
		_current = undefined;
	});

	panel.webview.onDidReceiveMessage(async (msg: { type: string; value?: string }) => {
		switch (msg.type) {
			case 'pickProvider':
				await vscode.commands.executeCommand('hypex-agent.selectProvider');
				break;
			case 'setKey':
				await vscode.commands.executeCommand('hypex-agent.setApiKey');
				break;
			case 'openFolder':
				await vscode.commands.executeCommand('vscode.openFolder');
				break;
			case 'openChat':
				await vscode.commands.executeCommand('hypex-agent.focus');
				break;
			case 'openDocs':
				await vscode.commands.executeCommand('hypex-agent.docs.open');
				break;
			case 'openSettings':
				await vscode.commands.executeCommand('hypex-agent.settings.open');
				break;
			case 'openFeatured':
				await vscode.commands.executeCommand('hypex-agent.featured.open');
				break;
			case 'signIn':
				await vscode.commands.executeCommand('hypex-agent.account.signIn');
				break;
			case 'runCommand':
				if (msg.value) {
					await vscode.commands.executeCommand(msg.value);
				}
				break;
		}
	});
}

function renderHtml(webview: vscode.Webview): string {
	const nonce = makeNonce();
	const csp = `default-src 'none'; img-src ${webview.cspSource} https: data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';`;

	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<title>Welcome to Hypex</title>
<style>
:root {
  --hypex-accent: #5eead4;
  --hypex-accent-dim: rgba(94, 234, 212, 0.12);
  --hypex-accent-border: rgba(94, 234, 212, 0.45);
  --hypex-accent-cyan: #6366f1;
  --hypex-surface: var(--vscode-sideBar-background);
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
.wrap {
  max-width: 920px;
  margin: 0 auto;
  padding: 48px 32px 64px;
}
.hero {
  display: flex;
  align-items: center;
  gap: 18px;
  margin-bottom: 10px;
}
.logo {
  width: 56px; height: 56px;
  display: grid; place-items: center;
  border-radius: 14px;
  background: linear-gradient(135deg, var(--hypex-accent), var(--hypex-accent-cyan));
  color: #0b0f13;
  font-size: 26px;
  font-weight: 700;
  box-shadow: 0 0 30px color-mix(in srgb, var(--hypex-accent) 35%, transparent);
}
.brand h1 {
  margin: 0;
  font-size: 32px;
  font-weight: 700;
  letter-spacing: -0.5px;
  background: linear-gradient(135deg, var(--hypex-accent), var(--hypex-accent-cyan));
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
}
.tagline {
  color: var(--vscode-descriptionForeground);
  font-size: 14px;
  margin-top: 2px;
}
.intro {
  color: var(--vscode-descriptionForeground);
  font-size: 14px;
  max-width: 640px;
  margin: 18px 0 24px;
}
.cta {
  display: flex;
  gap: 10px;
  margin-bottom: 36px;
  flex-wrap: wrap;
}
.btn {
  border: 1px solid var(--vscode-panel-border);
  background: var(--hypex-surface);
  color: var(--vscode-foreground);
  padding: 10px 18px;
  font-size: 13px;
  font-weight: 500;
  border-radius: 8px;
  cursor: pointer;
  font-family: inherit;
  transition: all 150ms ease;
}
.btn:hover {
  border-color: var(--hypex-accent-border);
  background: var(--hypex-accent-dim);
  color: var(--hypex-accent);
}
.btn.primary {
  background: linear-gradient(135deg, var(--hypex-accent), var(--hypex-accent-cyan));
  color: #0b0f13;
  border-color: transparent;
  font-weight: 600;
}
.btn.primary:hover {
  filter: brightness(1.08);
  color: #0b0f13;
}
h2.section {
  font-size: 13px;
  text-transform: uppercase;
  letter-spacing: 1px;
  color: var(--vscode-descriptionForeground);
  margin: 32px 0 14px;
  font-weight: 600;
}
.steps {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 14px;
}
.step {
  border: 1px solid var(--vscode-panel-border);
  background: var(--hypex-surface);
  border-radius: 12px;
  padding: 18px;
  transition: border-color 150ms ease, transform 150ms ease;
}
.step:hover {
  border-color: var(--hypex-accent-border);
  transform: translateY(-2px);
}
.step .num {
  display: inline-grid;
  place-items: center;
  width: 26px; height: 26px;
  border-radius: 50%;
  background: var(--hypex-accent-dim);
  color: var(--hypex-accent);
  font-size: 12px;
  font-weight: 700;
  margin-bottom: 10px;
}
.step h3 {
  margin: 0 0 4px;
  font-size: 14px;
  font-weight: 600;
}
.step p {
  margin: 0 0 14px;
  font-size: 12.5px;
  color: var(--vscode-descriptionForeground);
}
.step .btn {
  padding: 6px 14px;
  font-size: 12px;
}
.features {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 12px;
}
.feature {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 14px 16px;
  border: 1px solid var(--vscode-panel-border);
  border-radius: 10px;
  background: var(--hypex-surface);
  transition: border-color 150ms ease;
}
.feature:hover { border-color: var(--hypex-accent-border); }
.feature .icon {
  font-size: 22px;
  flex-shrink: 0;
  width: 32px;
  text-align: center;
}
.feature .name {
  font-weight: 600;
  font-size: 13px;
  margin-bottom: 2px;
}
.feature .desc {
  font-size: 12px;
  color: var(--vscode-descriptionForeground);
}
.feature kbd {
  font-family: var(--vscode-editor-font-family);
  font-size: 11px;
  background: var(--vscode-textCodeBlock-background);
  border: 1px solid var(--vscode-panel-border);
  border-radius: 4px;
  padding: 1px 6px;
  margin-left: 4px;
}
.footer {
  margin-top: 40px;
  padding-top: 24px;
  border-top: 1px solid var(--vscode-panel-border);
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
  align-items: center;
}
.footer .spacer { flex: 1; }
.footer a {
  color: var(--hypex-accent);
  text-decoration: none;
  font-size: 12px;
}
.footer a:hover { text-decoration: underline; }
@media (max-width: 600px) {
  .wrap { padding: 28px 18px; }
  .hero { flex-direction: column; align-items: flex-start; }
  .brand h1 { font-size: 26px; }
}
</style>
</head>
<body>
<div class="wrap">
  <div class="hero">
    <div class="logo">H</div>
    <div class="brand">
      <h1>HYPEX</h1>
      <div class="tagline">Your IDE. Your model. Your rules.</div>
    </div>
  </div>

  <p class="intro">
    Hypex is an AI-native code editor built on VS Code. Bring your own key for Claude,
    GPT, Grok, OpenRouter, or run fully local with Ollama. Chat with your code, get
    ghost completions as you type, and undo any agent edit in one click.
  </p>

  <div class="cta">
    <button class="btn primary" data-action="openChat">Get started &rarr;</button>
    <button class="btn" data-action="signIn">Sign in</button>
    <button class="btn" data-action="openDocs">Watch tour</button>
  </div>
  <p class="sub" style="margin-top:8px;font-size:12.5px;opacity:0.75;">
    Sign in is optional. BYOK works fully offline — an account just syncs
    usage across devices.
  </p>

  <h2 class="section">Quick setup</h2>
  <div class="steps">
    <div class="step">
      <div class="num">1</div>
      <h3>Pick a provider</h3>
      <p>Claude, OpenAI, Grok, OpenRouter, or local Ollama.</p>
      <button class="btn" data-action="pickProvider">Choose</button>
    </div>
    <div class="step">
      <div class="num">2</div>
      <h3>Add an API key</h3>
      <p>Stored in your OS secret store. Never leaves your machine.</p>
      <button class="btn" data-action="setKey">Add key</button>
    </div>
    <div class="step">
      <div class="num">3</div>
      <h3>Open a folder</h3>
      <p>Then ask Hypex anything about your code.</p>
      <button class="btn" data-action="openFolder">Open folder</button>
    </div>
  </div>

  <h2 class="section">What you can do</h2>
  <div class="features">
    <div class="feature">
      <div class="icon">&#128172;</div>
      <div>
        <div class="name">Chat with your code <kbd>Ctrl+Shift+L</kbd></div>
        <div class="desc">Natural language questions, multi-file edits, multi-step tasks.</div>
      </div>
    </div>
    <div class="feature">
      <div class="icon">&#10024;</div>
      <div>
        <div class="name">Ghost completions</div>
        <div class="desc">Inline AI suggestions while you type. Toggle anytime.</div>
      </div>
    </div>
    <div class="feature">
      <div class="icon">&#128295;</div>
      <div>
        <div class="name">Auto-fix errors <kbd>Ctrl+Alt+F</kbd></div>
        <div class="desc">Scan the file, propose fixes for the micro-bugs it finds.</div>
      </div>
    </div>
    <div class="feature">
      <div class="icon">&#9194;</div>
      <div>
        <div class="name">Undo agent edits <kbd>Ctrl+Alt+Z</kbd></div>
        <div class="desc">Every agent run is a checkpoint. Roll back fearlessly.</div>
      </div>
    </div>
  </div>

  <div class="footer">
    <button class="btn" data-action="openDocs">Browse docs</button>
    <button class="btn" data-action="openFeatured">Browse Featured Extensions</button>
    <button class="btn" data-action="openSettings">Hypex settings</button>
    <div class="spacer"></div>
    <a href="https://hypex.pages.dev" target="_blank" rel="noopener">hypex.pages.dev</a>
  </div>
</div>

<script nonce="${nonce}">
(function(){
  const vscode = acquireVsCodeApi();
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    vscode.postMessage({ type: btn.getAttribute('data-action') });
  });
})();
</script>
</body>
</html>`;
}

function makeNonce(): string {
	const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
	let s = '';
	for (let i = 0; i < 32; i++) {
		s += chars.charAt(Math.floor(Math.random() * chars.length));
	}
	return s;
}
