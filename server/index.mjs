#!/usr/bin/env node
/**
 * opencode-workers-mcp
 * Zero-dependency Node.js ESM MCP server (JSON-RPC 2.0 over stdio)
 *
 * Implements an async Tasks-first delegation layer over the local OpenCode CLI:
 *   - opencode_service_status
 *   - opencode_list_models
 *   - opencode_start_task
 *   - opencode_get_task
 *   - opencode_list_tasks
 *   - opencode_cancel_task
 */

import { spawn, execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const SERVER_INFO = {
  name: "opencode-workers-mcp",
  version: "1.0.0",
};

function resolveTasksDir() {
  const candidates = [
    process.env.OPENCODE_WORKERS_TASKS_DIR,
    path.join(os.homedir(), ".opencode-workers-mcp", "tasks"),
    path.join(os.tmpdir(), "opencode-workers-mcp-tasks"),
  ].filter(Boolean);

  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    } catch {
      // Try next candidate
    }
  }
  return null;
}

const TASKS_DIR = resolveTasksDir();

function resolveOpenCodeBin() {
  if (process.env.OPENCODE_BIN && fs.existsSync(process.env.OPENCODE_BIN)) {
    return process.env.OPENCODE_BIN;
  }
  if (process.platform === "win32" && process.env.APPDATA) {
    const candidate = path.join(
      process.env.APPDATA,
      "npm",
      "node_modules",
      "@opencode",
      "cli",
      "bin",
      "opencode.exe"
    );
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return process.platform === "win32" ? "opencode.exe" : "opencode";
}

const OPENCODE_BIN = resolveOpenCodeBin();

function execOpenCode(args, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    execFile(
      OPENCODE_BIN,
      args,
      {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`${err.message}\n${stderr || ""}`.trim()));
          return;
        }
        resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
      }
    );
  });
}

// Service health cache (avoids checking before every single task)
let lastServiceOkAt = 0;
let serviceUrlCache = null;

async function checkServiceStatus(ensureRunning = false) {
  try {
    const { stdout } = await execOpenCode(["service", "status"], 10000);
    if (stdout && stdout.toLowerCase() !== "stopped") {
      lastServiceOkAt = Date.now();
      serviceUrlCache = stdout;
      return { running: true, url: stdout };
    }
  } catch {
    // Fall through to start if requested
  }

  if (!ensureRunning) {
    return { running: false, url: null };
  }

  const { stdout } = await execOpenCode(["service", "start"], 20000);
  lastServiceOkAt = Date.now();
  serviceUrlCache = stdout;
  return { running: true, url: stdout, startedNow: true };
}

async function ensureServiceWarm() {
  if (Date.now() - lastServiceOkAt < 30_000 && serviceUrlCache) {
    return serviceUrlCache;
  }
  const res = await checkServiceStatus(true);
  return res.url;
}

// Model list cache
let modelsCache = { at: 0, list: [] };

async function listModels(filter = "", refresh = false) {
  if (refresh || Date.now() - modelsCache.at > 60_000 || modelsCache.list.length === 0) {
    const { stdout } = await execOpenCode(["models"], 15000);
    modelsCache = {
      at: Date.now(),
      list: stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean),
    };
  }
  const q = (filter || "").trim().toLowerCase();
  const filtered = q
    ? modelsCache.list.filter((m) => m.toLowerCase().includes(q))
    : modelsCache.list;
  return {
    total: modelsCache.list.length,
    returned: filtered.length,
    models: filtered,
  };
}

// In-memory task registry
const tasks = new Map();

function persistTask(task) {
  if (!TASKS_DIR) return;
  const snapshot = formatTask(task, true);
  try {
    fs.writeFileSync(
      path.join(TASKS_DIR, `${task.id}.json`),
      JSON.stringify(snapshot, null, 2),
      "utf8"
    );
  } catch {
    // Non-fatal
  }
}

function formatTask(task, includeRawErrors = false) {
  const now = Date.now();
  const elapsedMs = (task.finishedAt || now) - task.startedAt;
  const result = {
    task_id: task.id,
    status: task.status,
    model: task.model,
    cwd: task.cwd,
    worktree: task.worktree || null,
    session_id: task.sessionId || null,
    elapsed_ms: elapsedMs,
    tokens: task.tokens,
    cost: task.cost,
    tool_events: task.toolEvents,
    output: task.textParts.join(""),
  };
  if (task.error) {
    result.error = task.error;
  }
  if (includeRawErrors && task.stderr) {
    result.stderr = task.stderr;
  }
  return result;
}

