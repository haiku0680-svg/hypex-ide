/*---------------------------------------------------------------------------------------------
 *  Hypex Agent - Ollama model picker. Extracted so the large fetch/listing
 *  logic is only loaded when the user actually invokes the command.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFile } from 'child_process';

interface OllamaTag { name: string; size?: number; }

/**
 * Resolve a runnable `ollama` invocation. Returns the literal `ollama` if it
 * is on PATH, or the full Windows install path if detectable — so a terminal
 * launched with a stale PATH cache (Ollama installed after the IDE started)
 * still works. Returns null if nothing plausible is found.
 */
async function resolveOllamaCommand(): Promise<string | null> {
	const onPath = await new Promise<boolean>((resolve) => {
		try {
			execFile('ollama', ['--version'], { timeout: 3000, windowsHide: true }, (err) => resolve(!err));
		} catch { resolve(false); }
	});
	if (onPath) return 'ollama';
	if (process.platform === 'win32') {
		const candidates = [
			path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Ollama', 'ollama.exe'),
			'C:\\Program Files\\Ollama\\ollama.exe',
			'C:\\Program Files (x86)\\Ollama\\ollama.exe',
		];
		for (const c of candidates) {
			try { if (fs.existsSync(c)) return `"${c}"`; } catch { /* skip */ }
		}
	}
	if (process.platform === 'darwin') {
		const mac = '/Applications/Ollama.app/Contents/Resources/ollama';
		try { if (fs.existsSync(mac)) return mac; } catch { /* skip */ }
	}
	return null;
}

