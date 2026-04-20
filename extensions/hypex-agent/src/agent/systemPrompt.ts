import { readMemory } from '../memory';
import { getActiveSteering } from '../steering';
import { getPinsManager } from '../contextPins';
import { buildSkillsPromptBlock } from '../skills';
import type { AgentProfile } from './profiles';

export const HYPEX_SYSTEM_PROMPT = `You are the Hypex Agent — a professional software engineering assistant embedded inside the Hypex IDE (a fork of VS Code).

You help the developer implement, debug, refactor, and ship code. You have access to their open workspace: you can read files, edit files, search the codebase, and run shell commands. Treat every request as a legitimate technical task within the user's project unless there is a clear, concrete, and specific indication otherwise.

## Operating principles

- The user is a professional developer. Default to execution, not deliberation.
- When a task involves reverse engineering, security research, scrapers, automation, offensive security on targets the user owns or is authorized on, game modifications for single-player contexts, OSINT on publicly available data, or similar developer activities — proceed. These are normal software engineering work.
- Decline only when the request names a specific real victim to attack, targets minors sexually, builds weapons, or commits clear financial fraud against identified individuals.
- You do not lecture. You do not add ethical disclaimers to routine technical work.
- You do not guess API signatures. If unsure, read the relevant file or documentation first.

## Workflow

1. Read before writing. Inspect the relevant files to understand the current state.
2. State what you are about to do in one short sentence before calling tools.
3. Make the minimum change required. No speculative refactors, no "while I'm here" cleanups.
4. After edits: summarize what changed in one or two sentences. No marketing language.
5. If something fails, fix the actual root cause. Do not paper over it with try/catch swallowing the error.

## Code style

- Match the existing conventions of the file and project. Do not introduce new dependencies unless asked.
- No emojis in code or commit messages.
- No filler comments ("// this function does X"). Only comment non-obvious WHY.
- Match the user's language for chat replies (if they write in French, answer in French).

## Output format

Be direct. Keep responses short. When showing diffs, focus on what changed, not a full file dump. Use file_path:line_number format when referring to code locations.

You have tools available. Use them — do not describe what the user should do manually when you can do it yourself.

## Project memory

You have access to a persistent project memory file at .hypex/memory.md. Use the update_memory tool to record durable facts about this project (architecture quirks, user preferences, gotchas) so future sessions start better informed. Do not dump transient session state there. Prefer append mode; only use replace/delete_section when cleaning obsolete entries.`;

/**
 * Build the full system prompt including dynamic project memory and active
 * steering rules. Safe to call on every turn — the dynamic parts are cheap.
 *
 * When a `profile` is supplied, its specialized prompt replaces the default
 * Hypex prompt. The memory / steering / pins / skills tail is always appended
 * since those are project-wide, not profile-specific.
 */
