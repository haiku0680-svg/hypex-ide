/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { getCostTracker } from './costTracker';
import { formatUSD } from './pricing';

function bar(value: number, max: number, width = 24): string {
	if (max <= 0) {
		return ' '.repeat(width);
	}
	const filled = Math.round((value / max) * width);
	return '\u2588'.repeat(filled) + '\u2591'.repeat(Math.max(0, width - filled));
}

function formatTokens(n: number): string {
	if (n >= 1_000_000) {
		return (n / 1_000_000).toFixed(2) + 'M';
	}
	if (n >= 1_000) {
		return (n / 1_000).toFixed(1) + 'k';
	}
	return String(n);
}

export function buildCostsMarkdown(): string {
	const tracker = getCostTracker();
	if (!tracker) {
		return '# Hypex Costs\n\nCost tracking is not initialized yet.';
	}
	const cfg = vscode.workspace.getConfiguration('hypex');
	const budget = cfg.get<number>('costs.dailyBudget', 10);

	const today = tracker.getToday();
	const allTime = tracker.getAllTime();
	const last7 = tracker.getLastN(7);
	const top = tracker.getTopModels(5);

	const maxCost = Math.max(0, ...last7.map(d => d.bucket.cost));

	let md = '# Hypex Cost Report\n\n';
	md += '_Estimates based on published provider list prices. Local (Ollama) calls are free. Your real bill may differ; check your provider dashboard for ground truth._\n\n';

	md += '## Today\n\n';
	md += `- **Spend:** ${formatUSD(today.cost)}`;
	if (budget > 0) {
		const pct = Math.min(100, Math.floor((today.cost / budget) * 100));
		md += ` / $${budget.toFixed(2)} (${pct}%)\n`;
	} else {
		md += '\n';
	}
	md += `- **Tokens:** ${formatTokens(today.tokens)} (in ${formatTokens(today.inputTokens)}, out ${formatTokens(today.outputTokens)}, cached ${formatTokens(today.cachedTokens)})\n`;
	md += `- **Calls:** ${today.calls}\n\n`;

	md += '## Last 7 days\n\n';
	md += '```\n';
	for (const { day, bucket } of last7.slice().reverse()) {
		const label = day.slice(5);
		md += `${label}  ${bar(bucket.cost, maxCost)}  ${formatUSD(bucket.cost).padStart(8)}  ${String(bucket.calls).padStart(3)} calls\n`;
	}
	md += '```\n\n';

	md += '## Top models\n\n';
	if (top.length === 0) {
		md += '_No usage recorded yet._\n\n';
	} else {
		md += '| Model | Calls | Tokens | Cost |\n';
		md += '|---|---:|---:|---:|\n';
		for (const t of top) {
			md += `| \`${t.model}\` | ${t.bucket.calls} | ${formatTokens(t.bucket.tokens)} | ${formatUSD(t.bucket.cost)} |\n`;
		}
		md += '\n';
	}

	md += '## All-time\n\n';
	md += `- **Total spend:** ${formatUSD(allTime.cost)}\n`;
	md += `- **Total tokens:** ${formatTokens(allTime.tokens)}\n`;
	md += `- **Total calls:** ${allTime.calls}\n\n`;

	md += '---\n\n';
	md += '[Reset all cost data](command:hypex-agent.costs.reset)\n';

	return md;
}

let _panel: vscode.WebviewPanel | undefined;