function waitForTask(task, waitSeconds) {
  const clamped = Math.max(0, Math.min(30, Number(waitSeconds) || 0));
  if (clamped <= 0 || task.status !== "running") {
    return Promise.resolve();
  }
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

async function startTask(params) {
  const prompt = String(params.prompt || "").trim();
  const model = String(params.model || "").trim();
  if (!prompt) throw new Error("'prompt' is required.");
  if (!model) throw new Error("'model' is required (e.g. 'opencode-go/deepseek-v4.1-flash').");

  const cwd = params.cwd ? path.resolve(String(params.cwd)) : process.cwd();
  if (!fs.existsSync(cwd)) {
    throw new Error(`Working directory does not exist: ${cwd}`);
  }

  await ensureServiceWarm();

  const id = `oc_${crypto.randomBytes(4).toString("hex")}`;
  const args = ["run", "--format", "json", "-m", model];

  if (params.archived !== false) {
    args.push("--archived");
  }
  if (params.session_id) {
    args.push("--session", String(params.session_id));
  }
  if (params.worktree) {
    args.push("--worktree", String(params.worktree));
  }
  if (params.auto_approve === true) {
    args.push("--auto");
  }
  if (params.title) {
    args.push("--title", String(params.title));
  }
  args.push(prompt);

  const child = spawn(OPENCODE_BIN, args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  const task = {
    id,
    status: "running",
    model,
    cwd,
    worktree: params.worktree ? String(params.worktree) : null,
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

  let stdoutBuf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk;
    let idx;
    while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      try {
        const ev = JSON.parse(line);
        if (ev.sessionID && !task.sessionId) {
          task.sessionId = ev.sessionID;
        }
        if (ev.type === "text" && ev.part?.text) {
          task.textParts.push(ev.part.text);
        } else if (ev.type === "tool_use" || ev.type === "tool" || ev.part?.type === "tool") {
          const toolName = ev.part?.tool || ev.part?.name || ev.tool || "tool";
          const toolStatus = ev.part?.state?.status || ev.status || "called";
          task.toolEvents.push({ tool: toolName, status: toolStatus });
        } else if (ev.type === "step_finish" && ev.part) {
          if (ev.part.tokens) task.tokens = ev.part.tokens;
          if (typeof ev.part.cost === "number") task.cost += ev.part.cost;
        } else if (ev.type === "error") {
          task.error = ev.error?.message || JSON.stringify(ev.error || ev);
        }
      } catch {
        // Ignore non-JSON lines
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
    if (errMsg && !task.error) {
      task.error = errMsg;
    }
    persistTask(task);
    for (const w of task.waiters) w();
    task.waiters.clear();
  };

  child.on("error", (err) => {
    finish("failed", `Failed to spawn opencode: ${err.message}`);
  });

  child.on("close", (code) => {
    if (task.status === "cancelled") {
      task.finishedAt = task.finishedAt || Date.now();
      persistTask(task);
      for (const w of task.waiters) w();
      task.waiters.clear();
      return;
    }
    if (code === 0 && !task.error) {
      finish("completed");
    } else {
      finish(
        "failed",
        task.error || `opencode exited with code ${code}${task.stderr ? `: ${task.stderr.trim()}` : ""}`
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
  if (!task) {
    throw new Error(`Unknown task_id: ${id}`);
  }
  if (params.wait_seconds) {
    await waitForTask(task, params.wait_seconds);
  }
  return formatTask(task);
}

function listTasks(params) {
  const statusFilter = params?.status ? String(params.status).trim().toLowerCase() : "";
  const items = [];
  for (const task of tasks.values()) {
    if (statusFilter && task.status !== statusFilter) continue;
    items.push({
      task_id: task.id,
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
  if (!task) {
    throw new Error(`Unknown task_id: ${id}`);
  }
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
      } catch {
        // Ignore
      }
    }
  }
  persistTask(task);
  for (const w of task.waiters) w();
  task.waiters.clear();
  return { task_id: id, status: "cancelled" };
}

// MCP Tool definitions
const TOOLS = [
  {
    name: "opencode_service_status",
    description:
      "Check whether the local OpenCode background service is running. Pass ensure_running=true to start it if stopped (eliminates cold-start latency).",
    inputSchema: {
      type: "object",
      properties: {
        ensure_running: {
          type: "boolean",
          description: "Start the OpenCode background service if it is currently stopped.",
          default: false,
        },
      },
    },
  },
  {
    name: "opencode_list_models",
    description:
      "List available models in the user's local OpenCode CLI subscription (cached 60s). Use filter to narrow by provider or model name.",
    inputSchema: {
      type: "object",
      properties: {
        filter: {
          type: "string",
          description: "Optional case-insensitive substring filter (e.g. 'claude', 'deepseek', 'free', 'opencode-go').",
        },
        refresh: {
          type: "boolean",
          description: "Bypass the 60s cache and query opencode models fresh.",
          default: false,
        },
      },
    },
  },
  {
    name: "opencode_start_task",
    description:
      "Start an asynchronous OpenCode worker task using a model from the user's OpenCode subscription. Returns a durable task_id immediately (or waits up to wait_seconds if specified). Supports session continuation (session_id) and parallel git isolation (worktree).",
    inputSchema: {
      type: "object",
      required: ["prompt", "model"],
      properties: {
        prompt: {
          type: "string",
          description: "Clear, self-contained task instruction for the OpenCode worker.",
        },
        model: {
          type: "string",
          description: "Model in provider/model format (e.g. 'opencode-go/deepseek-v4.1-flash', 'opencode/claude-fable-5-2').",
        },
        cwd: {
          type: "string",
          description: "Absolute working directory for the worker. Defaults to the server cwd.",
        },
        session_id: {
          type: "string",
          description: "Optional OpenCode session_id from a previous task to continue the same worker conversation with feedback.",
        },
        worktree: {
          type: "string",
          description: "Optional git worktree name to isolate parallel file edits.",
        },
        auto_approve: {
          type: "boolean",
          description: "Pass --auto to auto-approve non-denied permissions. Keep false for read-only analysis; set true only when edits/commands are approved.",
          default: false,
        },
        archived: {
          type: "boolean",
          description: "Keep the session archived out of interactive OpenCode session lists (default true).",
          default: true,
        },
        title: {
          type: "string",
          description: "Optional short title for the OpenCode session.",
        },
        wait_seconds: {
          type: "number",
          description: "Optional seconds (0-30) to wait before returning. Use 0 for pure async fan-out; 10-25 for quick tasks.",
          default: 0,
        },
      },
    },
  },
  {
    name: "opencode_get_task",
    description:
      "Get the status, session_id, token usage, tool events, and output of an OpenCode worker task. Optionally wait up to wait_seconds (max 30) for completion.",
    inputSchema: {
      type: "object",
      required: ["task_id"],
      properties: {
        task_id: {
          type: "string",
          description: "Task ID returned by opencode_start_task.",
        },
        wait_seconds: {
          type: "number",
          description: "Optional seconds (0-30) to wait for the task to finish before returning.",
          default: 0,
        },
      },
    },
  },
  {
    name: "opencode_list_tasks",
    description: "List all OpenCode worker tasks started in this session.",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["running", "completed", "failed", "cancelled"],
          description: "Optional status filter.",
        },
      },
    },
  },
  {
    name: "opencode_cancel_task",
    description: "Cancel and terminate a running OpenCode worker task.",
    inputSchema: {
      type: "object",
      required: ["task_id"],
      properties: {
        task_id: {
          type: "string",
          description: "Task ID to cancel.",
        },
      },
    },
  },
];

// JSON-RPC 2.0 over stdio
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

  // Notifications have no id
  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === "initialize") {
      sendResult(id, {
        protocolVersion: params?.protocolVersion || "2025-03-26",
        capabilities: {
          tools: {},
        },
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
        case "opencode_service_status":
          data = await checkServiceStatus(Boolean(args.ensure_running));
          break;
        case "opencode_list_models":
          data = await listModels(args.filter, Boolean(args.refresh));
          break;
        case "opencode_start_task":
          data = await startTask(args);
          break;
        case "opencode_get_task":
          data = await getTask(args);
          break;
        case "opencode_list_tasks":
          data = listTasks(args);
          break;
        case "opencode_cancel_task":
          data = cancelTask(args);
          break;
        default:
          sendError(id, -32601, `Unknown tool: ${toolName}`);
          return;
      }

      sendResult(id, {
        content: [
          {
            type: "text",
            text: JSON.stringify(data, null, 2),
          },
        ],
      });
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    if (method === "tools/call") {
      sendResult(id, {
        isError: true,
        content: [
          {
            type: "text",
            text: `Error: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
      });
    } else {
      sendError(id, -32603, err instanceof Error ? err.message : String(err));
    }
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const msg = JSON.parse(trimmed);
    handleRequest(msg);
  } catch (err) {
    sendError(null, -32700, `Parse error: ${err.message}`);
  }
});
