/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Desktop control tools — screenshot, mouse, keyboard.
 *
 * Windows-only MVP: every action shells out to PowerShell using .NET
 * `System.Windows.Forms.*` and `System.Drawing.*`. No native node deps.
 *
 * Gated behind `hypex.desktop.enabled`. Every tool checks the gate AND
 * the per-session action counter to cap runaway loops. Panic-stop is a
 * global keybinding (Ctrl+Shift+Esc, registered in extension.ts) that
 * flips `desktopPanicStopped` — any in-flight or subsequent action
 * immediately returns an error.
 *
 * The approval model is enforced one level up in agentLoop: desktop.*
 * tools are NOT in the default `hypex.autoApproveTools` list, so each
 * action prompts unless the user enabled Full Auto Mode explicitly.
 */

import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ToolHandler, ToolResult, ToolContext } from './tools';
import type { ToolSchema } from '../providers/IProvider';

/** Max desktop actions allowed per 10 min per workspace, to bound runaway loops. */
const ACTION_BUDGET = 500;
const ACTION_WINDOW_MS = 10 * 60 * 1000;

const actionTimestamps: number[] = [];
let desktopPanicStopped = false;

/** Flipped by the Ctrl+Shift+Esc panic-stop command. Cleared on next user message. */
export function setDesktopPanicStopped(v: boolean): void { desktopPanicStopped = v; }
export function isDesktopPanicStopped(): boolean { return desktopPanicStopped; }

function checkEnabledAndBudget(): ToolResult | null {
	const enabled = vscode.workspace.getConfiguration('hypex').get<boolean>('desktop.enabled', false);
	if (!enabled) {
		return {
			ok: false,
			content: 'desktop control is disabled. Ask the user to enable it via `hypex.desktop.enabled` in settings (or run command: Hypex: Enable Desktop Control).'
		};
	}
	if (desktopPanicStopped) {
		return { ok: false, content: 'desktop control is panic-stopped. The user pressed Ctrl+Shift+Esc. Wait for their next message before retrying.' };
	}
	if (os.platform() !== 'win32') {
		return { ok: false, content: 'desktop control MVP is Windows-only. macOS/Linux support is on the roadmap.' };
	}
	const now = Date.now();
	while (actionTimestamps.length && actionTimestamps[0] < now - ACTION_WINDOW_MS) {
		actionTimestamps.shift();
	}
	if (actionTimestamps.length >= ACTION_BUDGET) {
		return { ok: false, content: `desktop action budget exhausted (${ACTION_BUDGET} per 10 min). Wait or ask the user to acknowledge.` };
	}
	actionTimestamps.push(now);
	return null;
}

/**
 * Run a PowerShell one-liner and return stdout or reject with stderr.
 * We use -NoProfile to avoid user startup scripts and -NonInteractive to
 * guarantee headless-safe execution.
 */
function ps(script: string, timeoutMs = 10000): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = cp.spawn('powershell.exe', [
			'-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script,
		], { windowsHide: true });
		let stdout = '', stderr = '';
		const timer = setTimeout(() => {
			child.kill();
			reject(new Error(`PowerShell timed out after ${timeoutMs}ms`));
		}, timeoutMs);
		child.stdout.on('data', (d) => { stdout += d.toString(); });
		child.stderr.on('data', (d) => { stderr += d.toString(); });
		child.on('close', (code) => {
			clearTimeout(timer);
			if (code === 0) resolve(stdout.trim());
			else reject(new Error(`PowerShell exit ${code}: ${stderr.trim() || 'no stderr'}`));
		});
		child.on('error', (e) => { clearTimeout(timer); reject(e); });
	});
}

// ============================================================================
// desktop.screenshot — primary display to base64 PNG
// ============================================================================