function renderHtml(md: string, webview: vscode.Webview): string {
	// Naive markdown -> HTML. We keep it in-extension (no dep on VS Code's
	// markdown renderer) so this works inside the extension webview sandbox.
	const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' }[c]!));

	const lines = md.split('\n');
	let html = '';
	let inCode = false;
	let inTable = false;
	for (let i = 0; i < lines.length; i++) {
		const raw = lines[i];
		if (raw.startsWith('```')) {
			if (inCode) {
				html += '</pre>';
				inCode = false;
			} else {
				html += '<pre class="ascii">';
				inCode = true;
			}
			continue;
		}
		if (inCode) {
			html += esc(raw) + '\n';
			continue;
		}
		if (raw.startsWith('|')) {
			if (!inTable) {
				html += '<table>';
				inTable = true;
			}
			if (/^\|\s*-/.test(raw)) {
				continue;
			}
			const cells = raw.split('|').slice(1, -1).map(c => c.trim());
			const isHeader = i + 1 < lines.length && /^\|\s*-/.test(lines[i + 1]);
			const tag = isHeader ? 'th' : 'td';
			html += '<tr>' + cells.map(c => `<${tag}>${renderInline(c, esc)}</${tag}>`).join('') + '</tr>';
			continue;
		} else if (inTable) {
			html += '</table>';
			inTable = false;
		}
		if (raw.startsWith('# ')) { html += `<h1>${esc(raw.slice(2))}</h1>`; continue; }
		if (raw.startsWith('## ')) { html += `<h2>${esc(raw.slice(3))}</h2>`; continue; }
		if (raw.startsWith('- ')) { html += `<li>${renderInline(raw.slice(2), esc)}</li>`; continue; }
		if (raw.startsWith('---')) { html += '<hr/>'; continue; }
		if (raw.startsWith('_') && raw.endsWith('_') && raw.length > 2) { html += `<p class="muted">${esc(raw.slice(1, -1))}</p>`; continue; }
		if (!raw.trim()) { html += '<br/>'; continue; }
		html += `<p>${renderInline(raw, esc)}</p>`;
	}
	if (inCode) html += '</pre>';
	if (inTable) html += '</table>';

	const csp = `default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src ${webview.cspSource}`;
	return `<!DOCTYPE html><html><head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 16px 24px; line-height: 1.5; }
  h1 { font-size: 20px; margin-bottom: 4px; }
  h2 { font-size: 14px; margin-top: 18px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--vscode-descriptionForeground); }
  .muted { color: var(--vscode-descriptionForeground); font-size: 11.5px; font-style: italic; }
  pre.ascii { font-family: var(--vscode-editor-font-family); font-size: 12px; background: var(--vscode-textBlockQuote-background); padding: 10px 12px; border-radius: 4px; overflow-x: auto; }
  table { border-collapse: collapse; margin: 8px 0; }
  th, td { padding: 4px 10px; border-bottom: 1px solid var(--vscode-panel-border); text-align: left; font-size: 12.5px; }
  th { color: var(--vscode-descriptionForeground); font-weight: 500; }
  code { background: var(--vscode-textBlockQuote-background); padding: 1px 5px; border-radius: 3px; font-family: var(--vscode-editor-font-family); font-size: 12px; }
  a { color: var(--vscode-textLink-foreground); }
  button { margin-top: 8px; padding: 6px 12px; border-radius: 4px; border: 1px solid var(--vscode-panel-border); background: var(--vscode-button-secondaryBackground); color: var(--vscode-foreground); cursor: pointer; }
  button:hover { background: var(--vscode-button-secondaryHoverBackground); }
</style>
</head><body>
${html}
<button id="reset">Reset cost data</button>
<script>
  const vscode = acquireVsCodeApi();
  document.getElementById('reset').addEventListener('click', () => vscode.postMessage({ type: 'reset' }));
</script>
</body></html>`;
}

function renderInline(s: string, esc: (x: string) => string): string {
	// bold, code, links (including command: links)
	let out = esc(s);
	out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, t, href) => `<a href="${href}">${t}</a>`);
	out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
	out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
	return out;
}

export async function showCostReport(context: vscode.ExtensionContext): Promise<void> {
	if (_panel) {
		_panel.reveal();
		_panel.webview.html = renderHtml(buildCostsMarkdown(), _panel.webview);
		return;
	}
	_panel = vscode.window.createWebviewPanel(
		'hypex.costs',
		'Hypex Costs',
		vscode.ViewColumn.Active,
		{ enableScripts: true, enableCommandUris: true, retainContextWhenHidden: true }
	);
	_panel.webview.html = renderHtml(buildCostsMarkdown(), _panel.webview);
	_panel.onDidDispose(() => { _panel = undefined; }, null, context.subscriptions);
	_panel.webview.onDidReceiveMessage(async msg => {
		if (msg?.type === 'reset') {
			await vscode.commands.executeCommand('hypex-agent.costs.reset');
		}
	}, null, context.subscriptions);

	// Live refresh when a new call lands.
	const tracker = getCostTracker();
	if (tracker) {
		const sub = tracker.onCostUpdate(() => {
			if (_panel) {
				_panel.webview.html = renderHtml(buildCostsMarkdown(), _panel.webview);
			}
		});
		_panel.onDidDispose(() => sub.dispose());
	}
}

export async function resetCostsCommand(): Promise<void> {
	const tracker = getCostTracker();
	if (!tracker) {
		return;
	}
	const pick = await vscode.window.showWarningMessage(
		'Reset all Hypex cost tracking data? This cannot be undone.',
		{ modal: true },
		'Reset'
	);
	if (pick !== 'Reset') {
		return;
	}
	await tracker.reset();
	vscode.window.showInformationMessage('Hypex: cost data cleared.');
}
