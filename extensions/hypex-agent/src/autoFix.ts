import * as vscode from 'vscode';
import { createProvider } from './providers/factory';
import type { Message } from './providers/IProvider';

interface Fix {
	line: number;
	reason: string;
	oldCode: string;
	newCode: string;
	confidence: 'high' | 'medium' | 'low';
}

const AUTOFIX_SYSTEM_PROMPT = `You are a precise code review assistant. You only return JSON arrays. Never include explanation text or markdown fences around the JSON.`;

function formatDiagnostics(diags: readonly vscode.Diagnostic[]): string {
	if (diags.length === 0) {
		return '(no diagnostics)';
	}
	return diags.slice(0, 50).map(d => {
		const sev = d.severity === vscode.DiagnosticSeverity.Error ? 'error'
			: d.severity === vscode.DiagnosticSeverity.Warning ? 'warning'
			: d.severity === vscode.DiagnosticSeverity.Information ? 'info'
			: 'hint';
		const src = d.source ? `[${d.source}] ` : '';
		return `Line ${d.range.start.line + 1} ${sev}: ${src}${d.message}`;
	}).join('\n');
}

function buildPrompt(languageId: string, relPath: string, content: string, formattedDiagnostics: string): string {
	return `File: ${relPath} (${languageId})

You are a code review assistant. Analyze this ${languageId} file for small, safe fixes. Focus on:
- Typos in variable/function names (vs what they're referenced as elsewhere in the file)
- Missing imports (variables used but not imported)
- Case mismatches
- Missing semicolons / brackets
- Obvious off-by-one bugs
- Unused variables or dead code
- Missing null/undefined guards where type system indicates nullable

DO NOT suggest:
- Refactors (no structural changes)
- New features
- Style preferences
- Anything you're not 95%+ confident is a real bug

LSP diagnostics currently reported:
${formattedDiagnostics}

File content:
\`\`\`${languageId}
${content}
\`\`\`

Return a JSON array of fixes (ONLY JSON, no markdown fences, no explanation):
[
  {
    "line": 42,
    "reason": "typo: 'usrName' -> 'userName' (matches declaration at line 5)",
    "oldCode": "  const x = usrName.toLowerCase();",
    "newCode": "  const x = userName.toLowerCase();",
    "confidence": "high"
  }
]

If no fixes needed, return [].`;
}

function extractJsonArray(raw: string): string {
	const trimmed = raw.trim();
	const fenceMatch = trimmed.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/);
	const body = fenceMatch ? fenceMatch[1] : trimmed;
	const firstBracket = body.indexOf('[');
	const lastBracket = body.lastIndexOf(']');
	if (firstBracket !== -1 && lastBracket !== -1 && lastBracket > firstBracket) {
		return body.substring(firstBracket, lastBracket + 1);
	}
	return body;
}

function parseFixes(raw: string): Fix[] {
	try {
		const jsonStr = extractJsonArray(raw);
		const parsed = JSON.parse(jsonStr);
		if (!Array.isArray(parsed)) {
			return [];
		}
		const fixes: Fix[] = [];
		for (const item of parsed) {
			if (!item || typeof item !== 'object') {
				continue;
			}
			const line = typeof item.line === 'number' ? item.line : parseInt(String(item.line), 10);
			const reason = typeof item.reason === 'string' ? item.reason : '';
			const oldCode = typeof item.oldCode === 'string' ? item.oldCode : '';
			const newCode = typeof item.newCode === 'string' ? item.newCode : '';
			const confRaw = typeof item.confidence === 'string' ? item.confidence.toLowerCase() : 'medium';
			const confidence: Fix['confidence'] = confRaw === 'high' ? 'high' : confRaw === 'low' ? 'low' : 'medium';
			if (!Number.isFinite(line) || !oldCode || !reason) {
				continue;
			}
			fixes.push({ line, reason, oldCode, newCode, confidence });
		}
		return fixes;
	} catch {
		return [];
	}
}

interface LocatedFix {
	fix: Fix;
	range: vscode.Range;
}