const screenshotPs = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
$stream = New-Object System.IO.MemoryStream
$bmp.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
[Convert]::ToBase64String($stream.ToArray())
$g.Dispose(); $bmp.Dispose(); $stream.Dispose()
`;

const screenshotHandler: ToolHandler = async (_args, _ctx: ToolContext): Promise<ToolResult> => {
	const gate = checkEnabledAndBudget(); if (gate) return gate;
	try {
		const b64 = await ps(screenshotPs, 15000);
		// Persist to .hypex/screenshots for the webview to preview.
		const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.tmpdir();
		const dir = path.join(root, '.hypex', 'screenshots');
		try { fs.mkdirSync(dir, { recursive: true }); } catch { /* best effort */ }
		const file = path.join(dir, `screen-${Date.now()}.png`);
		try { fs.writeFileSync(file, Buffer.from(b64, 'base64')); } catch { /* best effort */ }
		const bytes = Buffer.byteLength(b64, 'base64');
		// Don't inline the full base64 in the tool result — too much context.
		// Return a summary and the saved path; agents that need the image
		// should call read_file on the path to get it via a specific channel.
		return { ok: true, content: `screenshot captured (${bytes} bytes PNG). Saved: ${path.relative(root, file).replace(/\\/g, '/')}` };
	} catch (e) {
		return { ok: false, content: `screenshot failed: ${(e as Error).message}` };
	}
};

// ============================================================================
// desktop.click, desktop.double_click, desktop.move — mouse
// ============================================================================

function clickPs(x: number, y: number, button: 'left' | 'right' | 'middle', doubleClick: boolean): string {
	const btnMap: Record<string, { down: string; up: string }> = {
		left: { down: '0x02', up: '0x04' },
		right: { down: '0x08', up: '0x10' },
		middle: { down: '0x20', up: '0x40' },
	};
	const b = btnMap[button];
	const repeat = doubleClick ? 2 : 1;
	return `
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${x}, ${y})
$sig = '[DllImport("user32.dll",CharSet=CharSet.Auto, CallingConvention=CallingConvention.StdCall)] public static extern void mouse_event(long dwFlags, long dx, long dy, long cButtons, long dwExtraInfo);'
$mouse = Add-Type -MemberDefinition $sig -name MouseEvents -namespace Win32Functions -PassThru
for ($i=0; $i -lt ${repeat}; $i++) {
  $mouse::mouse_event(${b.down}, 0, 0, 0, 0)
  Start-Sleep -Milliseconds 30
  $mouse::mouse_event(${b.up}, 0, 0, 0, 0)
  Start-Sleep -Milliseconds 40
}
`;
}

const clickHandler: ToolHandler = async (args): Promise<ToolResult> => {
	const gate = checkEnabledAndBudget(); if (gate) return gate;
	const x = Number(args.x), y = Number(args.y);
	const button = (args.button ?? 'left') as 'left' | 'right' | 'middle';
	if (!Number.isFinite(x) || !Number.isFinite(y)) {
		return { ok: false, content: 'click requires numeric x and y' };
	}
	if (!['left', 'right', 'middle'].includes(button)) {
		return { ok: false, content: `invalid button '${button}' — must be left, right, or middle` };
	}
	try {
		await ps(clickPs(Math.round(x), Math.round(y), button, false));
		return { ok: true, content: `clicked ${button} at (${x}, ${y})` };
	} catch (e) {
		return { ok: false, content: `click failed: ${(e as Error).message}` };
	}
};

const doubleClickHandler: ToolHandler = async (args): Promise<ToolResult> => {
	const gate = checkEnabledAndBudget(); if (gate) return gate;
	const x = Number(args.x), y = Number(args.y);
	if (!Number.isFinite(x) || !Number.isFinite(y)) {
		return { ok: false, content: 'double_click requires numeric x and y' };
	}
	try {
		await ps(clickPs(Math.round(x), Math.round(y), 'left', true));
		return { ok: true, content: `double-clicked at (${x}, ${y})` };
	} catch (e) {
		return { ok: false, content: `double_click failed: ${(e as Error).message}` };
	}
};

const moveHandler: ToolHandler = async (args): Promise<ToolResult> => {
	const gate = checkEnabledAndBudget(); if (gate) return gate;
	const x = Number(args.x), y = Number(args.y);
	if (!Number.isFinite(x) || !Number.isFinite(y)) {
		return { ok: false, content: 'move requires numeric x and y' };
	}
	try {
		await ps(`Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${Math.round(x)}, ${Math.round(y)})`);
		return { ok: true, content: `moved to (${x}, ${y})` };
	} catch (e) {
		return { ok: false, content: `move failed: ${(e as Error).message}` };
	}
};

// ============================================================================
// desktop.scroll — wheel
// ============================================================================

const scrollHandler: ToolHandler = async (args): Promise<ToolResult> => {
	const gate = checkEnabledAndBudget(); if (gate) return gate;
	const x = Number(args.x ?? 0), y = Number(args.y ?? 0);
	const deltaY = Number(args.deltaY ?? 0);
	if (!Number.isFinite(deltaY) || deltaY === 0) {
		return { ok: false, content: 'scroll requires a non-zero deltaY (positive = down, negative = up)' };
	}
	const amount = Math.round(deltaY * 120); // one wheel click = 120 units
	const script = `
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${Math.round(x)}, ${Math.round(y)})
$sig = '[DllImport("user32.dll", CharSet=CharSet.Auto, CallingConvention=CallingConvention.StdCall)] public static extern void mouse_event(long dwFlags, long dx, long dy, long cButtons, long dwExtraInfo);'
$mouse = Add-Type -MemberDefinition $sig -name MouseEvents -namespace Win32Functions -PassThru
$mouse::mouse_event(0x0800, 0, 0, ${-amount}, 0)
`;
	try {
		await ps(script);
		return { ok: true, content: `scrolled ${deltaY > 0 ? 'down' : 'up'} ${Math.abs(deltaY)} click(s) at (${x}, ${y})` };
	} catch (e) {
		return { ok: false, content: `scroll failed: ${(e as Error).message}` };
	}
};

// ============================================================================
// desktop.type, desktop.key
// ============================================================================

/**
 * Escape a string for PowerShell SendKeys — which treats +^%{} as metachars.
 * Wrap every user char in braces to force literal.
 */
function sendKeysEscape(s: string): string {
	return Array.from(s).map((ch) => {
		if (/[+^%~(){}\[\]]/.test(ch)) return `{${ch}}`;
		if (ch === '\n') return '{ENTER}';
		if (ch === '\t') return '{TAB}';
		return ch;
	}).join('');
}

const typeHandler: ToolHandler = async (args): Promise<ToolResult> => {
	const gate = checkEnabledAndBudget(); if (gate) return gate;
	const text = typeof args.text === 'string' ? args.text : '';
	if (!text) return { ok: false, content: 'type requires non-empty text' };
	if (text.length > 2000) return { ok: false, content: 'type text too long (>2000 chars). Break into chunks.' };
	const escaped = sendKeysEscape(text).replace(/'/g, "''"); // PS single-quote escape
	const script = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('${escaped}')`;
	try {
		await ps(script);
		return { ok: true, content: `typed ${text.length} chars` };
	} catch (e) {
		return { ok: false, content: `type failed: ${(e as Error).message}` };
	}
};

