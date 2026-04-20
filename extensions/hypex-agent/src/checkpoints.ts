/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as path from 'path';
import * as fs from 'fs';

export interface Checkpoint {
	sha: string;
	timestamp: number; // seconds since epoch
	label: string;
}

export interface CheckpointDiffFile {
	path: string;
	status: string; // 'M' | 'A' | 'D' | etc.
}

const SHADOW_GITIGNORE = [
	'node_modules/',
	'.git/',
	'.hypex/',
	'out/',
	'dist/',
	'build/',
	'.next/',
	'.turbo/',
	'.cache/',
	'.parcel-cache/',
	'target/',
	'bin/',
	'obj/',
	'coverage/',
	'.nyc_output/',
	'*.log',
	'.DS_Store',
	'Thumbs.db',
	'*.pyc',
	'__pycache__/',
	'.venv/',
	'venv/',
	'.pytest_cache/',
	'.mypy_cache/',
	'.gradle/',
	'.idea/',
	'.vscode/.browse.VC.db*'
].join('\n') + '\n';

/**
 * Shadow-git checkpoint manager. Creates an isolated git repo in
 * `<workspace>/.hypex/checkpoints/.git` that tracks the workspace as its
 * work-tree, so we never touch the user's own git repo.
 */
export class CheckpointManager {
	private workspaceRoot: string | null = null;
	private shadowDir: string | null = null;
	private gitDir: string | null = null;
	private gitAvailable = true;
	private initialized = false;
	private initPromise: Promise<boolean> | null = null;

	public isEnabled(): boolean {
		return this.initialized && this.gitAvailable && !!this.workspaceRoot;
	}

	public getWorkspaceRoot(): string | null {
		return this.workspaceRoot;
	}

	/**
	 * Idempotent init. Returns true on success, false if skipped (no workspace,
	 * git missing, disabled by config).
	 */
	public async init(workspaceRoot: string): Promise<boolean> {
		if (this.initPromise && this.workspaceRoot === workspaceRoot) {
			return this.initPromise;
		}
		this.workspaceRoot = workspaceRoot;
		this.shadowDir = path.join(workspaceRoot, '.hypex', 'checkpoints');
		this.gitDir = path.join(this.shadowDir, '.git');
		this.initPromise = this.doInit();
		return this.initPromise;
	}

	private async doInit(): Promise<boolean> {
		const cfg = vscode.workspace.getConfiguration('hypex');
		if (!cfg.get<boolean>('checkpoints.enabled', true)) {
			return false;
		}
		if (!this.workspaceRoot || !this.shadowDir || !this.gitDir) {
			return false;
		}

		// Check git availability
		try {
			await this.execGit(['--version'], { ignoreGitDir: true });
		} catch (e) {
			this.gitAvailable = false;
			// eslint-disable-next-line no-console
			console.warn('[hypex] git not available; checkpoints disabled:', (e as Error).message);
			return false;
		}

		try {
			await fs.promises.mkdir(this.shadowDir, { recursive: true });
		} catch (e) {
			console.warn('[hypex] cannot create shadow dir:', (e as Error).message);
			return false;
		}

		const alreadyInit = await this.exists(path.join(this.gitDir, 'HEAD'));
		if (!alreadyInit) {
			try {
				await this.execGit(['init', '--quiet']);
				// Local identity so commit succeeds even if user has no global config
				await this.execGit(['config', 'user.email', 'hypex@checkpoints.local']);
				await this.execGit(['config', 'user.name', 'Hypex Checkpoints']);
				await this.execGit(['config', 'commit.gpgsign', 'false']);
				await this.execGit(['config', 'core.autocrlf', 'false']);
				await this.execGit(['config', 'core.fileMode', 'false']);
				// Write our own .gitignore INSIDE the shadow dir (git info/exclude style)
				const excludePath = path.join(this.gitDir, 'info', 'exclude');
				try {
					await fs.promises.mkdir(path.dirname(excludePath), { recursive: true });
					await fs.promises.writeFile(excludePath, SHADOW_GITIGNORE, 'utf8');
				} catch {
					// ignore
				}
				// Initial commit so HEAD exists
				await this.execGit(['add', '-A']);
				await this.execGit(['commit', '--allow-empty', '-m', 'checkpoint: initial']);
			} catch (e) {
				console.warn('[hypex] shadow git init failed:', (e as Error).message);
				return false;
			}
		} else {
			// Refresh exclude file in case we updated ignores
			try {
				const excludePath = path.join(this.gitDir, 'info', 'exclude');
				await fs.promises.mkdir(path.dirname(excludePath), { recursive: true });
				await fs.promises.writeFile(excludePath, SHADOW_GITIGNORE, 'utf8');
			} catch {
				// ignore
			}
		}

		this.initialized = true;
		return true;
	}

