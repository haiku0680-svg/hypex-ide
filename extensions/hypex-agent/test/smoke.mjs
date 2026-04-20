/*---------------------------------------------------------------------------------------------
 *  Hypex Agent — smoke test.
 *  Spawns Node with a stubbed `vscode` module, imports the compiled extension,
 *  calls activate(), and verifies no exception throws + that commands register.
 *  Exit 0 = green, 1 = red.
 *--------------------------------------------------------------------------------------------*/

import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';
import Module from 'module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extensionRoot = path.resolve(__dirname, '..');
const extensionEntry = path.join(extensionRoot, 'out', 'extension.js');

let failed = false;
function fail(msg) {
	console.error('[SMOKE FAIL] ' + msg);
	failed = true;
}
function pass(msg) {
	console.log('[SMOKE OK]   ' + msg);
}

/* --------------------------- vscode stub --------------------------- */

const registeredCommands = [];
const registeredWebviews = [];
const registeredHover = [];
const registeredInlineCompletion = [];
const registeredTreeData = [];
const statusBarItems = [];
const disposables = [];

function makeDisposable() {
	const d = { dispose() {} };
	disposables.push(d);
	return d;
}

class MarkdownString {
	constructor(value = '') { this.value = value; this.isTrusted = false; this.supportHtml = false; }
	appendText(s) { this.value += s; return this; }
	appendMarkdown(s) { this.value += s; return this; }
}
class ThemeColor { constructor(id) { this.id = id; } }
class EventEmitter {
	constructor() { this.listeners = []; this.event = this.event.bind(this); }
	event(listener) {
		this.listeners.push(listener);
		return { dispose: () => { this.listeners = this.listeners.filter(l => l !== listener); } };
	}
	fire(arg) { for (const l of this.listeners) { try { l(arg); } catch (_) {} } }
	dispose() { this.listeners = []; }
}
function stubEvent() {
	return (listener) => makeDisposable();
}
class Uri {
	constructor(fsPath) { this.fsPath = fsPath; this.scheme = 'file'; this.path = fsPath; }
	static file(p) { return new Uri(p); }
	static joinPath(base, ...parts) { return new Uri(path.join(base.fsPath, ...parts)); }
	toString() { return 'file://' + this.fsPath; }
}
class Range {
	constructor(a, b, c, d) {
		if (typeof a === 'object') { this.start = a; this.end = b; }
		else { this.start = { line: a, character: b }; this.end = { line: c, character: d }; }
	}
}
class Position { constructor(line, character) { this.line = line; this.character = character; } }
class Hover { constructor(contents, range) { this.contents = Array.isArray(contents) ? contents : [contents]; this.range = range; } }

