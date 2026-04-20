import * as vscode from 'vscode';
import { AnthropicProvider } from './AnthropicProvider';
import { OpenAICompatibleProvider } from './OpenAICompatibleProvider';
import { ClaudeCodeCliProvider } from './ClaudeCodeCliProvider';
import { HypexManagedProvider } from './HypexManagedProvider';
import type { IProvider } from './IProvider';

const ACCOUNT_SESSION_SECRET_KEY = 'hypex.account.session';

export async function createProvider(context: vscode.ExtensionContext): Promise<IProvider | undefined> {
	const cfg = vscode.workspace.getConfiguration('hypex');
	const providerId = cfg.get<string>('provider', 'anthropic');
	let model = cfg.get<string>('model', 'claude-sonnet-4-6');

	// Hypex Managed — Cursor-style: signed-in users call Claude through our
	// worker with no API key. Requires a session token in SecretStorage.
	if (providerId === 'hypex-managed') {
		const sess = await context.secrets.get(ACCOUNT_SESSION_SECRET_KEY);
		if (!sess) {
			const pick = await vscode.window.showWarningMessage(
				'Hypex Managed needs you signed in. Sign in via Hypex: Sign In.',
				'Sign in', 'Cancel'
			);
			if (pick === 'Sign in') {
				await vscode.commands.executeCommand('hypex-agent.account.signIn');
			}
			return undefined;
		}
		return new HypexManagedProvider(sess, model || 'claude-sonnet-4-6');
	}

	// claude-cli uses the user's Max subscription via OAuth inside the CLI —
	// no Hypex-side API key needed.
	if (providerId === 'claude-cli') {
		return new ClaudeCodeCliProvider();
	}

	const apiKey = await context.secrets.get(`hypex.apiKey.${providerId}`);
	if (!apiKey && providerId !== 'ollama') {
		const action = await vscode.window.showWarningMessage(
			`No API key set for ${providerId}. Set one to start.`,
			'Set API key'
		);
		if (action === 'Set API key') {
			await vscode.commands.executeCommand('hypex-agent.setApiKey');
		}
		return undefined;
	}

	// Auto-correct obvious provider/model mismatches. Without this, a user who
	// switched to xAI but never touched "model" hits opaque 400/404s from the
	// remote API.
	const looksAnthropic = /^claude-/i.test(model);
	if (providerId === 'xai' && looksAnthropic) {
		model = 'grok-4-fast-reasoning';
	} else if (providerId === 'openai' && looksAnthropic) {
		model = 'gpt-5';
	} else if (providerId === 'openrouter' && looksAnthropic && !model.includes('/')) {
		model = 'anthropic/claude-sonnet-4-6';
	}

	switch (providerId) {
		case 'anthropic':
			return new AnthropicProvider(apiKey!, model);
		case 'openai':
			return new OpenAICompatibleProvider('openai', 'OpenAI', apiKey!, model, 'https://api.openai.com/v1');
		case 'openrouter': {
			const baseUrl = cfg.get<string>('openrouterBaseUrl', 'https://openrouter.ai/api/v1');
			return new OpenAICompatibleProvider('openrouter', 'OpenRouter', apiKey!, model, baseUrl, {
				'HTTP-Referer': 'https://hypex.pages.dev',
				'X-Title': 'Hypex'
			});
		}
		case 'xai': {
			const baseUrl = cfg.get<string>('xaiBaseUrl', 'https://api.x.ai/v1');
			return new OpenAICompatibleProvider('xai', 'xAI (Grok)', apiKey!, model, baseUrl);
		}
		case 'ollama': {
			const rawBase = cfg.get<string>('ollamaBaseUrl', 'http://localhost:11434/v1');
			// Normalize: accept user giving either the root (http://localhost:11434)
			// or the /v1 suffix. Ollama's OpenAI-compat surface lives under /v1.
			const baseUrl = rawBase.replace(/\/+$/, '').endsWith('/v1')
				? rawBase.replace(/\/+$/, '')
				: rawBase.replace(/\/+$/, '') + '/v1';
			// Ollama doesn't require an API key but the OpenAI client library refuses
			// to send a request without one — pass a harmless sentinel.
			return new OpenAICompatibleProvider('ollama', 'Ollama', apiKey ?? 'ollama-local', model, baseUrl);
		}
		default:
			vscode.window.showErrorMessage(`Unknown provider: ${providerId}`);
			return undefined;
	}
}
