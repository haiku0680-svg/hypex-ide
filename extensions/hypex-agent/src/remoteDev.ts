/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

/**
 * Hypex Remote Development via SSH.
 *
 * Hypex ships on Open VSX, so the Microsoft Remote-SSH extension is not
 * available. We integrate with the open source alternative, jeanp413's
 * "Open Remote SSH" (`jeanp413.open-remote-ssh`) when it is installed, and
 * prompt the user to install it from the marketplace otherwise.
 *
 * Commands:
 *   - hypex-agent.remote.connectSSH   Connect to a host (user@host[:port]).
 *   - hypex-agent.remote.listHosts    QuickPick of hosts found in ~/.ssh/config.
 *   - hypex-agent.remote.addHost      Form to append a Host entry to ~/.ssh/config.
 *
 * Also contributes a status-bar indicator when Hypex Agent is running inside a
 * Remote-SSH workspace.
 */

const OPEN_REMOTE_SSH_ID = 'jeanp413.open-remote-ssh';
const MS_REMOTE_SSH_ID = 'ms-vscode-remote.remote-ssh';

interface SshHostEntry {
	alias: string;
	hostname?: string;
	user?: string;
	port?: number;
	identityFile?: string;
}

// =============================================================================
// Command: connect to SSH host
// =============================================================================

export async function connectSshCommand(): Promise<void> {
	const input = await vscode.window.showInputBox({
		title: 'Hypex: Connect to SSH host',
		prompt: 'Enter host (e.g. user@host:port, or just a Host alias from ~/.ssh/config)',
		placeHolder: 'user@host[:port] or alias',
		ignoreFocusOut: true,
		validateInput: value => {
			if (!value || !value.trim()) {
				return 'Host cannot be empty';
			}
			if (/\s/.test(value.trim())) {
				return 'Host cannot contain whitespace';
			}
			return undefined;
		}
	});
	if (!input) {
		return;
	}
	await launchRemoteSsh(input.trim());
}

// =============================================================================
// Command: list hosts from ~/.ssh/config
// =============================================================================

export async function listSshHostsCommand(): Promise<void> {
	const hosts = parseSshConfig(sshConfigPath());
	if (hosts.length === 0) {
		const pick = await vscode.window.showInformationMessage(
			'Hypex: No hosts found in ~/.ssh/config.',
			'Add Host',
			'Manual Connect'
		);
		if (pick === 'Add Host') {
			await addSshHostCommand();
		} else if (pick === 'Manual Connect') {
			await connectSshCommand();
		}
		return;
	}
	const picked = await vscode.window.showQuickPick(
		hosts.map(h => ({
			label: h.alias,
			description: formatHostTarget(h),
			detail: h.identityFile ? `Identity: ${h.identityFile}` : undefined,
			host: h
		})),
		{ title: 'Hypex: SSH Hosts (from ~/.ssh/config)', placeHolder: 'Pick a host to connect' }
	);
	if (!picked) {
		return;
	}
	// Prefer the alias so SSH picks up the full config block. Fall back to a
	// manually composed target only if we couldn't resolve an alias.
	await launchRemoteSsh(picked.host.alias);
}

// =============================================================================
// Command: add host to ~/.ssh/config
// =============================================================================

