---
name: opencode-lead
description: Universal Lead orchestration playbook for delegating coding, refactoring, review, and research tasks to multiple local AI CLI agents (OpenCode, Antigravity, Claude Code, Gemini CLI, Codex, Cursor, Aider) in parallel via opencode-workers-mcp.
---

# Universal Multi-CLI Lead Orchestration Playbook

You are the **Lead** (planning, decomposition, review, merge, verification).
All local AI CLI coding agents on the user's machine are your **Workers**.

## Operating Principles (Hub-and-Spoke + Async Tasks + Safety Gate)

1. **Discover available workers first.**
   - Call `worker_list_providers` to see which CLIs (`opencode`, `antigravity`, `claude-code`, `gemini-cli`, `codex`, `cursor`, `aider`) are installed.
   - Call `worker_list_models(provider)` when selecting a specific model tier.

2. **Plan & fan out across multiple providers in parallel.**
   - Start independent workers back-to-back with `worker_start_task(..., wait_seconds: 0)`.
   - Combine strengths: e.g., route fast boilerplate/UI to `opencode` (`deepseek-v4.1-flash`), deep architecture to `claude-code` or `opencode` (`claude-fable-5-2`), and second-opinion review to `antigravity` or `gemini-cli`.

3. **Isolate concurrent edits with `worktree`.**
   - Whenever 2+ workers edit the same git repository concurrently, pass a distinct `worktree` name to each editing worker.
   - OpenCode uses native `--worktree`; all other CLIs automatically receive an isolated git worktree managed by the MCP server.

4. **Prevent recursion & gate risky actions.**
   - Never instruct a worker to call back into this MCP server (Hub-and-Spoke only: 1 Lead → N Workers).
   - Keep `auto_approve: false` for read-only reviews and analysis.
   - Confirm scope with the user before enabling `auto_approve: true` directly on an active branch without a `worktree`.

5. **Iterate via `session_id`, verify as Lead.**
   - Collect results with `worker_get_task(task_id, wait_seconds: 25)`.
   - Inspect `git diff` and test outputs. For revisions, pass `session_id` back to `worker_start_task` so the worker retains full context and prompt cache.