const vscodeStub = {
	Uri,
	Range,
	Position,
	Hover,
	MarkdownString,
	ThemeColor,
	EventEmitter,
	Disposable: class { constructor(fn) { this._fn = fn; } dispose() { try { this._fn && this._fn(); } catch (_) {} } },
	StatusBarAlignment: { Left: 1, Right: 2 },
	ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
	ProgressLocation: { SourceControl: 1, Window: 10, Notification: 15 },
	ViewColumn: { Active: -1, Beside: -2, One: 1, Two: 2 },
	TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
	ExtensionMode: { Production: 1, Development: 2, Test: 3 },
	window: {
		createStatusBarItem(align, prio) {
			const item = {
				alignment: align, priority: prio,
				text: '', tooltip: '', command: '', color: undefined, backgroundColor: undefined,
				show() {}, hide() {}, dispose() {}
			};
			statusBarItems.push(item);
			return item;
		},
		registerWebviewViewProvider(id, provider) {
			registeredWebviews.push({ id, provider });
			return makeDisposable();
		},
		registerTreeDataProvider(id, provider) {
			registeredTreeData.push({ id, provider });
			return makeDisposable();
		},
		createOutputChannel(name) {
			return { name, append() {}, appendLine() {}, clear() {}, show() {}, hide() {}, dispose() {} };
		},
		showInformationMessage() { return Promise.resolve(undefined); },
		showWarningMessage() { return Promise.resolve(undefined); },
		showErrorMessage() { return Promise.resolve(undefined); },
		showInputBox() { return Promise.resolve(undefined); },
		showQuickPick() { return Promise.resolve(undefined); },
		showTextDocument() { return Promise.resolve(undefined); },
		activeTextEditor: undefined,
		activeTerminal: undefined,
		terminals: [],
		createTerminal() { return { show() {}, sendText() {}, dispose() {} }; },
		onDidChangeActiveTextEditor: stubEvent(),
		onDidChangeTextEditorSelection: stubEvent(),
		onDidStartTerminalShellExecution: stubEvent(),
		onDidEndTerminalShellExecution: stubEvent(),
		onDidCloseTerminal: stubEvent(),
		onDidOpenTerminal: stubEvent(),
		withProgress(_opts, task) { return Promise.resolve(task({ report() {} }, { onCancellationRequested: stubEvent(), isCancellationRequested: false })); },
		createWebviewPanel() {
			return {
				webview: { html: '', postMessage() { return Promise.resolve(true); }, onDidReceiveMessage: stubEvent(), asWebviewUri: (u) => u, cspSource: 'vscode-webview:' },
				onDidDispose: stubEvent(),
				onDidChangeViewState: stubEvent(),
				reveal() {}, dispose() {}
			};
		}
	},
	commands: {
		registerCommand(name, fn) { registeredCommands.push(name); return makeDisposable(); },
		registerTextEditorCommand(name, fn) { registeredCommands.push(name); return makeDisposable(); },
		executeCommand() { return Promise.resolve(undefined); },
		getCommands() { return Promise.resolve(registeredCommands.slice()); }
	},
	workspace: {
		workspaceFolders: undefined,
		getConfiguration(_section) {
			return {
				get(_key, def) { return def; },
				has() { return false; },
				inspect() { return undefined; },
				update() { return Promise.resolve(); }
			};
		},
		onDidChangeConfiguration: stubEvent(),
		onDidSaveTextDocument: stubEvent(),
		onDidChangeTextDocument: stubEvent(),
		onDidOpenTextDocument: stubEvent(),
		onDidCloseTextDocument: stubEvent(),
		onDidCreateFiles: stubEvent(),
		onDidDeleteFiles: stubEvent(),
		onDidRenameFiles: stubEvent(),
		onDidChangeWorkspaceFolders: stubEvent(),
		openTextDocument() { return Promise.resolve({ getText() { return ''; }, uri: Uri.file(''), lineCount: 0 }); },
		createFileSystemWatcher() {
			return {
				onDidCreate: stubEvent(), onDidChange: stubEvent(), onDidDelete: stubEvent(),
				dispose() {}
			};
		},
		findFiles() { return Promise.resolve([]); },
		fs: {
			readFile() { return Promise.resolve(new Uint8Array()); },
			writeFile() { return Promise.resolve(); },
			stat() { return Promise.resolve({ type: 1, size: 0, ctime: 0, mtime: 0 }); },
			readDirectory() { return Promise.resolve([]); },
			createDirectory() { return Promise.resolve(); },
			delete() { return Promise.resolve(); }
		},
		registerTextDocumentContentProvider() { return makeDisposable(); },
		applyEdit() { return Promise.resolve(true); }
	},
	languages: {
		registerInlineCompletionItemProvider(sel, provider) { registeredInlineCompletion.push({ sel, provider }); return makeDisposable(); },
		registerHoverProvider(sel, provider) { registeredHover.push({ sel, provider }); return makeDisposable(); },
		registerCompletionItemProvider() { return makeDisposable(); },
		registerCodeActionsProvider() { return makeDisposable(); },
		registerCodeLensProvider() { return makeDisposable(); },
		getDiagnostics() { return []; },
		onDidChangeDiagnostics: stubEvent(),
		createDiagnosticCollection() { return { set() {}, delete() {}, clear() {}, dispose() {} }; }
	},
	env: {
		appName: 'Hypex', language: 'en', sessionId: 'smoke', machineId: 'smoke',
		clipboard: { readText() { return Promise.resolve(''); }, writeText() { return Promise.resolve(); } },
		openExternal() { return Promise.resolve(true); }
	},
	extensions: { getExtension() { return undefined; }, all: [] },
	version: '1.95.0-smoke'
};

