import * as vscode from 'vscode';
import { spawn, ChildProcess } from 'child_process';
import type { IProvider, GenerateOptions, StreamChunk, Message } from './IProvider';

/**
 * Provider that delegates to the Claude Code CLI (`claude -p ...`) installed
 * and authenticated locally by the user. Uses the user's Claude.ai Max /
 * subscription OAuth — no API key lives in Hypex for this provider.
 *
 * Claude Code has its own tool system and sandbox; we therefore do NOT pass
 * Hypex's TOOL_SCHEMAS through. The CLI is responsible for any tool calls it
 * wants to make on its own sandboxed filesystem view.
 */
export class ClaudeCodeCliProvider implements IProvider {
	readonly id = 'claude-cli';
	readonly displayName = 'Claude Code (via CLI)';

	private static toolsWarningShown = false;
	private static readonly MAX_BUFFER_BYTES = 5 * 1024 * 1024; // 5MB cap

	async *generate(options: GenerateOptions): AsyncIterable<StreamChunk> {
		const { messages, tools, signal } = options;

		if (tools && tools.length > 0 && !ClaudeCodeCliProvider.toolsWarningShown) {
			ClaudeCodeCliProvider.toolsWarningShown = true;
			void vscode.window.showWarningMessage(
				'Claude Code CLI has its own tools. Hypex tools (read_file, edit_file, run_command, ...) are disabled for this provider.'
			);
		}

		const prompt = buildPrompt(messages);
		const cfg = vscode.workspace.getConfiguration('hypex');
		const binaryPath = cfg.get<string>('claudeCli.binaryPath', 'claude') || 'claude';
		const extraArgs = cfg.get<string[]>('claudeCli.extraArgs', []) ?? [];

		const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose', ...extraArgs];

		let child: ChildProcess;
		try {
			child = spawn(binaryPath, args, {
				stdio: ['ignore', 'pipe', 'pipe'],
				shell: false,
				windowsHide: true
			});
		} catch (e) {
			yield { type: 'error', error: `Failed to spawn ${binaryPath}: ${(e as Error).message}` };
			return;
		}

		const abortHandler = (): void => {
			try {
				child.kill('SIGTERM');
				// Hard-kill shortly after if the CLI ignores SIGTERM.
				setTimeout(() => {
					try { child.kill('SIGKILL'); } catch { /* noop */ }
				}, 500);
			} catch { /* noop */ }
		};
		if (signal) {
			if (signal.aborted) {
				abortHandler();
			} else {
				signal.addEventListener('abort', abortHandler, { once: true });
			}
		}

		const chunkQueue: StreamChunk[] = [];
		let resolver: (() => void) | null = null;
		let finished = false;
		let errored: string | null = null;
		let spawnError: string | null = null;

		const push = (c: StreamChunk): void => {
			chunkQueue.push(c);
			if (resolver) { resolver(); resolver = null; }
		};
		const wake = (): void => {
			if (resolver) { resolver(); resolver = null; }
		};

		let inputTokens = 0;
		let outputTokens = 0;
		let cachedTokens = 0;

		let stdoutBuffer = '';
		let stderrBuffer = '';
		let totalBytes = 0;
		let bufferOverflow = false;

		// stdio: ['ignore', 'pipe', 'pipe'] guarantees stdout+stderr exist, but
		// ChildProcess typings mark them possibly-null. Narrow once.
		const childStdout = child.stdout;
		const childStderr = child.stderr;
		if (!childStdout || !childStderr) {
			yield { type: 'error', error: 'Claude CLI: stdio pipes unavailable.' };
			return;
		}
		childStdout.setEncoding('utf8');
		childStderr.setEncoding('utf8');

		childStdout.on('data', (data: string) => {
			totalBytes += Buffer.byteLength(data, 'utf8');
			if (totalBytes > ClaudeCodeCliProvider.MAX_BUFFER_BYTES) {
				if (!bufferOverflow) {
					bufferOverflow = true;
					push({ type: 'error', error: 'Claude CLI output exceeded 5MB cap; aborting.' });
					abortHandler();
				}
				return;
			}
			stdoutBuffer += data;
			let nlIdx: number;
			while ((nlIdx = stdoutBuffer.indexOf('\n')) >= 0) {
				const line = stdoutBuffer.slice(0, nlIdx).trim();
				stdoutBuffer = stdoutBuffer.slice(nlIdx + 1);
				if (!line) continue;
				let evt: Record<string, unknown>;
				try { evt = JSON.parse(line); } catch { continue; }
				handleEvent(evt);
			}
		});

		childStderr.on('data', (data: string) => {
			stderrBuffer += data;
			if (stderrBuffer.length > 64 * 1024) {
				stderrBuffer = stderrBuffer.slice(-64 * 1024);
			}
		});

		child.on('error', (err: NodeJS.ErrnoException) => {
			if (err.code === 'ENOENT') {
				spawnError = `Claude Code CLI not installed ("${binaryPath}" not found in PATH). See https://docs.anthropic.com/claude-code`;
			} else {
				spawnError = `Claude CLI spawn error: ${err.message}`;
			}
			finished = true;
			wake();
		});

		child.on('close', (code: number | null) => {
			if (!finished) {
				if (code !== 0 && code !== null) {
					const tail = stderrBuffer.trim().slice(-500) || '(no stderr)';
					errored = `Claude CLI exited with code ${code}: ${tail}`;
				}
				finished = true;
				wake();
			}
		});

		function handleEvent(evt: Record<string, unknown>): void {
			const type = evt.type as string | undefined;

			// The `stream-json` format from claude CLI emits envelopes like:
			//   { "type": "assistant", "message": { "content": [{ "type":"text", "text":"..." }], "usage": {...} } }
			//   { "type": "result", "result": "...", "usage": {...}, "total_cost_usd": ... }
			// We extract text deltas from assistant messages and usage from message/result events.

			if (type === 'assistant' || type === 'message') {
				const msg = (evt.message ?? evt) as Record<string, unknown> | undefined;
				if (msg) {
					const content = msg.content;
					if (Array.isArray(content)) {
						for (const block of content) {
							if (block && typeof block === 'object') {
								const b = block as Record<string, unknown>;
								if (b.type === 'text' && typeof b.text === 'string' && b.text) {
									push({ type: 'text', text: b.text });
								}
							}
						}
					} else if (typeof content === 'string' && content) {
						push({ type: 'text', text: content });
					}
					const usage = msg.usage as Record<string, number> | undefined;
					if (usage) {
						if (typeof usage.input_tokens === 'number') inputTokens = usage.input_tokens;
						if (typeof usage.output_tokens === 'number') outputTokens = usage.output_tokens;
						if (typeof usage.cache_read_input_tokens === 'number') cachedTokens = usage.cache_read_input_tokens;
					}
				}
			} else if (type === 'content_block_delta') {
				const delta = evt.delta as { type?: string; text?: string } | undefined;
				if (delta?.type === 'text_delta' && delta.text) {
					push({ type: 'text', text: delta.text });
				}
			} else if (type === 'result') {
				const usage = evt.usage as Record<string, number> | undefined;
				if (usage) {
					if (typeof usage.input_tokens === 'number') inputTokens = usage.input_tokens;
					if (typeof usage.output_tokens === 'number') outputTokens = usage.output_tokens;
					if (typeof usage.cache_read_input_tokens === 'number') cachedTokens = usage.cache_read_input_tokens;
				}
				// If no assistant deltas came through, fall back to the final result text.
				const resultText = evt.result;
				if (typeof resultText === 'string' && resultText && outputTokens === 0) {
					// Heuristic: only yield final text if we've streamed nothing yet.
					push({ type: 'text', text: resultText });
				}
			}
		}

		try {
			while (true) {
				while (chunkQueue.length > 0) {
					const c = chunkQueue.shift()!;
					yield c;
				}
				if (finished) break;
				await new Promise<void>(r => { resolver = r; });
			}

			if (spawnError) {
				yield { type: 'error', error: spawnError };
				return;
			}
			if (errored) {
				yield { type: 'error', error: errored };
				return;
			}

			yield { type: 'done', usage: { inputTokens, outputTokens, cachedTokens } };
		} finally {
			if (signal) signal.removeEventListener('abort', abortHandler);
			if (!child.killed && child.exitCode === null) {
				try { child.kill('SIGTERM'); } catch { /* noop */ }
			}
		}
	}
}

/**
 * Flatten Hypex's role-tagged message list into a single prompt string.
 * The Claude Code CLI expects one `-p` prompt; tool results, assistant turns
 * and user turns are interleaved with minimal markers so the CLI can read the
 * conversation history coherently.
 */
function buildPrompt(messages: Message[]): string {
	const parts: string[] = [];
	for (const m of messages) {
		if (m.role === 'system') {
			parts.push(`# System\n${m.content}`);
		} else if (m.role === 'user') {
			parts.push(`# User\n${m.content}`);
		} else if (m.role === 'assistant') {
			if (m.content) parts.push(`# Assistant\n${m.content}`);
			if (m.tool_calls && m.tool_calls.length > 0) {
				for (const tc of m.tool_calls) {
					parts.push(`# Assistant tool call (ignored — CLI uses its own tools)\n${tc.name}(${JSON.stringify(tc.arguments)})`);
				}
			}
		} else if (m.role === 'tool') {
			parts.push(`# Tool result\n${m.content}`);
		}
	}
	return parts.join('\n\n');
}
