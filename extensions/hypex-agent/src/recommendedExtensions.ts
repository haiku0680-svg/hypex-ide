/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

/**
 * Hypex recommended extensions — first-launch prompt.
 *
 * On the very first activation of Hypex we show a single, dismissible
 * notification inviting the user to install a small, curated set of
 * extensions that are known to work well on Open VSX and cover common
 * developer stacks (Python, Rust, Prettier, ESLint, Vim, shell, Docker).
 *
 * The list deliberately avoids Microsoft-only proprietary extensions
 * (Pylance, C# Dev Kit, Remote-*, Copilot) since those are not published
 * to Open VSX and would 404 from the gallery we configured.
 *
 * Clicking "Show recommendations" opens the built-in Extensions view with
 * the search pre-filtered to `@recommended` (VS Code's standard filter
 * for workspace / built-in recommendations) — or, as a fallback, a
 * comma-joined list of all the extension ids.
 */

const PROMPT_SHOWN_KEY = 'hypex.recommendedExtensionsPrompted';

/** Curated extension ids, all available on Open VSX. */
export const HYPEX_RECOMMENDED_EXTENSIONS: readonly string[] = [
	'ms-python.python',
	'rust-lang.rust-analyzer',
	'esbenp.prettier-vscode',
	'dbaeumer.vscode-eslint',
	'vscodevim.vim',
	'foxundermoon.shell-format',
	'ms-azuretools.vscode-docker'
];

export function maybePromptRecommendedExtensions(context: vscode.ExtensionContext): void {
	const alreadyPrompted = context.globalState.get<boolean>(PROMPT_SHOWN_KEY, false);
	if (alreadyPrompted) {
		return;
	}

	// Defer so activation stays snappy and the welcome panel lands first.
	setTimeout(() => {
		void showRecommendationPrompt(context);
	}, 2500);
}

async function showRecommendationPrompt(context: vscode.ExtensionContext): Promise<void> {
	// Mark as shown up-front so a failure mid-flow doesn't re-prompt every launch.
	await context.globalState.update(PROMPT_SHOWN_KEY, true);

	const install = 'Show recommendations';
	const later = 'Not now';
	const pick = await vscode.window.showInformationMessage(
		'Install recommended Hypex extensions? (Python, Rust, Prettier, ESLint, Vim, shell-format, Docker — all from Open VSX)',
		install,
		later
	);
	if (pick !== install) {
		return;
	}
	await openRecommendationsSearch();
}

export async function openRecommendationsSearch(): Promise<void> {
	// The Extensions view supports a search query; joining ids with a comma
	// matches VS Code's "extensionsSearchFocus" contract and pre-populates
	// the search with the exact extensions we recommend.
	const query = '@id:' + HYPEX_RECOMMENDED_EXTENSIONS.join(' @id:');
	try {
		await vscode.commands.executeCommand('workbench.extensions.search', query);
	} catch {
		// Fallback: at least open the Extensions view.
		await vscode.commands.executeCommand('workbench.view.extensions');
	}
}