/** Convert a combo like "ctrl+shift+a" to SendKeys syntax. */
function comboToSendKeys(combo: string): string | null {
	// Blocked combos (safety): Ctrl+Alt+Del, Win+L, Alt+F4.
	const normalized = combo.toLowerCase().replace(/\s/g, '').split('+').sort().join('+');
	const blocked = ['alt+ctrl+del', 'l+win', 'alt+f4'];
	if (blocked.includes(normalized)) return null;
	const parts = combo.split('+').map((p) => p.trim().toLowerCase());
	const key = parts[parts.length - 1];
	const mods = parts.slice(0, -1);
	let prefix = '';
	if (mods.includes('ctrl')) prefix += '^';
	if (mods.includes('shift')) prefix += '+';
	if (mods.includes('alt')) prefix += '%';
	const keyMap: Record<string, string> = {
		enter: '{ENTER}', return: '{ENTER}', tab: '{TAB}', escape: '{ESC}', esc: '{ESC}',
		backspace: '{BACKSPACE}', delete: '{DELETE}', space: ' ',
		up: '{UP}', down: '{DOWN}', left: '{LEFT}', right: '{RIGHT}',
		home: '{HOME}', end: '{END}', pageup: '{PGUP}', pagedown: '{PGDN}',
		f1: '{F1}', f2: '{F2}', f3: '{F3}', f4: '{F4}', f5: '{F5}', f6: '{F6}',
		f7: '{F7}', f8: '{F8}', f9: '{F9}', f10: '{F10}', f11: '{F11}', f12: '{F12}',
	};
	const keyPart = keyMap[key] ?? (key.length === 1 ? key : null);
	if (!keyPart) return null;
	return prefix + keyPart;
}

