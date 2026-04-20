/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

/**
 * Hypex Featured Extensions — a curated marketplace webview.
 *
 * VS Code's built-in Extensions view surfaces the entire Open VSX gallery,
 * which is great for power users but overwhelming for newcomers. This panel
 * presents a small, opinionated set of extensions organised by use case
 * (Full-stack web, Python/Data, Rust, Go, Embedded, DevOps, Game Dev,
 * Security, Docs writing, plus the Hypex theme pack).
 *
 * Each collection can be installed atomically ("Install collection") or
 * extension-by-extension. Installed collections are tracked in globalState
 * so the user sees "Installed" instead of re-prompting.
 *
 * All install operations are delegated to the built-in
 * `workbench.extensions.installExtension` command, which respects the
 * configured gallery (Open VSX, in our case — see product.json).
 *
 * Extensions known to be unavailable on Open VSX are flagged with a
 * "Not on Open VSX" badge and have their install button disabled. The
 * availability data is a static hint — we do not currently round-trip
 * against open-vsx.org to verify in real time.
 */

const VIEW_TYPE = 'hypex-agent.featured';
const INSTALLED_COLLECTIONS_KEY = 'hypex.featured.installed';

interface FeaturedExtension {
	id: string;
	name: string;
	description: string;
	/** If false, this extension is not published to Open VSX and install is disabled. */
	onOpenVsx: boolean;
}

interface FeaturedCollection {
	id: string;
	title: string;
	icon: string;
	tagline: string;
	extensions: FeaturedExtension[];
}

interface FeaturedPick {
	id: string;
	title: string;
	blurb: string;
	extensions: string[];
	accent: string;
}

/**
 * Featured "picks of the week" — shown at the top of the panel.
 * Each pick is a meta-recommendation that maps to a handful of extension ids.
 */
const FEATURED_PICKS: FeaturedPick[] = [
	{
		id: 'pick-python-starter',
		title: 'Python starter kit',
		blurb: 'Jupyter notebooks, Ruff, basedpyright — everything you need to start hacking data.',
		extensions: ['ms-python.python', 'ms-toolsai.jupyter', 'charliermarsh.ruff', 'detachhead.basedpyright'],
		accent: '#22D3EE'
	},
	{
		id: 'pick-web-stack',
		title: 'Full-stack web stack',
		blurb: 'Prettier + ESLint + Tailwind + Astro. The modern JS toolkit in one click.',
		extensions: ['esbenp.prettier-vscode', 'dbaeumer.vscode-eslint', 'bradlc.vscode-tailwindcss', 'astro-build.astro-vscode'],
		accent: '#3b82f6'
	},
	{
		id: 'pick-rust-dx',
		title: 'Rust developer DX',
		blurb: 'rust-analyzer, crates, CodeLLDB, even-better-toml. Ready for systems work.',
		extensions: ['rust-lang.rust-analyzer', 'serayuzgur.crates', 'vadimcn.vscode-lldb', 'tamasfe.even-better-toml'],
		accent: '#F59E0B'
	}
];

/**
 * Static catalogue of curated extensions grouped by use case.
 *
 * `onOpenVsx` is a best-effort hint gathered manually. Entries that are
 * published only to the Microsoft marketplace (e.g. Pylance, Unity tools,
 * Microsoft Remote-*) are flagged `false` so the UI can disable install.
 */
