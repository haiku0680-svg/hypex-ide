/*---------------------------------------------------------------------------------------------
 *  Hypex Agent - Account / session management.
 *
 *  BYOK stays the source of truth for which LLM provider runs. A Hypex account
 *  is orthogonal — it links the IDE to the user's profile on hypex.pages.dev
 *  so they can see usage across devices, manage waitlist / beta status, and
 *  (later) handle billing. Magic-link auth: the IDE opens the sign-in page,
 *  the page redirects back via a `hypex://auth?token=...` deep link which the
 *  URL handler below catches.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

const TOKEN_SECRET_KEY = 'hypex.account.token';
const EMAIL_GLOBAL_KEY = 'hypex.account.email';
const DISPLAY_GLOBAL_KEY = 'hypex.account.displayName';
const PLAN_GLOBAL_KEY = 'hypex.account.plan';

const SIGNIN_URL = 'https://hypex.pages.dev/signin?from=ide';
const ACCOUNT_URL = 'https://hypex.pages.dev/account';
const WORKER_BASE = 'https://hypex-waitlist.haiku0680.workers.dev';

export interface AccountState {
	readonly signedIn: boolean;
	readonly email?: string;
	readonly displayName?: string;
	readonly plan?: string;
}

export class AccountManager {
	private readonly _onDidChange = new vscode.EventEmitter<AccountState>();
	readonly onDidChange = this._onDidChange.event;

	constructor(private readonly context: vscode.ExtensionContext) {}

	async getState(): Promise<AccountState> {
		const token = await this.context.secrets.get(TOKEN_SECRET_KEY);
		if (!token) return { signedIn: false };
		return {
			signedIn: true,
			email: this.context.globalState.get<string>(EMAIL_GLOBAL_KEY),
			displayName: this.context.globalState.get<string>(DISPLAY_GLOBAL_KEY),
			plan: this.context.globalState.get<string>(PLAN_GLOBAL_KEY, 'free')
		};
	}

	async getToken(): Promise<string | undefined> {
		return this.context.secrets.get(TOKEN_SECRET_KEY);
	}

	dispose(): void {
		this._onDidChange.dispose();
	}

	async signIn(): Promise<void> {
		const pick = await vscode.window.showInformationMessage(
			'Sign in to Hypex. Your browser will open hypex.pages.dev/signin — enter your email and the 6-digit code to finish.',
			{ modal: false },
			'Open browser',
			'Paste token manually'
		);
		if (pick === 'Open browser') {
			await vscode.env.openExternal(vscode.Uri.parse(SIGNIN_URL));
		} else if (pick === 'Paste token manually') {
			const token = await vscode.window.showInputBox({
				title: 'Paste your Hypex session token',
				prompt: 'From https://hypex.pages.dev/signin — click "Sign in", verify, then copy the token displayed on the success page.',
				password: true,
				ignoreFocusOut: true
			});
			if (!token) return;
			await this.storeToken(token.trim());
			await this.refreshFromServer();
		}
	}

	async signOut(): Promise<void> {
		const token = await this.context.secrets.get(TOKEN_SECRET_KEY);
		if (token) {
			try {
				await fetch(`${WORKER_BASE}/account/logout`, {
					method: 'POST',
					headers: { Authorization: `Bearer ${token}` }
				});
			} catch {
				// best-effort — we still clear local state
			}
		}
		await this.context.secrets.delete(TOKEN_SECRET_KEY);
		await this.context.globalState.update(EMAIL_GLOBAL_KEY, undefined);
		await this.context.globalState.update(DISPLAY_GLOBAL_KEY, undefined);
		await this.context.globalState.update(PLAN_GLOBAL_KEY, undefined);
		this._onDidChange.fire({ signedIn: false });
		vscode.window.showInformationMessage('Hypex: signed out.');
	}

	async showAccount(): Promise<void> {
		const state = await this.getState();
		if (!state.signedIn) {
			const pick = await vscode.window.showInformationMessage(
				'You are not signed in to Hypex.',
				'Sign in',
				'Cancel'
			);
			if (pick === 'Sign in') await this.signIn();
			return;
		}
		await vscode.env.openExternal(vscode.Uri.parse(ACCOUNT_URL));
	}

	async handleAuthUri(uri: vscode.Uri): Promise<void> {
		// hypex://auth?token=<...>&email=<...>
		const params = new URLSearchParams(uri.query);
		const token = params.get('token');
		const email = params.get('email');
		if (!token) {
			vscode.window.showWarningMessage('Hypex: sign-in callback missing token.');
			return;
		}
		await this.storeToken(token);
		if (email) {
			await this.context.globalState.update(EMAIL_GLOBAL_KEY, email);
		}
		await this.refreshFromServer();
		vscode.window.showInformationMessage(`Hypex: signed in as ${email ?? '(unknown email)'}.`);
	}

	/**
	 * Pull the latest /account/me and cache email / displayName / plan in
	 * globalState. Also validates that the stored token is still good — wipes
	 * the local state on 401 so the UI goes back to signed-out.
	 */
	async refreshFromServer(): Promise<AccountState> {
		const token = await this.context.secrets.get(TOKEN_SECRET_KEY);
		if (!token) {
			this._onDidChange.fire({ signedIn: false });
			return { signedIn: false };
		}
		try {
			const res = await fetch(`${WORKER_BASE}/account/me`, {
				headers: { Authorization: `Bearer ${token}` }
			});
			if (res.status === 401) {
				await this.context.secrets.delete(TOKEN_SECRET_KEY);
				this._onDidChange.fire({ signedIn: false });
				return { signedIn: false };
			}
			if (!res.ok) {
				// transient — keep local state as-is
				const existing = await this.getState();
				this._onDidChange.fire(existing);
				return existing;
			}
			const body = (await res.json()) as {
				ok: boolean;
				user?: { email: string; plan: string; displayName?: string };
			};
			if (!body.ok || !body.user) {
				const existing = await this.getState();
				this._onDidChange.fire(existing);
				return existing;
			}
			await this.context.globalState.update(EMAIL_GLOBAL_KEY, body.user.email);
			await this.context.globalState.update(PLAN_GLOBAL_KEY, body.user.plan);
			await this.context.globalState.update(DISPLAY_GLOBAL_KEY, body.user.displayName);
			const next: AccountState = {
				signedIn: true,
				email: body.user.email,
				displayName: body.user.displayName,
				plan: body.user.plan
			};
			this._onDidChange.fire(next);
			return next;
		} catch {
			// Network error — keep last-known good state.
			const existing = await this.getState();
			this._onDidChange.fire(existing);
			return existing;
		}
	}

	private async storeToken(token: string): Promise<void> {
		await this.context.secrets.store(TOKEN_SECRET_KEY, token);
	}

	/**
	 * Best-effort: push a single LLM call to /usage/record when signed in.
	 * Returns immediately whether or not the request succeeds — the local
	 * cost tracker is the source of truth; the server copy is for cross-device
	 * summaries on the /account page.
	 */
	async recordUsage(ev: {
		model: string;
		inputTokens: number;
		outputTokens: number;
		cachedTokens?: number;
		cacheWriteTokens?: number;
		estimatedCost: number;
		provider?: string;
		/** Agent profile id in effect for this turn (default, permissive, gemma, etc.). */
		profile?: string;
	}): Promise<void> {
		const token = await this.context.secrets.get(TOKEN_SECRET_KEY);
		if (!token) return;
		try {
			await fetch(`${WORKER_BASE}/usage/record`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
				body: JSON.stringify(ev)
			});
		} catch {
			// swallow — local cost tracker already persisted
		}
	}

	/**
	 * Ask the server whether the current user can send another cloud-sync
	 * chat turn under their plan's daily cap. Returns `{allowed: true}` for
	 * anonymous users (BYOK-only mode) and when the server is unreachable
	 * (fail open — we never want to prevent a turn just because the
	 * account check timed out).
	 */
	async checkUsageAllowed(): Promise<{ allowed: boolean; plan?: string; used?: number; limit?: number; resetAt?: number }> {
		const token = await this.context.secrets.get(TOKEN_SECRET_KEY);
		if (!token) return { allowed: true };
		try {
			const res = await fetch(`${WORKER_BASE}/usage/check`, {
				headers: { Authorization: `Bearer ${token}` },
				signal: AbortSignal.timeout(3000)
			});
			if (!res.ok) return { allowed: true };
			const body = (await res.json()) as { ok: boolean; allowed: boolean; plan: string; used: number; limit: number; resetAt: number };
			if (!body.ok) return { allowed: true };
			return { allowed: body.allowed, plan: body.plan, used: body.used, limit: body.limit, resetAt: body.resetAt };
		} catch {
			return { allowed: true };
		}
	}

	/**
	 * Notify the server that a chat turn completed successfully. Called AFTER
	 * the agent loop finishes so aborted / errored turns don't count.
	 */
	async incrementUsage(): Promise<void> {
		const token = await this.context.secrets.get(TOKEN_SECRET_KEY);
		if (!token) return;
		try {
			await fetch(`${WORKER_BASE}/usage/increment`, {
				method: 'POST',
				headers: { Authorization: `Bearer ${token}` },
				signal: AbortSignal.timeout(3000)
			});
		} catch {
			// never fatal
		}
	}

	/**
	 * Open the pricing page in the user's browser for upgrading to a paid
	 * plan. Used by the limit-reached modal.
	 */
	async openUpgrade(): Promise<void> {
		await vscode.env.openExternal(vscode.Uri.parse('https://hypex.pages.dev/pricing'));
	}

	/**
	 * Fetch /billing/status for the signed-in user. Returns undefined when
	 * anonymous or unreachable. Used by the chat panel to show a low-credit warning.
	 */
	async fetchBillingStatus(): Promise<{ creditsCents: number; plan: string; planExpiresAt: number | null } | undefined> {
		const token = await this.context.secrets.get(TOKEN_SECRET_KEY);
		if (!token) return undefined;
		try {
			const res = await fetch(`${WORKER_BASE}/billing/status`, {
				headers: { Authorization: `Bearer ${token}` }
			});
			if (!res.ok) return undefined;
			const body = (await res.json()) as { ok: boolean; creditsCents?: number; plan?: string; planExpiresAt?: number };
			if (!body.ok) return undefined;
			return {
				creditsCents: body.creditsCents ?? 0,
				plan: body.plan ?? 'free',
				planExpiresAt: body.planExpiresAt ?? null
			};
		} catch {
			return undefined;
		}
	}

	/**
	 * Fetch /usage/summary for the signed-in user. Returns undefined when
	 * anonymous or when the server is unreachable. Used by the account panel.
	 */
	async fetchUsageSummary(): Promise<UsageSummary | undefined> {
		const token = await this.context.secrets.get(TOKEN_SECRET_KEY);
		if (!token) return undefined;
		try {
			const res = await fetch(`${WORKER_BASE}/usage/summary`, {
				headers: { Authorization: `Bearer ${token}` }
			});
			if (!res.ok) return undefined;
			const body = (await res.json()) as { ok: boolean; today?: UsageDay; week?: UsageDay; total?: UsageTotal; days?: UsageDay[] };
			if (!body.ok) return undefined;
			return {
				today: body.today,
				week: body.week,
				total: body.total,
				days: body.days ?? []
			};
		} catch {
			return undefined;
		}
	}
}

export interface UsageDay {
	day?: string;
	cost: number;
	tokens: number;
	calls: number;
}

export interface UsageTotal extends UsageDay {
	inputTokens?: number;
	outputTokens?: number;
	cachedTokens?: number;
	cacheWriteTokens?: number;
	firstCall?: number;
	lastCall?: number;
	lastModel?: string;
	lastProvider?: string;
}

export interface UsageSummary {
	today?: UsageDay;
	week?: UsageDay;
	total?: UsageTotal;
	days: UsageDay[];
}
