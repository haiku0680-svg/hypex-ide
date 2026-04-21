import * as vscode from 'vscode';
import type { IProvider, Message, StreamChunk, ToolSchema } from '../providers/IProvider';
import { TOOLS, TOOL_SCHEMAS, type ToolContext } from '../tools/tools';
import { buildSystemPrompt } from './systemPrompt';
import { resolveActiveProfile } from './profiles';
import { ensureCheckpointManagerInitialized } from '../checkpoints';
import { getMcpRegistry } from '../mcp/mcpRegistry';
import { getCostTracker } from '../costTracker';
import { friendlyErrorMarkdown } from '../errorFormatter';
import { compressHistory, countTokens, readCompressionConfig } from './contextCompression';

const MODIFYING_TOOLS = new Set(['write_file', 'edit_file', 'run_command']);

/** Build the effective tool list by merging built-in tools with MCP-provided tools. */
async function buildToolSchemas(): Promise<{ schemas: ToolSchema[]; mcpRouting: Map<string, { server: string; tool: string }> }> {
	const schemas: ToolSchema[] = TOOL_SCHEMAS.slice();
	const mcpRouting = new Map<string, { server: string; tool: string }>();
	try {
		const registry = getMcpRegistry();
		const tools = await registry.getAllTools();
		for (const t of tools) {
			const name = t.qualifiedName;
			// Guard against collisions with built-in names.
			if (TOOLS[name]) continue;
			schemas.push({
				name,
				description: `[MCP:${t.server}] ${t.tool.description ?? t.tool.name}`,
				parameters: {
					type: 'object',
					properties: (t.tool.inputSchema?.properties ?? {}) as Record<string, unknown>,
					required: t.tool.inputSchema?.required
				}
			});
			mcpRouting.set(name, { server: t.server, tool: t.tool.name });
		}
	} catch (e) {
		// Never let MCP break the agent loop.
		// eslint-disable-next-line no-console
		console.warn('[hypex] buildToolSchemas mcp enrichment failed:', (e as Error).message);
	}
	return { schemas, mcpRouting };
}

export interface AgentEvent {
	type: 'text' | 'tool_start' | 'tool_end' | 'done' | 'error' | 'usage' | 'profile' | 'info' | 'compressed';
	text?: string;
	toolName?: string;
	toolArgs?: Record<string, unknown>;
	toolResult?: string;
	error?: string;
	usage?: {
		inputTokens: number;
		outputTokens: number;
		cachedTokens?: number;
		cacheWriteTokens?: number;
		cost?: number;
		model?: string;
	};
	profile?: {
		id: string;
		name: string;
		icon: string;
		autoSwitched: boolean;
	};
	/** Payload for `compressed` events — lets the webview update the token meter. */
	compression?: {
		beforeTokens: number;
		afterTokens: number;
		compressedCount: number;
	};
}

export interface RunOptions {
	userMessage: string;
	history: Message[];
	provider: IProvider;
	maxIterations?: number;
	signal?: AbortSignal;
	autoApprove: Set<string>;
	onApproval?: (name: string, args: Record<string, unknown>) => Promise<boolean>;
	/**
	 * Called right after the agent auto-compresses older history. Receives the
	 * non-system messages of the new condensed transcript so the caller can
	 * persist it on the session. Optional — if unset the compression still
	 * happens in memory for the current turn but won't persist.
	 */
	onHistoryCompressed?: (compactedHistory: Message[]) => void;
}

