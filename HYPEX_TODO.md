# Hypex — TODO after next full rebuild

Items here require a core `src/vs/**` recompile (long build). They're documented
so we can batch them into a single rebuild session instead of blocking UI polish iterations.

## 1. Welcome tagline: "Editing evolved" → "Your IDE. Your model. Your rules."

**File:** `src/vs/workbench/contrib/welcomeGettingStarted/browser/gettingStarted.ts`
**Line ~925:**

```ts
$('p.subtitle.description', {}, localize({ key: 'gettingStarted.editingEvolved', comment: ['Shown as subtitle on the Welcome page.'] }, "Editing evolved"))
```

Replace the `"Editing evolved"` string with `"Your IDE. Your model. Your rules."`
(keep the `localize` wrapper; change the nls key to `gettingStarted.hypexTagline` for cleanliness).

Also check the compiled `.nls.json` companion files that ship with translations —
grep for `Editing evolved` under `out-build/` and `build/lib/i18n/` after rebuild.

## 2. Product name references

Product name is injected from `product.json` (`nameLong`, `nameShort`, `applicationName`).
Make sure `product.json` at the repo root has:

```json
{
  "nameShort": "Hypex",
  "nameLong": "Hypex",
  "applicationName": "hypex"
}
```

(Already set or partially set — verify after next rebuild.)

## 3. Walkthroughs on Welcome page

`src/vs/workbench/contrib/welcomeGettingStarted/common/gettingStartedContent.ts` defines
the default walkthroughs ("Get Started with VS Code", "Learn the Fundamentals", etc.).
Consider replacing / adding a Hypex walkthrough:
- "Set up your model provider (Anthropic / OpenAI / Ollama)"
- "Your first agent chat"
- "Inline edit with Ctrl+K"
- "Multi-file refactors with tool auto-approve"

## 4. About dialog / splash

- `src/vs/workbench/browser/parts/dialogs/dialogHandler.ts` — about dialog
- `src/vs/code/electron-main/window.ts` — splash (if any)

## 5. Default theme

Once the built-in `hypex-agent` extension ships, we may want to make "Hypex Dark"
the out-of-the-box default theme instead of Dark Modern. This is set in:
- `src/vs/platform/theme/common/theme.ts` (fallback)
- `product.json` (`extensionsGallery`, `builtInExtensions`)

## 6. Activity bar icon

The Hypex Agent extension now ships its own SVG icon at
`extensions/hypex-agent/media/activity-icon.svg`. No core change needed.