	/**
	 * Snapshot current workspace state and return the new commit SHA.
	 * Returns null if feature is disabled or failed (never throws).
	 */
	public async createCheckpoint(label: string): Promise<string | null> {
		if (!this.isEnabled()) {
			return null;
		}
		const safeLabel = (label || 'manual').replace(/\s+/g, ' ').trim().slice(0, 500);
		try {
			await this.execGit(['add', '-A']);
			await this.execGit(['commit', '--allow-empty', '-m', `checkpoint: ${safeLabel}`]);
			const sha = (await this.execGit(['rev-parse', 'HEAD'])).trim();
			// Prune old checkpoints beyond maxCount (best-effort)
			void this.pruneOldCheckpoints();
			return sha;
		} catch (e) {
			console.warn('[hypex] createCheckpoint failed:', (e as Error).message);
			return null;
		}
	}

	public async listCheckpoints(limit = 100): Promise<Checkpoint[]> {
		if (!this.isEnabled()) {
			return [];
		}
		try {
			const out = await this.execGit([
				'log',
				`-n`, String(limit),
				`--format=%H%x09%ct%x09%s`
			]);
			const lines = out.split('\n').filter(l => l.trim().length > 0);
			const items: Checkpoint[] = [];
			for (const line of lines) {
				const [sha, ts, ...rest] = line.split('\t');
				if (!sha) continue;
				const subject = rest.join('\t');
				const label = subject.startsWith('checkpoint: ') ? subject.slice('checkpoint: '.length) : subject;
				items.push({ sha, timestamp: Number(ts) || 0, label });
			}
			return items;
		} catch (e) {
			console.warn('[hypex] listCheckpoints failed:', (e as Error).message);
			return [];
		}
	}

	public async rewind(sha: string): Promise<{ ok: boolean; message: string }> {
		if (!this.isEnabled()) {
			return { ok: false, message: 'Checkpoints disabled.' };
		}
		try {
			// Restore all tracked files to the checkpoint state.
			// `checkout -f <sha> -- .` updates the work-tree without moving HEAD.
			await this.execGit(['checkout', '-f', sha, '--', '.']);
			// Also remove any files that didn't exist in the checkpoint.
			// Using read-tree + checkout-index would be cleaner but this is simpler:
			// diff HEAD-tree-of-sha with working tree and delete extras.
			// For MVP we rely on checkout restoring tracked files only.
			const newSha = await this.createCheckpoint(`rewound to ${sha.slice(0, 7)}`);
			return { ok: true, message: `Rewound to ${sha.slice(0, 7)}${newSha ? ` (safety checkpoint ${newSha.slice(0, 7)})` : ''}` };
		} catch (e) {
			return { ok: false, message: `rewind failed: ${(e as Error).message}` };
		}
	}

	/** Returns unified diff text between a checkpoint and current HEAD. */
	public async diff(sha: string): Promise<string> {
		if (!this.isEnabled()) return '';
		try {
			return await this.execGit(['diff', sha, 'HEAD', '--', '.']);
		} catch (e) {
			return `diff error: ${(e as Error).message}`;
		}
	}

	/** Returns list of files changed between a checkpoint and its parent. */
	public async changedFilesSince(sha: string): Promise<CheckpointDiffFile[]> {
		if (!this.isEnabled()) return [];
		try {
			// Compare this checkpoint's tree with its parent. For root commit, use empty tree.
			const hasParent = await this.execGit(['rev-parse', '--verify', `${sha}^`]).then(() => true).catch(() => false);
			const base = hasParent ? `${sha}^` : await this.emptyTreeSha();
			const out = await this.execGit(['diff', '--name-status', base, sha]);
			const lines = out.split('\n').filter(l => l.trim().length > 0);
			return lines.map(l => {
				const parts = l.split('\t');
				return { status: parts[0] || '?', path: parts.slice(1).join('\t') };
			});
		} catch {
			return [];
		}
	}

