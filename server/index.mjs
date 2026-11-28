#!/usr/bin/env node
/**
 * cli-orchestrator-mcp (v2.0.0 — Universal Multi-CLI Async Orchestrator)
 * Zero-dependency Node.js ESM MCP server (JSON-RPC 2.0 over stdio)
 *
 * Lets ANY MCP-compatible AI IDE act as Lead and orchestrate multiple
 * local CLI coding agents in parallel:
 *   opencode | antigravity (agy) | claude-code | gemini-cli | codex | cursor | aider
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { getAdapter, listProviders } from "./adapters/index.mjs";
import { execCmd } from "./adapters/utils.mjs";

const SERVER_INFO = {
  name: "cli-orchestrator-mcp",
  version: "2.0.0",
};

function resolveTasksDir() {
  const candidates = [
    process.env.CLI_ORCHESTRATOR_TASKS_DIR,
    path.join(os.homedir(), ".cli-orchestrator-mcp", "tasks"),
    path.join(os.tmpdir(), "cli-orchestrator-mcp-tasks"),
  ].filter(Boolean);

  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    } catch {}
  }
  return null;
}

const TASKS_DIR = resolveTasksDir();
const tasks = new Map();

function persistTask(task) {
  if (!TASKS_DIR) return;
  try {
    fs.writeFileSync(
      path.join(TASKS_DIR, `${task.id}.json`),
      JSON.stringify(formatTask(task, true), null, 2),
      "utf8"
    );
  } catch {}
}

function formatTask(task, includeRawErrors = false) {
  const now = Date.now();
  const result = {
    task_id: task.id,
    provider: task.provider,
    status: task.status,
    model: task.model || null,
    cwd: task.cwd,
    worktree: task.worktree || null,
    session_id: task.sessionId || null,
    elapsed_ms: (task.finishedAt || now) - task.startedAt,
    tokens: task.tokens,
    cost: task.cost,
    tool_events: task.toolEvents,
    output: task.textParts.join(""),
  };
  if (task.error) result.error = task.error;
  if (includeRawErrors && task.stderr) result.stderr = task.stderr;
  return result;
}

function waitForTask(task, waitSeconds) {
  const clamped = Math.max(0, Math.min(60, Number(waitSeconds) || 0));
  if (clamped <= 0 || task.status !== "running") return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const onDone = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      task.waiters.delete(onDone);
      resolve();
    }, clamped * 1000);
    task.waiters.add(onDone);
  });
}

async function ensureGitWorktree(baseCwd, worktreeName) {
  const safeName = worktreeName.replace(/[^a-zA-Z0-9._-]/g, "-");
  const { stdout: topLevel } = await execCmd("git", ["rev-parse", "--show-toplevel"], {
    cwd: baseCwd,
    timeoutMs: 10000,
  });
  const wtRoot = path.join(path.dirname(topLevel), `.worktrees-${path.basename(topLevel)}`);
  const wtPath = path.join(wtRoot, safeName);
  if (fs.existsSync(wtPath)) {
    return wtPath;
  }
  fs.mkdirSync(wtRoot, { recursive: true });
  const branchName = `worker/${safeName}`;
  try {
    await execCmd("git", ["worktree", "add", "-b", branchName, wtPath], {
      cwd: topLevel,
      timeoutMs: 15000,
    });
  } catch {
    await execCmd("git", ["worktree", "add", wtPath, branchName], {
      cwd: topLevel,
      timeoutMs: 15000,
    });
  }
  return wtPath;
}

async function startTask(params) {
  const provider = String(params.provider || "").trim();
  if (!provider) {
    throw new Error("'provider' is required. Call worker_list_providers to see installed CLIs.");
  }
  const adapter = getAdapter(provider);

  const prompt = String(params.prompt || "").trim();
  if (!prompt) throw new Error("'prompt' is required.");

  const model = params.model ? String(params.model).trim() : null;
  if (adapter.id === "opencode" && !model) {
    throw new Error("'model' is required for provider 'opencode' (e.g. 'opencode-go/deepseek-v4.1-flash').");
  }

  let cwd = params.cwd ? path.resolve(String(params.cwd)) : process.cwd();
  if (!fs.existsSync(cwd)) {
    throw new Error(`Working directory does not exist: ${cwd}`);
  }

  const requestedWorktree = params.worktree ? String(params.worktree).trim() : null;
  let nativeWorktree = null;
  if (requestedWorktree) {
    if (adapter.supportsNativeWorktree) {
      nativeWorktree = requestedWorktree;
    } else {
      cwd = await ensureGitWorktree(cwd, requestedWorktree);
    }
  }

  if (typeof adapter.beforeRun === "function") {
    await adapter.beforeRun();
  }

  const spec = adapter.buildSpawnSpec({
    prompt,
    model,
    sessionId: params.session_id ? String(params.session_id) : null,
    worktree: nativeWorktree,
    autoApprove: params.auto_approve === true,
    archived: params.archived !== false,
    title: params.title ? String(params.title) : null,
  });

  const id = `wk_${crypto.randomBytes(4).toString("hex")}`;
  const child = spawn(spec.command, spec.args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  const task = {
    id,
    provider: adapter.id,
    status: "running",
    model,
    cwd,
    worktree: requestedWorktree,
    promptPreview: prompt.slice(0, 140),
    sessionId: params.session_id ? String(params.session_id) : null,
    startedAt: Date.now(),
    finishedAt: null,
    textParts: [],
    toolEvents: [],
    tokens: null,
    cost: 0,
    stderr: "",
    error: null,
    child,
    waiters: new Set(),
  };

  tasks.set(id, task);

  let rawStdout = "";
  let lineBuf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    rawStdout += chunk;
    if (typeof adapter.parseStreamLine === "function") {
      lineBuf += chunk;
      let idx;
      while ((idx = lineBuf.indexOf("\n")) !== -1) {
        const line = lineBuf.slice(0, idx).trim();
        lineBuf = lineBuf.slice(idx + 1);
        if (line) adapter.parseStreamLine(line, task);
      }
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    task.stderr += chunk;
  });

  const finish = (status, errMsg = null) => {
    if (task.status !== "running") return;
    task.status = status;
    task.finishedAt = Date.now();
    if (errMsg && !task.error) task.error = errMsg;
    persistTask(task);
    for (const w of task.waiters) w();
    task.waiters.clear();
  };

  child.on("error", (err) => {
    finish("failed", `Failed to spawn ${adapter.id}: ${err.message}`);
  });

  child.on("close", (code) => {
    if (task.status === "cancelled") {
      task.finishedAt = task.finishedAt || Date.now();
      persistTask(task);
      for (const w of task.waiters) w();
      task.waiters.clear();
      return;
    }
    if (typeof adapter.parseStreamLine === "function" && lineBuf.trim()) {
      adapter.parseStreamLine(lineBuf.trim(), task);
    }
    if (typeof adapter.parseFinalStdout === "function") {
      adapter.parseFinalStdout(rawStdout, task);
    }
    if (code === 0 && !task.error) {
      finish("completed");
    } else {
      finish(
        "failed",
        task.error || `${adapter.id} exited with code ${code}${task.stderr ? `: ${task.stderr.trim()}` : ""}`
      );
    }
  });

  persistTask(task);

  if (params.wait_seconds) {
    await waitForTask(task, params.wait_seconds);
  }

  return formatTask(task);
}

async function getTask(params) {
  const id = String(params.task_id || "").trim();
  const task = tasks.get(id);
  if (!task) throw new Error(`Unknown task_id: ${id}`);
  if (params.wait_seconds) {
    await waitForTask(task, params.wait_seconds);
  }
  return formatTask(task);
}

function listTasks(params) {
  const statusFilter = params?.status ? String(params.status).trim().toLowerCase() : "";
  const providerFilter = params?.provider ? String(params.provider).trim().toLowerCase() : "";
  const items = [];
  for (const task of tasks.values()) {
    if (statusFilter && task.status !== statusFilter) continue;
    if (providerFilter && task.provider !== providerFilter) continue;
    items.push({
      task_id: task.id,
      provider: task.provider,
      status: task.status,
      model: task.model,
      session_id: task.sessionId,
      worktree: task.worktree,
      elapsed_ms: (task.finishedAt || Date.now()) - task.startedAt,
      prompt_preview: task.promptPreview,
    });
  }
  return { count: items.length, tasks: items };
}

function cancelTask(params) {
  const id = String(params.task_id || "").trim();
  const task = tasks.get(id);
  if (!task) throw new Error(`Unknown task_id: ${id}`);
  if (task.status !== "running") {
    return { task_id: id, status: task.status, message: "Task is not running." };
  }
  task.status = "cancelled";
  task.finishedAt = Date.now();
  const pid = task.child?.pid;
  if (pid) {
    if (process.platform === "win32") {
      spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
    } else {
      try {
        task.child.kill("SIGTERM");
      } catch {}
    }
  }
  persistTask(task);
  for (const w of task.waiters) w();
  task.waiters.clear();
  return { task_id: id, status: "cancelled" };
}

const TOOLS = [
  {
    name: "worker_list_providers",
    description:
      "Auto-detect all supported local AI CLI coding agents on this machine (opencode, antigravity, claude-code, gemini-cli, codex, cursor, aider) and report their capabilities.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "worker_service_status",
    description:
      "Check or warm up the background daemon for a provider that uses one (e.g. 'opencode'). Providers without a daemon report ready-on-demand status.",
    inputSchema: {
      type: "object",
      required: ["provider"],
      properties: {
        provider: {
          type: "string",
          enum: ["opencode", "antigravity", "claude-code", "gemini-cli", "codex", "cursor", "aider"],
          description: "Target CLI provider ID.",
        },
        ensure_running: {
          type: "boolean",
          description: "Start the provider's background daemon if applicable and currently stopped.",
          default: false,
        },
      },
    },
  },
  {
    name: "worker_list_models",
    description:
      "List available models for a CLI provider that supports model discovery (e.g. 'opencode', 'antigravity').",
    inputSchema: {
      type: "object",
      required: ["provider"],
      properties: {
        provider: {
          type: "string",
          enum: ["opencode", "antigravity", "claude-code", "gemini-cli", "codex", "cursor", "aider"],
          description: "Provider ID.",
        },
        filter: {
          type: "string",
          description: "Optional case-insensitive substring filter.",
        },
        refresh: {
          type: "boolean",
          description: "Bypass the 60s cache.",
          default: false,
        },
      },
    },
  },
  {
    name: "worker_start_task",
    description:
      "Start an asynchronous worker task on ANY installed AI CLI (opencode, antigravity, claude-code, gemini-cli, codex, cursor, aider). Returns task_id immediately (~10ms) for parallel fan-out, with optional git worktree isolation and session continuation.",
    inputSchema: {
      type: "object",
      required: ["provider", "prompt"],
      properties: {
        provider: {
          type: "string",
          enum: ["opencode", "antigravity", "claude-code", "gemini-cli", "codex", "cursor", "aider"],
          description: "Target CLI worker provider.",
        },
        prompt: {
          type: "string",
          description: "Clear, self-contained task instruction for the worker.",
        },
        model: {
          type: "string",
          description: "Model name/alias for the chosen provider (required for opencode; optional for others).",
        },
        cwd: {
          type: "string",
          description: "Absolute working directory for the worker.",
        },
        session_id: {
          type: "string",
          description: "Optional session/conversation ID from a previous task to continue with review feedback.",
        },
        worktree: {
          type: "string",
          description: "Optional git worktree name to isolate parallel edits across workers.",
        },
        auto_approve: {
          type: "boolean",
          description: "Allow the worker to edit files / run commands without interactive prompts. Keep false for read-only analysis.",
          default: false,
        },
        wait_seconds: {
          type: "number",
          description: "Optional seconds (0-60) to wait before returning. Use 0 for parallel fan-out.",
          default: 0,
        },
      },
    },
  },
  {
    name: "worker_get_task",
    description:
      "Get the status, output, session_id, token usage, and tool events of any worker task. Optionally wait up to wait_seconds (max 60).",
    inputSchema: {
      type: "object",
      required: ["task_id"],
      properties: {
        task_id: { type: "string", description: "Task ID returned by worker_start_task." },
        wait_seconds: { type: "number", description: "Seconds (0-60) to wait for completion.", default: 0 },
      },
    },
  },
  {
    name: "worker_list_tasks",
    description: "List all worker tasks started in this MCP session (across all providers).",
    inputSchema: {
      type: "object",
      properties: {
        provider: { type: "string", description: "Optional provider filter." },
        status: {
          type: "string",
          enum: ["running", "completed", "failed", "cancelled"],
          description: "Optional status filter.",
        },
      },
    },
  },
  {
    name: "worker_cancel_task",
    description: "Cancel and terminate a running worker task.",
    inputSchema: {
      type: "object",
      required: ["task_id"],
      properties: {
        task_id: { type: "string", description: "Task ID to cancel." },
      },
    },
  },
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}
function sendResult(id, result) {
  send({ jsonrpc: "2.0", id, result });
}
function sendError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;

  try {
    if (method === "initialize") {
      sendResult(id, {
        protocolVersion: params?.protocolVersion || "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
      return;
    }
    if (method === "ping") {
      sendResult(id, {});
      return;
    }
    if (method === "tools/list") {
      sendResult(id, { tools: TOOLS });
      return;
    }
    if (method === "tools/call") {
      const toolName = params?.name;
      const args = params?.arguments || {};
      let data;

      switch (toolName) {
        case "worker_list_providers":
          data = { providers: listProviders() };
          break;
        case "worker_service_status": {
          const adapter = getAdapter(args.provider);
          if (typeof adapter.checkService === "function") {
            data = { provider: adapter.id, ...(await adapter.checkService(Boolean(args.ensure_running))) };
          } else {
            const info = adapter.detect();
            data = {
              provider: adapter.id,
              installed: info.installed,
              daemon: false,
              note: `${adapter.displayName} runs on-demand (no background daemon required).`,
            };
          }
          break;
        }
        case "worker_list_models": {
          const adapter = getAdapter(args.provider);
          if (typeof adapter.listModels !== "function") {
            data = {
              provider: adapter.id,
              models: [],
              note: `${adapter.displayName} does not expose a CLI model listing command. Hint: ${adapter.defaultModelHint}`,
            };
          } else {
            data = await adapter.listModels(args.filter, Boolean(args.refresh));
          }
          break;
        }
        case "worker_start_task":
          data = await startTask(args);
          break;
        case "worker_get_task":
          data = await getTask(args);
          break;
        case "worker_list_tasks":
          data = listTasks(args);
          break;
        case "worker_cancel_task":
          data = cancelTask(args);
          break;
        default:
          sendError(id, -32601, `Unknown tool: ${toolName}`);
          return;
      }

      sendResult(id, {
        content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
      });
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    if (method === "tools/call") {
      sendResult(id, {
        isError: true,
        content: [{ type: "text", text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
      });
    } else {
      sendError(id, -32603, err instanceof Error ? err.message : String(err));
    }
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    handleRequest(JSON.parse(trimmed));
  } catch (err) {
    sendError(null, -32700, `Parse error: ${err.message}`);
  }
});