const COLLECTIONS: FeaturedCollection[] = [
	{
		id: 'web-fullstack',
		title: 'Web Dev Full Stack',
		icon: '🌐',
		tagline: 'Modern JavaScript / TypeScript, Tailwind, and meta-frameworks.',
		extensions: [
			{ id: 'esbenp.prettier-vscode', name: 'Prettier', description: 'Opinionated code formatter.', onOpenVsx: true },
			{ id: 'dbaeumer.vscode-eslint', name: 'ESLint', description: 'Integrates ESLint into VS Code.', onOpenVsx: true },
			{ id: 'bradlc.vscode-tailwindcss', name: 'Tailwind CSS IntelliSense', description: 'Autocomplete, linting, previews for Tailwind.', onOpenVsx: true },
			{ id: 'astro-build.astro-vscode', name: 'Astro', description: 'Language support for Astro components.', onOpenVsx: true },
			{ id: 'Vue.volar', name: 'Vue (Volar)', description: 'Official Vue language support.', onOpenVsx: true },
			{ id: 'nrwl.angular-console', name: 'Nx Console', description: 'UI for Nx monorepos.', onOpenVsx: true }
		]
	},
	{
		id: 'python-ds',
		title: 'Python / Data Science',
		icon: '🐍',
		tagline: 'Jupyter, Ruff, basedpyright, formatting. Analyst-ready.',
		extensions: [
			{ id: 'ms-python.python', name: 'Python', description: 'Core Python language support.', onOpenVsx: true },
			{ id: 'ms-toolsai.jupyter', name: 'Jupyter', description: 'Jupyter notebooks in the editor.', onOpenVsx: true },
			{ id: 'charliermarsh.ruff', name: 'Ruff', description: 'Extremely fast Python linter & formatter.', onOpenVsx: true },
			{ id: 'detachhead.basedpyright', name: 'basedpyright', description: 'Fast static type checker — Pylance alternative on Open VSX.', onOpenVsx: true },
			{ id: 'ms-python.black-formatter', name: 'Black Formatter', description: 'The uncompromising Python code formatter.', onOpenVsx: true }
		]
	},
	{
		id: 'rust-systems',
		title: 'Rust Systems',
		icon: '🦀',
		tagline: 'rust-analyzer, crates, LLDB debugger, TOML tooling.',
		extensions: [
			{ id: 'rust-lang.rust-analyzer', name: 'rust-analyzer', description: 'Official Rust language server.', onOpenVsx: true },
			{ id: 'serayuzgur.crates', name: 'crates', description: 'Inline cargo dependency management.', onOpenVsx: true },
			{ id: 'vadimcn.vscode-lldb', name: 'CodeLLDB', description: 'LLDB debugger for Rust, C, C++.', onOpenVsx: true },
			{ id: 'tamasfe.even-better-toml', name: 'Even Better TOML', description: 'Syntax + schema support for TOML.', onOpenVsx: true }
		]
	},
	{
		id: 'go-backend',
		title: 'Go Backend',
		icon: '🐹',
		tagline: 'Go toolchain, protobuf, Mermaid for architecture diagrams.',
		extensions: [
			{ id: 'golang.go', name: 'Go', description: 'Official Go language support.', onOpenVsx: true },
			{ id: 'zxh404.vscode-proto3', name: 'vscode-proto3', description: 'Protocol Buffers 3 grammar.', onOpenVsx: true },
			{ id: 'bierner.markdown-mermaid', name: 'Markdown Mermaid', description: 'Mermaid diagrams in markdown preview.', onOpenVsx: true }
		]
	},
	{
		id: 'embedded',
		title: 'Embedded / C / C++',
		icon: '🔌',
		tagline: 'clangd, Cortex debugging, CMake tooling.',
		extensions: [
			{ id: 'llvm-vs-code-extensions.vscode-clangd', name: 'clangd', description: 'Clang-based C/C++ language server.', onOpenVsx: true },
			{ id: 'marus25.cortex-debug', name: 'Cortex-Debug', description: 'Arm Cortex-M debugging support.', onOpenVsx: true },
			{ id: 'twxs.cmake', name: 'CMake', description: 'CMake language support.', onOpenVsx: true }
		]
	},
	{
		id: 'devops',
		title: 'DevOps / Cloud',
		icon: '☁️',
		tagline: 'Docker, Terraform, Kubernetes, YAML schema validation.',
		extensions: [
			{ id: 'ms-azuretools.vscode-docker', name: 'Docker', description: 'Manage containers, images, registries.', onOpenVsx: true },
			{ id: 'hashicorp.terraform', name: 'Terraform', description: 'Official HashiCorp Terraform support.', onOpenVsx: true },
			{ id: 'ms-kubernetes-tools.vscode-kubernetes-tools', name: 'Kubernetes', description: 'Browse clusters, edit manifests, view logs.', onOpenVsx: true },
			{ id: 'redhat.vscode-yaml', name: 'YAML', description: 'Red Hat YAML schema validation.', onOpenVsx: true }
		]
	},
	{
		id: 'gamedev',
		title: 'Game Dev',
		icon: '🎮',
		tagline: 'Unity, Unreal, Godot — the three big engines.',
		extensions: [
			{ id: 'visualstudiotoolsforunity.vstuc', name: 'Unity Tools', description: 'Unity support from Visual Studio Tools.', onOpenVsx: false },
			{ id: 'epicgames.ue-python', name: 'UE Assistant', description: 'Unreal Engine Python helpers.', onOpenVsx: false },
			{ id: 'geequlim.godot-tools', name: 'Godot Tools', description: 'GDScript, godot-language-server integration.', onOpenVsx: true }
		]
	},
	{
		id: 'security-reverse',
		title: 'Security / Reverse',
		icon: '🔒',
		tagline: 'Hex editor, gitignore helper, compile-run for quick analysis.',
		extensions: [
			{ id: 'ms-vscode.hexeditor', name: 'Hex Editor', description: 'View and edit binary files.', onOpenVsx: true },
			{ id: 'michelemelluso.gitignore', name: 'gitignore', description: 'Add .gitignore templates from gitignore.io.', onOpenVsx: true },
			{ id: 'danielpinto8zz6.c-cpp-compile-run', name: 'C/C++ Compile Run', description: 'Quickly compile & run single-file C/C++.', onOpenVsx: true }
		]
	},
	{
		id: 'writing-docs',
		title: 'Writing / Docs',
		icon: '✍️',
		tagline: 'Markdown superpowers, GitHub preview style, linting.',
		extensions: [
			{ id: 'yzhang.markdown-all-in-one', name: 'Markdown All in One', description: 'Keyboard shortcuts, TOC, auto preview.', onOpenVsx: true },
			{ id: 'bierner.markdown-preview-github-styles', name: 'GitHub Markdown Preview', description: 'Render the built-in preview with GitHub styles.', onOpenVsx: true },
			{ id: 'davidanson.vscode-markdownlint', name: 'markdownlint', description: 'Style and syntax linting for markdown.', onOpenVsx: true }
		]
	},
	{
		id: 'hypex-themes',
		title: 'Hypex Theme Pack',
		icon: '🎨',
		tagline: 'Three dark themes tuned for the Hypex teal/slate aesthetic. Bundled with the IDE.',
		extensions: [
			{ id: 'hypex.hypex-themes', name: 'Hypex Themes (bundled)', description: 'Teal Dark, Cyan Mid, Slate Deep — already installed.', onOpenVsx: true }
		]
	}
];

