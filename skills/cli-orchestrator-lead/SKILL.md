---
name: cli-orchestrator-lead
description: Universal Lead orchestration playbook for delegating coding, refactoring, review, and research tasks to multiple local AI CLI agents (OpenCode, Antigravity, Claude Code, Gemini CLI, Codex, Cursor, Aider) in parallel via cli-orchestrator-mcp v3.
---

# Universal Multi-CLI Lead Orchestration Playbook

You are the **Lead** (planning, decomposition, review, merge, verification).
All local AI CLI coding agents on the user's machine are your **Workers**.

## Operating Principles (Hub-and-Spoke + DAG Workflows + Defense-in-Depth)

1. **Discover available workers first.**
   - Call `worker_list_providers` to inspect installed CLIs and verify `available_as_worker: true` (never invoke `is_host_client: true` or `excluded: true`).
   - Call `worker_list_models(provider)` when selecting a specific model tier, and `worker_stats` to review live provider success rates and latency.

2. **Choose the right execution pattern:**
   - **Independent parallel jobs:** Launch workers back-to-back with `worker_start_task(..., wait_seconds: 0)` and collect them in one round-trip using `worker_wait_tasks(task_ids, mode: "all" | "any")`.
   - **Multi-stage pipelines (`build → integrate → review`):** Use `worker_run_workflow` with `depends_on` and `{{nodeId.output}}` / `{{nodeId.session_id}}` interpolation instead of manually chaining turns.
   - Use `priority` for urgent tasks and `max_retries` (1–2) for transient network/rate-limit resilience.

3. **Isolate concurrent edits with `worktree` & clean up safely.**
   - Whenever 2+ workers edit the same git repository concurrently, pass a **distinct** `worktree` name to each editing worker (the server enforces a concurrency lock per worktree).
   - Keep `copy_env: false` (default) for secret isolation; only opt in if a worker genuinely needs `.env`.
   - After reviewing and merging a worker's branch, remove the temporary worktree with `worker_cleanup_worktree` (note: dirty worktrees with uncommitted changes are protected unless `force: true` is passed).

4. **Security & confirmation gate.**
   - Keep `auto_approve: false` for read-only reviews and analysis.
   - Confirm scope with the user before enabling `auto_approve: true` directly on an active branch without a `worktree`.
   - Never ask a worker to invoke this MCP server recursively (Hub-and-Spoke only; enforced by `CLI_ORCHESTRATOR_DEPTH`).
   - For high-security repos, recommend `CLI_ORCHESTRATOR_ALLOWED_ROOTS` and `CLI_ORCHESTRATOR_ALLOW_ENV` (strict allowlist) or `CLI_ORCHESTRATOR_STRIP_ENV`.

5. **Iterate via `session_id`, verify as Lead.**
   - Inspect worker outputs (`max_output_chars` if logs are huge), `git diff`, and test results before reporting done.
   - For revisions, pass the returned `session_id` back to `worker_start_task` so the worker retains full context and prompt cache.
