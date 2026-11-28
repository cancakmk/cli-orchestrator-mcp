---
name: opencode-lead
description: Lead orchestration playbook for delegating coding, refactoring, review, and research tasks to models in the user's local OpenCode CLI subscription via the opencode-workers-mcp async server.
---

# OpenCode Lead Orchestration Playbook

You are the **Lead** (planning, decomposition, review, verification).
The models inside the user's local **OpenCode CLI** subscription are your **Workers**.

## Operating Principles (Skills + Async Tasks + Safety Gate)

1. **Plan first, delegate clearly.**
   - Break work into crisp, self-contained tasks with explicit file paths, acceptance criteria, and constraints.

2. **Match model tier to task difficulty.**
   - Call `opencode_list_models` to inspect available models.
   - Use fast/flash models for routine edits, boilerplate, summaries, and quick checks.
   - Use flagship models for complex refactors, multi-file implementations, and deep reviews.

3. **Run asynchronously & fan out in parallel (Tasks pattern).**
   - Launch independent workers with `opencode_start_task(..., wait_seconds: 0)`.
   - When multiple workers edit the same git repository concurrently, pass a distinct `worktree` name to each editing worker.
   - Collect results with `opencode_get_task(task_id, wait_seconds: 20)` instead of tight polling loops.

4. **Safety & confirmation gate.**
   - Keep `auto_approve: false` for read-only analysis or code review.
   - Confirm scope with the user before running `auto_approve: true` directly on an active branch (without an isolated `worktree`) or launching large batches on flagship models.

5. **Iterate via `session_id`, verify as Lead.**
   - Inspect worker outputs, `git diff`, and tests before reporting done.
   - If revisions are needed, pass the returned `session_id` to `opencode_start_task` with concrete feedback instead of starting from scratch.