export async function* runAgent(options: RunOptions): AsyncIterable<AgentEvent> {
	const { userMessage, history, provider, maxIterations = 20, signal, autoApprove, onApproval, onHistoryCompressed } = options;

	const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
	const toolCtx: ToolContext = { workspaceRoot, autoApprove };

	const activeFilePath = vscode.window.activeTextEditor?.document.uri.fsPath;
	const { profile, autoSwitched } = resolveActiveProfile(provider.id, userMessage);
	const systemPrompt = await buildSystemPrompt(activeFilePath, userMessage, profile);

	// Surface which profile is in effect so the UI can show a badge and — in
	// auto mode — a "switched to X" chip when the classifier fired.
	yield {
		type: 'profile',
		profile: {
			id: profile.id,
			name: profile.name,
			icon: profile.icon,
			autoSwitched
		}
	};

	const messages: Message[] = [
		{ role: 'system', content: systemPrompt },
		...history,
		{ role: 'user', content: userMessage }
	];

	const { schemas: toolSchemas, mcpRouting } = await buildToolSchemas();

	for (let iter = 0; iter < maxIterations; iter++) {
		if (signal?.aborted) {
			yield { type: 'error', error: friendlyErrorMarkdown('aborted') };
			return;
		}

		// Auto-compression: if the conversation grew past the configured
		// threshold, condense older turns into a summary before calling the
		// provider. Failures are non-fatal — we log and continue with the
		// uncompressed history.
		try {
			const compCfg = readCompressionConfig();
			if (compCfg.enabled) {
				const tokenCount = countTokens(messages);
				if (tokenCount > compCfg.triggerAt) {
					yield { type: 'info', text: 'Context near limit, compressing older messages...' };
					const result = await compressHistory(messages, provider, compCfg.keepLastN);
					if (result && result.compressedCount > 0 && result.afterTokens < result.beforeTokens) {
						// Mutate in place so the rest of the loop keeps working.
						messages.length = 0;
						messages.push(...result.messages);
						// Notify caller so it can persist the condensed history
						// (sessions keep non-system messages only).
						try {
							onHistoryCompressed?.(result.messages.filter(m => m.role !== 'system'
								|| m.content.startsWith('[CONTEXT SUMMARY')));
						} catch (e) {
							// eslint-disable-next-line no-console
							console.warn('[hypex] onHistoryCompressed threw:', (e as Error).message);
						}
						yield {
							type: 'compressed',
							compression: {
								beforeTokens: result.beforeTokens,
								afterTokens: result.afterTokens,
								compressedCount: result.compressedCount
							}
						};
					} else if (!result) {
						yield { type: 'info', text: 'Compression failed, continuing with full history.' };
					}
				}
			}
		} catch (e) {
			// eslint-disable-next-line no-console
			console.warn('[hypex] compression step threw:', (e as Error).message);
		}

		let pendingText = '';
		const pendingToolCalls: { id: string; name: string; arguments: Record<string, unknown> }[] = [];
		let errored = false;
		let iterUsage: StreamChunk['usage'] | undefined;

		for await (const chunk of provider.generate({ messages, tools: toolSchemas, signal })) {
			const c = chunk as StreamChunk;
			if (c.type === 'text' && c.text) {
				pendingText += c.text;
				yield { type: 'text', text: c.text };
			} else if (c.type === 'tool_call' && c.toolCall) {
				pendingToolCalls.push(c.toolCall);
			} else if (c.type === 'done') {
				iterUsage = c.usage;
			} else if (c.type === 'error') {
				yield { type: 'error', error: friendlyErrorMarkdown(c.error ?? 'unknown') };
				errored = true;
				break;
			}
		}

		// Record the LLM call cost for this iteration. Best-effort: never let
		// a tracker error break the agent.
		if (iterUsage && (iterUsage.inputTokens > 0 || iterUsage.outputTokens > 0)) {
			try {
				const cfg = vscode.workspace.getConfiguration('hypex');
				const model = cfg.get<string>('model', provider.id);
				const tracker = getCostTracker();
				if (tracker) {
					await tracker.recordCall(
						model,
						iterUsage.inputTokens,
						iterUsage.outputTokens,
						iterUsage.cachedTokens,
						iterUsage.cacheWriteTokens,
						profile.id
					);
				}
				const { estimateCost } = await import('../pricing');
				const cost = estimateCost(
					model,
					iterUsage.inputTokens,
					iterUsage.outputTokens,
					iterUsage.cachedTokens,
					iterUsage.cacheWriteTokens
				);
				yield { type: 'usage', usage: { ...iterUsage, cost, model } };
			} catch (e) {
				// eslint-disable-next-line no-console
				console.warn('[hypex] cost tracking failed:', (e as Error).message);
			}
		}

		if (errored) return;

		messages.push({
			role: 'assistant',
			content: pendingText,
			tool_calls: pendingToolCalls.length > 0 ? pendingToolCalls : undefined
		});

		if (pendingToolCalls.length === 0) {
			yield { type: 'done' };
			return;
		}

		// Checkpoint BEFORE the batch of tool calls if any of them will modify files.
		const willModify = pendingToolCalls.some(tc => MODIFYING_TOOLS.has(tc.name));
		if (willModify) {
			const cfg = vscode.workspace.getConfiguration('hypex');
			if (cfg.get<boolean>('checkpoints.enabled', true) && cfg.get<boolean>('checkpoints.autoCreate', true)) {
				try {
					const mgr = await ensureCheckpointManagerInitialized();
					if (mgr) {
						const label = (userMessage || 'agent action').slice(0, 120);
						await mgr.createCheckpoint(label);
					}
				} catch (e) {
					// Never let checkpointing crash the agent loop
					// eslint-disable-next-line no-console
					console.warn('[hypex] checkpoint before tool batch failed:', (e as Error).message);
				}
			}
		}

		// Plan mode: block any tool that mutates state (write, edit, run, desktop
		// control, artifact write, memory mutations). Read-only tools still pass
		// so the agent can inspect the codebase while planning.
		const planMode = vscode.workspace.getConfiguration('hypex').get<boolean>('agent.planMode', false);
		const READ_ONLY_TOOLS = new Set<string>([
			'read_file', 'search_codebase', 'list_directory', 'read_sqlite',
			'web_fetch', 'web_search', 'read_memory', 'artifact_list',
			'desktop_screenshot', // passive capture for planning
		]);

		for (const tc of pendingToolCalls) {
			const handler = TOOLS[tc.name];
			const mcpRoute = mcpRouting.get(tc.name);
			if (!handler && !mcpRoute) {
				messages.push({ role: 'tool', tool_call_id: tc.id, content: `unknown tool: ${tc.name}` });
				continue;
			}

			// Plan mode gate: block mutating tools. MCP tools are blocked too
			// (we don't know their semantics reliably; safer to assume mutating).
			if (planMode && !READ_ONLY_TOOLS.has(tc.name)) {
				const msg = `plan_mode_blocked: Hypex is in Plan mode — "${tc.name}" is a mutating tool and won't run until the user exits Plan mode. Finish the plan and wait for approval. Toggle via the status bar or "Hypex: Toggle Plan Mode".`;
				yield { type: 'tool_end', toolName: tc.name, toolResult: msg };
				messages.push({ role: 'tool', tool_call_id: tc.id, content: msg });
				continue;
			}

			// '*' is a sentinel set by full-auto mode — bypass all approvals.
			if (!autoApprove.has('*') && !autoApprove.has(tc.name) && onApproval) {
				const approved = await onApproval(tc.name, tc.arguments);
				if (!approved) {
					yield { type: 'tool_end', toolName: tc.name, toolResult: 'user denied' };
					messages.push({ role: 'tool', tool_call_id: tc.id, content: 'user denied execution' });
					continue;
				}
			}

			yield { type: 'tool_start', toolName: tc.name, toolArgs: tc.arguments };
			let content: string;
			let ok = true;
			if (mcpRoute) {
				try {
					content = await getMcpRegistry().callTool(mcpRoute.server, mcpRoute.tool, tc.arguments);
					ok = !content.startsWith('ERROR:');
				} catch (e) {
					content = `ERROR: ${(e as Error).message}`;
					ok = false;
				}
			} else {
				try {
					const result = await handler!(tc.arguments, toolCtx);
					content = result.content;
					ok = result.ok;
				} catch (e) {
					// Keep the loop alive when a tool throws unexpectedly — the
					// model can see the error in the tool result and decide what
					// to do next. Otherwise a single bad argument kills the whole
					// turn.
					content = `Tool ${tc.name} threw: ${(e as Error).message}`;
					ok = false;
				}
			}
			yield { type: 'tool_end', toolName: tc.name, toolResult: content };
			messages.push({
				role: 'tool',
				tool_call_id: tc.id,
				content: ok ? content : `ERROR: ${content}`
			});
		}
	}

	yield { type: 'error', error: friendlyErrorMarkdown(`max iterations (${maxIterations}) reached`) };
}
