/*---------------------------------------------------------------------------------------------
 *  Hypex Agent - Ollama model picker. Extracted so the large fetch/listing
 *  logic is only loaded when the user actually invokes the command.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

interface OllamaTag { name: string; size?: number; }

export async function runOllamaPicker(onUpdated: () => Promise<void>): Promise<void> {
	const cfg = vscode.workspace.getConfiguration('hypex');
	const baseUrl = cfg.get<string>('ollamaBaseUrl', 'http://localhost:11434/v1');
	// Ollama OpenAI-compatible endpoint is /v1; tag list lives at the native /api/tags.
	const tagsUrl = baseUrl.replace(/\/v1\/?$/, '').replace(/\/+$/, '') + '/api/tags';
	const recommended = cfg.get<string[]>('ollama.quickPickModels', [
		// Gemma 4 (Apr 2026) — Apache 2.0, built from Gemini 3 research.
		// 31B dense is #3 on the Arena open LLM leaderboard.
		'gemma4:4b',
		'gemma4:26b',
		'gemma4:31b',
		// Coding specialists
		'qwen3-coder:7b',
		'qwen3:4b',
		'phi4-mini:latest',
		// Legacy but still solid
		'gemma3:4b',
		'llama3.3:latest',
		'smollm2:1.7b'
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
		const go = await vscode.window.showInformationMessage(
			`Pull ${pick.modelId} now? First run may take several minutes.`,
			'Pull', 'Cancel'
		);
		if (go !== 'Pull') return;
		const term = vscode.window.createTerminal({ name: `ollama pull ${pick.modelId}` });
		term.show(true);
		term.sendText(`ollama pull ${pick.modelId}`);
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
