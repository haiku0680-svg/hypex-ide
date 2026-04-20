/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { createProvider } from '../providers/factory';
import type { Message } from '../providers/IProvider';

export type SpecStage = 'requirements' | 'design' | 'tasks';

export interface SpecInfo {
	slug: string;
	title: string;
	folder: string; // absolute path
	mtime: number;
	hasRequirements: boolean;
	hasDesign: boolean;
	hasTasks: boolean;
	taskTotal: number;
	taskDone: number;
}

/* ------------------------------------------------------------------ */
/* Utilities                                                          */
/* ------------------------------------------------------------------ */

export function getSpecsDir(): string | undefined {
	const ws = vscode.workspace.workspaceFolders?.[0];
	if (!ws) {
		return undefined;
	}
	const cfg = vscode.workspace.getConfiguration('hypex');
	const rel = cfg.get<string>('specs.directory', '.hypex/specs');
	return path.join(ws.uri.fsPath, rel);
}

export function slugify(s: string): string {
	return s
		.toLowerCase()
		.trim()
		.replace(/[^a-z0-9\s-]/g, '')
		.replace(/\s+/g, '-')
		.replace(/-+/g, '-')
		.replace(/^-|-$/g, '')
		.slice(0, 60) || `spec-${Date.now()}`;
}

async function ensureDir(dir: string): Promise<void> {
	await fs.promises.mkdir(dir, { recursive: true });
}

async function fileExists(p: string): Promise<boolean> {
	try {
		await fs.promises.stat(p);
		return true;
	} catch {
		return false;
	}
}

/* ------------------------------------------------------------------ */
/* Prompts                                                            */
/* ------------------------------------------------------------------ */

const REQUIREMENTS_PROMPT = `You are writing requirements in EARS format (Easy Approach to Requirements Syntax). For each scenario, use one of:
- WHEN [trigger/event] THE SYSTEM SHALL [response]
- WHILE [state] THE SYSTEM SHALL [continuous response]
- IF [condition] THEN THE SYSTEM SHALL [response]
- WHERE [location/context] THE SYSTEM SHALL [scope-specific response]

Structure the output as a markdown document:

# Requirements: {TITLE}

## Overview
Short paragraph describing the feature and its goal.

## User Stories
- As a [user type], I want [goal] so that [benefit].
- (3-6 user stories)

## Functional Requirements
REQ-1. WHEN ... THE SYSTEM SHALL ...
REQ-2. IF ... THEN THE SYSTEM SHALL ...
(5-12 numbered requirements in EARS format)

## Non-functional Requirements
- Performance, security, UX constraints (2-5 bullets)

## Acceptance Criteria
- Checklist of observable outcomes (3-6 items)

Generate requirements for the feature described below. Return markdown only, no preamble, no code fences.

Feature description:
{DESCRIPTION}`;

const DESIGN_PROMPT = `You are writing a technical design document for a feature, based on the requirements below. Output format (markdown only, no preamble, no code fences):

# Design: {TITLE}

## Architecture Overview
2-3 paragraphs describing the approach, key components and how they fit together.

## Data Flow
Step-by-step numbered flow from user input to final state.

## Components / Modules
- **module-name.ts** — responsibility (one sentence).
(list every new or modified module)

## Interfaces / Types
\`\`\`typescript
// Key TypeScript interfaces or function signatures
\`\`\`

## Storage / Persistence
Where data lives (filesystem, workspace state, secrets store, etc.).

## Error Handling
Main error cases and recovery strategy.

## Open Questions
- (2-4 items) Decisions that need validation before implementation.

Requirements to design for:

{REQUIREMENTS}`;

const TASKS_PROMPT = `You are writing an implementation task checklist for a feature, based on the design below. Break the work into small, verifiable steps. Output format (markdown only, no preamble, no code fences):

# Tasks: {TITLE}

Each task is a GitHub-style checkbox, granular enough that a coding agent can complete it in a single focused pass. Reference file paths. Order tasks by dependency.

## Tasks

- [ ] 1. Short task title
  - Concrete sub-bullet describing what to do
  - File(s): \`path/to/file.ts\`
- [ ] 2. ...
(10-20 tasks total)

## Validation

- [ ] Run compile
- [ ] Manual smoke test: ...
- [ ] (any other verification steps)

Design to implement:

{DESIGN}`;

/* ------------------------------------------------------------------ */
/* LLM call                                                           */
/* ------------------------------------------------------------------ */