let _current: vscode.WebviewPanel | undefined;

/** Returns the set of installed collection ids from globalState. */
function getInstalledCollections(context: vscode.ExtensionContext): Set<string> {
	const arr = context.globalState.get<string[]>(INSTALLED_COLLECTIONS_KEY, []);
	return new Set(arr);
}

async function markCollectionInstalled(context: vscode.ExtensionContext, collectionId: string): Promise<void> {
	const current = getInstalledCollections(context);
	current.add(collectionId);
	await context.globalState.update(INSTALLED_COLLECTIONS_KEY, Array.from(current));
}

export function showFeaturedPanel(context: vscode.ExtensionContext): void {
	if (_current) {
		_current.reveal(vscode.ViewColumn.One);
		return;
	}

	const panel = vscode.window.createWebviewPanel(
		VIEW_TYPE,
		'Hypex Featured Extensions',
		vscode.ViewColumn.One,
		{
			enableScripts: true,
			retainContextWhenHidden: true
		}
	);
	_current = panel;
	panel.onDidDispose(() => { _current = undefined; });

	const render = () => {
		panel.webview.html = renderHtml(panel.webview, context);
	};
	render();

	panel.webview.onDidReceiveMessage(async (msg: { type: string; id?: string; collectionId?: string }) => {
		switch (msg.type) {
			case 'installSingle':
				if (msg.id) {
					await installSingle(msg.id);
				}
				break;
			case 'installCollection':
				if (msg.collectionId) {
					await installCollection(context, msg.collectionId, render);
				}
				break;
			case 'openExtensions':
				await vscode.commands.executeCommand('workbench.view.extensions');
				break;
		}
	});
}

