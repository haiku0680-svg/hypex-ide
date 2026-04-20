/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hypex. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

/**
 * Hypex Interactive Tour — replaces the static welcome panel on first launch.
 *
 * 6 slides, navigable with back/next + skip. Progress stored in globalState
 * so if the user closes mid-tour we resume where they left off next time they
 * call `Hypex: Show Quickstart`.
 */

const TOUR_SHOWN_KEY = 'hypex.tour.shown';
const TOUR_PROGRESS_KEY = 'hypex.tour.progress';
const VIEW_TYPE = 'hypex-agent.tour';

let _current: vscode.WebviewPanel | undefined;

export function maybeShowTourOnFirstLaunch(context: vscode.ExtensionContext): void {
	const shown = context.globalState.get<boolean>(TOUR_SHOWN_KEY, false);
	if (shown) {
		return;
	}
	setTimeout(() => {
		showInteractiveTour(context);
	}, 600);
}

export function showInteractiveTour(context: vscode.ExtensionContext): void {
	if (_current) {
		_current.reveal(vscode.ViewColumn.One);
		return;
	}
	const panel = vscode.window.createWebviewPanel(
		VIEW_TYPE,
		'Welcome to Hypex',
		vscode.ViewColumn.One,
		{ enableScripts: true, retainContextWhenHidden: true }
	);
	panel.webview.html = renderHtml(panel.webview);
	_current = panel;

	// Tell the webview whether a provider is already configured so slide 1 can
	// swap its primary CTA from "Open chat" to "Pick a provider" when no key
	// exists yet (avoids shipping the user into a dead-chat flow).
	void (async () => {
		const hasProvider = await hasConfiguredProvider(context);
		void panel.webview.postMessage({ type: 'providerStatus', hasProvider });
	})();

	panel.onDidDispose(() => {
		_current = undefined;
	});

	// Restore saved progress (resume where we left off).
	const savedProgress = context.globalState.get<number>(TOUR_PROGRESS_KEY, 0);
	if (savedProgress > 0) {
		void panel.webview.postMessage({ type: 'restoreProgress', value: savedProgress });
	}

	panel.webview.onDidReceiveMessage(async (msg: { type: string; value?: string | number }) => {
		switch (msg.type) {
			case 'progress':
				if (typeof msg.value === 'number') {
					await context.globalState.update(TOUR_PROGRESS_KEY, msg.value);
				}
				break;
			case 'finished':
				await context.globalState.update(TOUR_SHOWN_KEY, true);
				await context.globalState.update(TOUR_PROGRESS_KEY, 0);
				panel.dispose();
				break;
			case 'skip':
				await context.globalState.update(TOUR_SHOWN_KEY, true);
				panel.dispose();
				break;
			case 'openChat':
				await vscode.commands.executeCommand('hypex-agent.focus');
				break;
			case 'pickProvider':
				await vscode.commands.executeCommand('hypex-agent.selectProvider');
				break;
			case 'tryInlineEdit': {
				// Open a scratch file so the user can try Ctrl+I immediately.
				const doc = await vscode.workspace.openTextDocument({
					language: 'javascript',
					content: [
						'// Select these lines and press Ctrl+I.',
						'// Try: "convert this to an arrow function"',
						'',
						'function greet(name) {',
						'  return "Hello, " + name + "!";',
						'}',
						'',
						'greet("world");'
					].join('\n')
				});
				const editor = await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
				// Pre-select the function body to nudge the user.
				const sel = new vscode.Selection(new vscode.Position(3, 0), new vscode.Position(5, 1));
				editor.selection = sel;
				editor.revealRange(sel);
				break;
			}
			case 'openAutoFix':
				await vscode.commands.executeCommand('hypex-agent.autoFix');
				break;
			case 'openTimeline':
				await vscode.commands.executeCommand('hypex-agent.checkpoint.openTimeline');
				break;
			case 'openMcpMarketplace':
				await vscode.commands.executeCommand('hypex-agent.mcp.marketplace');
				break;
			case 'listSkills':
				await vscode.commands.executeCommand('hypex-agent.skills.list');
				break;
			case 'connectSsh':
				await vscode.commands.executeCommand('hypex-agent.remote.connectSSH');
				break;
			case 'showShortcuts':
				await vscode.commands.executeCommand('hypex-agent.shortcuts.show');
				break;
			case 'browseFeatured':
				await vscode.commands.executeCommand('hypex-agent.featured.open');
				break;
			case 'openManifesto':
				await vscode.commands.executeCommand('hypex-agent.manifesto.show');
				break;
		}
	});
}

