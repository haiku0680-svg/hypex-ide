# Account + billing

Hypex is **BYOK-first**. The IDE works entirely without an account — you bring your own API key (or run Ollama locally) and every LLM call goes straight from your machine to the provider. Hypex never proxies your tokens.

An **account is optional** and only unlocks:
- Cross-device session sync (read the same chat history on every device)
- Usage analytics on `hypex.pages.dev/account`
- Priority routing + larger daily caps on paid plans
- Team features (shared memory / steering)

## Signing in

Three ways to start the magic-link flow:
- Chat header pill → "Sign in"
- Welcome panel → "Sign in" CTA
- Settings panel → "Account" section → "Sign in with email"
- Command palette → `Hypex: Sign in to your account`
- Status bar right-hand `$(sign-in) Sign in`

The IDE opens `https://hypex.pages.dev/signin?from=ide`. Enter your email → you get a 6-digit code by email. Type it → the browser redirects to `hypex://auth?token=...` and the IDE catches the token via its URL handler.

No password, no OAuth step, no tracking pixel.

## Plans

| Plan | Price | Daily cloud-sync cap | Extras |
|---|---|---|---|
| **Free** | $0 forever | 50 turns | All IDE features; Ollama unlimited |
| **Pro** | $12 / month | 1000 turns | Priority routing; 90-day usage history; early-access profiles |
| **Team** | $29 / seat / month | unlimited | Shared project memory; SSO + audit log (coming); priority support |

The cap only counts **signed-in cloud-sync turns**. Local Ollama turns never count. BYOK cloud turns only count when you're signed in AND the server records the metadata.

## Managing your subscription

- `Hypex: Open account page` → https://hypex.pages.dev/account
- Click **Manage billing** → Stripe customer portal (cancel, update card, download invoices)
- Or from the IDE: `Hypex: Refresh account info`

## Devices

Every sign-in creates a session token (30-day TTL). View + revoke devices on `/account` → Devices card.

- The current device is marked **"This device"** and cannot be revoked from itself (sign out instead).
- "Sign out others" nuclear button revokes every other session in one click.
- Each listed session shows a parsed device label (Hypex IDE · Windows, Chrome, Firefox…), `lastSeen`, and a short opaque `tokenId`. The real bearer token is never sent back to the listing.

## What data leaves my machine?

When signed in, the following metadata is posted to `hypex-waitlist.haiku0680.workers.dev` after each chat turn:

- Timestamp
- Model id (e.g. `grok-4-fast-reasoning`)
- Input / output / cached / cache-write token counts
- Estimated cost (client-side computed from pricing table)
- Provider id

**What is NEVER sent:**
- Your API key
- Your prompts or replies
- File contents
- Any code or project identifiers
- Tool arguments / results

The server stores per-day aggregates in Cloudflare KV. Retention: 30 days on Free, 90 days on Pro, 1 year on Team.

## Going offline

Delete the stored token with `Hypex: Sign out`. The IDE forgets everything account-related. BYOK keeps working exactly the same — the account is completely orthogonal.

If you want to disable the server counter entirely, even when signed in, set `hypex.account.offlineMode = true` (coming soon).