async function installSingle(id: string): Promise<void> {
	try {
		await vscode.window.withProgress(
			{ location: vscode.ProgressLocation.Notification, title: `Installing ${id}…`, cancellable: false },
			async () => {
				await vscode.commands.executeCommand('workbench.extensions.installExtension', id);
			}
		);
		vscode.window.showInformationMessage(`Hypex: installed ${id}.`);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		vscode.window.showErrorMessage(`Hypex: failed to install ${id}: ${msg}`);
	}
}

async function installCollection(
	context: vscode.ExtensionContext,
	collectionId: string,
	onDone: () => void
): Promise<void> {
	const collection = COLLECTIONS.find(c => c.id === collectionId);
	if (!collection) {
		return;
	}
	const installable = collection.extensions.filter(e => e.onOpenVsx && e.id !== 'hypex.hypex-themes');
	if (installable.length === 0) {
		vscode.window.showInformationMessage(`Hypex: nothing to install in "${collection.title}" (all entries are either bundled or unavailable on Open VSX).`);
		await markCollectionInstalled(context, collectionId);
		onDone();
		return;
	}

	await vscode.window.withProgress(
		{ location: vscode.ProgressLocation.Notification, title: `Installing "${collection.title}"…`, cancellable: false },
		async (progress) => {
			const step = 100 / installable.length;
			for (const ext of installable) {
				progress.report({ message: ext.name, increment: step });
				try {
					await vscode.commands.executeCommand('workbench.extensions.installExtension', ext.id);
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					// Continue with other extensions in the collection — don't abort the whole install.
					// eslint-disable-next-line no-console
					console.warn(`Hypex featured: failed to install ${ext.id}: ${msg}`);
				}
			}
		}
	);
	await markCollectionInstalled(context, collectionId);
	vscode.window.showInformationMessage(`Hypex: installed "${collection.title}" (${installable.length} extensions).`);
	onDone();
}