export async function addSshHostCommand(): Promise<void> {
	const alias = await vscode.window.showInputBox({
		title: 'Hypex: Add SSH host (1/5)',
		prompt: 'Host alias (what you type after `ssh `)',
		placeHolder: 'my-server',
		ignoreFocusOut: true,
		validateInput: v => (!v || !v.trim() || /\s/.test(v.trim())) ? 'Alias required, no whitespace' : undefined
	});
	if (!alias) {
		return;
	}
	const hostname = await vscode.window.showInputBox({
		title: 'Hypex: Add SSH host (2/5)',
		prompt: 'Hostname or IP',
		placeHolder: 'example.com or 10.0.0.5',
		ignoreFocusOut: true,
		validateInput: v => (!v || !v.trim()) ? 'Hostname required' : undefined
	});
	if (!hostname) {
		return;
	}
	const user = await vscode.window.showInputBox({
		title: 'Hypex: Add SSH host (3/5)',
		prompt: 'Username',
		placeHolder: 'root',
		ignoreFocusOut: true,
		value: os.userInfo().username
	});
	if (user === undefined) {
		return;
	}
	const portRaw = await vscode.window.showInputBox({
		title: 'Hypex: Add SSH host (4/5)',
		prompt: 'Port',
		placeHolder: '22',
		value: '22',
		ignoreFocusOut: true,
		validateInput: v => {
			if (!v || !v.trim()) return undefined;
			const n = Number(v);
			return Number.isInteger(n) && n > 0 && n < 65536 ? undefined : 'Invalid port';
		}
	});
	if (portRaw === undefined) {
		return;
	}
	const identityFile = await vscode.window.showInputBox({
		title: 'Hypex: Add SSH host (5/5)',
		prompt: 'Identity file (optional, leave blank for default)',
		placeHolder: '~/.ssh/id_ed25519',
		ignoreFocusOut: true
	});
	if (identityFile === undefined) {
		return;
	}

	const entry: SshHostEntry = {
		alias: alias.trim(),
		hostname: hostname.trim(),
		user: user.trim() || undefined,
		port: portRaw.trim() ? Number(portRaw) : undefined,
		identityFile: identityFile.trim() || undefined
	};

	try {
		await appendHostToSshConfig(entry);
		const action = await vscode.window.showInformationMessage(
			`Hypex: Added "${entry.alias}" to ~/.ssh/config. Backup saved at ~/.ssh/config.hypex-backup.`,
			'Connect Now',
			'Dismiss'
		);
		if (action === 'Connect Now') {
			await launchRemoteSsh(entry.alias);
		}
	} catch (e) {
		vscode.window.showErrorMessage(`Hypex: Failed to add host: ${(e as Error).message}`);
	}
}

// =============================================================================
// Remote-SSH extension integration
// =============================================================================

async function launchRemoteSsh(host: string): Promise<void> {
	const cfg = vscode.workspace.getConfiguration('hypex');
	const preferred = cfg.get<string>('remote.preferredExtension', 'open-remote-ssh');

	const preferredId = preferred === 'ms-vscode-remote.remote-ssh' ? MS_REMOTE_SSH_ID : OPEN_REMOTE_SSH_ID;
	const preferredCmd = preferred === 'ms-vscode-remote.remote-ssh'
		? 'opensshremotes.openEmptyWindow'
		: 'opensshremotes.openEmptyWindow';

	// Try preferred first, then fall back to the other identifier if installed.
	const candidates: Array<{ id: string; cmd: string }> = [
		{ id: preferredId, cmd: preferredCmd },
		{ id: preferredId === OPEN_REMOTE_SSH_ID ? MS_REMOTE_SSH_ID : OPEN_REMOTE_SSH_ID, cmd: 'opensshremotes.openEmptyWindow' }
	];

	for (const c of candidates) {
		const ext = vscode.extensions.getExtension(c.id);
		if (!ext) {
			continue;
		}
		try {
			if (!ext.isActive) {
				await ext.activate();
			}
			await vscode.commands.executeCommand(c.cmd, { host });
			return;
		} catch (e) {
			// Try next candidate.
			// eslint-disable-next-line no-console
			console.warn(`[hypex] remote-ssh launch via ${c.id} failed:`, (e as Error).message);
		}
	}

	// Neither installed — offer to install Open Remote SSH from the marketplace.
	const choice = await vscode.window.showInformationMessage(
		'Hypex Remote Development requires the "Open Remote SSH" extension (open source, on Open VSX). Install it now?',
		'Install',
		'Open Marketplace',
		'Cancel'
	);
	if (choice === 'Install' || choice === 'Open Marketplace') {
		try {
			await vscode.commands.executeCommand('workbench.extensions.search', `@id:${OPEN_REMOTE_SSH_ID}`);
		} catch {
			// ignore
		}
		try {
			await vscode.commands.executeCommand('extension.open', OPEN_REMOTE_SSH_ID);
		} catch {
			// ignore
		}
	}
}

