/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

/**
 * Hypex: Screenshot Active File.
 *
 * Renders the currently-active editor into a stylish PNG — NOT a raw screen
 * capture. The rendering happens inside a hidden webview with an HTML5 canvas,
 * so we get a crisp, consistent look regardless of the user's VS Code theme or
 * zoom level. Pro-style cards with dark bg, rounded corners, line numbers,
 * simple regex-based syntax highlighting, and a subtle Hypex watermark.
 */

const MAX_LINES = 200;

// Simple per-language keyword/token dictionary. Intentionally small — we rely
// on regex rules for strings/comments/numbers, and fall back to plain text for
// unknown languages. Covers the shortcuts that show up the most in vibe-coder
// workflows (TS/JS/Py/Rust/Go/C#).
const LANGUAGE_KEYWORDS: Record<string, string[]> = {
	typescript: ['const', 'let', 'var', 'function', 'class', 'interface', 'type', 'enum', 'if', 'else', 'for', 'while', 'do', 'return', 'import', 'export', 'from', 'as', 'new', 'this', 'super', 'extends', 'implements', 'async', 'await', 'try', 'catch', 'finally', 'throw', 'void', 'null', 'undefined', 'true', 'false', 'public', 'private', 'protected', 'static', 'readonly', 'switch', 'case', 'break', 'continue', 'default', 'in', 'of'],
	javascript: ['const', 'let', 'var', 'function', 'class', 'if', 'else', 'for', 'while', 'do', 'return', 'import', 'export', 'from', 'as', 'new', 'this', 'super', 'extends', 'async', 'await', 'try', 'catch', 'finally', 'throw', 'void', 'null', 'undefined', 'true', 'false', 'switch', 'case', 'break', 'continue', 'default', 'in', 'of'],
	python: ['def', 'class', 'if', 'elif', 'else', 'for', 'while', 'return', 'import', 'from', 'as', 'with', 'try', 'except', 'finally', 'raise', 'pass', 'break', 'continue', 'lambda', 'yield', 'async', 'await', 'True', 'False', 'None', 'and', 'or', 'not', 'is', 'in', 'global', 'nonlocal', 'self'],
	rust: ['fn', 'let', 'mut', 'const', 'static', 'struct', 'enum', 'trait', 'impl', 'if', 'else', 'for', 'while', 'loop', 'match', 'return', 'use', 'mod', 'pub', 'crate', 'self', 'Self', 'as', 'async', 'await', 'move', 'ref', 'dyn', 'true', 'false', 'where', 'in'],
	go: ['func', 'var', 'const', 'type', 'struct', 'interface', 'if', 'else', 'for', 'range', 'return', 'import', 'package', 'go', 'defer', 'chan', 'select', 'switch', 'case', 'default', 'break', 'continue', 'map', 'true', 'false', 'nil'],
	csharp: ['using', 'namespace', 'class', 'struct', 'interface', 'enum', 'public', 'private', 'protected', 'internal', 'static', 'readonly', 'const', 'var', 'void', 'new', 'if', 'else', 'for', 'foreach', 'while', 'do', 'return', 'switch', 'case', 'break', 'continue', 'default', 'try', 'catch', 'finally', 'throw', 'async', 'await', 'true', 'false', 'null', 'this', 'base', 'override', 'virtual', 'abstract', 'sealed'],
	cpp: ['int', 'long', 'short', 'float', 'double', 'char', 'bool', 'void', 'unsigned', 'signed', 'const', 'static', 'class', 'struct', 'template', 'typename', 'public', 'private', 'protected', 'virtual', 'override', 'if', 'else', 'for', 'while', 'do', 'return', 'switch', 'case', 'break', 'continue', 'new', 'delete', 'this', 'namespace', 'using', 'true', 'false', 'nullptr', 'auto', 'decltype', 'try', 'catch', 'throw'],
	java: ['public', 'private', 'protected', 'static', 'final', 'class', 'interface', 'extends', 'implements', 'void', 'int', 'long', 'short', 'float', 'double', 'char', 'boolean', 'if', 'else', 'for', 'while', 'do', 'return', 'switch', 'case', 'break', 'continue', 'new', 'this', 'super', 'true', 'false', 'null', 'import', 'package', 'try', 'catch', 'finally', 'throw', 'throws']
};