const keyHandler: ToolHandler = async (args): Promise<ToolResult> => {
	const gate = checkEnabledAndBudget(); if (gate) return gate;
	const combo = typeof args.combo === 'string' ? args.combo : '';
	if (!combo) return { ok: false, content: 'key requires a combo string' };
	const sk = comboToSendKeys(combo);
	if (!sk) return { ok: false, content: `unsupported or blocked combo '${combo}'` };
	const escaped = sk.replace(/'/g, "''");
	const script = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('${escaped}')`;
	try {
		await ps(script);
		return { ok: true, content: `pressed ${combo}` };
	} catch (e) {
		return { ok: false, content: `key failed: ${(e as Error).message}` };
	}
};

// ============================================================================
// desktop.wait
// ============================================================================

const waitHandler: ToolHandler = async (args): Promise<ToolResult> => {
	const gate = checkEnabledAndBudget(); if (gate) return gate;
	const ms = Math.max(0, Math.min(10000, Number(args.ms ?? 0)));
	await new Promise((r) => setTimeout(r, ms));
	return { ok: true, content: `waited ${ms}ms` };
};

// ============================================================================
// Registration
// ============================================================================

export const DESKTOP_TOOL_SCHEMAS: ToolSchema[] = [
	{
		name: 'desktop_screenshot',
		description: '[desktop control] Capture the primary display as PNG and save to .hypex/screenshots/. Requires hypex.desktop.enabled. Windows only for now.',
		parameters: { type: 'object', properties: {} }
	},
	{
		name: 'desktop_click',
		description: '[desktop control] Click at absolute screen coordinates (pixels from top-left of primary display). Requires hypex.desktop.enabled.',
		parameters: {
			type: 'object',
			properties: {
				x: { type: 'number', description: 'X coordinate in pixels' },
				y: { type: 'number', description: 'Y coordinate in pixels' },
				button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button (default: left)' }
			},
			required: ['x', 'y']
		}
	},
	{
		name: 'desktop_double_click',
		description: '[desktop control] Double left-click at absolute screen coordinates.',
		parameters: {
			type: 'object',
			properties: {
				x: { type: 'number', description: 'X coordinate in pixels' },
				y: { type: 'number', description: 'Y coordinate in pixels' }
			},
			required: ['x', 'y']
		}
	},
	{
		name: 'desktop_move',
		description: '[desktop control] Move mouse to absolute screen coordinates without clicking (useful for hover).',
		parameters: {
			type: 'object',
			properties: {
				x: { type: 'number', description: 'X coordinate in pixels' },
				y: { type: 'number', description: 'Y coordinate in pixels' }
			},
			required: ['x', 'y']
		}
	},
	{
		name: 'desktop_scroll',
		description: '[desktop control] Scroll the wheel at position (x, y). deltaY positive = down, negative = up, in wheel clicks.',
		parameters: {
			type: 'object',
			properties: {
				x: { type: 'number', description: 'X coordinate in pixels' },
				y: { type: 'number', description: 'Y coordinate in pixels' },
				deltaY: { type: 'number', description: 'Wheel clicks (positive = down)' }
			},
			required: ['deltaY']
		}
	},
	{
		name: 'desktop_type',
		description: '[desktop control] Type text at the current keyboard focus (via SendKeys). Max 2000 chars per call.',
		parameters: {
			type: 'object',
			properties: { text: { type: 'string', description: 'Text to type' } },
			required: ['text']
		}
	},
	{
		name: 'desktop_key',
		description: '[desktop control] Press a key combo, e.g. "ctrl+s", "alt+tab", "escape", "enter". Ctrl+Alt+Del, Win+L, Alt+F4 are blocked.',
		parameters: {
			type: 'object',
			properties: { combo: { type: 'string', description: 'Combo like "ctrl+shift+p"' } },
			required: ['combo']
		}
	},
	{
		name: 'desktop_wait',
		description: '[desktop control] Sleep for N milliseconds before the next action (useful to let a UI settle). Max 10000ms.',
		parameters: {
			type: 'object',
			properties: { ms: { type: 'number', description: 'Milliseconds to wait' } },
			required: ['ms']
		}
	}
];

export const DESKTOP_TOOLS: Record<string, ToolHandler> = {
	desktop_screenshot: screenshotHandler,
	desktop_click: clickHandler,
	desktop_double_click: doubleClickHandler,
	desktop_move: moveHandler,
	desktop_scroll: scrollHandler,
	desktop_type: typeHandler,
	desktop_key: keyHandler,
	desktop_wait: waitHandler,
};