function renderHtml(webview: vscode.Webview, context: vscode.ExtensionContext): string {
	const nonce = makeNonce();
	const csp = `default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;`;

	const installed = getInstalledCollections(context);

	const picksHtml = FEATURED_PICKS.map(p => `
		<div class="pick" style="--pick-accent: ${p.accent};">
			<div class="pick-badge">Featured</div>
			<div class="pick-body">
				<h3>${escapeHtml(p.title)}</h3>
				<p>${escapeHtml(p.blurb)}</p>
				<div class="pick-extensions">${p.extensions.map(escapeHtml).join(' · ')}</div>
			</div>
		</div>
	`).join('');

	const collectionsHtml = COLLECTIONS.map(c => {
		const isInstalled = installed.has(c.id);
		const rows = c.extensions.map(ext => {
			const bundled = ext.id === 'hypex.hypex-themes';
			const disabled = !ext.onOpenVsx || bundled;
			const btnLabel = bundled ? 'Bundled' : (ext.onOpenVsx ? 'Install' : 'Unavailable');
			const unavailableBadge = !ext.onOpenVsx
				? '<span class="badge warn">Not on Open VSX</span>'
				: '';
			const bundledBadge = bundled
				? '<span class="badge ok">Bundled</span>'
				: '';
			return `
			<div class="ext-row ${disabled ? 'disabled' : ''}" data-query="${escapeAttr((ext.name + ' ' + ext.description + ' ' + ext.id).toLowerCase())}">
				<div class="ext-info">
					<div class="ext-head">
						<span class="ext-name">${escapeHtml(ext.name)}</span>
						${unavailableBadge}
						${bundledBadge}
					</div>
					<div class="ext-id">${escapeHtml(ext.id)}</div>
					<div class="ext-desc">${escapeHtml(ext.description)}</div>
				</div>
				<button class="btn tiny ${disabled ? 'secondary' : ''}" data-install-ext="${escapeAttr(ext.id)}" ${disabled ? 'disabled' : ''}>
					${btnLabel}
				</button>
			</div>`;
		}).join('');

		return `
		<section class="collection" data-collection-id="${escapeAttr(c.id)}">
			<header class="coll-header">
				<div class="coll-title">
					<span class="coll-icon" aria-hidden="true">${c.icon}</span>
					<div>
						<h2>${escapeHtml(c.title)}</h2>
						<p>${escapeHtml(c.tagline)}</p>
					</div>
				</div>
				<button class="btn primary" data-install-collection="${escapeAttr(c.id)}" ${isInstalled ? 'disabled' : ''}>
					${isInstalled ? 'Installed \u2713' : 'Install collection'}
				</button>
			</header>
			<div class="ext-list">
				${rows}
			</div>
		</section>`;
	}).join('');

	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<title>Hypex Featured Extensions</title>
<style>
:root {
	--hypex-accent: #5eead4;
	--hypex-accent-dim: rgba(94, 234, 212, 0.12);
	--hypex-accent-border: rgba(94, 234, 212, 0.45);
	--hypex-accent-cyan: #6366f1;
	--hypex-surface: var(--vscode-sideBar-background);
	--hypex-warn: #f59e0b;
}
* { box-sizing: border-box; }
body {
	font-family: var(--vscode-font-family);
	color: var(--vscode-foreground);
	background: var(--vscode-editor-background);
	margin: 0;
	padding: 0;
	line-height: 1.5;
}
.wrap { max-width: 1100px; margin: 0 auto; padding: 36px 32px 64px; }
h1 {
	margin: 0 0 6px;
	font-size: 28px;
	font-weight: 700;
	letter-spacing: -0.3px;
	background: linear-gradient(135deg, var(--hypex-accent), var(--hypex-accent-cyan));
	-webkit-background-clip: text;
	background-clip: text;
	color: transparent;
}
.subtitle { color: var(--vscode-descriptionForeground); font-size: 13px; margin-bottom: 22px; }
.toolbar {
	display: flex;
	gap: 10px;
	margin-bottom: 28px;
	align-items: center;
	flex-wrap: wrap;
}
.search-wrap { position: relative; flex: 1; min-width: 220px; }
.search-wrap::before {
	content: "\u{1F50D}";
	position: absolute; left: 10px; top: 50%; transform: translateY(-50%);
	color: var(--vscode-descriptionForeground);
	font-size: 12px;
	pointer-events: none;
}
input.search {
	width: 100%;
	padding: 10px 12px 10px 32px;
	background: var(--hypex-surface);
	color: var(--vscode-foreground);
	border: 1px solid var(--vscode-panel-border);
	border-radius: 8px;
	font-family: inherit;
	font-size: 13px;
	outline: none;
	transition: border-color 150ms ease;
}
input.search:focus { border-color: var(--hypex-accent-border); }
.btn {
	border: 1px solid var(--vscode-panel-border);
	background: var(--hypex-surface);
	color: var(--vscode-foreground);
	padding: 8px 14px;
	font-size: 13px;
	font-weight: 500;
	border-radius: 6px;
	cursor: pointer;
	font-family: inherit;
	transition: all 150ms ease;
}
.btn:hover:not(:disabled) {
	border-color: var(--hypex-accent-border);
	background: var(--hypex-accent-dim);
	color: var(--hypex-accent);
}
.btn:disabled {
	opacity: 0.55;
	cursor: not-allowed;
}
.btn.primary {
	background: linear-gradient(135deg, var(--hypex-accent), var(--hypex-accent-cyan));
	color: #0b0f13;
	border-color: transparent;
	font-weight: 600;
}
.btn.primary:hover:not(:disabled) {
	filter: brightness(1.08);
	color: #0b0f13;
}
.btn.tiny { padding: 5px 10px; font-size: 11px; }
.btn.secondary { opacity: 0.6; }

.picks {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
	gap: 14px;
	margin-bottom: 42px;
}
.pick {
	position: relative;
	border: 1px solid var(--vscode-panel-border);
	background: var(--hypex-surface);
	border-radius: 14px;
	padding: 20px 18px 18px;
	overflow: hidden;
	transition: border-color 150ms ease, transform 150ms ease;
}
.pick::before {
	content: "";
	position: absolute;
	top: 0; left: 0; right: 0;
	height: 3px;
	background: var(--pick-accent);
}
.pick:hover {
	border-color: var(--pick-accent);
	transform: translateY(-2px);
}
.pick-badge {
	display: inline-block;
	font-size: 10px;
	font-weight: 700;
	text-transform: uppercase;
	letter-spacing: 1px;
	color: var(--pick-accent);
	background: color-mix(in srgb, var(--pick-accent) 14%, transparent);
	padding: 3px 8px;
	border-radius: 10px;
	margin-bottom: 12px;
}
.pick-body h3 {
	margin: 0 0 6px;
	font-size: 16px;
	font-weight: 600;
}
.pick-body p {
	margin: 0 0 10px;
	font-size: 12.5px;
	color: var(--vscode-descriptionForeground);
}
.pick-extensions {
	font-family: var(--vscode-editor-font-family);
	font-size: 11px;
	color: var(--vscode-descriptionForeground);
	opacity: 0.75;
	word-break: break-word;
}

h2.section-title {
	font-size: 12px;
	text-transform: uppercase;
	letter-spacing: 1px;
	color: var(--vscode-descriptionForeground);
	margin: 0 0 14px;
	font-weight: 600;
}

.collections {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(420px, 1fr));
	gap: 18px;
}
.collection {
	border: 1px solid var(--vscode-panel-border);
	background: var(--hypex-surface);
	border-radius: 12px;
	padding: 18px;
	display: flex;
	flex-direction: column;
	transition: border-color 150ms ease;
}
.collection:hover { border-color: var(--hypex-accent-border); }
.coll-header {
	display: flex;
	justify-content: space-between;
	align-items: flex-start;
	gap: 10px;
	margin-bottom: 14px;
}
.coll-title { display: flex; gap: 12px; align-items: flex-start; }
.coll-icon { font-size: 26px; line-height: 1; }
.coll-title h2 { margin: 0; font-size: 15px; font-weight: 600; }
.coll-title p { margin: 3px 0 0; font-size: 12px; color: var(--vscode-descriptionForeground); }