async function generateWithLLM(
	context: vscode.ExtensionContext,
	title: string,
	systemPrompt: string,
	userPrompt: string
): Promise<string | undefined> {
	const provider = await createProvider(context);
	if (!provider) {
		return undefined;
	}
	const messages: Message[] = [
		{ role: 'system', content: systemPrompt },
		{ role: 'user', content: userPrompt }
	];
	const abort = new AbortController();
	let result = '';
	try {
		await vscode.window.withProgress(
			{ location: vscode.ProgressLocation.Notification, title, cancellable: true },
			async (_progress, token) => {
				token.onCancellationRequested(() => abort.abort());
				for await (const chunk of provider.generate({ messages, maxTokens: 4096, temperature: 0.3, signal: abort.signal })) {
					if (chunk.type === 'text' && chunk.text) {
						result += chunk.text;
					} else if (chunk.type === 'error') {
						throw new Error(chunk.error ?? 'unknown error');
					} else if (chunk.type === 'done') {
						break;
					}
				}
			}
		);
	} catch (e) {
		if (abort.signal.aborted) {
			return undefined;
		}
		vscode.window.showErrorMessage(`Hypex Spec: ${(e as Error).message}`);
		return undefined;
	}
	return cleanMarkdown(result.trim());
}

function cleanMarkdown(s: string): string {
	// Some models wrap output in ```markdown ... ``` fences despite the instruction.
	const fenced = s.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/);
	if (fenced) {
		return fenced[1].trim();
	}
	return s;
}

/* ------------------------------------------------------------------ */
/* Filesystem helpers                                                 */
/* ------------------------------------------------------------------ */

async function resolveSpecFolder(baseDir: string, featureDescription: string): Promise<string | undefined> {
	const rawSlug = slugify(featureDescription.split(/[.\n]/)[0] || featureDescription);
	let slug = rawSlug;
	const target = path.join(baseDir, slug);
	if (await fileExists(target)) {
		const choice = await vscode.window.showQuickPick(
			[
				{ label: 'Overwrite', description: 'Replace existing spec files', value: 'overwrite' },
				{ label: 'Create new', description: 'Append timestamp suffix', value: 'new' },
				{ label: 'Cancel', value: 'cancel' }
			],
			{ title: `Spec "${slug}" already exists` }
		);
		if (!choice || choice.value === 'cancel') {
			return undefined;
		}
		if (choice.value === 'new') {
			slug = `${slug}-${Date.now().toString(36)}`;
		}
	}
	const folder = path.join(baseDir, slug);
	await ensureDir(folder);
	return folder;
}

async function writeAndOpen(filePath: string, content: string): Promise<void> {
	await fs.promises.writeFile(filePath, content, 'utf8');
	const doc = await vscode.workspace.openTextDocument(filePath);
	await vscode.window.showTextDocument(doc, { preview: false });
}

async function promptApproval(stage: SpecStage, nextStage: SpecStage | undefined): Promise<'approve' | 'cancel'> {
	const nextLabel = nextStage ? `Approve & generate ${nextStage}.md` : 'Finish spec';
	const pick = await vscode.window.showInformationMessage(
		`Review ${stage}.md. Edit freely, then approve to continue.`,
		{ modal: false },
		nextLabel,
		'Cancel'
	);
	return pick === nextLabel ? 'approve' : 'cancel';
}

/* ------------------------------------------------------------------ */
/* Main workflow                                                      */
/* ------------------------------------------------------------------ */

function isSpecsEnabled(): boolean {
	return vscode.workspace.getConfiguration('hypex').get<boolean>('specs.enabled', true);
}