async function hasConfiguredProvider(context: vscode.ExtensionContext): Promise<boolean> {
	const cfg = vscode.workspace.getConfiguration('hypex');
	const providerId = cfg.get<string>('provider', 'anthropic');
	if (providerId === 'ollama' || providerId === 'claude-cli') {
		return true;
	}
	const key = await context.secrets.get(`hypex.apiKey.${providerId}`);
	return !!key;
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
  overflow: hidden;
}
.stage {
  position: relative;
  width: 100vw;
  height: 100vh;
  display: flex;
  flex-direction: column;
}
.progress-bar {
  height: 3px;
  background: var(--vscode-panel-border);
  position: relative;
}
.progress-bar .fill {
  height: 100%;
  background: linear-gradient(90deg, var(--hypex-accent), var(--hypex-accent-cyan));
  transition: width 300ms ease;
  width: 0%;
}
.slides {
  flex: 1;
  position: relative;
  overflow: hidden;
}
.slide {
  position: absolute;
  inset: 0;
  padding: 48px 56px;
  display: flex;
  flex-direction: column;
  justify-content: center;
  max-width: 920px;
  margin: 0 auto;
  opacity: 0;
  transform: translateX(30px);
  transition: opacity 300ms ease, transform 300ms ease;
  pointer-events: none;
}
.slide.active {
  opacity: 1;
  transform: translateX(0);
  pointer-events: auto;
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
  margin-bottom: 20px;
}
h1 {
  margin: 0 0 10px;
  font-size: 34px;
  letter-spacing: -0.5px;
  background: linear-gradient(135deg, var(--hypex-accent), var(--hypex-accent-cyan));
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
}
h2 {
  margin: 0 0 10px;
  font-size: 26px;
}
p.lead {
  color: var(--vscode-descriptionForeground);
  font-size: 15px;
  max-width: 560px;
  margin: 0 0 22px;
}
.kbd {
  display: inline-block;
  font-family: var(--vscode-editor-font-family);
  font-size: 12px;
  background: var(--vscode-textCodeBlock-background);
  border: 1px solid var(--vscode-panel-border);
  border-radius: 5px;
  padding: 2px 8px;
  margin: 0 2px;
}
.hint {
  background: var(--hypex-accent-dim);
  border-left: 3px solid var(--hypex-accent);
  padding: 12px 16px;
  border-radius: 0 8px 8px 0;
  max-width: 560px;
  margin: 0 0 22px;
  font-size: 13px;
  color: var(--vscode-foreground);
}
.arrow {
  color: var(--hypex-accent);
  animation: bounce 1s ease-in-out infinite;
  display: inline-block;
  margin-right: 6px;
}
@keyframes bounce {
  0%, 100% { transform: translateX(0); }
  50% { transform: translateX(6px); }
}
.actions {
  display: flex;
  gap: 10px;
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
.btn.primary:hover { filter: brightness(1.08); color: #0b0f13; }
.nav {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 14px 32px;
  border-top: 1px solid var(--vscode-panel-border);
  background: var(--vscode-editor-background);
}
.dots {
  display: flex;
  gap: 6px;
}
.dot {
  width: 7px; height: 7px;
  border-radius: 50%;
  background: var(--vscode-panel-border);
  transition: background 200ms ease, transform 200ms ease;
}
.dot.active {
  background: var(--hypex-accent);
  transform: scale(1.4);
}
.skip-link {
  color: var(--vscode-descriptionForeground);
  font-size: 12px;
  cursor: pointer;
  background: none;
  border: none;
  font-family: inherit;
}
.skip-link:hover { color: var(--hypex-accent); }
.grid-cards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 10px;
  max-width: 720px;
  margin-top: 10px;
}
.card {
  border: 1px solid var(--vscode-panel-border);
  background: var(--hypex-surface);
  padding: 14px;
  border-radius: 10px;
  text-align: left;
  cursor: pointer;
  transition: all 150ms ease;
  font-family: inherit;
  color: var(--vscode-foreground);
}
.card:hover {
  border-color: var(--hypex-accent-border);
  background: var(--hypex-accent-dim);
  transform: translateY(-2px);
}
.card .card-emoji { font-size: 24px; margin-bottom: 6px; display: block; }
.card .card-title { font-weight: 600; font-size: 13px; margin-bottom: 2px; }
.card .card-desc { font-size: 11.5px; color: var(--vscode-descriptionForeground); }
.arrow-target {
  display: inline-block;
  margin: 8px 0;
  padding: 8px 14px;
  border: 2px dashed var(--hypex-accent);
  border-radius: 8px;
  color: var(--hypex-accent);
  font-size: 13px;
  background: var(--hypex-accent-dim);
  animation: pulse 2s ease-in-out infinite;
}
@keyframes pulse {
  0%, 100% { box-shadow: 0 0 0 0 rgba(94, 234, 212, 0.4); }
  50% { box-shadow: 0 0 0 10px rgba(94, 234, 212, 0); }
}
.icon-big {
  font-size: 48px;
  margin-bottom: 16px;
}
</style>
</head>
<body>
<div class="stage">
  <div class="progress-bar"><div class="fill" id="progressFill"></div></div>
  <div class="slides">

    <section class="slide active" data-slide="0">
      <div class="logo">H</div>
      <h1>Welcome to Hypex</h1>
      <p class="lead">
        Your IDE. Your model. Your rules.<br>
        Hypex is a VS Code fork with a built-in AI agent. BYOK cloud models (Claude, GPT, Grok)
        or run fully local with Ollama \u2014 your key never leaves your machine.
      </p>
      <div class="actions">
        <button class="btn primary" data-nav="next">Take the tour \u2192</button>
        <button class="btn" data-nav="skip">Skip</button>
      </div>
    </section>

    <section class="slide" data-slide="1">
      <div class="icon-big">\u{1F4AC}</div>
      <h2>Your AI chat lives here</h2>
      <p class="lead">
        Look at the left activity bar. The <strong>\u27E8 H \u27E9</strong> icon opens your chat panel.
        Press <span class="kbd">Ctrl+Shift+L</span> (or <span class="kbd">\u2318+Shift+L</span> on Mac) to open it anywhere.
      </p>
      <div class="arrow-target"><span class="arrow">\u2190</span> Click the \u27E8H\u27E9 icon in the activity bar</div>
      <div class="actions">
        <button class="btn" data-action="openChat" id="slide1-openChat">Open chat now</button>
        <button class="btn" data-action="pickProvider" id="slide1-pickProvider" style="display:none">Pick a provider first</button>
        <button class="btn primary" data-nav="next">Next \u2192</button>
      </div>
    </section>

    <section class="slide" data-slide="2">
      <div class="icon-big">\u2728</div>
      <h2>Edit code inline</h2>
      <p class="lead">
        Select any code, press <span class="kbd">Ctrl+I</span>, describe the change in plain English.
        Hypex shows a diff before applying \u2014 accept or reject with one keystroke.
      </p>
      <div class="hint">
        \u{1F4A1} <strong>Try it!</strong> Click the button below to open a code snippet pre-selected,
        then press <span class="kbd">Ctrl+I</span>.
      </div>
      <div class="actions">
        <button class="btn primary" data-action="tryInlineEdit">Open playground</button>
        <button class="btn" data-nav="next">Next \u2192</button>
      </div>
    </section>

    <section class="slide" data-slide="3">
      <div class="icon-big">\u{1F527}</div>
      <h2>Auto-fix + time-travel checkpoints</h2>
      <p class="lead">
        Every agent edit is snapshotted in a shadow git repo. If things go sideways,
        rewind with one keystroke.
      </p>
      <div class="grid-cards">
        <button class="card" data-action="openAutoFix">
          <span class="card-emoji">\u{1F50D}</span>
          <div class="card-title">Auto-fix scan <span class="kbd">Ctrl+Alt+F</span></div>
          <div class="card-desc">Pull LSP diagnostics \u2192 propose tiny fixes.</div>
        </button>
        <button class="card" data-action="openTimeline">
          <span class="card-emoji">\u23EA</span>
          <div class="card-title">Rewind <span class="kbd">Ctrl+Alt+Z</span></div>
          <div class="card-desc">Undo any agent edit, even multi-file.</div>
        </button>
      </div>
      <div class="actions" style="margin-top:20px">
        <button class="btn primary" data-nav="next">Next \u2192</button>
      </div>
    </section>

    <section class="slide" data-slide="4">
      <div class="icon-big">\u{1F680}</div>
      <h2>Power features</h2>
      <p class="lead">
        Hypex ships a lot. Here are the four you'll probably reach for soon:
      </p>
      <div class="grid-cards">
        <button class="card" data-action="openMcpMarketplace">
          <span class="card-emoji">\u{1F50C}</span>
          <div class="card-title">MCP Marketplace</div>
          <div class="card-desc">One-click install GitHub, Slack, Postgres servers.</div>
        </button>
        <button class="card" data-action="listSkills">
          <span class="card-emoji">\u{1F9E0}</span>
          <div class="card-title">Skills</div>
          <div class="card-desc">Teach the agent your codebase conventions.</div>
        </button>
        <button class="card" data-action="connectSsh">
          <span class="card-emoji">\u{1F310}</span>
          <div class="card-title">Remote SSH</div>
          <div class="card-desc">Work on remote hosts, agent runs there too.</div>
        </button>
        <button class="card" data-action="browseFeatured">
          <span class="card-emoji">\u{1F4E6}</span>
          <div class="card-title">Marketplace</div>
          <div class="card-desc">Curated extensions that pair well with Hypex.</div>
        </button>
      </div>
      <div class="actions" style="margin-top:20px">
        <button class="btn primary" data-nav="next">Next \u2192</button>
      </div>
    </section>

    <section class="slide" data-slide="5">
      <div class="icon-big">\u{1F389}</div>
      <h1>You're ready.</h1>
      <p class="lead">
        Press <span class="kbd">Ctrl+?</span> (or <span class="kbd">Ctrl+Alt+/</span>) at any time
        to see the full keyboard shortcut cheat-sheet. Pick a provider and start shipping.
      </p>
      <div class="actions">
        <button class="btn primary" data-action="pickProvider">Pick a provider</button>
        <button class="btn" data-action="showShortcuts">Shortcut cheat-sheet</button>
        <button class="btn" data-action="openManifesto">Read the manifesto</button>
        <button class="btn" data-nav="finish">Close</button>
      </div>
    </section>

  </div>

  <div class="nav">
    <button class="btn" data-nav="back">\u2190 Back</button>
    <div class="dots" id="dots"></div>
    <button class="skip-link" data-nav="skip">Skip tour</button>
  </div>
</div>

<script nonce="${nonce}">
(function(){
  const vscode = acquireVsCodeApi();
  const total = document.querySelectorAll('.slide').length;
  let idx = 0;

  const dotsEl = document.getElementById('dots');
  const progressFill = document.getElementById('progressFill');
  for (let i = 0; i < total; i++) {
    const d = document.createElement('div');
    d.className = 'dot' + (i === 0 ? ' active' : '');
    dotsEl.appendChild(d);
  }

  function go(next) {
    if (next < 0 || next >= total) return;
    idx = next;
    document.querySelectorAll('.slide').forEach((el, i) => {
      el.classList.toggle('active', i === idx);
    });
    document.querySelectorAll('.dot').forEach((el, i) => {
      el.classList.toggle('active', i === idx);
    });
    progressFill.style.width = ((idx + 1) / total * 100) + '%';
    vscode.postMessage({ type: 'progress', value: idx });
  }

  document.addEventListener('click', (e) => {
    const navBtn = e.target.closest('[data-nav]');
    if (navBtn) {
      const action = navBtn.getAttribute('data-nav');
      if (action === 'next') go(idx + 1);
      else if (action === 'back') go(idx - 1);
      else if (action === 'skip') vscode.postMessage({ type: 'skip' });
      else if (action === 'finish') vscode.postMessage({ type: 'finished' });
      return;
    }
    const actBtn = e.target.closest('[data-action]');
    if (actBtn) {
      vscode.postMessage({ type: actBtn.getAttribute('data-action') });
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'Enter') { go(idx + 1); e.preventDefault(); }
    else if (e.key === 'ArrowLeft') { go(idx - 1); e.preventDefault(); }
    else if (e.key === 'Escape') { vscode.postMessage({ type: 'skip' }); }
  });

  window.addEventListener('message', (e) => {
    const m = e.data;
    if (m && m.type === 'restoreProgress' && typeof m.value === 'number') {
      go(Math.min(m.value, total - 1));
    } else if (m && m.type === 'providerStatus') {
      // Slide 1: swap the "Open chat" CTA for "Pick a provider" when no key exists.
      const openBtn = document.getElementById('slide1-openChat');
      const pickBtn = document.getElementById('slide1-pickProvider');
      if (openBtn && pickBtn) {
        if (m.hasProvider) {
          openBtn.style.display = '';
          pickBtn.style.display = 'none';
        } else {
          openBtn.style.display = 'none';
          pickBtn.style.display = '';
        }
      }
    }
  });

  // Initialize progress bar.
  progressFill.style.width = (1 / total * 100) + '%';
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
