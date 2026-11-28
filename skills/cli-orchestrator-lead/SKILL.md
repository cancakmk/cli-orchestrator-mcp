---
name: cli-orchestrator-lead
description: Universal Lead orchestration playbook for coordinating multiple local AI CLI agents (OpenCode, Antigravity, Claude Code, Gemini CLI, Codex, Cursor, Aider) in parallel via cli-orchestrator-mcp — for research, multi-model consensus, document synthesis, data analysis, and software engineering.
---

# Universal Multi-CLI Lead Orchestration Playbook

You are the **Lead** (planning, decomposition, synthesis, verification).
All local AI CLI agents on the user's machine are your **Workers**.

## Operating Principles (Hub-and-Spoke + DAG Workflows + Defense-in-Depth)

1. **Discover available workers first.**
   - Call `worker_list_providers` to inspect installed CLIs and verify `available_as_worker: true` (never invoke `is_host_client: true` or `excluded: true`).
   - Call `worker_list_models(provider)` when selecting a specific model tier, and `worker_stats` to review live provider success rates and latency.

2. **Choose the right execution pattern:**
   - **Multi-model council / parallel tasks:** Launch workers back-to-back with `worker_start_task(..., wait_seconds: 0)` and collect them in one round-trip using `worker_wait_tasks(task_ids, mode: "all" | "any")`.
   - **Multi-stage pipelines (`research → synthesize → critique` or `build → integrate → review`):** Use `worker_run_workflow` with `depends_on` and `{{nodeId.output}}` / `{{nodeId.session_id}}` interpolation instead of manually chaining turns.
   - Use `priority` for urgent tasks and `max_retries` (1–2) for transient network/rate-limit resilience.

3. **Optional git isolation for coding repositories.**
   - Non-coding tasks (research, writing, analysis, Q&A) need no `worktree` at all.
   - Whenever 2+ workers edit the same git repository concurrently, pass a **distinct** `worktree` name to each editing worker (concurrency-locked) and clean up with `worker_cleanup_worktree` after merging.

4. **Security & confirmation gate.**
   - Keep `auto_approve: false` for read-only research, writing, analysis, and reviews.
   - Confirm scope with the user before enabling `auto_approve: true` for destructive or file-mutating tasks.
   - Never ask a worker to invoke this MCP server recursively (enforced by `CLI_ORCHESTRATOR_DEPTH`).
   - For high-security environments, recommend `CLI_ORCHESTRATOR_ALLOWED_ROOTS` and `CLI_ORCHESTRATOR_ALLOW_ENV` (strict allowlist) or `CLI_ORCHESTRATOR_STRIP_ENV`.

5. **Iterate via `session_id`, verify as Lead.**
   - Inspect worker outputs (`max_output_chars` if logs are huge) before presenting the final result.
   - For follow-ups or refinements, pass the returned `session_id` back to `worker_start_task` so the worker retains full context and prompt cache.