export async function startSpec(
	context: vscode.ExtensionContext,
	featureDescription?: string
): Promise<void> {
	if (!isSpecsEnabled()) {
		vscode.window.showWarningMessage('Hypex Spec: spec-driven workflow is disabled. Enable hypex.specs.enabled in settings.');
		return;
	}
	const baseDir = getSpecsDir();
	if (!baseDir) {
		vscode.window.showWarningMessage('Hypex Spec: open a workspace folder first.');
		return;
	}

	let description = featureDescription;
	if (!description) {
		description = await vscode.window.showInputBox({
			title: 'New Spec — describe the feature',
			prompt: 'Example: "Add dark mode toggle with persisted preference"',
			placeHolder: 'Feature description…',
			ignoreFocusOut: true
		});
	}
	if (!description || !description.trim()) {
		return;
	}

	const folder = await resolveSpecFolder(baseDir, description);
	if (!folder) {
		return;
	}
	const slug = path.basename(folder);
	const title = description.trim();

	// Save metadata (used by the Specs panel to show the original prompt).
	await fs.promises.writeFile(
		path.join(folder, '.spec.json'),
		JSON.stringify({ slug, title, createdAt: Date.now() }, null, 2),
		'utf8'
	);

	// Stage 1: requirements.md
	const reqMd = await generateWithLLM(
		context,
		'Hypex Spec: generating requirements…',
		'You are a product engineer writing concise, machine-readable specifications.',
		REQUIREMENTS_PROMPT.replace('{TITLE}', title).replace('{DESCRIPTION}', title)
	);
	if (!reqMd) {
		return;
	}
	const reqPath = path.join(folder, 'requirements.md');
	await writeAndOpen(reqPath, reqMd);

	if (await promptApproval('requirements', 'design') !== 'approve') {
		return;
	}

	// Re-read in case the user edited requirements before approving.
	const editedReq = await fs.promises.readFile(reqPath, 'utf8');

	// Stage 2: design.md
	const designMd = await generateWithLLM(
		context,
		'Hypex Spec: generating design…',
		'You are a senior engineer writing a pragmatic, implementation-ready design doc.',
		DESIGN_PROMPT.replace('{TITLE}', title).replace('{REQUIREMENTS}', editedReq)
	);
	if (!designMd) {
		return;
	}
	const designPath = path.join(folder, 'design.md');
	await writeAndOpen(designPath, designMd);

	if (await promptApproval('design', 'tasks') !== 'approve') {
		return;
	}
	const editedDesign = await fs.promises.readFile(designPath, 'utf8');

	// Stage 3: tasks.md
	const tasksMd = await generateWithLLM(
		context,
		'Hypex Spec: generating tasks…',
		'You are a tech lead breaking work into small, verifiable coding tasks.',
		TASKS_PROMPT.replace('{TITLE}', title).replace('{DESIGN}', editedDesign)
	);
	if (!tasksMd) {
		return;
	}
	const tasksPath = path.join(folder, 'tasks.md');
	await writeAndOpen(tasksPath, tasksMd);

	await promptApproval('tasks', undefined);
	vscode.window.showInformationMessage(`Hypex Spec "${slug}" ready. Open the Specs panel to track progress.`);
}

/* ------------------------------------------------------------------ */
/* Listing / parsing                                                  */
/* ------------------------------------------------------------------ */

export async function listSpecs(): Promise<SpecInfo[]> {
	const base = getSpecsDir();
	if (!base || !(await fileExists(base))) {
		return [];
	}
	const entries = await fs.promises.readdir(base, { withFileTypes: true });
	const specs: SpecInfo[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const folder = path.join(base, entry.name);
		const info = await readSpecInfo(folder);
		if (info) {
			specs.push(info);
		}
	}
	specs.sort((a, b) => b.mtime - a.mtime);
	return specs;
}

export async function readSpecInfo(folder: string): Promise<SpecInfo | undefined> {
	const slug = path.basename(folder);
	try {
		const stat = await fs.promises.stat(folder);
		let title = slug;
		const metaPath = path.join(folder, '.spec.json');
		if (await fileExists(metaPath)) {
			try {
				const meta = JSON.parse(await fs.promises.readFile(metaPath, 'utf8'));
				if (typeof meta.title === 'string') {
					title = meta.title;
				}
			} catch {
				// ignore
			}
		}
		const reqPath = path.join(folder, 'requirements.md');
		const designPath = path.join(folder, 'design.md');
		const tasksPath = path.join(folder, 'tasks.md');
		const hasRequirements = await fileExists(reqPath);
		const hasDesign = await fileExists(designPath);
		const hasTasks = await fileExists(tasksPath);
		let taskTotal = 0;
		let taskDone = 0;
		if (hasTasks) {
			const content = await fs.promises.readFile(tasksPath, 'utf8');
			const matches = content.match(/^\s*-\s*\[( |x|X)\]/gm) ?? [];
			taskTotal = matches.length;
			taskDone = matches.filter(m => /\[x\]/i.test(m)).length;
		}
		return {
			slug,
			title,
			folder,
			mtime: stat.mtimeMs,
			hasRequirements,
			hasDesign,
			hasTasks,
			taskTotal,
			taskDone
		};
	} catch {
		return undefined;
	}
}

export interface SpecTask {
	line: number;
	text: string;
	done: boolean;
}

export async function readSpecTasks(folder: string): Promise<SpecTask[]> {
	const tasksPath = path.join(folder, 'tasks.md');
	if (!(await fileExists(tasksPath))) {
		return [];
	}
	const content = await fs.promises.readFile(tasksPath, 'utf8');
	const lines = content.split(/\r?\n/);
	const tasks: SpecTask[] = [];
	for (let i = 0; i < lines.length; i++) {
		const m = lines[i].match(/^\s*-\s*\[( |x|X)\]\s*(.+)$/);
		if (m) {
			tasks.push({ line: i, text: m[2].trim(), done: m[1].toLowerCase() === 'x' });
		}
	}
	return tasks;
}

