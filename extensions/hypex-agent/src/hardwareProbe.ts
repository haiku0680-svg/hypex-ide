/*---------------------------------------------------------------------------------------------
 *  Hypex Agent - Hardware probe + local model advisor.
 *
 *  Detects RAM, CPU cores, and (best-effort) GPU VRAM on the machine running
 *  Hypex, then maps that to a recommended Ollama model from the Gemma 4 /
 *  Qwen3 / Phi-4 / Llama 3.3 family. Runs once per session on activation
 *  (async, non-blocking), surfaces a single notification with an
 *  "Install & use" action that pulls the model via the existing ollama picker
 *  and sets `hypex.model` + `hypex.provider = 'ollama'`.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as os from 'os';
import { execFile } from 'child_process';

interface HardwareSnapshot {
	ramGb: number;
	cpuCores: number;
	cpuModel: string;
	gpuName?: string;
	vramGb?: number;
}

export interface ModelRecommendation {
	model: string;
	why: string;
	tier: 'tiny' | 'small' | 'medium' | 'large' | 'xl';
}

const DIAG_SEEN_KEY = 'hypex.hardwareDiag.seenVersion';
const CURRENT_DIAG_VERSION = 1;

export async function probeHardware(): Promise<HardwareSnapshot> {
	const totalBytes = os.totalmem();
	const ramGb = Math.round(totalBytes / 1e9);
	const cpus = os.cpus();
	const cpuCores = cpus.length;
	const cpuModel = cpus[0]?.model?.trim() || 'unknown CPU';

	const gpu = await probeGpu();
	return {
		ramGb,
		cpuCores,
		cpuModel,
		gpuName: gpu?.name,
		vramGb: gpu?.vramGb
	};
}

async function probeGpu(): Promise<{ name: string; vramGb: number } | undefined> {
	const nv = await runSafe('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits']);
	if (nv && nv.trim()) {
		const first = nv.trim().split('\n')[0];
		const m = first.split(',').map(s => s.trim());
		if (m.length >= 2) {
			const mb = parseInt(m[1], 10);
			if (!isNaN(mb) && mb > 0) {
				return { name: m[0], vramGb: Math.round(mb / 1024) };
			}
		}
	}

	const rocm = await runSafe('rocm-smi', ['--showmeminfo', 'vram', '--csv']);
	if (rocm && rocm.includes('vram')) {
		const lines = rocm.split('\n').filter(l => l && !l.startsWith('device'));
		const line = lines[0] || '';
		const parts = line.split(',');
		const bytes = parseInt(parts[2], 10);
		if (!isNaN(bytes) && bytes > 0) {
			return { name: 'AMD GPU (ROCm)', vramGb: Math.round(bytes / 1e9) };
		}
	}

	if (process.platform === 'win32') {
		const wmic = await runSafe('wmic', ['path', 'win32_VideoController', 'get', 'Name,AdapterRAM', '/format:csv']);
		if (wmic) {
			const lines = wmic.split('\n').map(l => l.trim()).filter(Boolean).slice(1);
			let best: { name: string; vramGb: number } | undefined;
			for (const line of lines) {
				const parts = line.split(',');
				if (parts.length < 3) continue;
				const name = parts[2] || '';
				const ramBytes = parseInt(parts[1], 10);
				if (!isNaN(ramBytes) && ramBytes > 0) {
					const vramGb = Math.round(ramBytes / 1e9);
					if (!best || vramGb > best.vramGb) {
						best = { name, vramGb };
					}
				}
			}
			if (best) return best;
		}
	}

	return undefined;
}

function runSafe(bin: string, args: string[]): Promise<string | undefined> {
	return new Promise(resolve => {
		try {
			const child = execFile(bin, args, { timeout: 4000, windowsHide: true }, (err, stdout) => {
				if (err || !stdout) {
					resolve(undefined);
					return;
				}
				resolve(stdout);
			});
			child.on('error', () => resolve(undefined));
		} catch {
			resolve(undefined);
		}
	});
}

export function recommendModel(hw: HardwareSnapshot): ModelRecommendation {
	const vram = hw.vramGb ?? 0;
	const ram = hw.ramGb;

	if (vram >= 24 || ram >= 64) {
		return {
			model: 'qwen3-coder:30b',
			why: `Qwen3-Coder 30B is the top open coding model for vibe coding (Discord bots, web apps, refactors). Fits your ${vram}GB VRAM / ${ram}GB RAM. Alternative: qwen2.5-coder:32b or gemma3:27b if you prefer general reasoning over pure code.`,
			tier: 'xl'
		};
	}

	if (vram >= 16 || ram >= 32) {
		return {
			model: 'qwen3-coder:14b',
			why: `Qwen3-Coder 14B is excellent for vibe coding in the 16-24GB range — better code instincts than Gemma 3. Fits your ${vram}GB VRAM / ${ram}GB RAM. Alternative: deepseek-coder-v2:16b or gemma3:12b for long-context general tasks.`,
			tier: 'large'
		};
	}

	if (vram >= 8 || ram >= 16) {
		return {
			model: 'qwen3-coder:7b',
			why: `Qwen3-Coder 7B is the best code-specialized model in the 6-8GB range — handles small Discord bots, static sites, CLI tools. Fits your ${vram ? vram + 'GB VRAM' : ram + 'GB RAM'}. For complex full-stack apps, switch provider to Anthropic/OpenAI (BYOK) — small models struggle past ~500 LOC.`,
			tier: 'medium'
		};
	}

	if (vram >= 4 || ram >= 8) {
		return {
			model: 'qwen2.5-coder:3b',
			why: `Qwen2.5-Coder 3B is the smallest code-specialised model that's still genuinely useful — small scripts, CLI helpers, single-file fixes. Runs on ${vram ? vram + 'GB VRAM' : ram + 'GB RAM'} without swapping. For anything multi-file, switch provider to Anthropic/OpenAI.`,
			tier: 'small'
		};
	}

	return {
		model: 'qwen2.5-coder:1.5b',
		why: `Low-memory mode (${ram}GB RAM, ${vram}GB VRAM). Qwen2.5-Coder 1.5B handles autocomplete + boilerplate on tiny hardware. For anything beyond snippets, use a cloud provider via BYOK — local models this small can't carry real projects.`,
		tier: 'tiny'
	};
}

export function describeHardware(hw: HardwareSnapshot): string {
	const parts: string[] = [];
	parts.push(`${hw.ramGb}GB RAM`);
	parts.push(`${hw.cpuCores}-core CPU`);
	if (hw.gpuName && hw.vramGb && hw.vramGb > 0) {
		parts.push(`${hw.gpuName} (${hw.vramGb}GB VRAM)`);
	} else {
		parts.push('no discrete GPU detected');
	}
	return parts.join(' · ');
}

/**
 * Called once from activate(). If we haven't shown the diag notification in
 * this install / upgrade, probe the machine, recommend a model, and offer to
 * install it. Silent if the user has already seen it. Safe to call without
 * awaiting — runs detached.
 */