/* --------------- inject stub as the `vscode` module --------------- */

const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
	if (request === 'vscode') {
		return 'vscode-stub';
	}
	return originalResolve.call(this, request, parent, ...rest);
};
require.cache['vscode-stub'] = {
	id: 'vscode-stub',
	filename: 'vscode-stub',
	loaded: true,
	exports: vscodeStub,
	children: [],
	paths: []
};

/* --------------------------- run activate --------------------------- */

async function run() {
	let ext;
	try {
		ext = require(extensionEntry);
	} catch (e) {
		fail('require(extension.js) threw: ' + (e && e.stack || e));
		return;
	}
	pass('extension.js loaded');

	if (typeof ext.activate !== 'function') {
		fail('activate is not a function');
		return;
	}
	pass('activate exported');

	const secretsStore = new Map();
	const stateStore = new Map();
	const mockSecrets = {
		get(key) { return Promise.resolve(secretsStore.get(key)); },
		store(key, value) { secretsStore.set(key, value); return Promise.resolve(); },
		delete(key) { secretsStore.delete(key); return Promise.resolve(); },
		onDidChange: stubEvent()
	};
	const mockMemento = {
		get(key, def) { return stateStore.has(key) ? stateStore.get(key) : def; },
		update(key, value) { stateStore.set(key, value); return Promise.resolve(); },
		keys() { return Array.from(stateStore.keys()); },
		setKeysForSync() {}
	};
	const fakeContext = {
		subscriptions: [],
		secrets: mockSecrets,
		globalState: mockMemento,
		workspaceState: mockMemento,
		extensionUri: Uri.file(extensionRoot),
		extensionPath: extensionRoot,
		storageUri: Uri.file(path.join(extensionRoot, '.smoke-storage')),
		globalStorageUri: Uri.file(path.join(extensionRoot, '.smoke-global')),
		logUri: Uri.file(path.join(extensionRoot, '.smoke-log')),
		extensionMode: 1,
		environmentVariableCollection: { replace() {}, append() {}, prepend() {}, get() { return undefined; }, forEach() {}, delete() {}, clear() {} },
		asAbsolutePath(p) { return path.join(extensionRoot, p); }
	};

	try {
		ext.activate(fakeContext);
	} catch (e) {
		fail('activate threw: ' + (e && e.stack || e));
		return;
	}
	pass('activate returned without throwing');

	// Let any microtasks / setTimeout(0) ticks run.
	await new Promise(r => setTimeout(r, 250));

	// Sanity checks.
	if (registeredCommands.length < 10) {
		fail(`expected >= 10 commands registered, got ${registeredCommands.length}`);
	} else {
		pass(`${registeredCommands.length} commands registered`);
	}
	const must = ['hypex-agent.focus', 'hypex-agent.selectProvider', 'hypex-agent.setApiKey'];
	for (const cmd of must) {
		if (!registeredCommands.includes(cmd)) {
			fail(`missing required command: ${cmd}`);
		}
	}
	if (must.every(c => registeredCommands.includes(c))) {
		pass('core commands present');
	}
	if (registeredWebviews.length === 0) {
		fail('no webview view providers registered');
	} else {
		pass(`${registeredWebviews.length} webview view provider(s) registered`);
	}

	// Fire deactivate (no-op) to ensure the export exists.
	if (typeof ext.deactivate === 'function') {
		try { ext.deactivate(); pass('deactivate ran'); } catch (e) { fail('deactivate threw: ' + e); }
	}
}

run().then(() => {
	console.log('---');
	if (failed) {
		console.log('SMOKE: FAIL');
		process.exit(1);
	}
	console.log('SMOKE: PASS');
	process.exit(0);
}).catch(e => {
	console.error('UNCAUGHT: ' + (e && e.stack || e));
	process.exit(1);
});