export async function toggleSpecTask(folder: string, line: number): Promise<void> {
	const tasksPath = path.join(folder, 'tasks.md');
	if (!(await fileExists(tasksPath))) {
		return;
	}
	const content = await fs.promises.readFile(tasksPath, 'utf8');
	const lines = content.split(/\r?\n/);
	if (line < 0 || line >= lines.length) {
		return;
	}
	lines[line] = lines[line].replace(/^(\s*-\s*\[)( |x|X)(\])/, (_all, pre, mark, post) => {
		const next = mark.toLowerCase() === 'x' ? ' ' : 'x';
		return `${pre}${next}${post}`;
	});
	await fs.promises.writeFile(tasksPath, lines.join('\n'), 'utf8');
}

/* ------------------------------------------------------------------ */
/* Commands                                                           */
/* ------------------------------------------------------------------ */

export async function openSpecCommand(): Promise<void> {
	if (!isSpecsEnabled()) {
		vscode.window.showWarningMessage('Hypex Spec: spec-driven workflow is disabled. Enable hypex.specs.enabled in settings.');
		return;
	}
	const specs = await listSpecs();
	if (specs.length === 0) {
		const pick = await vscode.window.showInformationMessage(
			'No specs yet. Create your first one?',
			'New Spec'
		);
		if (pick === 'New Spec') {
			await vscode.commands.executeCommand('hypex-agent.spec.new');
		}
		return;
	}
	const choice = await vscode.window.showQuickPick(
		specs.map(s => ({
			label: s.title,
			description: s.hasTasks ? `${s.taskDone}/${s.taskTotal} tasks` : (s.hasDesign ? 'design' : 'requirements'),
			detail: s.slug,
			spec: s
		})),
		{ title: 'Open Hypex Spec' }
	);
	if (!choice) {
		return;
	}
	const target = choice.spec.hasTasks
		? path.join(choice.spec.folder, 'tasks.md')
		: choice.spec.hasDesign
			? path.join(choice.spec.folder, 'design.md')
			: path.join(choice.spec.folder, 'requirements.md');
	const doc = await vscode.workspace.openTextDocument(target);
	await vscode.window.showTextDocument(doc, { preview: false });
}

export interface ImplementTaskArgs {
	folder: string;
	taskText: string;
}

export async function implementTaskCommand(
	chatProvider: { sendPrefilledMessage(text: string): void },
	args?: ImplementTaskArgs
): Promise<void> {
	if (!isSpecsEnabled()) {
		vscode.window.showWarningMessage('Hypex Spec: spec-driven workflow is disabled. Enable hypex.specs.enabled in settings.');
		return;
	}
	let folder = args?.folder;
	let taskText = args?.taskText;

	if (!folder || !taskText) {
		const specs = await listSpecs();
		if (specs.length === 0) {
			vscode.window.showInformationMessage('Hypex Spec: no specs found.');
			return;
		}
		const specPick = await vscode.window.showQuickPick(
			specs.map(s => ({ label: s.title, description: s.slug, spec: s })),
			{ title: 'Pick a spec' }
		);
		if (!specPick) {
			return;
		}
		folder = specPick.spec.folder;
		const tasks = await readSpecTasks(folder);
		const pending = tasks.filter(t => !t.done);
		if (pending.length === 0) {
			vscode.window.showInformationMessage('Hypex Spec: all tasks are done.');
			return;
		}
		const taskPick = await vscode.window.showQuickPick(
			pending.map(t => ({ label: t.text, task: t })),
			{ title: 'Pick a task to implement' }
		);
		if (!taskPick) {
			return;
		}
		taskText = taskPick.task.text;
	}

	const slug = path.basename(folder);
	const rel = path.join(
		vscode.workspace.getConfiguration('hypex').get<string>('specs.directory', '.hypex/specs'),
		slug
	).replace(/\\/g, '/');

	const message =
		`Implement the following task from spec \`${rel}/tasks.md\`:\n\n` +
		`> ${taskText}\n\n` +
		`Refer to \`${rel}/requirements.md\` and \`${rel}/design.md\` for context. ` +
		`When done, check off the task in tasks.md.`;

	chatProvider.sendPrefilledMessage(message);
	await vscode.commands.executeCommand('hypex-agent.focus');
}
