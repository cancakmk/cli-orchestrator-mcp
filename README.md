# opencode-workers-mcp

A **zero-dependency, async task-based MCP server** (plus an optional `SKILL.md` playbook) that lets **any MCP-compatible AI IDE or coding agent** act as the **Lead** while delegating coding, refactoring, review, and research work to models in your local [OpenCode CLI](https://opencode.ai) subscription.

Works with **Antigravity**, **Claude Code**, **Cursor**, **VS Code (Copilot MCP)**, **Windsurf**, **Cline / Roo Code**, **Zed**, and any standard stdio MCP client.

## Why This Architecture?

Inspired by the **Skills over MCP + Async Tasks** workflow:
- **Zero cold-start latency:** Keeps `opencode service` warm in the background instead of booting a standalone server on every call.
- **True async Tasks:** `opencode_start_task` returns a `task_id` immediately (~10 ms) so your Lead agent can fan out multiple workers in parallel without blocking or timing out.
- **Parallel git isolation:** Pass `worktree` per worker so concurrent edits never collide.
- **Stateful iteration:** Reuse `session_id` to send review feedback to the same worker without losing context.
- **Windows-safe & zero dependencies:** Pure Node.js ESM (`>= 18`); spawns `opencode` directly with closed `stdin` (no shell-escaping bugs or non-TTY hangs).

## Prerequisites

- **Node.js 18+**
- **OpenCode CLI** installed and authenticated (`opencode auth list` / `opencode models`)

## Available MCP Tools

| Tool | Description |
| :--- | :--- |
| `opencode_service_status` | Check the local OpenCode background service (optionally start it with `ensure_running: true`). |
| `opencode_list_models` | List available models in your OpenCode subscription (cached 60s, supports substring `filter`). |
| `opencode_start_task` | Start an async worker task (`prompt`, `model`, optional `cwd`, `session_id`, `worktree`, `auto_approve`, `wait_seconds`). |
| `opencode_get_task` | Retrieve task status, output, `session_id`, token usage, and tool events (supports `wait_seconds` up to 30s). |
| `opencode_list_tasks` | List all tasks started in the current MCP session. |
| `opencode_cancel_task` | Terminate a running worker task. |

## Quick Setup

Clone the repository:

```bash
git clone https://github.com/cancakmk/opencode-workers-mcp.git
cd opencode-workers-mcp
npm test
```

*(Run `LIVE_TEST=1 npm test` to also verify your local `opencode service` and `opencode models`.)*

### IDE Configuration

Point your IDE's MCP config to `server/index.mjs`:

#### Antigravity / Cursor / Windsurf / Cline (`mcp_config.json` or `.cursor/mcp.json`)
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

#### Claude Code
```bash
claude mcp add opencode-workers -- node /absolute/path/to/opencode-workers-mcp/server/index.mjs
```

#### VS Code (`.vscode/mcp.json`)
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

## Optional: Lead Orchestration Skill

Copy `skills/opencode-lead/SKILL.md` into your agent's skills directory (e.g., Antigravity, Claude Code, or Cursor) to teach your Lead agent model-tier selection, parallel `worktree` isolation, `session_id` iteration, and confirmation gates.

## Benchmarks: Direct CLI vs `opencode-workers-mcp`

Measured on Windows x64 (`Node v24.19.0`, `opencode-go/deepseek-v4.1-flash`) using `npm run bench` ([benchmarks/run.mjs](benchmarks/run.mjs)):

| Scenario | Direct CLI (`--standalone`) | Direct CLI (warm service) | `opencode-workers-mcp` (Async Tasks) | Gain |
| :--- | :---: | :---: | :---: | :--- |
| **Single task** | 3,756 ms | 2,833 ms | **1,673 ms** | **2.24× faster** than cold CLI |
| **3-task fan-out (total wall-clock)** | 10,914 ms | 4,700 ms | **1,997 ms** | **5.47× faster** than cold CLI / **2.35×** vs warm sequential |
| **Lead blocking time (dispatch 3 tasks)** | 10,914 ms | 4,700 ms | **27 ms** | Non-blocking async dispatch |
| **Multi-turn revision (`session_id`)** | — | — | **1,130 ms** | 7,552 cached vs 294 new input tokens (~96% cache hit) |

Run the benchmark yourself on any model in your subscription:

```bash
npm run bench
# or specify a model:
BENCH_MODEL=opencode/claude-fable-5-2 npm run bench
```

## Environment Variables

| Variable | Description |
| :--- | :--- |
| `OPENCODE_BIN` | Optional explicit path to the `opencode` / `opencode.exe` binary. |
| `OPENCODE_WORKERS_TASKS_DIR` | Optional directory for persisted task JSON logs (defaults to `~/.opencode-workers-mcp/tasks`). |

## License

MIT