.ext-list {
	display: flex;
	flex-direction: column;
	gap: 8px;
}
.ext-row {
	display: flex;
	justify-content: space-between;
	align-items: center;
	gap: 12px;
	padding: 10px 12px;
	border: 1px solid transparent;
	border-radius: 8px;
	background: var(--vscode-editor-background);
	transition: border-color 150ms ease;
}
.ext-row:hover { border-color: var(--vscode-panel-border); }
.ext-row.disabled { opacity: 0.6; }
.ext-row.hidden { display: none; }
.ext-info { flex: 1; min-width: 0; }
.ext-head { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.ext-name { font-weight: 600; font-size: 13px; }
.ext-id {
	font-family: var(--vscode-editor-font-family);
	font-size: 11px;
	color: var(--vscode-descriptionForeground);
	opacity: 0.75;
	margin-top: 1px;
}
.ext-desc { font-size: 12px; color: var(--vscode-descriptionForeground); margin-top: 3px; }
.badge {
	font-size: 9.5px;
	padding: 1px 6px;
	border-radius: 8px;
	font-weight: 600;
	text-transform: uppercase;
	letter-spacing: 0.4px;
}
.badge.warn {
	background: rgba(245,158,11,0.15);
	color: var(--hypex-warn);
}
.badge.ok {
	background: var(--hypex-accent-dim);
	color: var(--hypex-accent);
}

.collection.hidden { display: none; }

.footer {
	margin-top: 36px;
	padding-top: 18px;
	border-top: 1px solid var(--vscode-panel-border);
	font-size: 12px;
	color: var(--vscode-descriptionForeground);
	display: flex;
	gap: 10px;
	align-items: center;
	flex-wrap: wrap;
}
.footer .spacer { flex: 1; }

@media (max-width: 600px) {
	.wrap { padding: 24px 16px; }
	.collections { grid-template-columns: 1fr; }
}
</style>
</head>
<body>
<div class="wrap">
	<h1>Hypex Featured Extensions</h1>
	<div class="subtitle">Curated collections from Open VSX. Install a full collection in one click, or pick extensions individually.</div>

	<div class="toolbar">
		<div class="search-wrap">
			<input class="search" id="search" type="search" placeholder="Search extensions by name, id, or description…" autocomplete="off" />
		</div>
		<button class="btn" data-action="openExtensions">Open full marketplace</button>
	</div>

	<h2 class="section-title">Featured picks of the week</h2>
	<div class="picks">${picksHtml}</div>

	<h2 class="section-title">Collections by use case</h2>
	<div class="collections">${collectionsHtml}</div>

	<div class="footer">
		<span>Gallery: Open VSX. Extensions flagged "Not on Open VSX" cannot be installed from this panel.</span>
		<div class="spacer"></div>
	</div>
</div>
<script nonce="${nonce}">
(function(){
	const vscode = acquireVsCodeApi();
	document.addEventListener('click', (e) => {
		const target = e.target;
		if (!(target instanceof HTMLElement)) return;
		const btn = target.closest('[data-install-ext], [data-install-collection], [data-action]');
		if (!btn) return;
		const extId = btn.getAttribute('data-install-ext');
		const collId = btn.getAttribute('data-install-collection');
		const action = btn.getAttribute('data-action');
		if (extId) {
			vscode.postMessage({ type: 'installSingle', id: extId });
		} else if (collId) {
			vscode.postMessage({ type: 'installCollection', collectionId: collId });
		} else if (action === 'openExtensions') {
			vscode.postMessage({ type: 'openExtensions' });
		}
	});
	const search = document.getElementById('search');
	if (search) {
		search.addEventListener('input', () => {
			const q = search.value.trim().toLowerCase();
			const rows = document.querySelectorAll('.ext-row');
			const collections = document.querySelectorAll('.collection');
			rows.forEach(r => {
				const haystack = r.getAttribute('data-query') || '';
				if (!q || haystack.indexOf(q) !== -1) {
					r.classList.remove('hidden');
				} else {
					r.classList.add('hidden');
				}
			});
			collections.forEach(c => {
				const anyVisible = c.querySelectorAll('.ext-row:not(.hidden)').length > 0;
				if (!q || anyVisible) {
					c.classList.remove('hidden');
				} else {
					c.classList.add('hidden');
				}
			});
		});
	}
})();
</script>
</body>
</html>`;
}

function escapeHtml(s: string): string {
	return s.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] as string));
}

function escapeAttr(s: string): string {
	return escapeHtml(s);
}

function makeNonce(): string {
	const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
	let s = '';
	for (let i = 0; i < 32; i++) {
		s += chars.charAt(Math.floor(Math.random() * chars.length));
	}
	return s;
}
