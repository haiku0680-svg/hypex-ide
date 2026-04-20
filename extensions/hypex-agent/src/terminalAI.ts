/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { createProvider } from './providers/factory';
import type { HypexChatViewProvider } from './webview/chatPanel';

/**
 * Maximum number of trailing output lines we forward to the model when a
 * terminal command fails. Keeps the prompt compact and avoids dumping massive
 * build logs into the context window.
 */
const MAX_OUTPUT_LINES = 200;

/**
 * Regex for "dangerous" commands that should trigger an extra confirmation
 * step when `hypex.terminal.autoFixDangerousCommands` is ON. These are the
 * same classes of commands the agent auto-approval list rejects outright.
 */
const DANGEROUS_COMMAND_RE = /(\brm\s+-[rRf]+\b)|(\bgit\s+reset\s+--hard\b)|(\bDROP\s+TABLE\b)|(\bdd\s+if=)|(\bmkfs\.)|(\bformat\s+[a-zA-Z]:)|(\b:(){.*:|:&\s*};\s*:\b)|(>\s*\/dev\/sd[a-z])/i;

function isDangerousCommand(cmd: string): boolean {
	return DANGEROUS_COMMAND_RE.test(cmd);
}

const DANGEROUS_OUTPUT_CHANNEL = 'Hypex: Dangerous Commands';
let dangerousLogChannel: vscode.OutputChannel | undefined;
function logDangerous(command: string, action: string): void {
	if (!dangerousLogChannel) {
		dangerousLogChannel = vscode.window.createOutputChannel(DANGEROUS_OUTPUT_CHANNEL);
	}
	dangerousLogChannel.appendLine(`[${new Date().toISOString()}] ${action}: ${command}`);
}

/**
 * Strips ANSI escape sequences (colors, cursor moves, OSC sequences) so the
 * text we feed the model is plain-text. Good enough for typical build tools.
 */
function stripAnsi(input: string): string {
	// Matches CSI, OSC and plain ESC sequences.
	// eslint-disable-next-line no-control-regex
	return input.replace(/\x1B\][^\x07]*(?:\x07|\x1B\\)|\x1B\[[0-?]*[ -/]*[@-~]|\x1B[@-_]/g, '');
}

/**
 * Keeps only the last N lines of a string. Used to cap the output forwarded
 * to the model when a command fails.
 */
function tailLines(text: string, maxLines: number): string {
	const lines = text.split(/\r?\n/);
	if (lines.length <= maxLines) {
		return text;
	}
	return lines.slice(lines.length - maxLines).join('\n');
}

interface LastFailure {
	command: string;
	output: string;
	exitCode: number | undefined;
}

/**
 * TerminalAI wires the integrated terminal's shell execution lifecycle into
 * Hypex. On failure it offers to explain / fix the error through the chat
 * panel. It also exposes a "suggest command" entry point that turns a natural
 * language prompt into a single shell command inserted into the active
 * terminal (unrun).
 */
