/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hypex. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import type { McpServerConfig, McpTransport } from './mcpTypes';

/**
 * Static, embedded catalog of popular MCP servers.
 *
 * Zero network at launch — the marketplace reads from this list. Every
 * entry maps 1:1 to a public npm package (typically @modelcontextprotocol/server-*
 * or a well-known community equivalent) so install is just `npx -y <pkg>`.
 */

export interface McpCatalogEntry {
	id: string;
	name: string;
	description: string;
	icon: string; // single emoji
	category: 'dev' | 'docs' | 'comms' | 'data' | 'web' | 'productivity' | 'search' | 'utility';
	transport: McpTransport;
	command?: string;
	args?: string[];
	url?: string;
	/** Env vars the user must provide. Shown as inputs in the install dialog. */
	requiresEnv: Array<{ name: string; description: string; secret?: boolean }>;
	/** Optional homepage link for "Learn more". */
	homepage?: string;
	/** npm package name, for display. */
	pkg?: string;
	/** Recommended / starred in marketplace. */
	featured?: boolean;
}

export const MCP_CATALOG: readonly McpCatalogEntry[] = [
	{
		id: 'filesystem',
		name: 'Filesystem',
		description: 'Read, write, and search files under the current workspace — sandboxed to the folder you pass in.',
		icon: '📁',
		category: 'dev',
		transport: 'stdio',
		command: 'npx',
		args: ['-y', '@modelcontextprotocol/server-filesystem', '${workspaceFolder}'],
		requiresEnv: [],
		pkg: '@modelcontextprotocol/server-filesystem',
		homepage: 'https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem',
		featured: true
	},
	{
		id: 'github',
		name: 'GitHub',
		description: 'Create issues, read repos, open PRs, browse code — via your GitHub personal access token.',
		icon: '🐙',
		category: 'dev',
		transport: 'stdio',
		command: 'npx',
		args: ['-y', '@modelcontextprotocol/server-github'],
		requiresEnv: [
			{ name: 'GITHUB_PERSONAL_ACCESS_TOKEN', description: 'GitHub PAT with repo scope', secret: true }
		],
		pkg: '@modelcontextprotocol/server-github',
		homepage: 'https://github.com/modelcontextprotocol/servers/tree/main/src/github',
		featured: true
	},
	{
		id: 'memory',
		name: 'Memory (persistent)',
		description: 'Long-term key-value memory for the agent. Entries survive across sessions.',
		icon: '🧠',
		category: 'utility',
		transport: 'stdio',
		command: 'npx',
		args: ['-y', '@modelcontextprotocol/server-memory'],
		requiresEnv: [],
		pkg: '@modelcontextprotocol/server-memory',
		homepage: 'https://github.com/modelcontextprotocol/servers/tree/main/src/memory',
		featured: true
	},
	{
		id: 'time',
		name: 'Time Utilities',
		description: 'Timezone conversion, current time in any zone, and time arithmetic helpers.',
		icon: '🕐',
		category: 'utility',
		transport: 'stdio',
		command: 'npx',
		args: ['-y', '@modelcontextprotocol/server-time'],
		requiresEnv: [],
		pkg: '@modelcontextprotocol/server-time'
	},
	{
		id: 'brave-search',
		name: 'Brave Search',
		description: 'Web and local search powered by Brave. Privacy-friendly alternative to Google/Bing.',
		icon: '🦁',
		category: 'search',
		transport: 'stdio',
		command: 'npx',
		args: ['-y', '@modelcontextprotocol/server-brave-search'],
		requiresEnv: [
			{ name: 'BRAVE_API_KEY', description: 'Brave Search API key (free tier available)', secret: true }
		],
		pkg: '@modelcontextprotocol/server-brave-search',
		featured: true
	},
	{
		id: 'fetch',
		name: 'Web Fetch',
		description: 'Fetch any URL and return cleaned markdown. Ideal for reading docs and web pages.',
		icon: '🌐',
		category: 'web',
		transport: 'stdio',
		command: 'npx',
		args: ['-y', '@modelcontextprotocol/server-fetch'],
		requiresEnv: [],
		pkg: '@modelcontextprotocol/server-fetch',
		featured: true
	},
	{
		id: 'sequentialthinking',
		name: 'Sequential Thinking',
		description: 'Structured step-by-step reasoning tool. Useful for complex multi-step problems.',
		icon: '🪜',
		category: 'utility',
		transport: 'stdio',
		command: 'npx',
		args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
		requiresEnv: [],
		pkg: '@modelcontextprotocol/server-sequential-thinking'
	},
	{
		id: 'slack',
		name: 'Slack',
		description: 'Post messages, read channels, search history in your Slack workspace.',
		icon: '💬',
		category: 'comms',
		transport: 'stdio',
		command: 'npx',
		args: ['-y', '@modelcontextprotocol/server-slack'],
		requiresEnv: [
			{ name: 'SLACK_BOT_TOKEN', description: 'Slack bot token (xoxb-...)', secret: true },
			{ name: 'SLACK_TEAM_ID', description: 'Your Slack team/workspace ID' }
		],
		pkg: '@modelcontextprotocol/server-slack'
	},
	{
		id: 'gdrive',
		name: 'Google Drive',
		description: 'Search, read, and create Google Drive documents and spreadsheets.',
		icon: '📄',
		category: 'docs',
		transport: 'stdio',
		command: 'npx',
		args: ['-y', '@modelcontextprotocol/server-gdrive'],
		requiresEnv: [
			{ name: 'GDRIVE_TOKEN', description: 'Google Drive OAuth token (run server once to authenticate)', secret: true }
		],
		pkg: '@modelcontextprotocol/server-gdrive'
	},
	{
		id: 'notion',
		name: 'Notion',
		description: 'Search pages and databases, create pages and append blocks in your Notion workspace.',
		icon: '📝',
		category: 'productivity',
		transport: 'stdio',
		command: 'npx',
		args: ['-y', '@notionhq/notion-mcp-server'],
		requiresEnv: [
			{ name: 'NOTION_TOKEN', description: 'Notion integration internal token (secret_...)', secret: true }
		],
		pkg: '@notionhq/notion-mcp-server',
		homepage: 'https://github.com/makenotion/notion-mcp-server'
	},
	{
		id: 'sentry',
		name: 'Sentry',
		description: 'Query issues, events, and release data from your Sentry organization.',
		icon: '🐛',
		category: 'dev',
		transport: 'stdio',
		command: 'npx',
		args: ['-y', '@modelcontextprotocol/server-sentry'],
		requiresEnv: [
			{ name: 'SENTRY_AUTH_TOKEN', description: 'Sentry auth token with org:read + issue:read scopes', secret: true }
		],
		pkg: '@modelcontextprotocol/server-sentry'
	},
	{
		id: 'linear',
		name: 'Linear',
		description: 'Read and create Linear issues, view teams, projects, and cycles.',
		icon: '📐',
		category: 'productivity',
		transport: 'stdio',
		command: 'npx',
		args: ['-y', '@tacticlaunch/mcp-linear'],
		requiresEnv: [
			{ name: 'LINEAR_API_KEY', description: 'Linear personal API key (lin_api_...)', secret: true }
		],
		pkg: '@tacticlaunch/mcp-linear'
	},
	{
		id: 'postgres',
		name: 'PostgreSQL',
		description: 'Read-only SQL queries against any PostgreSQL database. Schema introspection included.',
		icon: '🐘',
		category: 'data',
		transport: 'stdio',
		command: 'npx',
		args: ['-y', '@modelcontextprotocol/server-postgres', '${env:POSTGRES_URL}'],
		requiresEnv: [
			{ name: 'POSTGRES_URL', description: 'postgres://user:pass@host:5432/dbname', secret: true }
		],
		pkg: '@modelcontextprotocol/server-postgres'
	},
	{
		id: 'sqlite',
		name: 'SQLite',
		description: 'Read-only SQL queries against a local SQLite database file.',
		icon: '📦',
		category: 'data',
		transport: 'stdio',
		command: 'npx',
		args: ['-y', '@modelcontextprotocol/server-sqlite', '${workspaceFolder}/database.sqlite'],
		requiresEnv: [],
		pkg: '@modelcontextprotocol/server-sqlite'
	},
	{
		id: 'puppeteer',
		name: 'Puppeteer (browser automation)',
		description: 'Headless Chromium browser — navigate, screenshot, scrape, fill forms.',
		icon: '🎭',
		category: 'web',
		transport: 'stdio',
		command: 'npx',
		args: ['-y', '@modelcontextprotocol/server-puppeteer'],
		requiresEnv: [],
		pkg: '@modelcontextprotocol/server-puppeteer'
	},
	{
		id: 'everart',
		name: 'EverArt (image gen)',
		description: 'Generate images from text prompts via EverArt API.',
		icon: '🎨',
		category: 'utility',
		transport: 'stdio',
		command: 'npx',
		args: ['-y', '@modelcontextprotocol/server-everart'],
		requiresEnv: [
			{ name: 'EVERART_API_KEY', description: 'EverArt API key', secret: true }
		],
		pkg: '@modelcontextprotocol/server-everart'
	},
	{
		id: 'gitlab',
		name: 'GitLab',
		description: 'Read repos, issues, and merge requests from GitLab (self-hosted or gitlab.com).',
		icon: '🦊',
		category: 'dev',
		transport: 'stdio',
		command: 'npx',
		args: ['-y', '@modelcontextprotocol/server-gitlab'],
		requiresEnv: [
			{ name: 'GITLAB_PERSONAL_ACCESS_TOKEN', description: 'GitLab PAT with read_api scope', secret: true },
			{ name: 'GITLAB_API_URL', description: 'GitLab API URL (default: https://gitlab.com/api/v4)' }
		],
		pkg: '@modelcontextprotocol/server-gitlab'
	}
];

export function getCatalogEntry(id: string): McpCatalogEntry | undefined {
	return MCP_CATALOG.find(e => e.id === id);
}

/**
 * Convert a catalog entry (plus user-provided env values) into the server
 * config written to `.hypex/mcp.json`.
 */
export function entryToServerConfig(
	entry: McpCatalogEntry,
	envValues: Record<string, string> = {}
): McpServerConfig {
	const base: McpServerConfig = {
		transport: entry.transport
	};
	if (entry.transport === 'stdio') {
		base.command = entry.command;
		base.args = entry.args ? [...entry.args] : [];
	} else {
		base.url = entry.url;
	}
	// Only include env keys the user actually filled in.
	const env: Record<string, string> = {};
	for (const req of entry.requiresEnv) {
		const val = envValues[req.name];
		if (val && val.trim()) env[req.name] = val;
	}
	if (Object.keys(env).length > 0) base.env = env;
	return base;
}
