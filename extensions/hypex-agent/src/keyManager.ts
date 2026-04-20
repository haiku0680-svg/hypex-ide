/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

/**
 * Path to the plaintext fallback key store.
 *
 * SecretStorage is per-machine. When Hypex runs inside a Remote SSH workspace
 * the extension host is on the remote, so locally-stored keys are invisible.
 * As a fallback we read (never write automatically) from ~/.hypex/keys.json,
 * which the user can copy to any machine they SSH into.
 *
 * Format:
 *   { "anthropic": "sk-ant-...", "openai": "sk-...", "xai": "xai-...", ... }
 */
const KEYS_FILE = path.join(os.homedir(), '.hypex', 'keys.json');

let _fileCache: Record<string, string> | undefined;
let _fileCacheAt = 0;
const FILE_CACHE_TTL_MS = 10_000;

function readKeysFile(): Record<string, string> {
	const now = Date.now();
	if (_fileCache !== undefined && now - _fileCacheAt < FILE_CACHE_TTL_MS) {
		return _fileCache;
	}
	try {
		const raw = fs.readFileSync(KEYS_FILE, 'utf8');
		_fileCache = JSON.parse(raw) as Record<string, string>;
	} catch {
		_fileCache = {};
	}
	_fileCacheAt = now;
	return _fileCache;
}

/**
 * Retrieve an API key for the given provider.
 *
 * Resolution order:
 *   1. context.secrets  (primary, encrypted OS keychain)
 *   2. ~/.hypex/keys.json  (plaintext fallback, useful for SSH remotes)
 */
export async function getApiKey(context: vscode.ExtensionContext, providerId: string): Promise<string | undefined> {
	const fromSecrets = await context.secrets.get(`hypex.apiKey.${providerId}`);
	if (fromSecrets) {
		return fromSecrets;
	}
	return readKeysFile()[providerId] || undefined;
}

/**
 * Store an API key. Always writes to context.secrets (encrypted).
 * Also invalidates the file cache so a subsequent getApiKey() re-reads.
 */
export async function setApiKey(context: vscode.ExtensionContext, providerId: string, key: string): Promise<void> {
	await context.secrets.store(`hypex.apiKey.${providerId}`, key);
	_fileCache = undefined;
}

/**
 * Write all currently-stored API keys to ~/.hypex/keys.json.
 *
 * Called by the "Hypex: Export Keys to File" command so users can copy the
 * file to SSH remotes where SecretStorage isn't available.
 *
 * Returns the number of keys written, or throws on write failure.
 */
export async function exportKeysToFile(context: vscode.ExtensionContext): Promise<number> {
	const KNOWN_PROVIDERS = ['anthropic', 'openai', 'openrouter', 'xai', 'ollama'];
	const out: Record<string, string> = {};
	for (const p of KNOWN_PROVIDERS) {
		const k = await context.secrets.get(`hypex.apiKey.${p}`);
		if (k) {
			out[p] = k;
		}
	}
	const dir = path.dirname(KEYS_FILE);
	try {
		fs.mkdirSync(dir, { recursive: true });
	} catch { /* ignore */ }
	fs.writeFileSync(KEYS_FILE, JSON.stringify(out, null, 2), { encoding: 'utf8', mode: 0o600 });
	_fileCache = undefined;
	return Object.keys(out).length;
}

/**
 * Return a user-facing hint about why a key might be missing, taking the
 * remote context into account.
 */
export function missingKeyHint(providerId: string): string {
	const remote = vscode.env.remoteName;
	if (remote && /ssh/i.test(remote)) {
		return `No API key for ${providerId} on this SSH remote. Set it here (stored on remote) or copy ~/.hypex/keys.json from your local machine.`;
	}
	return `No API key set for ${providerId}. Set one to start.`;
}
