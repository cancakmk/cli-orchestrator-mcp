# opencode-workers-mcp

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18-339933.svg)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/Dependencies-0-brightgreen.svg)](#)
[![Protocol](https://img.shields.io/badge/Protocol-MCP%20(stdio)-purple.svg)](https://modelcontextprotocol.io/)
[![Platforms](https://img.shields.io/badge/Platforms-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey.svg)](#)

**Let your primary AI IDE lead, while the models in your local [OpenCode CLI](https://opencode.ai) subscription execute the work in parallel.**

`opencode-workers-mcp` is a **zero-dependency, asynchronous task-based MCP server** (bundled with a Lead orchestration `SKILL.md`) that turns your local OpenCode CLI models into fast, non-blocking, stateful worker agents—usable from **Antigravity**, **Claude Code**, **Cursor**, **VS Code (Copilot)**, **Windsurf**, **Cline / Roo Code**, **Zed**, or any standard stdio MCP client.

[Architecture](#architecture) • [Benchmarks](#benchmarks-direct-cli-vs-opencode-workers-mcp) • [Tools](#mcp-tool-reference) • [IDE Setup](#ide-setup) • [Lead Skill](#lead-orchestration-skill-skills-over-mcp) • [Security](#security--privacy)

---

## Architecture

Inspired by the **Skills over MCP + Async Tasks + Safety Gate** orchestration pattern:

```mermaid
flowchart LR
    Lead["Lead Agent / IDE\n(Antigravity, Claude Code, Cursor, VS Code)"]
    MCP["opencode-workers-mcp\n(Zero-dep Node.js stdio MCP)"]
    Svc["Warm opencode service\n(Background Daemon)"]
    W1["Worker 1\n(worktree: feat-api)"]
    W2["Worker 2\n(worktree: feat-ui)"]
    W3["Worker 3\n(read-only code review)"]

    Lead <-->|"JSON-RPC 2.0 (stdio)\n~27 ms async dispatch"| MCP
    MCP -->|"ensure_running + task registry"| Svc
    Svc --> W1
    Svc --> W2
    Svc --> W3
```

### Why Use This Instead of Raw Shell `opencode run`?

| Capability | Raw Shell `opencode run` | `opencode-workers-mcp` |
| :--- | :--- | :--- |
| **Execution model** | Synchronous — blocks the Lead until completion | **Async Tasks** — returns `task_id` in ~10 ms |
| **Parallelism** | Sequential unless manually scripted per OS | **Native fan-out** across multiple workers & `worktree`s |
| **Cold-start overhead** | High with `--standalone` (~3.8s+ per call) | **Auto-warmed** `opencode service` daemon |
| **Output parsing** | Fragile shell quoting & raw NDJSON parsing | **Structured JSON** (`output`, `session_id`, `tokens`, `tool_events`) |
| **Windows reliability** | Prone to non-TTY `stdin` hangs & cmd escaping | **Direct binary spawn** with closed `stdin` (no shell wrapper) |
| **Multi-turn revisions** | Manual session ID extraction | **First-class `session_id`** continuation with ~96% prompt cache hits |

---

## Benchmarks: Direct CLI vs `opencode-workers-mcp`

All benchmarks were executed live on a real OpenCode subscription using the reproducible script in [`benchmarks/run.mjs`](benchmarks/run.mjs) (raw JSON output saved in [`benchmarks/latest-results.json`](benchmarks/latest-results.json)).

### Test Environment
- **Platform:** Windows 11 (`win32 x64`)
- **Runtime:** Node.js `v24.19.0`
- **OpenCode CLI:** `v2.4.1` (background service on `127.0.0.1`)
- **Model:** `opencode-go/deepseek-v4.1-flash`
- **Date:** `2026-11-28`

### Summary Results

| Benchmark Scenario | Direct CLI (`--standalone`) | Direct CLI (warm service) | `opencode-workers-mcp` (Async Tasks) | Measured Gain |
| :--- | :---: | :---: | :---: | :--- |
| **1. Single Task Latency** | 3,756 ms | 2,833 ms | **1,673 ms** | **2.24× faster** than cold CLI (**1.69×** vs warm CLI) |
| **2. 3-Task Fan-Out (Total Wall-Clock)** | 10,914 ms | 4,700 ms | **1,997 ms** | **5.47× faster** than cold CLI (**2.35×** vs warm sequential) |
| **3. Lead Blocking Time (Dispatch 3 Tasks)** | 10,914 ms | 4,700 ms | **27 ms** | **404× less blocking** (non-blocking async dispatch) |
| **4. Multi-Turn Revision (`session_id`)** | — | — | **1,130 ms** | **7,552 cached** vs **294 new** input tokens (**96.2% cache hit**) |

### Visual Comparison (3-Task Fan-Out Wall-Clock Time)

```text
Direct CLI (--standalone, seq)  ████████████████████████████████████████  10,914 ms
Direct CLI (warm service, seq)  █████████████████                          4,700 ms
opencode-workers-mcp (parallel) ███████                                    1,997 ms  (5.47x faster)
Lead dispatch blocking time     ▏                                             27 ms  (non-blocking)
```

### Detailed Analysis: Where the Gains Come From

1. **Eliminating Cold-Start Overhead (`3,756 ms` → `1,673 ms`):**
   Running `opencode run --standalone` boots and tears down a private server on every single invocation. `opencode-workers-mcp` checks and caches `opencode service` health (starting it once automatically if stopped), cutting single-task latency by **55%**.

2. **Non-Blocking Lead Orchestration (`10,914 ms` → `27 ms` dispatch):**
   With `opencode_start_task(..., wait_seconds: 0)`, dispatching three independent worker tasks blocks the Lead agent for only **27 ms total** (~9 ms per worker). While workers run in the background, the Lead can continue planning, reading files, or inspecting diffs—and never hits single-tool-call timeouts on long coding jobs.

3. **Near-Linear Parallel Scaling (`4,700 ms` → `1,997 ms`):**
   Even when the OpenCode background service is already warm, running three tasks sequentially via CLI takes `4,700 ms`. Fanning them out concurrently through MCP finishes all three in `1,997 ms`—nearly the same wall-clock time as a single task.

4. **Stateful Iteration & Prompt Cache Efficiency (`1,130 ms`, 96.2% cache hit):**
   Passing the returned `session_id` into a follow-up `opencode_start_task` preserves the worker's full conversation state. In Benchmark 3:
   - **Turn 1:** `2,879 ms` (initialized context)
   - **Turn 2 (same `session_id`):** `1,130 ms` (**2.55× faster**), reading **7,552 cached input tokens** and only **294 uncached input tokens**.

> **Benchmark Caveats & Transparency:**
> - Short deterministic prompts intentionally isolate **orchestration, process startup, and dispatch overhead**. On real multi-file coding tasks (30–180 seconds each), parallel fan-out and timeout avoidance provide an even larger practical win.
> - OpenCode loads its full coding-agent system prompt (~4.8k input tokens on Turn 1, heavily cached on subsequent turns). This makes `opencode-workers-mcp` ideal for **agentic coding, refactoring, code review, and multi-step research**, rather than trivial single-word completions.

### Reproduce the Benchmarks

```bash
npm run bench

# Or benchmark any other model in your OpenCode subscription:
BENCH_MODEL=opencode/claude-fable-5-2 npm run bench
```

---

## Prerequisites

- **Node.js 18+** (uses only built-in `node:*` modules — zero `npm install` needed)
- **OpenCode CLI** installed and authenticated (`opencode auth list` / `opencode models`)

---

## MCP Tool Reference

| Tool | Description | Key Parameters |
| :--- | :--- | :--- |
| `opencode_service_status` | Checks whether the local `opencode service` daemon is running. | `ensure_running?: boolean` |
| `opencode_list_models` | Lists available models from `opencode models` (cached 60s). | `filter?: string`, `refresh?: boolean` |
| `opencode_start_task` | Starts an async OpenCode worker task and returns `task_id`. | `prompt`, `model`, `cwd?`, `session_id?`, `worktree?`, `auto_approve?`, `archived?`, `wait_seconds?` |
| `opencode_get_task` | Retrieves task status, output, `session_id`, token usage, and tool events. | `task_id`, `wait_seconds?` (0–30s) |
| `opencode_list_tasks` | Lists all worker tasks started in the current MCP session. | `status?: "running" \| "completed" \| "failed" \| "cancelled"` |
| `opencode_cancel_task` | Cleanly terminates a running worker process tree. | `task_id` |

### Example Workflow (JSON Payloads)

**1. Fan out a task asynchronously (`opencode_start_task`):**
```json
{
  "prompt": "Review src/auth.ts for race conditions and return a concise checklist.",
  "model": "opencode/claude-fable-5-2",
  "cwd": "/path/to/repo",
  "auto_approve": false,
  "wait_seconds": 0
}
```
Returns immediately (~10 ms):
```json
{
  "task_id": "oc_5f160532",
  "status": "running",
  "model": "opencode/claude-fable-5-2"
}
```

**2. Collect the result (`opencode_get_task`):**
```json
{
  "task_id": "oc_5f160532",
  "wait_seconds": 25
}
```
Returns structured output + `session_id` + token metrics:
```json
{
  "task_id": "oc_5f160532",
  "status": "completed",
  "session_id": "ses_dde8c6432ffef93UhQeXdYOt34",
  "elapsed_ms": 1673,
  "tokens": { "input": 4798, "output": 142, "cache": { "read": 2816, "write": 0 } },
  "tool_events": [{ "tool": "read", "status": "completed" }],
  "output": "..."
}
```

**3. Send review feedback to the same worker (`opencode_start_task` with `session_id`):**
```json
{
  "prompt": "Fix item #2 and add a unit test in tests/auth.test.ts.",
  "model": "opencode/claude-fable-5-2",
  "session_id": "ses_dde8c6432ffef93UhQeXdYOt34",
  "worktree": "fix-auth-race",
  "auto_approve": true
}
```

---

## IDE Setup

Clone the repository and run the smoke test:

```bash
git clone https://github.com/cancakmk/opencode-workers-mcp.git
cd opencode-workers-mcp
npm test
# Optional live check against your local OpenCode installation:
LIVE_TEST=1 npm test
```

### Antigravity / Cursor / Windsurf / Cline / Roo Code
Add to `mcp_config.json` (or `.cursor/mcp.json`):
```json
{
  "mcpServers": {
    "opencode-workers": {
      "command": "node",
      "args": ["/absolute/path/to/opencode-workers-mcp/server/index.mjs"]
    }
  }
}
```

### Claude Code
```bash
claude mcp add opencode-workers -- node /absolute/path/to/opencode-workers-mcp/server/index.mjs
```

### VS Code (GitHub Copilot MCP)
Add to `.vscode/mcp.json`:
```json
{
  "servers": {
    "opencode-workers": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/opencode-workers-mcp/server/index.mjs"]
    }
  }
}
```

---

## Lead Orchestration Skill (Skills over MCP)

This repository includes [`skills/opencode-lead/SKILL.md`](skills/opencode-lead/SKILL.md), a portable Agent Skill playbook that teaches your Lead agent:

1. **Plan & decompose** tasks with explicit file paths and acceptance criteria before delegating.
2. **Route by model tier** — fast/flash models for routine tasks, flagship models for complex architecture and reviews.
3. **Isolate parallel edits** — always assign distinct `worktree` names when multiple workers modify the same git repository.
4. **Gate risky actions** — keep `auto_approve: false` for read-only analysis; ask for confirmation before mutating active branches.
5. **Iterate via `session_id`** — inspect `git diff` and test results as Lead, then send targeted feedback to the same worker session.

Copy `skills/opencode-lead/` into your IDE's skills directory (e.g. `~/.gemini/config/skills/` for Antigravity, `.claude/skills/` for Claude Code, or `.cursor/skills/` for Cursor).

---

## Configuration & Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `OPENCODE_BIN` | Auto-detected | Explicit path to the `opencode` / `opencode.exe` binary. |
| `OPENCODE_WORKERS_TASKS_DIR` | `~/.opencode-workers-mcp/tasks` | Directory where task JSON snapshots are persisted (falls back to `os.tmpdir()`). |
| `BENCH_MODEL` | `opencode-go/deepseek-v4.1-flash` | Model used by `npm run bench`. |

---

## Security & Privacy

- **Zero credentials stored:** Never reads, stores, or transmits API keys. All model calls execute strictly through your locally authenticated `opencode` CLI.
- **Safe by default:** `auto_approve` defaults to `false` so workers cannot silently execute arbitrary commands or edits unless explicitly enabled.
- **Clean local state:** Scripted sessions default to `archived: true` so they don't clutter your interactive OpenCode history.

## License

[MIT](LICENSE)