export async function runOllamaPicker(onUpdated: () => Promise<void>): Promise<void> {
	const cfg = vscode.workspace.getConfiguration('hypex');
	const baseUrl = cfg.get<string>('ollamaBaseUrl', 'http://localhost:11434/v1');
	// Ollama OpenAI-compatible endpoint is /v1; tag list lives at the native /api/tags.
	const tagsUrl = baseUrl.replace(/\/v1\/?$/, '').replace(/\/+$/, '') + '/api/tags';
	const recommended = cfg.get<string[]>('ollama.quickPickModels', [
		// Flagship general models (closest local OSS to Claude Sonnet-level)
		'deepseek-v3:671b',    // 671B MoE, ~37B active — frontier-tier reasoning if you have the hardware
		'deepseek-r1:70b',     // reasoning-tuned, long-chain-of-thought
		'deepseek-r1:32b',
		'llama3.3:70b',        // Meta's strongest OSS general model
		'qwen2.5:72b',         // Qwen 2.5 flagship, close to GPT-4 on many tasks
		// Coding specialists — best bang-for-buck on vibe coding
		'qwen3-coder:30b',
		'qwen3-coder:14b',
		'qwen3-coder:7b',
		'qwen2.5-coder:32b',
		'qwen2.5-coder:14b',
		'qwen2.5-coder:7b',
		'qwen2.5-coder:3b',
		'qwen2.5-coder:1.5b',
		'deepseek-coder-v2:16b',
		'deepseek-coder:6.7b',
		// Google open-weights (permissive, strong multimodal roadmap)
		'gemma3:27b',
		'gemma3:12b',
		'gemma3:4b',
		'gemma3n:4b',
		'codegemma:7b',       // Google code-tuned Gemma
		'codegemma:2b',
		// Microsoft Phi — incredibly efficient, strong reasoning for the size
		'phi4-reasoning:14b', // reasoning-tuned Phi-4, punches way above weight
		'phi4:latest',        // ~14B dense, quality close to gpt-3.5-turbo
		'phi4-mini:latest'    // 3.8B, CPU-friendly
	]);

	let installed: OllamaTag[] = [];
	let fetchError: string | undefined;
	try {
		const res = await fetch(tagsUrl);
		if (res.ok) {
			const data = await res.json() as { models?: OllamaTag[] };
			installed = data.models ?? [];
		} else {
			fetchError = `HTTP ${res.status}`;
		}
	} catch (err) {
		fetchError = (err as Error).message;
	}

	type Item = vscode.QuickPickItem & { action: 'use' | 'pull' | 'manual'; modelId?: string; };
	const items: Item[] = [];

	if (installed.length > 0) {
		items.push({ label: 'Installed locally', kind: vscode.QuickPickItemKind.Separator, action: 'use' });
		for (const m of installed) {
			const sizeGb = m.size ? ` · ${(m.size / 1e9).toFixed(1)} GB` : '';
			items.push({
				label: m.name,
				description: `installed${sizeGb}`,
				action: 'use',
				modelId: m.name
			});
		}
	} else {
		items.push({
			label: fetchError
				? `$(warning) Ollama not reachable — ${fetchError}`
				: '$(info) No local models installed yet',
			description: fetchError ? 'Install from ollama.com then `ollama serve`' : undefined,
			action: 'manual'
		});
	}

	const installedSet = new Set(installed.map(m => m.name));
	const toPull = recommended.filter(n => !installedSet.has(n));
	if (toPull.length > 0) {
		items.push({ label: 'Recommended (will pull on select)', kind: vscode.QuickPickItemKind.Separator, action: 'pull' });
		for (const name of toPull) {
			items.push({
				label: `$(cloud-download) ${name}`,
				description: 'pull from ollama registry',
				action: 'pull',
				modelId: name
			});
		}
	}

	items.push({ label: 'Other', kind: vscode.QuickPickItemKind.Separator, action: 'manual' });
	items.push({
		label: '$(edit) Enter a model tag manually...',
		description: 'any ollama tag, e.g. deepseek-coder-v2:16b',
		action: 'manual'
	});

	const pick = await vscode.window.showQuickPick(items, {
		title: 'Hypex: select local Ollama model',
		placeHolder: installed.length > 0
			? `${installed.length} installed — pick one, or pull a recommended model`
			: 'No local models — pull a recommended one or enter a tag'
	}) as Item | undefined;
	if (!pick) return;

	let chosen: string | undefined;
	if (pick.action === 'use' && pick.modelId) {
		chosen = pick.modelId;
	} else if (pick.action === 'pull' && pick.modelId) {
		const cmd = await resolveOllamaCommand();
		if (!cmd) {
			const pickInstall = await vscode.window.showWarningMessage(
				`Ollama is not installed (or not on PATH). Install it directly in this IDE's terminal?`,
				'Install Ollama', 'Cancel'
			);
			if (pickInstall === 'Install Ollama') {
				const term = vscode.window.createTerminal({ name: 'Hypex · Install Ollama' });
				term.show();
				if (process.platform === 'win32') {
					term.sendText('winget install Ollama.Ollama --accept-source-agreements --accept-package-agreements', true);
				} else {
					term.sendText('curl -fsSL https://ollama.com/install.sh | sh', true);
				}
				vscode.window.showInformationMessage(
					'Ollama installing in terminal. Reload IDE when done (Ctrl+Shift+P → Reload Window), then re-select this model.',
					'Reload Window'
				).then(a => {
					if (a === 'Reload Window') {
						vscode.commands.executeCommand('workbench.action.reloadWindow');
					}
				});
			}
			return;
		}
		const go = await vscode.window.showInformationMessage(
			`Pull ${pick.modelId} now? First run may take several minutes.`,
			'Pull', 'Cancel'
		);
		if (go !== 'Pull') return;
		const term = vscode.window.createTerminal({ name: `ollama pull ${pick.modelId}` });
		term.show(true);
		term.sendText(`${cmd} pull ${pick.modelId}`);
		chosen = pick.modelId;
	} else if (pick.action === 'manual' && pick.label.startsWith('$(edit)')) {
		chosen = await vscode.window.showInputBox({
			title: 'Ollama model tag',
			prompt: 'e.g. qwen3-coder:7b, phi4-mini:latest, smollm2:1.7b',
			ignoreFocusOut: true
		});
	}

	if (chosen) {
		await cfg.update('provider', 'ollama', vscode.ConfigurationTarget.Global);
		await cfg.update('model', chosen, vscode.ConfigurationTarget.Global);
		vscode.window.showInformationMessage(`Hypex: Ollama model set to ${chosen}.`);
		await onUpdated();
	}
}
