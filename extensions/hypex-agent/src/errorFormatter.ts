/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hypex. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

/**
 * Convert raw error strings from providers / tools into user-friendly messages
 * with plain-English explanation, possible causes, and actionable suggestions.
 *
 * Called from agentLoop.ts whenever a tool call or provider stream surfaces
 * an error. Format is a small Markdown block that renders nicely in the chat.
 */

export interface FriendlyError {
	title: string;
	summary: string;
	causes: string[];
	tryThis: string[];
	docsLink?: string;
}

const DOCS_FEATURES = 'https://hypex.pages.dev/#features';

interface Rule {
	match: (msg: string) => boolean;
	build: (msg: string) => FriendlyError;
}

const RULES: Rule[] = [
	// --- Network / DNS ---
	{
		match: m => /ENOTFOUND|EAI_AGAIN|getaddrinfo|dns/i.test(m),
		build: () => ({
			title: 'Can\'t reach the provider',
			summary: 'The request never left your machine \u2014 DNS lookup failed.',
			causes: [
				'You\'re offline or on a restricted network.',
				'A VPN / proxy is intercepting or blocking the host.',
				'The provider endpoint URL in settings is typo\'d.'
			],
			tryThis: [
				'Check your internet connection.',
				'Run `Hypex: Open Hypex Settings` and verify your provider base URL.',
				'If you\'re behind a corp proxy, set `http_proxy` / `https_proxy` env vars and reload.'
			],
			docsLink: DOCS_FEATURES
		})
	},
	// --- TLS / certificate ---
	{
		match: m => /self signed|SELF_SIGNED_CERT|CERT_|UNABLE_TO_VERIFY|SSL/i.test(m),
		build: () => ({
			title: 'TLS / certificate error',
			summary: 'Node rejected the server\'s certificate.',
			causes: [
				'Your system clock is wrong.',
				'A proxy is doing MITM with a self-signed cert.',
				'The server uses an expired or untrusted cert.'
			],
			tryThis: [
				'Sync your system clock.',
				'If you trust the proxy, export `NODE_EXTRA_CA_CERTS=/path/to/ca.pem` before launching Hypex.'
			]
		})
	},
	// --- Connection refused / timeout ---
	{
		match: m => /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ESOCKETTIMEDOUT|fetch failed/i.test(m),
		build: m => ({
			title: 'Connection failed',
			summary: /timeout/i.test(m) ? 'The server took too long to respond.' : 'The server refused the connection.',
			causes: [
				'The local service (Ollama) isn\'t running.',
				'The provider is having an outage.',
				'A firewall is blocking the port.'
			],
			tryThis: [
				'If using Ollama, run `ollama serve` in a terminal and retry.',
				'Run `Hypex: Select Model Provider` to switch to another provider temporarily.',
				'Check provider status page.'
			]
		})
	},
	// --- Auth ---
	{
		match: m => /401|403|unauthori[sz]ed|invalid api key|authentication/i.test(m),
		build: () => ({
			title: 'Authentication rejected',
			summary: 'The provider rejected your API key.',
			causes: [
				'Key is missing, expired, or has the wrong prefix.',
				'Key is for a different provider than currently selected.',
				'Key doesn\'t have access to the model you picked.'
			],
			tryThis: [
				'Run `Hypex: Set Provider API Key` and re-paste the key.',
				'Run `Hypex: Select Model Provider` to confirm the active provider.',
				'Verify in your provider dashboard that the key is active.'
			]
		})
	},
	// --- Rate limit ---
	{
		match: m => /429|rate.?limit|too many requests|quota/i.test(m),
		build: () => ({
			title: 'Rate limit hit',
			summary: 'You\'re sending requests too fast, or over your quota.',
			causes: [
				'Burst of parallel agent turns.',
				'Monthly quota exceeded on the provider.'
			],
			tryThis: [
				'Wait ~60 seconds and try again.',
				'Lower `hypex.perf.maxConcurrentLLMCalls` in settings.',
				'Switch to a cheaper model (Haiku, GPT-4o-mini, or local Ollama).'
			]
		})
	},
	// --- Context length ---
	{
		match: m => /context.?length|token.?limit|maximum context|tokens.*exceed/i.test(m),
		build: () => ({
			title: 'Prompt too long',
			summary: 'The combined system prompt + history + tool results exceed the model\'s context window.',
			causes: [
				'Very long conversation history.',
				'Pinned files are too large.',
				'Tool result (e.g. read_file of a huge file) was oversized.'
			],
			tryThis: [
				'Start a new chat session (Ctrl+Alt+N).',
				'Clear pins: `Hypex: Clear All Pins`.',
				'Switch to a larger-context model (Claude Sonnet 200k / Opus 1M).'
			]
		})
	},
	// --- Model not found ---
	{
		match: m => /model.*not.?(found|exist)|unknown model|404.*model/i.test(m),
		build: () => ({
			title: 'Model not available',
			summary: 'The selected model ID isn\'t recognized by this provider.',
			causes: [
				'Typo in `hypex.model`.',
				'Model was deprecated.',
				'Your account doesn\'t have access to that tier.'
			],
			tryThis: [
				'Run `Hypex: Open Hypex Settings` and pick from the dropdown.',
				'For Ollama: run `Hypex: Select Local Ollama Model` to see what\'s pulled.'
			]
		})
	},
	// --- MCP ---
	{
		match: m => /\bmcp\b|mcp server|stdio:.*failed/i.test(m),
		build: () => ({
			title: 'MCP server failed',
			summary: 'An MCP server couldn\'t start or stopped responding.',
			causes: [
				'The command in `.hypex/mcp.json` isn\'t in PATH.',
				'Missing env vars (e.g. GITHUB_TOKEN).',
				'Server crashed on startup.'
			],
			tryThis: [
				'Run `Hypex MCP: Show MCP Logs` to see stderr.',
				'Run `Hypex MCP: Edit MCP Config` to fix the command / args.',
				'Run `Hypex MCP: Reload MCP Servers` after fixing.'
			],
			docsLink: DOCS_FEATURES
		})
	},
	// --- File / permission ---
	{
		match: m => /EACCES|EPERM|permission denied|read.?only/i.test(m),
		build: () => ({
			title: 'Permission denied',
			summary: 'The OS refused a filesystem operation.',
			causes: [
				'File is read-only or owned by another user.',
				'Folder is inside a protected path (e.g. C:\\Windows).',
				'Antivirus is locking the file.'
			],
			tryThis: [
				'Move the workspace out of a protected folder.',
				'Close any program holding the file open.',
				'On Windows: right-click the file \u2192 Properties \u2192 uncheck Read-only.'
			]
		})
	},
	// --- ENOENT ---
	{
		match: m => /ENOENT|no such file|not found.*file/i.test(m),
		build: () => ({
			title: 'File not found',
			summary: 'A referenced path doesn\'t exist.',
			causes: [
				'The agent guessed a wrong path.',
				'The file was deleted between tool calls.',
				'Working directory mismatch.'
			],
			tryThis: [
				'Ask the agent to run `list_directory` first.',
				'Pin the correct file to context (`Hypex: Pin File to Agent Context`).'
			]
		})
	},
	// --- Abort ---
	{
		match: m => /^aborted$|AbortError|user denied|cancel(l)?ed/i.test(m),
		build: m => ({
			title: /denied/i.test(m) ? 'Tool execution denied' : 'Request aborted',
			summary: /denied/i.test(m)
				? 'You clicked \u201CDeny\u201D on a tool approval prompt. The agent stopped.'
				: 'The in-flight request was cancelled.',
			causes: [],
			tryThis: [
				'Add the tool to `hypex.autoApproveTools` if you trust it by default.',
				'Re-send the message.'
			]
		})
	},
	// --- Claude CLI missing ---
	{
		match: m => /claude.?cli|claude.*binary|spawn claude/i.test(m),
		build: () => ({
			title: 'Claude Code CLI missing',
			summary: 'The `claude` binary isn\'t on PATH.',
			causes: [
				'Claude Code isn\'t installed.',
				'PATH wasn\'t reloaded after install.'
			],
			tryThis: [
				'Install Claude Code: https://docs.anthropic.com/claude-code',
				'Open a fresh terminal and re-run `claude --version`.',
				'Or switch provider: `Hypex: Select Model Provider` \u2192 Anthropic / OpenAI.'
			]
		})
	}
];