function locateFix(doc: vscode.TextDocument, fix: Fix): LocatedFix | undefined {
	const lineCount = doc.lineCount;
	const hintLine = Math.max(0, Math.min(lineCount - 1, fix.line - 1));
	const needle = fix.oldCode;

	// Try exact match on the hinted line first (with and without leading/trailing whitespace).
	const candidates: Array<{ line: number; index: number }> = [];

	const searchRadius = 3;
	for (let offset = 0; offset <= searchRadius; offset++) {
		for (const delta of offset === 0 ? [0] : [-offset, offset]) {
			const ln = hintLine + delta;
			if (ln < 0 || ln >= lineCount) {
				continue;
			}
			const lineText = doc.lineAt(ln).text;
			if (lineText === needle) {
				return { fix, range: doc.lineAt(ln).range };
			}
			const idx = lineText.indexOf(needle);
			if (idx !== -1) {
				candidates.push({ line: ln, index: idx });
			}
			if (lineText.trim() === needle.trim() && needle.trim().length > 0) {
				return { fix, range: doc.lineAt(ln).range };
			}
		}
		if (candidates.length === 1) {
			const c = candidates[0];
			return {
				fix,
				range: new vscode.Range(c.line, c.index, c.line, c.index + needle.length)
			};
		}
		if (candidates.length > 1) {
			// Ambiguous within this radius — skip.
			return undefined;
		}
	}

	// Fallback: full-document search, but only if needle is unique.
	const fullText = doc.getText();
	const first = fullText.indexOf(needle);
	if (first === -1) {
		return undefined;
	}
	const second = fullText.indexOf(needle, first + 1);
	if (second !== -1) {
		return undefined;
	}
	const startPos = doc.positionAt(first);
	const endPos = doc.positionAt(first + needle.length);
	return { fix, range: new vscode.Range(startPos, endPos) };
}

function computeReplacement(doc: vscode.TextDocument, located: LocatedFix): string {
	const { fix, range } = located;
	const currentText = doc.getText(range);
	// If range covers the whole line and oldCode is just the trimmed content, preserve indentation.
	if (range.start.character === 0 && currentText === doc.lineAt(range.start.line).text) {
		const leadingMatch = currentText.match(/^[\t ]*/);
		const leading = leadingMatch ? leadingMatch[0] : '';
		if (!fix.newCode.startsWith(leading) && fix.oldCode.startsWith(leading)) {
			return leading + fix.newCode.replace(/^[\t ]*/, '');
		}
	}
	return fix.newCode;
}