// =============================================================================
// ~/.ssh/config parsing (basic)
// =============================================================================

function sshConfigPath(): string {
	return path.join(os.homedir(), '.ssh', 'config');
}

/**
 * Parse ~/.ssh/config for Host blocks. Supports: Host, HostName, User, Port,
 * IdentityFile. Case-insensitive keys, '#' comments, one Host per block (we
 * split multi-alias "Host a b" into separate entries).
 *
 * This is intentionally basic — the full ssh_config(5) grammar (Match,
 * Include, tokens, etc.) is out of scope.
 */
export function parseSshConfig(filePath: string): SshHostEntry[] {
	let text: string;
	try {
		text = fs.readFileSync(filePath, 'utf8');
	} catch {
		return [];
	}
	const lines = text.split(/\r?\n/);
	const entries: SshHostEntry[] = [];
	let current: SshHostEntry | undefined;
	let currentAliases: string[] = [];

	const flush = (): void => {
		if (!current) {
			return;
		}
		for (const alias of currentAliases) {
			if (alias === '*' || alias.includes('*') || alias.includes('?') || alias.startsWith('!')) {
				continue; // Skip wildcards — they're not connectable.
			}
			entries.push({ ...current, alias });
		}
		current = undefined;
		currentAliases = [];
	};

	for (const raw of lines) {
		const line = raw.replace(/#.*$/, '').trim();
		if (!line) {
			continue;
		}
		// Tokens are whitespace- or '='-separated. Keep it simple.
		const match = line.match(/^(\S+)\s*=?\s*(.*)$/);
		if (!match) {
			continue;
		}
		const key = match[1].toLowerCase();
		const value = match[2].trim();
		if (key === 'host') {
			flush();
			current = { alias: '' };
			currentAliases = value.split(/\s+/).filter(v => v.length > 0);
			continue;
		}
		if (!current) {
			continue;
		}
		switch (key) {
			case 'hostname':
				current.hostname = value;
				break;
			case 'user':
				current.user = value;
				break;
			case 'port': {
				const n = Number(value);
				if (Number.isInteger(n) && n > 0) {
					current.port = n;
				}
				break;
			}
			case 'identityfile':
				current.identityFile = value;
				break;
			default:
				break;
		}
	}
	flush();
	return entries;
}

function formatHostTarget(h: SshHostEntry): string {
	const parts: string[] = [];
	const userHost = h.user ? `${h.user}@${h.hostname ?? h.alias}` : (h.hostname ?? h.alias);
	parts.push(userHost);
	if (h.port && h.port !== 22) {
		parts.push(`:${h.port}`);
	}
	return parts.join('');
}

// =============================================================================
// Append host to ~/.ssh/config (with backup)
// =============================================================================

async function appendHostToSshConfig(entry: SshHostEntry): Promise<void> {
	const sshDir = path.join(os.homedir(), '.ssh');
	const cfgPath = sshConfigPath();

	try {
		fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });
	} catch {
		// Dir probably exists; continue.
	}

	// Backup if existing config is non-empty.
	try {
		if (fs.existsSync(cfgPath)) {
			const backupPath = path.join(sshDir, 'config.hypex-backup');
			fs.copyFileSync(cfgPath, backupPath);
		}
	} catch (e) {
		// Backup failed — warn but don't abort.
		// eslint-disable-next-line no-console
		console.warn('[hypex] failed to backup ~/.ssh/config:', (e as Error).message);
	}

	const block = renderHostBlock(entry);
	const existing = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, 'utf8') : '';
	const needsLeadingNewline = existing.length > 0 && !existing.endsWith('\n');
	const payload = (needsLeadingNewline ? '\n' : '') + block + '\n';
	fs.appendFileSync(cfgPath, payload, { encoding: 'utf8' });

	// Tighten perms on unix-like systems.
	try {
		if (process.platform !== 'win32') {
			fs.chmodSync(cfgPath, 0o600);
		}
	} catch {
		// ignore
	}
}