function detectLanguage(langId: string): string {
	const id = langId.toLowerCase();
	if (id === 'typescriptreact' || id === 'tsx') return 'typescript';
	if (id === 'javascriptreact' || id === 'jsx') return 'javascript';
	if (id === 'c' || id === 'cpp' || id === 'c++') return 'cpp';
	if (id in LANGUAGE_KEYWORDS) return id;
	return 'plain';
}

interface ScreenshotPayload {
	fileName: string;
	languageId: string;
	lines: string[];
	truncated: boolean;
	keywords: string[];
	mode: 'capture' | 'annotate';
}

function buildPayload(editor: vscode.TextEditor, mode: 'capture' | 'annotate'): ScreenshotPayload {
	const doc = editor.document;
	const hasSelection = !editor.selection.isEmpty;
	const rawText = hasSelection ? doc.getText(editor.selection) : doc.getText();
	const allLines = rawText.split(/\r?\n/);
	const truncated = allLines.length > MAX_LINES;
	const lines = truncated ? allLines.slice(0, MAX_LINES) : allLines;
	const lang = detectLanguage(doc.languageId);
	const keywords = LANGUAGE_KEYWORDS[lang] ?? [];
	const baseName = doc.fileName.split(/[\\/]/).pop() || 'untitled';
	const fileName = hasSelection ? `${baseName}  (selection)` : baseName;
	return { fileName, languageId: doc.languageId, lines, truncated, keywords, mode };
}

/**
 * Simple capture: render the active editor to a PNG, offer save/copy.
 */
export async function screenshotActiveFileCommand(context: vscode.ExtensionContext): Promise<void> {
	const editor = vscode.window.activeTextEditor;
	if (!editor) {
		vscode.window.showWarningMessage('Hypex: no active editor to capture.');
		return;
	}
	const payload = buildPayload(editor, 'capture');
	if (payload.truncated) {
		vscode.window.showWarningMessage(`Hypex screenshot: file has more than ${MAX_LINES} lines — truncated for capture.`);
	}
	await openScreenshotPanel(context, payload);
}

/**
 * Annotate mode: same renderer but exposes an overlay canvas for arrows,
 * rectangles, and text labels before the final PNG is produced.
 */
export async function screenshotAnnotateCommand(context: vscode.ExtensionContext): Promise<void> {
	const editor = vscode.window.activeTextEditor;
	if (!editor) {
		vscode.window.showWarningMessage('Hypex: no active editor to capture.');
		return;
	}
	const payload = buildPayload(editor, 'annotate');
	if (payload.truncated) {
		vscode.window.showWarningMessage(`Hypex screenshot: file has more than ${MAX_LINES} lines — truncated for capture.`);
	}
	await openScreenshotPanel(context, payload);
}

async function openScreenshotPanel(context: vscode.ExtensionContext, payload: ScreenshotPayload): Promise<void> {
	const panel = vscode.window.createWebviewPanel(
		'hypex-agent.screenshot',
		payload.mode === 'annotate' ? 'Hypex — Annotate & Capture' : 'Hypex — Code Screenshot',
		vscode.ViewColumn.Active,
		{ enableScripts: true, retainContextWhenHidden: true }
	);

	panel.webview.html = getScreenshotHtml(payload);

	panel.webview.onDidReceiveMessage(async (msg: { type: string; data?: string; error?: string }) => {
		if (msg.type === 'save' && msg.data) {
			try {
				const uri = await vscode.window.showSaveDialog({
					title: 'Save code screenshot',
					defaultUri: vscode.Uri.file(`${payload.fileName.replace(/[^\w.-]+/g, '_')}.png`),
					filters: { 'PNG Image': ['png'] }
				});
				if (!uri) return;
				const base64 = msg.data.replace(/^data:image\/png;base64,/, '');
				await vscode.workspace.fs.writeFile(uri, Buffer.from(base64, 'base64'));
				vscode.window.showInformationMessage(`Hypex: screenshot saved to ${uri.fsPath}`);
			} catch (e) {
				vscode.window.showErrorMessage(`Hypex: failed to save screenshot — ${(e as Error).message}`);
			}
		} else if (msg.type === 'copied') {
			vscode.window.showInformationMessage('Hypex: screenshot copied to clipboard.');
		} else if (msg.type === 'copyFailed') {
			vscode.window.showWarningMessage(`Hypex: clipboard copy failed — ${msg.error ?? 'unknown error'}. Use Save instead.`);
		} else if (msg.type === 'close') {
			panel.dispose();
		}
	}, undefined, context.subscriptions);
}