export function runStartupDiagIfNeeded(context: vscode.ExtensionContext): void {
	const cfg = vscode.workspace.getConfiguration('hypex');
	if (cfg.get<boolean>('hardwareDiag.enabled', true) === false) return;

	const seen = context.globalState.get<number>(DIAG_SEEN_KEY, 0);
	if (seen >= CURRENT_DIAG_VERSION) return;

	void (async () => {
		let hw: HardwareSnapshot;
		try {
			hw = await probeHardware();
		} catch {
			return;
		}
		const rec = recommendModel(hw);
		const summary = describeHardware(hw);

		const pick = await vscode.window.showInformationMessage(
			`Hypex detected: ${summary}. Recommended local model: ${rec.model}.`,
			{ modal: false },
			'Install & use',
			'Change pick',
			'Skip'
		);

		if (pick === 'Install & use') {
			await applyRecommendation(rec);
		} else if (pick === 'Change pick') {
			await vscode.commands.executeCommand('hypex-agent.selectOllamaModel');
		}

		await context.globalState.update(DIAG_SEEN_KEY, CURRENT_DIAG_VERSION);
	})();
}

/** Cheap CLI check: returns true if `ollama` is on PATH. */
async function isOllamaInstalled(): Promise<boolean> {
	return new Promise(resolve => {
		try {
			const child = execFile('ollama', ['--version'], { timeout: 3000, windowsHide: true }, err => {
				resolve(!err);
			});
			child.on('error', () => resolve(false));
		} catch {
			resolve(false);
		}
	});
}

/**
 * Return the quoted command to run Ollama in a terminal. Falls back to the
 * full install path on Windows / macOS when PATH is stale (e.g. Ollama
 * installed after the IDE launched — new PATH entries don't reach child
 * terminals until restart).
 */