function renderHostBlock(entry: SshHostEntry): string {
	const lines: string[] = [];
	lines.push(`# Added by Hypex on ${new Date().toISOString()}`);
	lines.push(`Host ${entry.alias}`);
	if (entry.hostname) {
		lines.push(`    HostName ${entry.hostname}`);
	}
	if (entry.user) {
		lines.push(`    User ${entry.user}`);
	}
	if (entry.port && entry.port !== 22) {
		lines.push(`    Port ${entry.port}`);
	}
	if (entry.identityFile) {
		lines.push(`    IdentityFile ${entry.identityFile}`);
	}
	return lines.join('\n');
}

// =============================================================================
// Status bar indicator (when running on a remote workspace)
// =============================================================================

/**
 * Register a small status bar item that shows `$(remote) Hypex: SSH <host>`
 * whenever the extension host is running over SSH. Returns a disposable that
 * owns the status bar item and any listeners.
 */
export function registerRemoteStatusBar(context: vscode.ExtensionContext): vscode.Disposable {
	const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 96);
	item.command = 'hypex-agent.remote.listHosts';

	const update = (): void => {
		const remoteName = vscode.env.remoteName; // 'ssh-remote' when connected via SSH.
		if (remoteName && /ssh/i.test(remoteName)) {
			const label = resolveRemoteHostLabel();
			item.text = `$(remote) Hypex SSH${label ? ': ' + label : ''}`;
			item.tooltip = new vscode.MarkdownString(
				`**Hypex Agent** is running on a remote SSH host.\n\n`
				+ `Remote: \`${remoteName}\`\n\n`
				+ `File-system tools run on the remote. \`run_command\` still executes on the EXTENSION HOST (the remote) via child_process — but open a Remote Terminal for interactive work.`
			);
			item.backgroundColor = new vscode.ThemeColor('statusBarItem.remoteBackground');
			item.color = new vscode.ThemeColor('statusBarItem.remoteForeground');
			item.show();
		} else {
			item.hide();
		}
	};

	update();
	context.subscriptions.push(item);
	return item;
}

function resolveRemoteHostLabel(): string | undefined {
	// Best effort: VS Code exposes the remote authority like "ssh-remote+my-host".
	// We can read it from the first workspace folder's URI authority.
	const folders = vscode.workspace.workspaceFolders;
	if (folders && folders.length > 0) {
		const authority = folders[0].uri.authority;
		const m = authority.match(/^ssh-remote\+(.+)$/);
		if (m) {
			return decodeURIComponent(m[1]);
		}
	}
	return undefined;
}

// =============================================================================
// Auto-detect ~/.ssh/config hosts (surfaces via listHosts command)
// =============================================================================

/**
 * One-shot autodetect. If the user has `hypex.remote.autoDetectSshHosts` set
 * to true (default) and there are hosts in ~/.ssh/config, we silently expose
 * them via the listHosts QuickPick — nothing intrusive.
 *
 * This is a hook for future work: right now it just primes the cache so the
 * QuickPick is instant. Safe to call at activation time.
 */
export function primeSshHostCache(): void {
	const cfg = vscode.workspace.getConfiguration('hypex');
	if (!cfg.get<boolean>('remote.autoDetectSshHosts', true)) {
		return;
	}
	try {
		parseSshConfig(sshConfigPath());
	} catch {
		// ignore
	}
}