	public async fileAtCheckpoint(sha: string, relPath: string): Promise<string | null> {
		if (!this.isEnabled()) return null;
		try {
			return await this.execGit(['show', `${sha}:${relPath.replace(/\\/g, '/')}`]);
		} catch {
			return null;
		}
	}

	public async hasUncommittedChanges(): Promise<boolean> {
		if (!this.isEnabled()) return false;
		try {
			const out = await this.execGit(['status', '--porcelain']);
			return out.trim().length > 0;
		} catch {
			return false;
		}
	}

	private async emptyTreeSha(): Promise<string> {
		try {
			return (await this.execGit(['hash-object', '-t', 'tree', '/dev/null'])).trim();
		} catch {
			// well-known empty tree sha for git
			return '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
		}
	}

	private async pruneOldCheckpoints(): Promise<void> {
		const cfg = vscode.workspace.getConfiguration('hypex');
		const max = cfg.get<number>('checkpoints.maxCount', 50);
		if (!max || max <= 0) return;
		try {
			const countStr = (await this.execGit(['rev-list', '--count', 'HEAD'])).trim();
			const count = Number(countStr) || 0;
			if (count <= max) return;
			// Soft prune: we can't easily rewrite history without affecting the rewind-safety chain.
			// For MVP, skip actual pruning. We just log.
			// TODO: implement `git reset --soft HEAD~N` style pruning while preserving HEAD content.
			return;
		} catch {
			// ignore
		}
	}

	private async exists(p: string): Promise<boolean> {
		try {
			await fs.promises.access(p);
			return true;
		} catch {
			return false;
		}
	}

	private execGit(args: string[], opts?: { ignoreGitDir?: boolean }): Promise<string> {
		return new Promise<string>((resolve, reject) => {
			const env = { ...process.env };
			if (!opts?.ignoreGitDir) {
				if (!this.gitDir || !this.workspaceRoot) {
					reject(new Error('checkpoint manager not configured'));
					return;
				}
				env.GIT_DIR = this.gitDir;
				env.GIT_WORK_TREE = this.workspaceRoot;
			}
			// Avoid picking up user hooks / global config surprises
			env.GIT_CONFIG_NOSYSTEM = '1';
			env.GIT_TERMINAL_PROMPT = '0';
			env.GIT_OPTIONAL_LOCKS = '0';

			const child = cp.spawn('git', args, {
				cwd: this.workspaceRoot || process.cwd(),
				env,
				windowsHide: true
			});
			let stdout = '';
			let stderr = '';
			child.stdout.on('data', d => { stdout += d.toString('utf8'); });
			child.stderr.on('data', d => { stderr += d.toString('utf8'); });
			child.on('error', err => reject(err));
			child.on('close', code => {
				if (code === 0) {
					resolve(stdout);
				} else {
					reject(new Error(`git ${args[0]} exited ${code}: ${stderr.trim() || stdout.trim()}`));
				}
			});
		});
	}
}

// ===== Singleton wiring =====

let _instance: CheckpointManager | null = null;

export function getCheckpointManager(): CheckpointManager {
	if (!_instance) {
		_instance = new CheckpointManager();
	}
	return _instance;
}

export async function ensureCheckpointManagerInitialized(): Promise<CheckpointManager | null> {
	const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
	if (!root) return null;
	const mgr = getCheckpointManager();
	const ok = await mgr.init(root);
	return ok ? mgr : null;
}

export function formatRelativeTime(tsSec: number): string {
	const now = Date.now() / 1000;
	const diff = Math.max(0, now - tsSec);
	if (diff < 5) return 'just now';
	if (diff < 60) return `${Math.floor(diff)}s ago`;
	if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
	if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
	if (diff < 86400 * 7) return `${Math.floor(diff / 86400)}d ago`;
	const d = new Date(tsSec * 1000);
	return d.toLocaleDateString();
}
