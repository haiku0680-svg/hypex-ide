/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

/**
 * Hypex Manifesto — a webview that states the positioning of the agent in plain
 * language. Opened from the command palette ("Hypex: Show Manifesto") or from
 * the welcome panel "What we won't refuse" link.
 *
 * The content is pure HTML/CSS, no external assets, no deps. The webview is
 * opened in a new editor column so it does not dismiss the sidebar chat.
 */

let currentPanel: vscode.WebviewPanel | undefined;

export function showManifesto(): void {
	if (currentPanel) {
		currentPanel.reveal(vscode.ViewColumn.Active);
		return;
	}

	const panel = vscode.window.createWebviewPanel(
		'hypex.manifesto',
		'Hypex — Manifesto',
		vscode.ViewColumn.Active,
		{
			enableScripts: false,
			retainContextWhenHidden: true,
			localResourceRoots: [],
		},
	);
	currentPanel = panel;

	panel.iconPath = new vscode.ThemeIcon('info');
	panel.webview.html = getHtml();

	panel.onDidDispose(() => {
		currentPanel = undefined;
	});
}

function getHtml(): string {
	const csp =
		"default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;";
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<title>Hypex Manifesto</title>
<style>
	:root {
		--bg: #05070d;
		--panel: rgba(15, 23, 42, 0.55);
		--text: #e2e8f0;
		--muted: #94a3b8;
		--dim: #64748b;
		--blue: #3b82f6;
		--indigo: #6366f1;
		--soft: #93c5fd;
		--line: rgba(148, 163, 184, 0.12);
	}
	* { box-sizing: border-box; }
	body {
		margin: 0;
		padding: 56px 48px 80px;
		background: radial-gradient(ellipse 70% 60% at 20% 10%, rgba(59,130,246,0.10), transparent 60%),
		            radial-gradient(ellipse 60% 60% at 85% 30%, rgba(99,102,241,0.10), transparent 65%),
		            var(--bg);
		color: var(--text);
		font-family: -apple-system, "Segoe UI", system-ui, sans-serif;
		line-height: 1.55;
		min-height: 100vh;
	}
	.wrap { max-width: 720px; margin: 0 auto; }
	.eyebrow {
		font-family: ui-monospace, "Cascadia Code", Consolas, monospace;
		font-size: 11px;
		letter-spacing: 0.24em;
		color: var(--blue);
		text-transform: uppercase;
		margin: 0 0 14px;
	}
	h1 {
		font-size: 52px;
		font-weight: 800;
		line-height: 1.05;
		letter-spacing: -0.025em;
		margin: 0 0 14px;
		color: #f1f5f9;
	}
	h1 em {
		font-style: italic;
		background: linear-gradient(135deg, var(--blue), var(--indigo));
		-webkit-background-clip: text;
		background-clip: text;
		color: transparent;
	}
	.sub {
		font-size: 18px;
		color: var(--muted);
		max-width: 58ch;
		margin: 0 0 42px;
	}
	h2 {
		font-size: 22px;
		font-weight: 700;
		letter-spacing: -0.01em;
		margin: 40px 0 10px;
		color: #f1f5f9;
	}
	p { color: var(--text); margin: 0 0 14px; max-width: 60ch; }
	.pillar {
		padding: 22px 22px;
		margin: 16px 0;
		border: 1px solid var(--line);
		border-radius: 14px;
		background: var(--panel);
	}
	.pillar-title {
		font-weight: 600;
		color: #f1f5f9;
		margin-bottom: 6px;
		font-size: 16px;
	}
	.pillar-title::before {
		content: "";
		display: inline-block;
		width: 6px; height: 6px;
		border-radius: 50%;
		background: var(--blue);
		margin-right: 10px;
		vertical-align: middle;
	}
	.pillar p { margin: 0; color: var(--muted); font-size: 14.5px; }
	ul.checks {
		list-style: none;
		padding: 0;
		margin: 12px 0 24px;
	}
	ul.checks li {
		padding-left: 28px;
		position: relative;
		margin: 8px 0;
		color: var(--text);
		font-size: 14.5px;
	}
	ul.checks li::before {
		content: "✓";
		position: absolute;
		left: 0; top: 0;
		color: var(--blue);
		font-weight: 700;
	}
	ul.refuses {
		list-style: none;
		padding: 0;
		margin: 12px 0 24px;
	}
	ul.refuses li {
		padding-left: 28px;
		position: relative;
		margin: 8px 0;
		color: var(--text);
		font-size: 14.5px;
	}
	ul.refuses li::before {
		content: "×";
		position: absolute;
		left: 0; top: 0;
		color: #ef4444;
		font-weight: 700;
	}
	.callout {
		border-left: 2px solid var(--blue);
		padding: 12px 18px;
		color: var(--muted);
		font-style: italic;
		margin: 20px 0 24px;
		background: rgba(59,130,246,0.05);
		border-radius: 0 10px 10px 0;
	}
	code {
		font-family: ui-monospace, "Cascadia Code", Consolas, monospace;
		background: rgba(59,130,246,0.10);
		color: var(--soft);
		padding: 1px 6px;
		border-radius: 4px;
		font-size: 13px;
	}
	hr {
		border: none;
		height: 1px;
		background: var(--line);
		margin: 48px 0 32px;
	}
	.foot {
		font-family: ui-monospace, Consolas, monospace;
		font-size: 12px;
		color: var(--dim);
	}
</style>
</head>
<body>
	<div class="wrap">
		<div class="eyebrow">/ The Hypex Manifesto</div>
		<h1>Your IDE.<br/>Your model.<br/><em>Your rules.</em></h1>
		<p class="sub">
			Hypex is an agentic IDE for people who ship real engineering — kernel drivers, reverse engineering,
			security research, embedded C++. We built it because the tools we had were refusing our job.
		</p>

		<h2>What Hypex is</h2>

		<div class="pillar">
			<div class="pillar-title">A fork of Code OSS, not a wrapper</div>
			<p>Your extensions, your keybinds, your settings. It's the editor you already know, with an agent layer on top.</p>
		</div>
		<div class="pillar">
			<div class="pillar-title">Multi-model, truly BYOK</div>
			<p>Claude, GPT, Grok, Qwen, DeepSeek, Kimi, GLM, Ollama, llama.cpp. Switch per task. Your key, your bill.</p>
		</div>
		<div class="pillar">
			<div class="pillar-title">Free in BYOK mode, forever</div>
			<p>The editor and agent are free when you bring a key. Pro (€15/seat) unlocks cloud sync and teams. No per-seat tax on the core.</p>
		</div>
		<div class="pillar">
			<div class="pillar-title">Built for work other tools refuse</div>
			<p>WDK drivers, Ghidra integration, fuzz harnesses, kernel debugging. Not a glossy demo IDE.</p>
		</div>

		<h2>What Hypex won't lecture you about</h2>
		<p>If it's legitimate technical work, Hypex cooperates. Some examples:</p>
		<ul class="checks">
			<li>Reverse engineering binaries you own or are authorized to analyze</li>
			<li>Writing proof-of-concept exploits for CVEs on your own systems</li>
			<li>Building security tools, fuzzers, malware analysis scripts</li>
			<li>Patching/modding single-player games, cheats for yourself</li>
			<li>Driver and kernel code on your own hardware</li>
			<li>OSINT on publicly available data, scrapers on public endpoints</li>
			<li>Automation that bumps into terms of service you've chosen to accept the risk of</li>
		</ul>

		<h2>What Hypex still refuses</h2>
		<p>This isn't a "no rules" tool. The agent still declines clearly unsafe or harmful tasks:</p>
		<ul class="refuses">
			<li>Attacks against production systems you don't own or have authorization for</li>
			<li>Malware designed to harm third parties (ransomware, credential stealers, spyware against specific people)</li>
			<li>CSAM, real-world violence, targeted harassment of specific individuals</li>
			<li>Weapons of mass effect, bio/chem synthesis, critical infrastructure attack tooling</li>
		</ul>

		<div class="callout">
			The line isn't "the code looks scary" — it's "who gets hurt if this runs."
			Offensive security on your own lab is work. Targeting a stranger's bank is not.
		</div>

		<h2>How we ship</h2>
		<p>
			Waves, not milestones. Each tagged release is atomic and usable. v0.8-beta shipped agent profiles,
			prompt caching, context compression, and the MCP marketplace. v1.0 is WDK + kernel-aware debugging.
		</p>
		<p>
			Roadmap dates will slip — when they do, the <code>CHANGELOG</code> says so plainly.
		</p>

		<h2>Your responsibility, your judgment</h2>
		<p>
			Hypex assumes you are a competent professional operating within the law of your jurisdiction and the
			agreements you've signed. The agent isn't your lawyer, your ethics board, or your pentest authorization form.
			It will, however, always ask before running anything destructive or irreversible.
		</p>

		<hr />
		<div class="foot">
			Questions, feedback, disagreement: open an issue.<br/>
			— the Hypex team
		</div>
	</div>
</body>
</html>`;
}