async function resolveOllamaCommand(): Promise<string | null> {
	if (await isOllamaInstalled()) return 'ollama';
	if (process.platform === 'win32') {
		const candidates = [
			require('path').join(require('os').homedir(), 'AppData', 'Local', 'Programs', 'Ollama', 'ollama.exe'),
			'C:\\Program Files\\Ollama\\ollama.exe',
			'C:\\Program Files (x86)\\Ollama\\ollama.exe',
		];
		for (const c of candidates) {
			try { if (require('fs').existsSync(c)) return `"${c}"`; } catch { /* skip */ }
		}
	}
	if (process.platform === 'darwin') {
		const mac = '/Applications/Ollama.app/Contents/Resources/ollama';
		try { if (require('fs').existsSync(mac)) return mac; } catch { /* skip */ }
	}
	return null;
}

/** Is the Ollama daemon reachable at the user's configured baseUrl? */
async function isOllamaRunning(): Promise<boolean> {
	const cfg = vscode.workspace.getConfiguration('hypex');
	const base = cfg.get<string>('ollamaBaseUrl', 'http://localhost:11434/v1')
		.replace(/\/v1\/?$/, '').replace(/\/+$/, '');
	try {
		const ctrl = new AbortController();
		const t = setTimeout(() => ctrl.abort(), 2500);
		const res = await fetch(`${base}/api/tags`, { signal: ctrl.signal });
		clearTimeout(t);
		return res.ok;
	} catch {
		return false;
	}
}

export async function applyRecommendation(rec: ModelRecommendation): Promise<void> {
	const installed = await isOllamaInstalled();
	if (!installed) {
		const pick = await vscode.window.showWarningMessage(
			`Ollama is not installed. Install it now (runs in this IDE's terminal — no browser needed)?`,
			{ modal: false },
			'Install Ollama',
			'I already installed it — retry',
			'Cancel'
		);
		if (pick === 'Install Ollama') {
			const term = vscode.window.createTerminal({ name: 'Hypex · Install Ollama' });
			term.show();
			if (process.platform === 'win32') {
				// winget installs silently in the IDE terminal — no browser.
				// After install PATH is refreshed in new shells, so we ask to reload.
				term.sendText('winget install Ollama.Ollama --accept-source-agreements --accept-package-agreements', true);
			} else {
				term.sendText('curl -fsSL https://ollama.com/install.sh | sh', true);
			}
			vscode.window.showInformationMessage(
				'Installing Ollama in the terminal. Once done, reload the IDE window (Ctrl+Shift+P → Reload Window) so PATH is updated, then come back to pick your model.',
				'Reload Window when ready'
			).then(a => {
				if (a === 'Reload Window when ready') {
					vscode.commands.executeCommand('workbench.action.reloadWindow');
				}
			});
			return;
		}
		if (pick === 'I already installed it — retry') {
			return applyRecommendation(rec);
		}
		return;
	}

	const running = await isOllamaRunning();
	if (!running) {
		const pick = await vscode.window.showWarningMessage(
			`Ollama is installed but its daemon doesn't answer at localhost:11434. Start it first.`,
			{ modal: false },
			'Start `ollama serve`',
			'Cancel'
		);
		if (pick === 'Start `ollama serve`') {
			const term = vscode.window.createTerminal({ name: 'Hypex · ollama serve' });
			term.sendText('ollama serve', true);
			term.show();
		}
		return;
	}

	const cfg = vscode.workspace.getConfiguration('hypex');
	await cfg.update('provider', 'ollama', vscode.ConfigurationTarget.Global);
	await cfg.update('model', rec.model, vscode.ConfigurationTarget.Global);

	const cmd = await resolveOllamaCommand();
	if (!cmd) {
		vscode.window.showErrorMessage(
			`Ollama runs but the CLI can't be reached — your PATH may be stale after a fresh install. Restart the IDE or run "ollama pull ${rec.model}" manually.`
		);
		return;
	}
	const term = vscode.window.createTerminal({ name: `Hypex · ollama pull ${rec.model}` });
	term.sendText(`${cmd} pull ${rec.model}`, true);
	term.show();

	vscode.window.showInformationMessage(
		`Hypex set to ollama · ${rec.model}. Pulling in the terminal — first run takes a while. Profile will auto-switch to Local Unrestricted.`
	);
}
