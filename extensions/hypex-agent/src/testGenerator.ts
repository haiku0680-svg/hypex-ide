/*---------------------------------------------------------------------------------------------
 *  Hypex Agent - AI Test Generator (right-click any file -> Generate tests).
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as path from 'path';
import { createProvider } from './providers/factory';
import type { Message } from './providers/IProvider';

const SYSTEM_PROMPT = `You are a test-writing assistant. Given a source file, produce a complete test file.

Rules:
- Output ONLY the test file content, raw code, no explanation, no markdown fences.
- Include all necessary imports at the top.
- Match the test framework conventions requested.
- Cover main exported functions/classes. Include happy path + 1-2 edge cases per function.
- Keep tests focused and independent.
- Use reasonable, non-destructive test data.`;

interface FrameworkInfo {
	framework: string;
	extHint?: string;
}

function stripCodeFence(s: string): string {
	const trimmed = s.trim();
	const fenceMatch = trimmed.match(/^```[a-zA-Z0-9+\-]*\n?([\s\S]*?)\n?```\s*$/);
	return fenceMatch ? fenceMatch[1] : trimmed;
}

async function detectFramework(sourceUri: vscode.Uri, languageId: string): Promise<FrameworkInfo> {
	// Walk up looking for a manifest file.
	const ws = vscode.workspace.getWorkspaceFolder(sourceUri);
	const rootFs = ws?.uri.fsPath ?? path.dirname(sourceUri.fsPath);

	// JS/TS families -> inspect package.json.
	if (['javascript', 'typescript', 'javascriptreact', 'typescriptreact'].includes(languageId)) {
		const pkgPath = await findUp(path.dirname(sourceUri.fsPath), rootFs, 'package.json');
		if (pkgPath) {
			try {
				const raw = await vscode.workspace.fs.readFile(vscode.Uri.file(pkgPath));
				const json = JSON.parse(Buffer.from(raw).toString('utf8')) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; scripts?: Record<string, string> };
				const deps = { ...(json.dependencies ?? {}), ...(json.devDependencies ?? {}) };
				const scripts = json.scripts ?? {};
				const scriptBlob = Object.values(scripts).join(' ');
				if (deps['vitest'] || /\bvitest\b/.test(scriptBlob)) {
					return { framework: 'vitest' };
				}
				if (deps['jest'] || /\bjest\b/.test(scriptBlob)) {
					return { framework: 'jest' };
				}
				if (deps['mocha'] || /\bmocha\b/.test(scriptBlob)) {
					return { framework: 'mocha' };
				}
				if (deps['@playwright/test']) {
					return { framework: 'playwright' };
				}
				if (deps['ava']) {
					return { framework: 'ava' };
				}
			} catch {
				// ignore
			}
		}
		return { framework: 'vitest' };
	}

	if (languageId === 'python') {
		// pytest is the overwhelming default; check for unittest-style hints in requirements.
		return { framework: 'pytest' };
	}

	if (languageId === 'go') {
		return { framework: 'go test (standard library testing)' };
	}

	if (languageId === 'rust') {
		return { framework: 'cargo test (built-in #[test])' };
	}

	if (languageId === 'java') {
		return { framework: 'JUnit 5' };
	}

	if (languageId === 'csharp') {
		return { framework: 'xUnit' };
	}

	if (languageId === 'ruby') {
		return { framework: 'RSpec' };
	}

	if (languageId === 'php') {
		return { framework: 'PHPUnit' };
	}

	return { framework: 'the language\'s conventional test framework' };
}

async function findUp(startDir: string, stopDir: string, filename: string): Promise<string | undefined> {
	let cur = startDir;
	const root = path.parse(cur).root;
	// eslint-disable-next-line no-constant-condition
	while (true) {
		const candidate = path.join(cur, filename);
		try {
			await vscode.workspace.fs.stat(vscode.Uri.file(candidate));
			return candidate;
		} catch {
			// not here
		}
		if (cur === stopDir || cur === root) {
			return undefined;
		}
		const parent = path.dirname(cur);
		if (parent === cur) {
			return undefined;
		}
		cur = parent;
	}
}

function computeTestPath(sourcePath: string, languageId: string): string {
	const dir = path.dirname(sourcePath);
	const ext = path.extname(sourcePath);
	const base = path.basename(sourcePath, ext);

	if (languageId === 'python') {
		return path.join(dir, `test_${base}.py`);
	}
	if (languageId === 'go') {
		return path.join(dir, `${base}_test.go`);
	}
	if (languageId === 'rust') {
		return path.join(dir, `${base}_test.rs`);
	}
	// default: <name>.test.<ext>
	return path.join(dir, `${base}.test${ext}`);
}

async function resolveTargetUri(argUri: vscode.Uri | undefined): Promise<vscode.Uri | undefined> {
	if (argUri) {
		return argUri;
	}
	const editor = vscode.window.activeTextEditor;
	if (editor) {
		return editor.document.uri;
	}
	return undefined;
}

export async function runGenerateTests(context: vscode.ExtensionContext, argUri?: vscode.Uri): Promise<void> {
	const uri = await resolveTargetUri(argUri);
	if (!uri) {
		vscode.window.showWarningMessage('Hypex: open or right-click a file to generate tests for.');
		return;
	}

	let doc: vscode.TextDocument;
	try {
		doc = await vscode.workspace.openTextDocument(uri);
	} catch (e) {
		vscode.window.showErrorMessage(`Hypex: can't read file — ${(e as Error).message}`);
		return;
	}

	const languageId = doc.languageId;
	const content = doc.getText();
	if (!content.trim()) {
		vscode.window.showWarningMessage('Hypex: file is empty, nothing to test.');
		return;
	}

	const relPath = vscode.workspace.asRelativePath(uri);
	const { framework } = await detectFramework(uri, languageId);

	const testPath = computeTestPath(uri.fsPath, languageId);
	const testUri = vscode.Uri.file(testPath);

	// Overwrite confirmation.
	let exists = false;
	try {
		await vscode.workspace.fs.stat(testUri);
		exists = true;
	} catch {
		// no existing file
	}
	if (exists) {
		const pick = await vscode.window.showWarningMessage(
			`Test file already exists: ${path.basename(testPath)}. Overwrite existing tests?`,
			{ modal: true },
			'Overwrite'
		);
		if (pick !== 'Overwrite') {
			return;
		}
	}

	const provider = await createProvider(context);
	if (!provider) {
		return;
	}

	const userPrompt = `Generate tests for this ${languageId} file using ${framework}.

File ${relPath}:
\`\`\`
${content}
\`\`\`

Requirements:
- Cover main functions / exports
- Happy path + 1-2 edge cases per function
- Use ${framework} conventions
- Include proper imports
- NO explanation text, return ONLY the test file content`;

	const messages: Message[] = [
		{ role: 'system', content: SYSTEM_PROMPT },
		{ role: 'user', content: userPrompt }
	];

	const cfg = vscode.workspace.getConfiguration('hypex');
	const maxTokens = cfg.get<number>('maxTokens', 8192);

	let output = '';
	const abort = new AbortController();

	try {
		await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: `Hypex: generating ${framework} tests…`,
				cancellable: true
			},
			async (progress, token) => {
				token.onCancellationRequested(() => abort.abort());
				for await (const chunk of provider.generate({ messages, maxTokens, temperature: 0.2, signal: abort.signal })) {
					if (chunk.type === 'text' && chunk.text) {
						output += chunk.text;
						progress.report({ message: `${output.length} chars` });
					} else if (chunk.type === 'error') {
						throw new Error(chunk.error ?? 'unknown error');
					} else if (chunk.type === 'done') {
						return;
					}
				}
			}
		);
	} catch (e) {
		vscode.window.showErrorMessage(`Hypex test generation failed: ${(e as Error).message}`);
		return;
	}

	const cleaned = stripCodeFence(output);
	if (!cleaned.trim()) {
		vscode.window.showWarningMessage('Hypex: empty response from model.');
		return;
	}

	try {
		await vscode.workspace.fs.writeFile(testUri, Buffer.from(cleaned, 'utf8'));
	} catch (e) {
		vscode.window.showErrorMessage(`Hypex: can't write test file — ${(e as Error).message}`);
		return;
	}

	const newDoc = await vscode.workspace.openTextDocument(testUri);
	await vscode.window.showTextDocument(newDoc, { preview: false });
	vscode.window.showInformationMessage(`Hypex: tests generated at ${vscode.workspace.asRelativePath(testUri)} (${framework}).`);
}
