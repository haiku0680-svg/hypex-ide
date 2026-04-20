import * as vscode from 'vscode';
import { createProvider } from './providers/factory';
import type { Message } from './providers/IProvider';

const INLINE_SYSTEM_PROMPT = `You are a code editor helper embedded in Hypex IDE. You receive a selection of code and an instruction. You MUST respond with the modified code only — no explanation, no markdown fences, no commentary.

Rules:
- Preserve indentation style of the surrounding file
- Match the language and conventions already used in the file
- If instruction is unclear or the change is destructive beyond the selection, return the selection unchanged
- Do NOT wrap output in \`\`\` fences — just raw code
- Do NOT add comments explaining what you changed
- Keep the same number of trailing newlines as the input`;

interface FileContext {
	languageId: string;
	filePath: string;
	selection: string;
	before: string;
	after: string;
}

function buildContext(editor: vscode.TextEditor): FileContext {
	const doc = editor.document;
	const sel = editor.selection;
	const start = sel.start.line;
	const end = sel.end.line;
	const windowLines = 30;
	const beforeStart = Math.max(0, start - windowLines);
	const afterEnd = Math.min(doc.lineCount - 1, end + windowLines);
	const before = doc.getText(new vscode.Range(beforeStart, 0, start, sel.start.character));
	const after = doc.getText(new vscode.Range(end, sel.end.character, afterEnd, doc.lineAt(afterEnd).text.length));
	return {
		languageId: doc.languageId,
		filePath: vscode.workspace.asRelativePath(doc.uri),
		selection: doc.getText(sel),
		before,
		after
	};
}

function stripCodeFence(s: string): string {
	const trimmed = s.trim();
	const fenceMatch = trimmed.match(/^```[a-zA-Z0-9+\-]*\n?([\s\S]*?)\n?```$/);
	return fenceMatch ? fenceMatch[1] : trimmed;
}

export async function runInlineEdit(context: vscode.ExtensionContext): Promise<void> {
	const editor = vscode.window.activeTextEditor;
	if (!editor || editor.selection.isEmpty) {
		vscode.window.showWarningMessage('Hypex: select some code first, then press Ctrl+K.');
		return;
	}

	const instruction = await vscode.window.showInputBox({
		title: 'Hypex inline edit',
		placeHolder: 'Describe the change (e.g. "convert to async", "extract into helper", "add null checks")',
		ignoreFocusOut: true
	});
	if (!instruction || !instruction.trim()) {
		return;
	}

	const provider = await createProvider(context);
	if (!provider) {
		return;
	}

	const ctx = buildContext(editor);
	const userMsg = `File: ${ctx.filePath} (${ctx.languageId})

Context BEFORE the selection:
\`\`\`
${ctx.before}
\`\`\`

SELECTION to modify:
\`\`\`
${ctx.selection}
\`\`\`

Context AFTER the selection:
\`\`\`
${ctx.after}
\`\`\`

Instruction: ${instruction}

Return the new version of the SELECTION ONLY. Raw code, no fences, no commentary.`;

	const messages: Message[] = [
		{ role: 'system', content: INLINE_SYSTEM_PROMPT },
		{ role: 'user', content: userMsg }
	];

	const cfg = vscode.workspace.getConfiguration('hypex');
	const maxTokens = cfg.get<number>('maxTokens', 8192);

	let newCode = '';
	const abort = new AbortController();

	const status = vscode.window.setStatusBarMessage('$(sparkle) Hypex inline edit…');

	try {
		await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: 'Hypex: thinking…',
				cancellable: true
			},
			async (progress, token) => {
				token.onCancellationRequested(() => abort.abort());
				for await (const chunk of provider.generate({ messages, maxTokens, temperature: 0.2, signal: abort.signal })) {
					if (chunk.type === 'text' && chunk.text) {
						newCode += chunk.text;
						progress.report({ message: `${newCode.length} chars` });
					} else if (chunk.type === 'error') {
						throw new Error(chunk.error ?? 'unknown error');
					} else if (chunk.type === 'done') {
						return;
					}
				}
			}
		);
	} catch (e) {
		status.dispose();
		vscode.window.showErrorMessage(`Hypex inline edit failed: ${(e as Error).message}`);
		return;
	}

	status.dispose();

	const cleanCode = stripCodeFence(newCode);
	if (!cleanCode) {
		vscode.window.showWarningMessage('Hypex: empty response.');
		return;
	}

	if (cleanCode.trim() === ctx.selection.trim()) {
		vscode.window.showInformationMessage('Hypex: no change suggested.');
		return;
	}

	const approve = await vscode.window.showInformationMessage(
		`Hypex: apply ${cleanCode.split('\n').length}-line edit?`,
		{ modal: false },
		'Apply',
		'Preview diff',
		'Cancel'
	);

	if (approve === 'Cancel' || !approve) {
		return;
	}

	if (approve === 'Preview diff') {
		await showDiffPreview(editor, cleanCode);
		return;
	}

	await editor.edit(eb => {
		eb.replace(editor.selection, cleanCode);
	});
	vscode.window.showInformationMessage('Hypex: edit applied. Ctrl+Z to undo.');
}

async function showDiffPreview(editor: vscode.TextEditor, newCode: string): Promise<void> {
	const originalUri = editor.document.uri;
	const selection = editor.selection;
	const original = editor.document.getText(selection);

	const leftDoc = await vscode.workspace.openTextDocument({
		language: editor.document.languageId,
		content: original
	});
	const rightDoc = await vscode.workspace.openTextDocument({
		language: editor.document.languageId,
		content: newCode
	});

	await vscode.commands.executeCommand(
		'vscode.diff',
		leftDoc.uri,
		rightDoc.uri,
		'Hypex: inline edit preview'
	);

	const apply = await vscode.window.showInformationMessage(
		'Apply this edit?',
		{ modal: false },
		'Apply',
		'Discard'
	);

	if (apply === 'Apply') {
		const targetEditor = vscode.window.visibleTextEditors.find(e => e.document.uri.toString() === originalUri.toString());
		if (targetEditor) {
			await targetEditor.edit(eb => {
				eb.replace(selection, newCode);
			});
			vscode.window.showInformationMessage('Hypex: edit applied.');
		}
	}
}