export async function runAutoFix(context: vscode.ExtensionContext): Promise<void> {
	const editor = vscode.window.activeTextEditor;
	if (!editor) {
		vscode.window.showWarningMessage('Hypex: open a file first.');
		return;
	}

	const doc = editor.document;
	const cfg = vscode.workspace.getConfiguration('hypex');
	const maxLines = cfg.get<number>('autoFix.maxFileLines', 2000);

	if (doc.lineCount > maxLines) {
		vscode.window.showWarningMessage(`Hypex: file too large (${doc.lineCount} lines > ${maxLines}). Select a range and use inline edit instead.`);
		return;
	}

	const provider = await createProvider(context);
	if (!provider) {
		return;
	}

	const fileContent = doc.getText();
	const relPath = vscode.workspace.asRelativePath(doc.uri);
	const diagnostics = vscode.languages.getDiagnostics(doc.uri);
	const formattedDiagnostics = formatDiagnostics(diagnostics);
	const userMsg = buildPrompt(doc.languageId, relPath, fileContent, formattedDiagnostics);

	const messages: Message[] = [
		{ role: 'system', content: AUTOFIX_SYSTEM_PROMPT },
		{ role: 'user', content: userMsg }
	];

	const maxTokens = cfg.get<number>('maxTokens', 8192);
	const abort = new AbortController();
	let raw = '';

	try {
		await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: 'Hypex: scanning for micro-bugs…',
				cancellable: true
			},
			async (progress, token) => {
				token.onCancellationRequested(() => abort.abort());
				for await (const chunk of provider.generate({ messages, maxTokens, temperature: 0.1, signal: abort.signal })) {
					if (chunk.type === 'text' && chunk.text) {
						raw += chunk.text;
						progress.report({ message: `${raw.length} chars` });
					} else if (chunk.type === 'error') {
						throw new Error(chunk.error ?? 'unknown error');
					} else if (chunk.type === 'done') {
						return;
					}
				}
			}
		);
	} catch (e) {
		vscode.window.showErrorMessage(`Hypex autoFix failed: ${(e as Error).message}`);
		return;
	}

	if (abort.signal.aborted) {
		return;
	}

	const fixes = parseFixes(raw);
	if (fixes.length === 0) {
		vscode.window.showInformationMessage('Hypex: no fixes found.');
		return;
	}

	const confidenceFilter = cfg.get<string>('autoFix.confidenceFilter', 'all');
	const filtered = confidenceFilter === 'high-only'
		? fixes.filter(f => f.confidence === 'high')
		: fixes;

	if (filtered.length === 0) {
		vscode.window.showInformationMessage('Hypex: no high-confidence fixes found.');
		return;
	}

	// Locate each fix in the document.
	const located: LocatedFix[] = [];
	const skipped: Fix[] = [];
	for (const fix of filtered) {
		const loc = locateFix(doc, fix);
		if (loc) {
			located.push(loc);
		} else {
			skipped.push(fix);
		}
	}

	if (located.length === 0) {
		vscode.window.showInformationMessage(
			skipped.length > 0
				? `Hypex: ${skipped.length} fix(es) suggested but none could be located in the file.`
				: 'Hypex: no applicable fixes.'
		);
		return;
	}

	interface FixQuickPickItem extends vscode.QuickPickItem {
		located: LocatedFix;
	}

	const items: FixQuickPickItem[] = located.map(l => ({
		label: `$(${l.fix.confidence === 'high' ? 'pass' : l.fix.confidence === 'medium' ? 'warning' : 'question'}) Line ${l.fix.line}: ${l.fix.reason}`,
		description: `[${l.fix.confidence}]`,
		detail: `- ${l.fix.oldCode.trim()}\n+ ${l.fix.newCode.trim()}`,
		picked: l.fix.confidence === 'high',
		located: l
	}));

	const allSafeCount = located.filter(l => l.fix.confidence === 'high').length;

	const qp = vscode.window.createQuickPick<FixQuickPickItem>();
	qp.title = `Hypex Auto-fix — ${located.length} suggestion(s)${skipped.length ? ` (${skipped.length} skipped)` : ''}`;
	qp.placeholder = 'Select fixes to apply, Enter to confirm, Esc to cancel';
	qp.canSelectMany = true;
	qp.items = items;
	qp.selectedItems = items.filter(i => i.picked);
	const buttons: vscode.QuickInputButton[] = [];
	if (allSafeCount > 0) {
		buttons.push({ iconPath: new vscode.ThemeIcon('check-all'), tooltip: `Accept all ${allSafeCount} safe (high-confidence) fixes` });
	}
	qp.buttons = buttons;

	const chosen = await new Promise<FixQuickPickItem[] | undefined>(resolve => {
		let done = false;
		qp.onDidAccept(() => {
			if (done) {
				return;
			}
			done = true;
			resolve([...qp.selectedItems]);
			qp.hide();
		});
		qp.onDidTriggerButton(() => {
			if (done) {
				return;
			}
			done = true;
			resolve(items.filter(i => i.located.fix.confidence === 'high'));
			qp.hide();
		});
		qp.onDidHide(() => {
			if (!done) {
				done = true;
				resolve(undefined);
			}
			qp.dispose();
		});
		qp.show();
	});

	if (!chosen || chosen.length === 0) {
		return;
	}

	const edit = new vscode.WorkspaceEdit();
	for (const item of chosen) {
		const replacement = computeReplacement(doc, item.located);
		edit.replace(doc.uri, item.located.range, replacement);
	}

	const ok = await vscode.workspace.applyEdit(edit);
	if (ok) {
		vscode.window.showInformationMessage(`Hypex: applied ${chosen.length} fix(es). Ctrl+Z to undo.`);
	} else {
		vscode.window.showErrorMessage('Hypex: failed to apply fixes.');
	}
}
