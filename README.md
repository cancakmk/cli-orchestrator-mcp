# cli-orchestrator-mcp

[![CI](https://github.com/cancakmk/cli-orchestrator-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/cancakmk/cli-orchestrator-mcp/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/Version-3.1.1-blue.svg)](package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18-339933.svg)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/Dependencies-0-brightgreen.svg)](#)
[![Protocol](https://img.shields.io/badge/Protocol-MCP%20(stdio)-purple.svg)](https://modelcontextprotocol.io/)
[![Platforms](https://img.shields.io/badge/Platforms-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey.svg)](#)

**Let ANY MCP client act as the Lead, and orchestrate MULTIPLE local AI CLIs in parallel — for research, analysis, writing, multi-model consensus, AND software engineering.**

`cli-orchestrator-mcp` is a **general-purpose, vendor-neutral, zero-dependency, asynchronous DAG orchestration MCP server**. Any MCP client (**Claude Desktop, Antigravity, Cursor, Claude Code, VS Code, Windsurf, Cline / Roo Code, Zed**) can coordinate **7 local AI CLIs** (**OpenCode, Antigravity CLI, Claude Code, Gemini CLI, OpenAI Codex, Cursor Agent CLI, and Aider**) simultaneously with DAG pipelines, priority queuing, stateful `session_id` follow-ups, and optional `git worktree` isolation for code repositories.

[Use Cases](#use-cases-not-just-for-coding) • [Architecture](#architecture-hub-and-spoke-multi-agent-control) • [Supported CLIs](#supported-cli-workers-7-adapters) • [Benchmarks](#benchmarks-direct-cli-vs-cli-orchestrator-mcp) • [Tools](#mcp-tool-reference) • [Quick Start](#quick-start-zero-clone-via-npx)

---

## Use Cases (Not Just for Coding)

| Use Case | How `cli-orchestrator-mcp` Helps |
| :--- | :--- |
| **Multi-Model Council / Second Opinion** | Send the same question, strategy doc, or decision to 3 different models (`OpenCode` + `Claude` + `Gemini`) in parallel and synthesize the best answer. |
| **Research & Report Pipelines (DAG)** | Run parallel workers to summarize documents & analyze data, then automatically feed `{{node.output}}` into a synthesis & fact-check worker in 1 call. |
| **Content, Docs & Translation** | Draft in one model, critique/edit in a second model, and localize in a third — all tracked via `session_id` and `worker_stats`. |
| **Data & Log Analysis** | Split large datasets or log folders across multiple concurrent workers with bounded memory caps and `worker_wait_tasks`. |
| **Software Engineering *(Optional `worktree`)*** | Fan out backend, frontend, tests, and code review across isolated `git worktree`s without merge collisions. |

---

## Architecture (Hub-and-Spoke Multi-Agent Control)

```mermaid
flowchart LR
    Lead["Any MCP Client / Lead\n(Claude Desktop / Antigravity / Cursor / Claude Code / VS Code)"]
    MCP["cli-orchestrator-mcp v3\n(DAG Engine + Priority Queue + Session & Worktree Manager)"]
    OC["OpenCode CLI\n(warm service daemon)"]
    AGY["Antigravity CLI (agy)"]
    CC["Claude Code CLI"]
    OTH["Gemini / Codex / Cursor / Aider"]

    Lead <-->|"JSON-RPC 2.0 (stdio)\n~20 ms async dispatch"| MCP
    MCP --> OC
    MCP --> AGY
    MCP --> CC
    MCP --> OTH
```

- **1 Lead → N Different Workers:** Combine all your local AI subscriptions on one machine in a single parallel wave or multi-stage DAG.
- **Works in Any Folder:** No git repo required for research, writing, or analysis; optional `git worktree` isolation activates automatically when you pass `worktree` in a git repo.
- **100% Vendor-Neutral:** Pure `worker_*` tool surface with zero hardcoded providers or external npm dependencies.

---

## Supported CLI Workers (7 Adapters)

Call `worker_list_providers` to auto-detect which CLIs are installed on your machine:

| Provider ID | CLI Tool | Status | Session Resume | Model List | Worktree Isolation | Env Override |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `opencode` | **OpenCode CLI** (`opencode`) | Live Verified | `--session` | `opencode models` | Native `--worktree` | `OPENCODE_BIN` |
| `antigravity` | **Antigravity CLI** (`agy`) | Live Verified | `--conversation` | `agy models` | Auto git worktree | `AGY_BIN` |
| `claude-code` | **Claude Code CLI** (`claude`) | CLI Flags Verified | `--resume` | Hint/alias | Auto git worktree | `CLAUDE_BIN` |
| `gemini-cli` | **Gemini CLI** (`gemini`) | CLI Flags Verified | `--resume` | Hint/alias | Auto git worktree | `GEMINI_BIN` |
| `codex` | **OpenAI Codex CLI** (`codex`) | Beta *(PRs welcome)* | Thread ID | Hint/alias | Auto git worktree | `CODEX_BIN` |
| `cursor` | **Cursor Agent CLI** (`cursor-agent` / `agent`) | Beta *(PRs welcome)* | `--resume` | Hint/alias | Auto git worktree | `CURSOR_BIN` |
| `aider` | **Aider CLI** (`aider`) | Beta *(PRs welcome)* | — | Hint/alias | Auto git worktree | `AIDER_BIN` |

---

## Benchmarks: Direct CLI vs `cli-orchestrator-mcp`

Measured live on `v3.1.1` using `npm run bench` ([`benchmarks/run.mjs`](benchmarks/run.mjs) • full raw JSON in [`benchmarks/latest-results.json`](benchmarks/latest-results.json)).

### Test Environment
- **Platform:** Windows 11 (`win32 x64`) • **Node.js:** `v24.19.0` • **Max Concurrency:** `6`
- **Auto-Detected CLIs (4 of 7):** `opencode` (`v2.4.1`), `antigravity` (`agy 1.4.12`), `claude-code` (`2.1.110`), `gemini-cli` (`0.46.0`)
- **Live-Authenticated Providers Benchmarked:** `opencode` (`opencode-go/deepseek-v4.1-flash`) + `antigravity` (`agy`)

### 1. Parallel Fan-Out & Lead Blocking (Same-Provider & Cross-IDE)

| Benchmark Scenario | Direct CLI (Cold / Seq) | Direct CLI (Warm / Seq) | `cli-orchestrator-mcp` (Parallel) | Lead Blocking (Dispatch) | Measured Speedup |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **OpenCode: 3-Task Fan-Out** (`worker_wait_tasks`) | 10,398 ms | 3,997 ms | **2,671 ms** | **20 ms** | **3.89×** vs cold / **1.50×** vs warm seq |
| **Cross-IDE: 2× OpenCode + 1× Antigravity** | — | 48,105 ms | **15,383 ms** | **23 ms** | **3.13× faster** (**2,091×** less Lead blocking) |

```text
Cross-IDE (2x OpenCode + 1x Antigravity):
  Direct CLIs (sequential)       ████████████████████████████████████████  48,105 ms
  MCP Parallel (all 3 at once)   █████████████                             15,383 ms  (3.13x faster)
  ├─ OpenCode Worker #1          ██                                         2,193 ms
  ├─ OpenCode Worker #2          ██                                         2,253 ms
  └─ Antigravity Worker #3       █████████████                             15,370 ms
  Lead dispatch blocking time    ▏                                             23 ms  (non-blocking)
```

### 2. Live Multi-Stage DAG Workflow (`worker_run_workflow`)

| Pipeline | Structure | MCP Calls Used | Total Wall-Clock | Status |
| :--- | :--- | :---: | :---: | :---: |
| **`live-benchmark-dag`** | `api` + `ui` (parallel) → `merge_check` (`depends_on`, `{{output}}`) | **1 call** | **10,993 ms** | `completed` |

### 3. Single-Task & Multi-Turn Session Continuation (`session_id`)

| Provider | Single Task (Direct CLI) | Single Task (MCP) | Session Turn 1 | Session Turn 2 (`session_id`) | Turn 2 Prompt Cache Hit |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **OpenCode** (`deepseek-v4.1-flash`) | 4,346 ms (cold) / 3,348 ms (warm) | **1,545 ms** | 1,718 ms | **1,787 ms** (`51`) | **7,552 cached** vs 136 new (**98.2% hit**) |
| **Antigravity** (`agy`) | 8,210 ms | 13,584 ms | 8,712 ms | **5,600 ms** (`48`) | **18,966 cached** vs 4,505 new (**80.8% hit**) |

### 4. MCP Engine Overhead & End-of-Run `worker_stats` Telemetry

| Metric / Provider | Value | Notes |
| :--- | :---: | :--- |
| **`worker_list_providers` (cold → cached)** | **19 ms → 1 ms** | 60s provider discovery cache |
| **3-task async dispatch overhead** | **20 – 23 ms** | ~7 ms per worker spawn |
| **`worker_stats` — OpenCode (11 tasks)** | **100% success**, avg **2,526 ms** | `38,960` input / `44,928` cache-read tokens |
| **`worker_stats` — Antigravity (4 tasks)** | **100% success**, avg **10,816 ms** | `28,532` input / `27,890` cache-read tokens |

> **Methodology & Transparency:**
> - These benchmarks measure **orchestration overhead, parallel fan-out speedup, non-blocking Lead dispatch, and session prompt-cache reuse** — not model reasoning quality.
> - Single-turn variance (e.g., Antigravity ranging from `5.6s` to `15.4s`) reflects live upstream model thinking/network latency rather than MCP overhead.

### Reproduce on Your Machine

```bash
npm run bench
# Or target a specific OpenCode model:
BENCH_MODEL=opencode/claude-fable-5-2 npm run bench
```

---

## MCP Tool Reference

| Tool | Description | Key Parameters |
| :--- | :--- | :--- |
| `worker_list_providers` | Auto-detects all 7 supported local AI CLIs (60s cached, `<1 ms`). | `refresh?` |
| `worker_service_status` | Checks/starts a provider's background daemon (if applicable). | `provider`, `ensure_running?` |
| `worker_list_models` | Lists available models for a provider (`opencode`, `antigravity`). | `provider`, `filter?`, `refresh?` |
| `worker_start_task` | Starts an async worker task with priority queuing, auto-retry, and worktree locking. | `provider`, `prompt`, `model?`, `cwd?`, `session_id?`, `worktree?`, `priority?`, `max_retries?`, `auto_approve?`, `timeout_seconds?`, `wait_seconds?` |
| `worker_run_workflow` | Executes a **DAG Dependency Graph** (`depends_on` + `{{nodeId.output}}` interpolation, cycle detection, failure skip cascade). | `name?`, `tasks[]`, `wait_seconds?` |
| `worker_get_workflow` | Gets live status and per-node outputs of a running or completed DAG workflow. | `workflow_id`, `wait_seconds?` |
| `worker_get_task` | Gets status, output, `session_id`, tokens, and tool events (falls back to disk after restarts). | `task_id`, `wait_seconds?` (0–60s), `max_output_chars?` |
| `worker_wait_tasks` | Waits for multiple parallel tasks in **one MCP call** (`mode: "all" \| "any"`). | `task_ids`, `mode?`, `wait_seconds?`, `max_output_chars?` |
| `worker_list_tasks` | Lists all worker tasks (`queued`, `running`, `completed`, `failed`, `timed_out`, `cancelled`). | `provider?`, `status?` |
| `worker_cancel_task` | Cleanly terminates a queued or running worker process tree. | `task_id` |
| `worker_cleanup_worktree` | Safely removes a temporary git worktree (blocked if an active task holds its lock). | `worktree`, `cwd?`, `delete_branch?` |
| `worker_stats` | Returns per-provider metrics: success rate, avg latency, retries, token usage, cost, and active queue state. | *(none)* |

### Example: Multi-Agent DAG Workflow (`worker_run_workflow`)

```json
{
  "name": "feature-pipeline",
  "wait_seconds": 30,
  "tasks": [
    { "id": "backend", "provider": "claude-code", "worktree": "feat-api", "prompt": "Build POST /api/settings" },
    { "id": "frontend", "provider": "opencode", "model": "opencode-go/deepseek-v4.1-flash", "worktree": "feat-ui", "prompt": "Build SettingsModal UI" },
    { "id": "integration", "provider": "codex", "depends_on": ["backend", "frontend"], "prompt": "Wire UI to API. Backend: {{backend.output}} Frontend: {{frontend.output}}" },
    { "id": "review", "provider": "gemini-cli", "depends_on": ["integration"], "prompt": "Review integration: {{integration.output}}" }
  ]
}
```

### Built-in Performance & Orchestration Highlights
- **DAG pipelines (`worker_run_workflow`):** Run parallel stages with `depends_on`, `{{nodeId.output}}` interpolation, cycle detection, and automatic downstream skip-on-failure.
- **Priority concurrency queue & auto-retry:** Cap concurrent workers via `CLI_ORCHESTRATOR_MAX_CONCURRENT`, prioritize urgent tasks with `priority`, and recover automatically with `max_retries`.
- **Batch collection (`worker_wait_tasks`):** Collect N parallel workers in 1 round-trip (`mode: "all"` or `"any"`) instead of polling each task individually.
- **Proactive daemon warm-up:** Automatically warms up installed background daemons on MCP `initialize` so the first task hits zero cold-start latency.
- **Zero-reinstall worktrees (`link_deps: true`):** Automatically creates OS-native junctions/symlinks for `node_modules` & `.venv` (while keeping `.env` files isolated unless `copy_env: true` is opted in).
- **Non-blocking I/O & caching:** Async `fs.promises` task snapshots + 60s provider/model discovery caches keep the JSON-RPC loop unblocked.
- **Lead context protection (`max_output_chars`):** Cap huge worker logs inline while returning `log_path` to inspect full output on demand.

### Example: Dispatching Two Different IDEs in Parallel

```json
// Call 1 — OpenCode worker on isolated worktree
{
  "tool": "worker_start_task",
  "arguments": {
    "provider": "opencode",
    "model": "opencode-go/deepseek-v4.1-flash",
    "prompt": "Implement the responsive settings modal in src/components/SettingsModal.tsx",
    "worktree": "feat-settings-ui",
    "auto_approve": true,
    "wait_seconds": 0
  }
}

// Call 2 — Claude Code or Antigravity worker on another worktree (same turn!)
{
  "tool": "worker_start_task",
  "arguments": {
    "provider": "claude-code",
    "model": "sonnet",
    "prompt": "Write integration tests for POST /api/settings in tests/settings.test.ts",
    "worktree": "feat-settings-tests",
    "auto_approve": true,
    "wait_seconds": 0
  }
}
```

---

## Quick Start (Zero-Clone via `npx`)

Check which local AI CLIs are installed and ready on your machine:

```bash
npx -y github:cancakmk/cli-orchestrator-mcp --doctor
```

### Claude Desktop / Antigravity / Cursor / Windsurf / Cline / Roo Code
Add to `claude_desktop_config.json`, `mcp_config.json`, or `.cursor/mcp.json`:
```json
{
  "mcpServers": {
    "cli-orchestrator": {
      "command": "npx",
      "args": ["-y", "github:cancakmk/cli-orchestrator-mcp"]
    }
  }
}
```

### Claude Code
```bash
claude mcp add cli-orchestrator -- npx -y github:cancakmk/cli-orchestrator-mcp
```

### VS Code (GitHub Copilot MCP)
Add to `.vscode/mcp.json`:
```json
{
  "servers": {
    "cli-orchestrator": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "github:cancakmk/cli-orchestrator-mcp"]
    }
  }
}
```

### Local Clone (For Development / Offline Use)
```bash
git clone https://github.com/cancakmk/cli-orchestrator-mcp.git
cd cli-orchestrator-mcp
npm test
# Point your IDE MCP config to: node /absolute/path/to/cli-orchestrator-mcp/server/index.mjs
```

---

## Lead Orchestration Skill (Optional)

**No extra setup required:** `cli-orchestrator-mcp` automatically sends core Lead orchestration instructions via the standard MCP `initialize.instructions` field as soon as your IDE connects.

For deeper customization, you can also copy [`skills/cli-orchestrator-lead/SKILL.md`](skills/cli-orchestrator-lead/SKILL.md) into your IDE's skills folder.

## Configuration & Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `CLI_ORCHESTRATOR_TASKS_DIR` | `~/.cli-orchestrator-mcp/tasks` | Directory where task JSON snapshots are persisted (falls back to `os.tmpdir()`). |
| `CLI_ORCHESTRATOR_MAX_CONCURRENT` | `4` | Maximum number of workers running simultaneously (extra tasks enter `queued` priority order). |
| `CLI_ORCHESTRATOR_MAX_STDOUT_BYTES` | `4194304` (4 MB) | In-memory `stdout` cap per worker to prevent OOM (`memory_capped: true`). |
| `CLI_ORCHESTRATOR_MAX_STDERR_BYTES` | `524288` (512 KB) | In-memory `stderr` ring-buffer cap per worker. |
| `CLI_ORCHESTRATOR_EXCLUDE` | *(none)* | Comma-separated provider IDs to disable (e.g. `claude-code,aider`). |
| `CLI_ORCHESTRATOR_ALLOWED_ROOTS` | *(unrestricted)* | Workspace allowlist (`;` on Windows / `:` on Unix or comma-separated) restricting allowed `cwd` paths. |
| `CLI_ORCHESTRATOR_ALLOW_ENV` | *(inherit all)* | **Strict allowlist mode:** when set, workers receive **only** essential OS variables (`PATH`, `HOME`/`USERPROFILE`, `TEMP`, etc.) plus matching names/`PREFIX_*` patterns (e.g. `ANTHROPIC_API_KEY,OPENAI_*,HTTPS_PROXY`). |
| `CLI_ORCHESTRATOR_STRIP_ENV` | *(none)* | Denylist of comma-separated env variable names or `PREFIX_*` wildcards stripped before spawning workers (e.g. `AWS_*,DATABASE_URL`). |
| `CLI_ORCHESTRATOR_HOST` | Auto-detected | Optional explicit host client ID override for the self-invocation guard. |
| `CLI_ORCHESTRATOR_MAX_DEPTH` | `1` | Maximum nesting depth (`CLI_ORCHESTRATOR_DEPTH`) before recursion is blocked. |
| `OPENCODE_BIN`, `AGY_BIN`, `CLAUDE_BIN`, `GEMINI_BIN`, `CODEX_BIN`, `CURSOR_BIN`, `AIDER_BIN` | Auto-detected | Optional explicit binary path override per CLI provider. |
| `BENCH_MODEL` | `opencode-go/deepseek-v4.1-flash` | Model used by `npm run bench` for OpenCode runs. |

## Security, Reliability & Recursion Guard

- **Zero credentials stored & secret isolation:** Uses only your locally authenticated CLI sessions. New git worktrees link `node_modules`/`.venv` by default but **never copy `.env` files** unless `copy_env: true` is explicitly passed. Control child environment exposure with **strict allowlist mode** (`CLI_ORCHESTRATOR_ALLOW_ENV`) or denylist filtering (`CLI_ORCHESTRATOR_STRIP_ENV`).
- **Workspace allowlist (`CLI_ORCHESTRATOR_ALLOWED_ROOTS`):** Restricts all worker `cwd` and cleanup operations to approved root directories (with `realpath` traversal protection).
- **Safe worktree lifecycle & locking:** Prevents two active workers from mutating the same `worktree` simultaneously, blocks `worker_cleanup_worktree` while a task owns it, and refuses to delete worktrees with uncommitted changes unless `force: true` is passed.
- **Process-tree termination & hard timeouts:** Kills full process trees on both Windows (`taskkill /T /F`) and POSIX (`detached: true` + `process.kill(-pid)`), with configurable `timeout_seconds` (default `300s`, status `timed_out`) and graceful `SIGINT`/`SIGTERM` shutdown.
- **Bounded memory & restart recovery:** Caps in-memory `stdout` (`4 MB`) and `stderr` (`512 KB`) to prevent OOM from noisy workers, while persisting task snapshots to disk for cross-restart `worker_get_task` lookup.
- **Automatic Self-Invocation & Recursion Guards:** Detects the host MCP client (`clientInfo.name`), blocks self-invocation unless `allow_self: true`, supports `CLI_ORCHESTRATOR_EXCLUDE`, and enforces `CLI_ORCHESTRATOR_DEPTH` to make infinite loops impossible.

## License

[MIT](LICENSE)