export function formatFriendlyError(rawMessage: string): FriendlyError {
	const msg = String(rawMessage || '').slice(0, 4000);
	for (const rule of RULES) {
		if (rule.match(msg)) return rule.build(msg);
	}
	return {
		title: 'Something went wrong',
		summary: msg.split('\n')[0].slice(0, 200) || 'Unknown error.',
		causes: [],
		tryThis: [
			'Check the Hypex output channel (View \u2192 Output \u2192 Hypex) for details.',
			'Try the request again \u2014 transient errors often clear on retry.',
			'If it persists, open an issue with the log excerpt.'
		],
		docsLink: DOCS_FEATURES
	};
}

/** Render as a Markdown block suitable for the chat panel. */
export function renderFriendlyError(err: FriendlyError): string {
	const lines: string[] = [];
	lines.push(`**\u26A0 ${err.title}**`);
	lines.push('');
	lines.push(err.summary);
	if (err.causes.length > 0) {
		lines.push('');
		lines.push('**Possible causes:**');
		for (const c of err.causes) lines.push(`- ${c}`);
	}
	if (err.tryThis.length > 0) {
		lines.push('');
		lines.push('**Try:**');
		for (const t of err.tryThis) lines.push(`- ${t}`);
	}
	if (err.docsLink) {
		lines.push('');
		lines.push(`[Learn more](${err.docsLink})`);
	}
	return lines.join('\n');
}

/** One-shot helper: raw \u2192 rendered markdown. */
export function friendlyErrorMarkdown(rawMessage: string): string {
	return renderFriendlyError(formatFriendlyError(rawMessage));
}