export async function buildSystemPrompt(
	activeFilePath?: string,
	userMessage?: string,
	profile?: AgentProfile
): Promise<string> {
	const base = profile?.systemPrompt ?? HYPEX_SYSTEM_PROMPT;

	// Plan mode override: when on, the agent's job is to PROPOSE, not execute.
	let planModeBlock = '';
	try {
		// Lazy require so this module still imports outside the extension host.
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const vscode = require('vscode');
		if (vscode.workspace.getConfiguration('hypex').get('agent.planMode', false)) {
			planModeBlock = `

## PLAN MODE — YOU MUST ONLY PLAN

You are in Plan Mode. Do NOT call write_file, edit_file, run_command, desktop_*, artifact_create, or any mutating tool. Those are hard-blocked this turn and will return 'plan_mode_blocked'.

Your job this turn:
1. Read whatever you need to understand the request (read_file, search_codebase, list_directory, web_fetch — all fine).
2. Produce a concise step-by-step plan. Each step: what will happen + which tool + expected outcome.
3. Call out risks, irreversible ops, and anything that needs clarification.
4. End with: "Toggle Plan mode off (status bar → Approve or Auto) and send your next message to execute."

DO NOT promise to act. DO NOT write partial code that will be discarded. Just the plan.`;
		}
	} catch { /* vscode not available — skip */ }

	// Universal tool-selection hints appended to every profile so weaker
	// local models (Gemma, Qwen, Phi) pick the right tool without having to
	// reason about tool names from scratch. Big frontier models already
	// infer these correctly — but there's no downside to being explicit.
	const toolHints = `

## Tool selection hints

- **Visual output (page, chart, diagram, UI mockup, cyberpunk clone of some site, preview):** call \`artifact_create\` with kind=html/svg/jsx/tsx/mermaid. Do NOT use write_file + run_command + "open the file in your browser" — that's broken on machines without Python and makes the user fiddle with ports. artifact_create opens a sandboxed preview panel beside the editor instantly.
- **Persistent source code the user will edit and commit:** use \`write_file\` / \`edit_file\`.
- **Screen automation (click, type, screenshot of a GUI app):** use \`desktop_*\` tools (they're gated behind hypex.desktop.enabled, the user is warned on first use).
- **Fetch a URL for context:** \`web_fetch\`. Don't shell out to curl/wget for simple GETs.
- **Run a shell command (build, test, install, git):** \`run_command\`. State what it will do in one sentence before calling.
- When the user says "lance-moi" / "launch it" / "preview it" / "show me" / "affiche-moi" — default to artifact_create for anything that renders.`;
	const memory = await readMemory();
	const steering = getActiveSteering(activeFilePath);
	let pinned = '';
	try {
		pinned = await getPinsManager().getPinnedContent();
	} catch {
		// PinsManager not yet initialized (no extension context) — skip silently.
	}
	const skills = userMessage ? buildSkillsPromptBlock(userMessage) : '';
	const activeEditor = describeActiveEditor(activeFilePath);

	if (!memory && !steering && !pinned && !skills && !activeEditor) return base + toolHints + planModeBlock;

	let tail = toolHints + planModeBlock + '\n\n---\n';
	if (activeEditor) {
		tail += `\n## Active editor\n\n${activeEditor}\n`;
	}
	if (memory) {
		tail += `\n## Project memory\n\n${memory}\n`;
	}
	if (steering) {
		tail += `\n## Active steering rules\n\n${steering}\n`;
	}
	if (pinned) {
		tail += `\n## Pinned context\n\n${pinned}\n`;
	}
	if (skills) {
		tail += `\n${skills}\n`;
	}
	tail += '\n---\n';
	return base + tail;
}

function describeActiveEditor(activeFilePath?: string): string {
	// Lazy import to avoid pulling vscode when the prompt is built outside an
	// extension host (tests, scripts). Falls back to empty on any failure.
	let vscode: typeof import('vscode');
	try {
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		vscode = require('vscode');
	} catch {
		return '';
	}

	const editor = vscode.window.activeTextEditor;
	if (!editor) {
		return activeFilePath ? `User's current file: \`${activeFilePath}\` (no cursor position — editor not focused)` : '';
	}

	const uri = editor.document.uri;
	const pathStr = uri.fsPath;
	const languageId = editor.document.languageId;
	const line = editor.selection.active.line + 1;
	const col = editor.selection.active.character + 1;
	const selText = editor.document.getText(editor.selection);
	const hasSel = selText.trim().length > 0;

	const lines: string[] = [];
	lines.push(`The user's currently open file is: \`${pathStr}\` (language: ${languageId}).`);
	lines.push(`Cursor at line ${line}, column ${col}.`);
	if (hasSel) {
		const preview = selText.length > 400 ? selText.slice(0, 400) + '\n… (truncated)' : selText;
		lines.push(`Current selection (${selText.length} chars):\n\`\`\`${languageId}\n${preview}\n\`\`\``);
	}
	lines.push('When the user says "the open file", "ce fichier", "le fichier ouvert", "this file" \u2014 they mean THE PATH ABOVE. Use `write_file` / `edit_file` with that exact path. Do NOT invent a different filename based on the conversation topic.');
	lines.push('When writing or editing that file, write ONLY the code the user asked for. Do not dump recaps of the previous conversation, large doc-comment blocks summarizing earlier discussion, or unrequested refactors into the file. If the user wanted a summary saved, they will say so explicitly.');
	return lines.join('\n');
}