function getScreenshotHtml(payload: ScreenshotPayload): string {
	const data = JSON.stringify(payload).replace(/</g, '\\u003c');
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<style>
  :root {
    --hypex-accent: #3b82f6;
    --hypex-bg: #020617;
    --hypex-surface: #0f172a;
    --hypex-border: rgba(148, 163, 184, 0.15);
  }
  body {
    margin: 0;
    padding: 24px;
    background: var(--hypex-bg);
    color: #e2e8f0;
    font-family: var(--vscode-font-family, 'Segoe UI', sans-serif);
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .toolbar {
    display: flex;
    gap: 8px;
    align-items: center;
    flex-wrap: wrap;
    padding: 8px 12px;
    background: var(--hypex-surface);
    border: 1px solid var(--hypex-border);
    border-radius: 8px;
  }
  .toolbar button {
    background: rgba(20, 184, 166, 0.15);
    color: var(--hypex-accent);
    border: 1px solid rgba(20, 184, 166, 0.35);
    padding: 6px 12px;
    border-radius: 6px;
    cursor: pointer;
    font-size: 12px;
    font-weight: 500;
  }
  .toolbar button:hover { background: rgba(20, 184, 166, 0.25); }
  .toolbar button.active { background: var(--hypex-accent); color: #022; }
  .toolbar button.primary { background: var(--hypex-accent); color: #022; font-weight: 600; }
  .toolbar .spacer { flex: 1; }
  .toolbar .hint { font-size: 11px; color: #94a3b8; }
  .stage {
    position: relative;
    display: inline-block;
    max-width: 100%;
    overflow: auto;
  }
  #preview { display: block; border-radius: 4px; }
  #overlay {
    position: absolute;
    left: 0; top: 0;
    pointer-events: none;
  }
  #overlay.active { pointer-events: auto; cursor: crosshair; }
</style>
</head>
<body>
  <div class="toolbar" id="mainBar">
    <button id="btnCopy" class="primary">Copy to clipboard</button>
    <button id="btnSave">Save PNG</button>
    <span id="annotateTools" style="display:none; gap:6px; align-items:center;">
      <span style="width:1px;height:20px;background:var(--hypex-border);margin:0 4px;"></span>
      <button data-tool="arrow">Arrow</button>
      <button data-tool="rect">Rectangle</button>
      <button data-tool="text">Text</button>
      <button id="btnUndo">Undo</button>
      <button id="btnRedo">Redo</button>
      <button id="btnClear">Clear</button>
    </span>
    <span class="spacer"></span>
    <span class="hint" id="truncHint"></span>
  </div>
  <div class="stage">
    <canvas id="preview"></canvas>
    <canvas id="overlay"></canvas>
  </div>

<script>
(function(){
  const PAYLOAD = ${data};
  const vscode = acquireVsCodeApi();

  const FONT = "14px 'JetBrains Mono', 'Cascadia Code', 'Fira Code', 'Consolas', monospace";
  const LINE_HEIGHT = 20;
  const PADDING = 24;
  const RADIUS = 12;
  const GUTTER_GAP = 14;

  const COLORS = {
    bg: '#020617',
    panel: '#0b1222',
    text: '#e2e8f0',
    gutter: '#475569',
    keyword: '#c084fc',
    string: '#a3e635',
    comment: '#64748b',
    number: '#fbbf24',
    function: '#38bdf8',
    accent: '#3b82f6'
  };

  function escapeRegex(s){ return s.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&'); }

  const kwSet = new Set(PAYLOAD.keywords);
  const lang = PAYLOAD.languageId.toLowerCase();
  const isPy = lang === 'python';

  // ---- Simple tokenizer: splits a line into {text, color} spans ------------
  function tokenizeLine(line) {
    const tokens = [];
    // Detect line comment first (covers the whole rest of the line).
    let commentIdx = -1;
    if (isPy) {
      commentIdx = line.indexOf('#');
    } else {
      const ii = line.indexOf('//');
      if (ii >= 0) commentIdx = ii;
    }
    // Avoid treating '#' / '//' inside a string literal as a comment by doing
    // a naive scan — good enough for a screenshot tool.
    if (commentIdx >= 0) {
      const beforeComment = line.slice(0, commentIdx);
      if (!/["'\`]/.test(beforeComment) || countQuotes(beforeComment) % 2 === 0) {
        const main = beforeComment;
        const rest = line.slice(commentIdx);
        pushCodeTokens(main, tokens);
        tokens.push({ text: rest, color: COLORS.comment, italic: true });
        return tokens;
      }
    }
    pushCodeTokens(line, tokens);
    return tokens;
  }

  function countQuotes(s) {
    let c = 0;
    for (const ch of s) if (ch === '"' || ch === "'" || ch === '\`') c++;
    return c;
  }

  function pushCodeTokens(src, out) {
    // Combined regex: strings | numbers | identifiers | other chars.
    const re = /("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|\`(?:\\\\.|[^\`\\\\])*\`)|(\\b\\d[\\d_.]*\\b)|([A-Za-z_$][\\w$]*)|([^\\w"'\`]+|.)/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      if (m[1]) {
        out.push({ text: m[1], color: COLORS.string });
      } else if (m[2]) {
        out.push({ text: m[2], color: COLORS.number });
      } else if (m[3]) {
        const word = m[3];
        if (kwSet.has(word)) {
          out.push({ text: word, color: COLORS.keyword, bold: true });
        } else {
          // Look-ahead for '(' = function call.
          const after = src.charAt(m.index + word.length);
          if (after === '(') {
            out.push({ text: word, color: COLORS.function });
          } else {
            out.push({ text: word, color: COLORS.text });
          }
        }
      } else {
        out.push({ text: m[4], color: COLORS.text });
      }
    }
  }

  // ---- Layout & draw --------------------------------------------------------
  const preview = document.getElementById('preview');
  const overlay = document.getElementById('overlay');
  const ctx = preview.getContext('2d');

  function measureGutterWidth(tctx, count) {
    tctx.font = FONT;
    const w = tctx.measureText(String(count)).width;
    return Math.ceil(w) + 6;
  }

  function layoutAndRender() {
    // Measure text width across all lines.
    ctx.font = FONT;
    let maxW = 0;
    for (const line of PAYLOAD.lines) {
      const w = ctx.measureText(line || ' ').width;
      if (w > maxW) maxW = w;
    }
    const lineCount = PAYLOAD.lines.length;
    const gutterW = measureGutterWidth(ctx, lineCount);
    const cardX = PADDING;
    const cardY = PADDING + 36; // room for title bar
    const contentW = Math.ceil(maxW) + gutterW + GUTTER_GAP + 24;
    const cardW = contentW + 32;
    const cardH = LINE_HEIGHT * lineCount + 48;
    const W = cardW + PADDING * 2;
    const H = cardY + cardH + PADDING;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    preview.width = W * dpr;
    preview.height = H * dpr;
    preview.style.width = W + 'px';
    preview.style.height = H + 'px';
    overlay.width = preview.width;
    overlay.height = preview.height;
    overlay.style.width = preview.style.width;
    overlay.style.height = preview.style.height;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Background.
    ctx.fillStyle = COLORS.bg;
    ctx.fillRect(0, 0, W, H);

    // Card shadow.
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.6)';
    ctx.shadowBlur = 32;
    ctx.shadowOffsetY = 8;
    ctx.fillStyle = COLORS.panel;
    roundRect(ctx, cardX, cardY, cardW, cardH, RADIUS);
    ctx.fill();
    ctx.restore();

    // Mac-style traffic lights (subtle).
    const tlY = cardY + 14;
    const tlX = cardX + 16;
    drawDot(ctx, tlX, tlY, 6, '#ef4444');
    drawDot(ctx, tlX + 16, tlY, 6, '#f59e0b');
    drawDot(ctx, tlX + 32, tlY, 6, '#10b981');

    // Filename.
    ctx.fillStyle = '#94a3b8';
    ctx.font = "12px " + getSansStack();
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.fillText(PAYLOAD.fileName, cardX + cardW / 2, tlY);

    // Code lines.
    ctx.textAlign = 'left';
    ctx.font = FONT;
    const codeX = cardX + 16 + gutterW + GUTTER_GAP;
    const codeY0 = cardY + 36;
    for (let i = 0; i < lineCount; i++) {
      const y = codeY0 + i * LINE_HEIGHT + LINE_HEIGHT / 2;
      // Gutter.
      ctx.fillStyle = COLORS.gutter;
      ctx.textAlign = 'right';
      ctx.font = FONT;
      ctx.fillText(String(i + 1), cardX + 16 + gutterW, y);
      // Tokens.
      ctx.textAlign = 'left';
      const tokens = tokenizeLine(PAYLOAD.lines[i] || '');
      let x = codeX;
      for (const tk of tokens) {
        ctx.font = (tk.bold ? 'bold ' : '') + (tk.italic ? 'italic ' : '') + FONT;
        ctx.fillStyle = tk.color;
        ctx.fillText(tk.text, x, y);
        x += ctx.measureText(tk.text).width;
      }
    }

    // Watermark bottom-right.
    ctx.font = "10px " + getSansStack();
    ctx.fillStyle = 'rgba(20, 184, 166, 0.45)';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText('made with Hypex', W - PADDING - 4, H - PADDING + 14);

    // Redraw annotations on overlay.
    redrawAnnotations();
  }

  function getSansStack(){ return "-apple-system, Segoe UI, system-ui, sans-serif"; }

  function drawDot(c, x, y, r, color) {
    c.beginPath();
    c.arc(x, y, r, 0, Math.PI * 2);
    c.fillStyle = color;
    c.fill();
  }

  function roundRect(c, x, y, w, h, r) {
    c.beginPath();
    c.moveTo(x + r, y);
    c.arcTo(x + w, y, x + w, y + h, r);
    c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r);
    c.arcTo(x, y, x + w, y, r);
    c.closePath();
  }

  // ---- Annotation state ----------------------------------------------------
  const annotations = [];
  const redoStack = [];
  let currentTool = null;
  let drawing = false;
  let startPt = null;
  const octx = overlay.getContext('2d');

  function redrawAnnotations() {
    octx.clearRect(0, 0, overlay.width, overlay.height);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    octx.setTransform(dpr, 0, 0, dpr, 0, 0);
    for (const a of annotations) drawAnnotation(octx, a);
  }

  function drawAnnotation(c, a) {
    c.save();
    c.strokeStyle = COLORS.accent;
    c.fillStyle = 'rgba(20, 184, 166, 0.20)';
    c.lineWidth = 2.5;
    if (a.type === 'arrow') {
      drawArrow(c, a.x1, a.y1, a.x2, a.y2);
    } else if (a.type === 'rect') {
      c.strokeRect(a.x1, a.y1, a.x2 - a.x1, a.y2 - a.y1);
      c.fillRect(a.x1, a.y1, a.x2 - a.x1, a.y2 - a.y1);
    } else if (a.type === 'text') {
      c.fillStyle = COLORS.accent;
      c.font = "bold 16px " + getSansStack();
      c.textBaseline = 'top';
      c.fillText(a.text, a.x1, a.y1);
    }
    c.restore();
  }

  function drawArrow(c, x1, y1, x2, y2) {
    const head = 12;
    const angle = Math.atan2(y2 - y1, x2 - x1);
    c.beginPath();
    c.moveTo(x1, y1);
    c.lineTo(x2, y2);
    c.stroke();
    c.beginPath();
    c.moveTo(x2, y2);
    c.lineTo(x2 - head * Math.cos(angle - Math.PI / 7), y2 - head * Math.sin(angle - Math.PI / 7));
    c.lineTo(x2 - head * Math.cos(angle + Math.PI / 7), y2 - head * Math.sin(angle + Math.PI / 7));
    c.closePath();
    c.fillStyle = COLORS.accent;
    c.fill();
  }

  function setTool(t) {
    currentTool = t;
    overlay.classList.toggle('active', !!t);
    document.querySelectorAll('#annotateTools button[data-tool]').forEach(b => {
      b.classList.toggle('active', b.getAttribute('data-tool') === t);
    });
  }

  overlay.addEventListener('mousedown', e => {
    if (!currentTool) return;
    const r = overlay.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    if (currentTool === 'text') {
      const txt = prompt('Annotation text:');
      if (txt) {
        annotations.push({ type: 'text', x1: x, y1: y, text: txt });
        redoStack.length = 0;
        redrawAnnotations();
      }
      return;
    }
    drawing = true;
    startPt = { x, y };
  });
  overlay.addEventListener('mousemove', e => {
    if (!drawing) return;
    const r = overlay.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    redrawAnnotations();
    drawAnnotation(octx, { type: currentTool, x1: startPt.x, y1: startPt.y, x2: x, y2: y });
  });
  overlay.addEventListener('mouseup', e => {
    if (!drawing) return;
    const r = overlay.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    annotations.push({ type: currentTool, x1: startPt.x, y1: startPt.y, x2: x, y2: y });
    redoStack.length = 0;
    drawing = false;
    redrawAnnotations();
  });

  // ---- Flatten overlay into preview before export --------------------------
  function flattenToDataUrl() {
    const out = document.createElement('canvas');
    out.width = preview.width;
    out.height = preview.height;
    const octxFlat = out.getContext('2d');
    octxFlat.drawImage(preview, 0, 0);
    octxFlat.drawImage(overlay, 0, 0);
    return out.toDataURL('image/png');
  }

  async function copyToClipboard() {
    try {
      const dataUrl = flattenToDataUrl();
      const blob = await (await fetch(dataUrl)).blob();
      if (navigator.clipboard && navigator.clipboard.write) {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        vscode.postMessage({ type: 'copied' });
      } else {
        throw new Error('Clipboard API unavailable');
      }
    } catch (err) {
      vscode.postMessage({ type: 'copyFailed', error: String((err && err.message) || err) });
    }
  }

  function saveFile() {
    vscode.postMessage({ type: 'save', data: flattenToDataUrl() });
  }

  // ---- Wire toolbar --------------------------------------------------------
  document.getElementById('btnCopy').addEventListener('click', copyToClipboard);
  document.getElementById('btnSave').addEventListener('click', saveFile);
  if (PAYLOAD.mode === 'annotate') {
    document.getElementById('annotateTools').style.display = 'inline-flex';
    document.querySelectorAll('#annotateTools button[data-tool]').forEach(b => {
      b.addEventListener('click', () => setTool(b.getAttribute('data-tool')));
    });
    document.getElementById('btnUndo').addEventListener('click', () => {
      const last = annotations.pop();
      if (last) redoStack.push(last);
      redrawAnnotations();
    });
    document.getElementById('btnRedo').addEventListener('click', () => {
      const last = redoStack.pop();
      if (last) annotations.push(last);
      redrawAnnotations();
    });
    document.getElementById('btnClear').addEventListener('click', () => {
      annotations.length = 0;
      redoStack.length = 0;
      redrawAnnotations();
    });
  }

  if (PAYLOAD.truncated) {
    document.getElementById('truncHint').textContent = 'Truncated to ' + PAYLOAD.lines.length + ' lines';
  }

  layoutAndRender();
})();
</script>
</body>
</html>`;
}
