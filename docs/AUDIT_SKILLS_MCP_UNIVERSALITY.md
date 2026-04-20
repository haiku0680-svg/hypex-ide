# Audit — skills + MCP universality across providers

**Date:** 2026-04-20

## Question
Do all providers (Anthropic, OpenAI, OpenRouter, xAI, Ollama, Claude Code CLI) get access to all built-in tools, MCP tools, and skills?

## Finding

| Surface | Anthropic | OpenAI | OpenRouter | xAI | Ollama | Claude Code CLI |
|---|---|---|---|---|---|---|
| Built-in TOOLS | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ (CLI has own tools) |
| MCP tools | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ |
| Skills (system prompt) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |

## Where it's wired
- `agentLoop.ts:118` — `buildToolSchemas()` merges `TOOL_SCHEMAS` (built-in) with MCP tools from `getMcpRegistry().getAllTools()`. Single list passed to every provider.
- `AnthropicProvider.ts:108` — `body.tools = toolsPayload` (Anthropic format).
- `OpenAICompatibleProvider.ts:33` — maps tools to OpenAI `function` schema. Used for OpenAI, OpenRouter, xAI, Ollama.
- `ClaudeCodeCliProvider.ts:24` — warns once that Hypex tools are ignored; the CLI uses its own tool catalog. **By design.**
- `systemPrompt.ts:66` — `buildSkillsPromptBlock(userMessage)` injects matched skills into system prompt. Runs for every turn regardless of provider.

## Conclusion
Skills and MCP are fully universal across all non-CLI providers. No gap to fix.

Claude Code CLI limitation is intentional and documented to the user via a one-time warning — the CLI runs Claude Code's own tool loop. If a user wants Hypex tools with Claude Max, they should use the Anthropic provider directly with their API key instead.

## Ollama-specific note
- `gemma`, `llama3.1+`, `qwen2.5+`, `mistral` support tool calling natively.
- Older / smaller Ollama models silently ignore the `tools` param — no error, just no tool calls.
- Recommendation for users: the "Select Model Provider" quickpick should flag which Ollama models support tools. Logged as future polish.