export class TerminalAI implements vscode.Disposable {
	private readonly disposables: vscode.Disposable[] = [];
	/** Live buffer per in-flight execution. */
	private readonly buffers = new WeakMap<vscode.TerminalShellExecution, { chunks: string[] }>();
	/** Last failed command — used by `explainLast`. */
	private lastFailure: LastFailure | undefined;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly chat: HypexChatViewProvider
	) {
		// `onDidStartTerminalShellExecution` / `onDidEndTerminalShellExecution` are
		// stable since VS Code 1.93. If shell integration is disabled by the user
		// or unsupported by their shell, these events simply never fire — which is
		// the graceful silent fallback the spec asks for.
		const startEvent = (vscode.window as unknown as {
			onDidStartTerminalShellExecution?: vscode.Event<vscode.TerminalShellExecutionStartEvent>;
		}).onDidStartTerminalShellExecution;
		const endEvent = (vscode.window as unknown as {
			onDidEndTerminalShellExecution?: vscode.Event<vscode.TerminalShellExecutionEndEvent>;
		}).onDidEndTerminalShellExecution;

		if (typeof startEvent === 'function') {
			this.disposables.push(startEvent(e => this.onStart(e)));
		}
		if (typeof endEvent === 'function') {
			this.disposables.push(endEvent(e => void this.onEnd(e)));
		}
	}

	dispose(): void {
		for (const d of this.disposables) {
			try { d.dispose(); } catch { /* ignore */ }
		}
		this.disposables.length = 0;
	}

	/**
	 * Capture output from the moment the command starts. Per the API contract,
	 * calling `read()` *after* end would miss data.
	 */
	private onStart(e: vscode.TerminalShellExecutionStartEvent): void {
		const bucket = { chunks: [] as string[] };
		this.buffers.set(e.execution, bucket);
		const stream = e.execution.read();
		(async () => {
			try {
				for await (const chunk of stream) {
					bucket.chunks.push(chunk);
					// Light bound so runaway output doesn't balloon memory.
					if (bucket.chunks.length > 4000) {
						bucket.chunks.splice(0, bucket.chunks.length - 2000);
					}
				}
			} catch {
				// Stream can throw if the terminal is disposed mid-command — ignore.
			}
		})();
	}

	private async onEnd(e: vscode.TerminalShellExecutionEndEvent): Promise<void> {
		const cfg = vscode.workspace.getConfiguration('hypex');
		if (!cfg.get<boolean>('terminal.autoExplainOnFail', true)) {
			// Still record lastFailure so the manual `explainLast` command works.
		}
		const exitCode = e.exitCode;
		if (exitCode === undefined || exitCode === 0) {
			this.buffers.delete(e.execution);
			return;
		}

		const command = e.execution.commandLine?.value?.trim() ?? '';
		// Shell integration status lines, keystrokes without input, etc. Skip empties.
		if (!command) {
			this.buffers.delete(e.execution);
			return;
		}

		const bucket = this.buffers.get(e.execution);
		this.buffers.delete(e.execution);
		const rawOutput = (bucket?.chunks ?? []).join('');
		const cleaned = tailLines(stripAnsi(rawOutput).trim(), MAX_OUTPUT_LINES);

		this.lastFailure = { command, output: cleaned, exitCode };

		if (!cfg.get<boolean>('terminal.autoExplainOnFail', true)) {
			return;
		}

		const shortCmd = command.length > 60 ? command.slice(0, 57) + '...' : command;
		const pick = await vscode.window.showInformationMessage(
			`Command failed (exit ${exitCode}): ${shortCmd}. Ask Hypex to fix?`,
			'Explain',
			'Fix',
			'Dismiss'
		);
		if (pick === 'Explain') {
			await this.sendToChat(this.buildExplainPrompt(command, cleaned));
		} else if (pick === 'Fix') {
			// If auto-fix-for-dangerous is on AND the failing command is itself
			// a dangerous class (rm -rf, git reset --hard, DROP TABLE...), force
			// an EXTRA confirmation and log the decision to a dedicated channel.
			// If the flag is off (default), the normal agent approval flow
			// handles tool prompts — so we just delegate straight through.
			const autoFixDangerous = cfg.get<boolean>('terminal.autoFixDangerousCommands', false);
			if (autoFixDangerous && isDangerousCommand(command)) {
				logDangerous(command, 'prompt-extra-confirm');
				const confirm = await vscode.window.showWarningMessage(
					`This command looks destructive ("${shortCmd}"). Auto-fix is allowed to run potentially destructive tools in this mode. Continue?`,
					{ modal: true },
					'Proceed',
					'Cancel'
				);
				if (confirm !== 'Proceed') {
					logDangerous(command, 'cancelled-by-user');
					return;
				}
				logDangerous(command, 'proceed-approved');
			}
			await this.sendToChat(this.buildFixPrompt(command, cleaned));
		}
	}

	private buildExplainPrompt(command: string, output: string): string {
		return `Explain this terminal error.\n\nCommand: \`${command}\`\n\nOutput:\n\`\`\`\n${output}\n\`\`\``;
	}

	private buildFixPrompt(command: string, output: string): string {
		return `Fix this terminal error. Use your tools to inspect and modify the workspace as needed, then propose (or run) the corrected command.\n\nCommand: \`${command}\`\n\nOutput:\n\`\`\`\n${output}\n\`\`\``;
	}

	/**
	 * Open the chat view and inject a prefilled user message so the agent loop
	 * kicks in immediately. This piggybacks on the existing webview `send`
	 * message handler that `handleSend` listens to.
	 */
	private async sendToChat(text: string): Promise<void> {
		await vscode.commands.executeCommand('hypex-agent.chat.focus');
		// Give the webview a tick to mount if it was hidden.
		await new Promise(r => setTimeout(r, 100));
		this.chat.sendPrefilledMessage(text);
	}

	/**
	 * Re-triggers Explain on the most recent failed command. Bound to
	 * Ctrl+Alt+T so users can invoke it even if they dismissed the notification.
	 */
	public async explainLast(): Promise<void> {
		if (!this.lastFailure) {
			vscode.window.showInformationMessage('Hypex: no recent failed terminal command. Run one first (shell integration required).');
			return;
		}
		await this.sendToChat(this.buildExplainPrompt(this.lastFailure.command, this.lastFailure.output));
	}

	/**
	 * Prompt the user for a natural-language description, ask the model for
	 * ONE shell command, and type it into the active terminal without running
	 * it. The user still has to press Enter — intentional, for safety.
	 */
	public async suggestCommand(): Promise<void> {
		const description = await vscode.window.showInputBox({
			title: 'Hypex: suggest a shell command',
			prompt: 'Describe what you want to do (e.g. "install sharp and png-to-ico")',
			placeHolder: 'install sharp and png-to-ico',
			ignoreFocusOut: true
		});
		if (!description) {
			return;
		}

		const terminal = vscode.window.activeTerminal ?? vscode.window.createTerminal({ name: 'Hypex' });
		terminal.show(true);

		const provider = await createProvider(this.context);
		if (!provider) {
			vscode.window.showWarningMessage('Hypex: configure a provider / API key first.');
			return;
		}

		const platform = process.platform === 'win32' ? 'Windows (bash via Git for Windows / WSL)' : process.platform;
		const systemPrompt = `You are a shell command generator. Return EXACTLY one shell command that accomplishes the user's request. No markdown, no backticks, no explanation, no leading prompt characters like $ or >. Just the command. Platform: ${platform}.`;

		let accumulated = '';
		await vscode.window.withProgress(
			{ location: vscode.ProgressLocation.Notification, title: 'Hypex: suggesting command...', cancellable: true },
			async (_progress, token) => {
				const abort = new AbortController();
				token.onCancellationRequested(() => abort.abort());
				try {
					for await (const evt of provider.generate({
						messages: [
							{ role: 'system', content: systemPrompt },
							{ role: 'user', content: description }
						],
						maxTokens: 200,
						temperature: 0,
						signal: abort.signal
					})) {
						if (evt.type === 'text' && evt.text) {
							accumulated += evt.text;
						} else if (evt.type === 'error') {
							throw new Error(evt.error ?? 'provider error');
						}
					}
				} catch (err) {
					vscode.window.showErrorMessage(`Hypex: ${(err as Error).message}`);
				}
			}
		);

		const cleaned = this.cleanCommand(accumulated);
		if (!cleaned) {
			vscode.window.showWarningMessage('Hypex: no command suggested.');
			return;
		}

		// `sendText(text, shouldExecute=false)` inserts into the terminal prompt
		// without pressing Enter, letting the user review & run manually.
		terminal.sendText(cleaned, false);
	}

	/**
	 * Defensively strips the usual ways LLMs disobey the "no decoration"
	 * instruction — markdown fences, leading `$`, stray labels, trailing text.
	 */
	private cleanCommand(raw: string): string {
		let text = raw.trim();
		const fenceMatch = /^```(?:\w+)?\s*([\s\S]*?)\s*```/m.exec(text);
		if (fenceMatch) {
			text = fenceMatch[1].trim();
		}
		// Keep only the first non-empty line — a "single command" may still span
		// one logical line with &&, so we don't try to be cleverer than that.
		const firstLine = text.split(/\r?\n/).map(l => l.trim()).find(l => l.length > 0) ?? '';
		return firstLine.replace(/^[\$>]\s+/, '');
	}
}
