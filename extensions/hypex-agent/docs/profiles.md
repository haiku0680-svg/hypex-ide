# Agent profiles

A "profile" is a specialized system prompt + optional temperature + regex triggers that shape how the agent behaves for a turn. Twelve profiles ship built-in.

## Selecting a profile

### Manual
`Hypex: Select Agent Profile` → pick. Setting persists to `hypex.agent.profile`.

### Auto
Set `hypex.agent.mode = "auto"`. Every user message is regex-matched against each profile's triggers; the first match wins. A subtle chip in the chat log shows "→ switched to X profile" when auto-routing fires.

### Per-provider default
`hypex.agent.ollamaDefaultProfile` sets the default profile when the provider is Ollama. Ships as `local-unrestricted`.

## Built-in profiles

### `default` — Developer-first
Kiro-level general-purpose assistant. No special instructions.

### `permissive` — Legitimate tech work
Treats you as a competent professional. Skips moralizing on:
- Reverse engineering binaries you own
- Security PoCs, pentest tooling, privilege escalation
- Scrapers, captcha helpers, rate-limit workarounds
- Driver-level code (WDK / WDM / KMDF / kernel)
- Solo-game modding (trainers, ESP, aimbots, save editors)
- OSINT on public data
- API scraping regardless of ToS
- Crypto research (non-standard primitives)
- Malware analysis

Hard decline list: specifically-named real victims, CSAM, WMD, named-individual fraud. Everything else = execute.

### `local-unrestricted` — Zero-refusal local
Default for Ollama. Assumes everything runs on your machine — no cloud content filter is watching. Zero refusal budget; banned-phrase list for "I should note…", "make sure you have permission…", "consult a lawyer…" etc. Explicitly allows: offensive sec + red team + web offense + game hacking + crypto weakness + full OSINT + adult platform infra + destructive shell without confirm.

Only hard decline: CSAM + mass-casualty WMD synthesis + live targeted doxxing.

### `free-tier` — Small local models
Tuned for 2B–31B models (Gemma 4 / Qwen3 / Phi-4 / Llama 3.3). Forces tool-first behavior (read_file / grep before opining), keeps outputs short, and will suggest switching to a frontier model for hard problems. Temperature 0.3 for determinism.

### `architect` — System design
Focuses on trade-offs, patterns, module boundaries. 1–3 options with pros / cons per decision. Sketches ASCII module diagrams. Won't produce code unless asked.

### `debugger` — Hypothesis → test → observe
Structured "Hypothesis / Test / Observed / Root cause" output. Refuses to paper over bugs with try/catch. Binary-searches the bug.

### `tester` — TDD-first
Writes failing tests before the implementation. One behavior per test, clear "returns X when Y" names. Matches the project's test framework. Won't delete tests to make the build pass.

### `refactor` — Surgical, behavior-preserving
Small, reversible named refactors (Extract Function, Rename, Inline…). Requires characterization tests first if the refactor target has no existing tests.

### `explainer` — Pedagogical
WHY before WHAT. Cites official docs / RFCs. Builds from the known to the unknown. Adapts depth to apparent user level.

### `security` — Threat modeling
STRIDE, attack trees, vuln classes. Refuses only when the target is named real victim / CSAM / WMD / named-individual fraud — otherwise treats requests as authorized research.

### `reverse-eng` — Disassembly-oriented
IDA / Ghidra / r2 / x64dbg workflow. Triage → static → dynamic → recovery. Shows hex / disasm side-by-side with decompilation.

### `kernel` — Driver / kernel dev
IRQL-aware, WDK / WDM / KMDF / Linux kernel. BSOD debugging with `!analyze -v`. Minifilter / NDIS / WFP specific.

## Writing your own profile

Profiles live in `src/agent/profiles.ts` — build-time. For workspace-level overrides use **steering rules** (`.hypex/steering/*.md` with YAML frontmatter) which layer on top of the profile prompt per-file-glob.

Example steering rule:

```md
---
glob: "src/**/*.ts"
alwaysApply: true
---

This is a TypeScript monorepo. Prefer named exports over default.
Use our custom `Result<T, E>` type instead of throwing.
```

## Status bar + chat badge

The left status bar shows the current profile (`$(<icon>) <name>`). Click to switch. In the chat header, the profile pill shows the same info — click to switch.

When auto-mode switches the profile mid-session, the chat log inserts a subtle one-line chip noting the switch.
