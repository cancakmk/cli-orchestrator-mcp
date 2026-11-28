#!/usr/bin/env node
/**
 * cli-orchestrator-mcp (v2.1.0 — Universal Multi-CLI Async Orchestrator)
 * Zero-dependency Node.js ESM MCP server (JSON-RPC 2.0 over stdio)
 *
 * Lets ANY MCP-compatible AI IDE act as Lead and orchestrate multiple
 * local CLI coding agents in parallel:
 *   opencode | antigravity (agy) | claude-code | gemini-cli | codex | cursor | aider
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { getAdapter, listProviders, warmUpInstalledDaemons } from "./adapters/index.mjs";
import { execCmd } from "./adapters/utils.mjs";

const SERVER_INFO = {
  name: "cli-orchestrator-mcp",
  version: "2.3.0",
};

const MAX_STDOUT_BYTES = Math.max(64 * 1024, Number(process.env.CLI_ORCHESTRATOR_MAX_STDOUT_BYTES || 4 * 1024 * 1024));
const MAX_STDERR_BYTES = Math.max(16 * 1024, Number(process.env.CLI_ORCHESTRATOR_MAX_STDERR_BYTES || 512 * 1024));

const CURRENT_DEPTH = Math.max(0, Number(process.env.CLI_ORCHESTRATOR_DEPTH || 0) || 0);
const MAX_DEPTH = Math.max(1, Number(process.env.CLI_ORCHESTRATOR_MAX_DEPTH || 1) || 1);
const EXCLUDED_PROVIDERS = new Set(
  String(process.env.CLI_ORCHESTRATOR_EXCLUDE || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
);

let hostProvider = process.env.CLI_ORCHESTRATOR_HOST
  ? String(process.env.CLI_ORCHESTRATOR_HOST).trim().toLowerCase()
  : null;

function detectHostProvider(clientName) {
  const n = String(clientName || "").trim().toLowerCase();
  if (!n) return null;
  if (n.includes("claude")) return "claude-code";
  if (n.includes("antigravity") || n === "agy") return "antigravity";
  if (n.includes("opencode")) return "opencode";
  if (n.includes("cursor")) return "cursor";
  if (n.includes("gemini-cli")) return "gemini-cli";
  if (n.includes("codex")) return "codex";
  if (n.includes("aider")) return "aider";
  return null;
}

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
const worktreeLocks = new Map(); // lockKey -> taskId

function getTaskLogPath(taskId) {
  return TASKS_DIR ? path.join(TASKS_DIR, `${taskId}.json`) : null;
}

function persistTaskAsync(task) {
  const logPath = getTaskLogPath(task.id);
  if (!logPath) return;
  const payload = JSON.stringify(formatTask(task, { includeRawErrors: true }), null, 2);
  void fsp.writeFile(logPath, payload, "utf8").catch(() => {});
}

function formatTask(task, { includeRawErrors = false, maxOutputChars = 0 } = {}) {
  const now = Date.now();
  const fullOutput = task.textParts.join("");
  let output = fullOutput;
  let truncated = false;
  if (maxOutputChars > 0 && fullOutput.length > maxOutputChars) {
    output = fullOutput.slice(0, maxOutputChars) + `\n... [truncated ${fullOutput.length - maxOutputChars} chars]`;
    truncated = true;
  }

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
    output_length: fullOutput.length,
    truncated,
    output,
  };
  if (truncated) {
    result.log_path = getTaskLogPath(task.id);
  }
  if (task.memoryCapped) result.memory_capped = true;
  if (task.error) result.error = task.error;
  if (task.stderr && (task.status === "failed" || task.status === "timed_out" || task.status === "running")) {
    result.stderr_tail = task.stderr.trim().slice(-400);
  }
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

async function waitForTasks(params) {
  const ids = Array.isArray(params.task_ids) ? params.task_ids.map((s) => String(s).trim()).filter(Boolean) : [];
  if (ids.length === 0) throw new Error("'task_ids' must be a non-empty array.");

  const targetTasks = ids.map((id) => {
    const t = tasks.get(id);
    if (!t) throw new Error(`Unknown task_id: ${id}`);
    return t;
  });

  const mode = params.mode === "any" ? "any" : "all";
  const waitSeconds = Math.max(0, Math.min(60, Number(params.wait_seconds ?? 25)));
  const maxOutputChars = Math.max(0, Number(params.max_output_chars) || 0);

  if (waitSeconds > 0) {
    const running = targetTasks.filter((t) => t.status === "running");
    if (running.length > 0) {
      if (mode === "any") {
        // Only wait if none have finished yet
        const alreadyDone = targetTasks.some((t) => t.status !== "running");
        if (!alreadyDone) {
          await Promise.race(running.map((t) => waitForTask(t, waitSeconds)));
        }
      } else {
        await Promise.all(running.map((t) => waitForTask(t, waitSeconds)));
      }
    }
  }

  return {
    mode,
    all_done: targetTasks.every((t) => t.status !== "running"),
    tasks: targetTasks.map((t) => formatTask(t, { maxOutputChars })),
  };
}

function linkWorktreeExtras(topLevel, wtPath, { linkDeps = true, copyEnv = false } = {}) {
  const linked = [];

  if (linkDeps) {
    // Symlink/junction heavy dependency dirs so workers don't waste time re-installing
    for (const dirName of ["node_modules", ".venv"]) {
      const src = path.join(topLevel, dirName);
      const dst = path.join(wtPath, dirName);
      if (fs.existsSync(src) && !fs.existsSync(dst)) {
        try {
          fs.symlinkSync(src, dst, process.platform === "win32" ? "junction" : "dir");
          linked.push(dirName);
        } catch {}
      }
    }
  }

  // Secret isolation: only copy .env files when explicitly opted in (copy_env: true)
  if (copyEnv) {
    for (const envFile of [".env", ".env.local"]) {
      const src = path.join(topLevel, envFile);
      const dst = path.join(wtPath, envFile);
      if (fs.existsSync(src) && !fs.existsSync(dst)) {
        try {
          fs.copyFileSync(src, dst);
          linked.push(envFile);
        } catch {}
      }
    }
  }

  return linked;
}

async function ensureGitWorktree(baseCwd, worktreeName, { linkDeps = true, copyEnv = false } = {}) {
  const safeName = worktreeName.replace(/[^a-zA-Z0-9._-]/g, "-");
  const { stdout: topLevel } = await execCmd("git", ["rev-parse", "--show-toplevel"], {
    cwd: baseCwd,
    timeoutMs: 10000,
  });
  const wtRoot = path.join(path.dirname(topLevel), `.worktrees-${path.basename(topLevel)}`);
  const wtPath = path.join(wtRoot, safeName);
  if (fs.existsSync(wtPath)) {
    linkWorktreeExtras(topLevel, wtPath, { linkDeps, copyEnv });
    return { wtPath, topLevel, safeName };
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
  linkWorktreeExtras(topLevel, wtPath, { linkDeps, copyEnv });
  return { wtPath, topLevel, safeName };
}

async function cleanupWorktree(params) {
  const baseCwd = params.cwd ? path.resolve(String(params.cwd)) : process.cwd();
  const worktreeName = String(params.worktree || "").trim();
  if (!worktreeName) throw new Error("'worktree' is required.");

  const safeName = worktreeName.replace(/[^a-zA-Z0-9._-]/g, "-");
  const { stdout: topLevel } = await execCmd("git", ["rev-parse", "--show-toplevel"], {
    cwd: baseCwd,
    timeoutMs: 10000,
  });

  const lockKey = `${topLevel}::${safeName}`;
  const holder = worktreeLocks.get(lockKey);
  if (holder) {
    throw new Error(
      `Cannot cleanup worktree '${safeName}': active task '${holder}' is currently using it. Wait for or cancel that task first.`
    );
  }

  const wtRoot = path.join(path.dirname(topLevel), `.worktrees-${path.basename(topLevel)}`);
  const wtPath = path.join(wtRoot, safeName);
  const branchName = `worker/${safeName}`;

  let removedWorktree = false;
  if (fs.existsSync(wtPath)) {
    // Unlink junction/symlinks first so git worktree remove doesn't choke on Windows
    for (const dirName of ["node_modules", ".venv"]) {
      const dst = path.join(wtPath, dirName);
      try {
        if (fs.lstatSync(dst).isSymbolicLink()) fs.unlinkSync(dst);
      } catch {}
    }
    await execCmd("git", ["worktree", "remove", "--force", wtPath], {
      cwd: topLevel,
      timeoutMs: 15000,
    });
    removedWorktree = true;
  }

  await execCmd("git", ["worktree", "prune"], { cwd: topLevel, timeoutMs: 10000 });

  let deletedBranch = false;
  if (params.delete_branch === true) {
    try {
      await execCmd("git", ["branch", "-D", branchName], { cwd: topLevel, timeoutMs: 10000 });
      deletedBranch = true;
    } catch {}
  }

  return {
    worktree: safeName,
    path: wtPath,
    removed_worktree: removedWorktree,
    branch: branchName,
    deleted_branch: deletedBranch,
  };
}

function killProcessTree(child) {
  const pid = child?.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
  } else {
    // Kill entire process group (spawned with detached: true on POSIX)
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {}
    }
  }
}

function releaseWorktreeLock(task) {
  if (task.worktreeLockKey && worktreeLocks.get(task.worktreeLockKey) === task.id) {
    worktreeLocks.delete(task.worktreeLockKey);
  }
}

function shutdownRunningTasks() {
  for (const task of tasks.values()) {
    if (task.status === "running") {
      if (task.timeoutHandle) clearTimeout(task.timeoutHandle);
      releaseWorktreeLock(task);
      task.status = "cancelled";
      task.finishedAt = Date.now();
      killProcessTree(task.child);
    }
  }
}

process.on("SIGINT", () => {
  shutdownRunningTasks();
  process.exit(0);
});
process.on("SIGTERM", () => {
  shutdownRunningTasks();
  process.exit(0);
});

async function startTask(params) {
  if (CURRENT_DEPTH >= MAX_DEPTH) {
    throw new Error(
      `Recursion blocked: CLI_ORCHESTRATOR_DEPTH (${CURRENT_DEPTH}) >= max depth (${MAX_DEPTH}). Nested workers cannot spawn further workers.`
    );
  }

  const provider = String(params.provider || "").trim();
  if (!provider) {
    throw new Error("'provider' is required. Call worker_list_providers to see installed CLIs.");
  }
  const adapter = getAdapter(provider);

  if (EXCLUDED_PROVIDERS.has(adapter.id)) {
    throw new Error(
      `Provider '${adapter.id}' is disabled via CLI_ORCHESTRATOR_EXCLUDE.`
    );
  }

  if (hostProvider && adapter.id === hostProvider && params.allow_self !== true) {
    throw new Error(
      `Self-invocation blocked: host MCP client is '${hostProvider}'. Use a different worker provider, or pass allow_self=true to override intentionally.`
    );
  }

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

  const id = `wk_${crypto.randomBytes(4).toString("hex")}`;
  const requestedWorktree = params.worktree ? String(params.worktree).trim() : null;
  let nativeWorktree = null;
  let worktreeLockKey = null;

  if (requestedWorktree) {
    const safeName = requestedWorktree.replace(/[^a-zA-Z0-9._-]/g, "-");
    if (adapter.supportsNativeWorktree) {
      worktreeLockKey = `${cwd}::${safeName}`;
      const existing = worktreeLocks.get(worktreeLockKey);
      if (existing) {
        throw new Error(
          `Worktree '${safeName}' is currently locked by active task '${existing}'. Use a distinct worktree name or wait for it to finish.`
        );
      }
      worktreeLocks.set(worktreeLockKey, id);
      nativeWorktree = requestedWorktree;
    } else {
      const { stdout: topLevel } = await execCmd("git", ["rev-parse", "--show-toplevel"], {
        cwd,
        timeoutMs: 10000,
      });
      worktreeLockKey = `${topLevel}::${safeName}`;
      const existing = worktreeLocks.get(worktreeLockKey);
      if (existing) {
        throw new Error(
          `Worktree '${safeName}' is currently locked by active task '${existing}'. Use a distinct worktree name or wait for it to finish.`
        );
      }
      worktreeLocks.set(worktreeLockKey, id);
      try {
        const wt = await ensureGitWorktree(cwd, requestedWorktree, {
          linkDeps: params.link_deps !== false,
          copyEnv: params.copy_env === true,
        });
        cwd = wt.wtPath;
      } catch (err) {
        worktreeLocks.delete(worktreeLockKey);
        throw err;
      }
    }
  }

  let spec;
  try {
    if (typeof adapter.beforeRun === "function") {
      await adapter.beforeRun();
    }

    spec = adapter.buildSpawnSpec({
      prompt,
      model,
      sessionId: params.session_id ? String(params.session_id) : null,
      worktree: nativeWorktree,
      autoApprove: params.auto_approve === true,
      archived: params.archived !== false,
      title: params.title ? String(params.title) : null,
    });
  } catch (err) {
    if (worktreeLockKey) worktreeLocks.delete(worktreeLockKey);
    throw err;
  }

  const child = spawn(spec.command, spec.args, {
    cwd,
    env: {
      ...process.env,
      CLI_ORCHESTRATOR_DEPTH: String(CURRENT_DEPTH + 1),
      CLI_ORCHESTRATOR_PARENT: adapter.id,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    detached: process.platform !== "win32",
  });

  const task = {
    id,
    provider: adapter.id,
    status: "running",
    model,
    cwd,
    worktree: requestedWorktree,
    worktreeLockKey,
    promptPreview: prompt.slice(0, 140),
    sessionId: params.session_id ? String(params.session_id) : null,
    startedAt: Date.now(),
    finishedAt: null,
    textParts: [],
    toolEvents: [],
    tokens: null,
    cost: 0,
    stderr: "",
    memoryCapped: false,
    error: null,
    child,
    timeoutHandle: null,
    waiters: new Set(),
  };

  tasks.set(id, task);

  let rawStdout = "";
  let rawStdoutBytes = 0;
  let lineBuf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    const chunkBytes = Buffer.byteLength(chunk, "utf8");
    if (rawStdoutBytes < MAX_STDOUT_BYTES) {
      const remaining = MAX_STDOUT_BYTES - rawStdoutBytes;
      const slice = chunkBytes <= remaining ? chunk : chunk.slice(0, remaining);
      rawStdout += slice;
      rawStdoutBytes += Buffer.byteLength(slice, "utf8");
      if (chunkBytes > remaining) task.memoryCapped = true;
    } else {
      task.memoryCapped = true;
    }

    if (typeof adapter.parseStreamLine === "function" && !task.memoryCapped) {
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
    if (task.stderr.length > MAX_STDERR_BYTES) {
      task.stderr = task.stderr.slice(-MAX_STDERR_BYTES);
      task.memoryCapped = true;
    }
  });

  const finish = (status, errMsg = null) => {
    if (task.status !== "running") return;
    if (task.timeoutHandle) {
      clearTimeout(task.timeoutHandle);
      task.timeoutHandle = null;
    }
    releaseWorktreeLock(task);
    task.status = status;
    task.finishedAt = Date.now();
    if (errMsg && !task.error) task.error = errMsg;
    persistTaskAsync(task);
    for (const w of task.waiters) w();
    task.waiters.clear();
  };

  const timeoutSec = params.timeout_seconds === undefined ? 300 : Math.max(0, Number(params.timeout_seconds) || 0);
  if (timeoutSec > 0) {
    task.timeoutHandle = setTimeout(() => {
      if (task.status !== "running") return;
      killProcessTree(child);
      finish("timed_out", `Task timed out after ${timeoutSec}s`);
    }, timeoutSec * 1000);
    task.timeoutHandle.unref?.();
  }

  child.on("error", (err) => {
    finish("failed", `Failed to spawn ${adapter.id}: ${err.message}`);
  });

  child.on("close", (code) => {
    if (task.status === "cancelled") {
      task.finishedAt = task.finishedAt || Date.now();
      persistTaskAsync(task);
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

  persistTaskAsync(task);

  if (params.wait_seconds) {
    await waitForTask(task, params.wait_seconds);
  }

  return formatTask(task, { maxOutputChars: Math.max(0, Number(params.max_output_chars) || 0) });
}

async function getTask(params) {
  const id = String(params.task_id || "").trim();
  const task = tasks.get(id);
  if (!task) {
    // Fallback to persisted JSON snapshot (survives IDE restarts)
    const logPath = getTaskLogPath(id);
    if (logPath && fs.existsSync(logPath)) {
      try {
        return JSON.parse(fs.readFileSync(logPath, "utf8"));
      } catch {}
    }
    throw new Error(`Unknown task_id: ${id}`);
  }
  if (params.wait_seconds) {
    await waitForTask(task, params.wait_seconds);
  }
  return formatTask(task, { maxOutputChars: Math.max(0, Number(params.max_output_chars) || 0) });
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
  if (task.timeoutHandle) {
    clearTimeout(task.timeoutHandle);
    task.timeoutHandle = null;
  }
  releaseWorktreeLock(task);
  task.status = "cancelled";
  task.finishedAt = Date.now();
  killProcessTree(task.child);
  persistTaskAsync(task);
  for (const w of task.waiters) w();
  task.waiters.clear();
  return { task_id: id, status: "cancelled" };
}

const TOOLS = [
  {
    name: "worker_list_providers",
    description:
      "Auto-detect all supported local AI CLI coding agents on this machine (opencode, antigravity, claude-code, gemini-cli, codex, cursor, aider). Cached 60s for <1ms lookups.",
    inputSchema: {
      type: "object",
      properties: {
        refresh: { type: "boolean", description: "Bypass the 60s provider detection cache.", default: false },
      },
    },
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
        filter: { type: "string", description: "Optional case-insensitive substring filter." },
        refresh: { type: "boolean", description: "Bypass the 60s cache.", default: false },
      },
    },
  },
  {
    name: "worker_start_task",
    description:
      "Start an asynchronous worker task on ANY installed AI CLI. Returns task_id immediately (~10ms) for parallel fan-out, with optional git worktree isolation (auto-links node_modules/.venv/.env) and session continuation.",
    inputSchema: {
      type: "object",
      required: ["provider", "prompt"],
      properties: {
        provider: {
          type: "string",
          enum: ["opencode", "antigravity", "claude-code", "gemini-cli", "codex", "cursor", "aider"],
          description: "Target CLI worker provider.",
        },
        prompt: { type: "string", description: "Clear, self-contained task instruction for the worker." },
        model: { type: "string", description: "Model name/alias for the chosen provider (required for opencode; optional for others)." },
        cwd: { type: "string", description: "Absolute working directory for the worker." },
        session_id: { type: "string", description: "Optional session/conversation ID from a previous task to continue with review feedback." },
        worktree: { type: "string", description: "Optional git worktree name to isolate parallel edits across workers." },
        link_deps: {
          type: "boolean",
          description: "When creating a git worktree, automatically junction/symlink node_modules & .venv (default true).",
          default: true,
        },
        copy_env: {
          type: "boolean",
          description: "Opt-in to copy .env/.env.local into a new git worktree (default false for secret isolation).",
          default: false,
        },
        auto_approve: {
          type: "boolean",
          description: "Allow the worker to edit files / run commands without interactive prompts. Keep false for read-only analysis.",
          default: false,
        },
        allow_self: {
          type: "boolean",
          description: "Override the self-invocation guard when the target provider matches the host MCP client (default false).",
          default: false,
        },
        wait_seconds: { type: "number", description: "Optional seconds (0-60) to wait before returning. Use 0 for parallel fan-out.", default: 0 },
        timeout_seconds: {
          type: "number",
          description: "Hard wall-clock timeout in seconds before terminating a stuck worker (default: 300; 0 = unlimited).",
          default: 300,
        },
        max_output_chars: {
          type: "number",
          description: "Optional max characters to return in output (0 = unlimited). Truncated responses include log_path.",
          default: 0,
        },
      },
    },
  },
  {
    name: "worker_get_task",
    description:
      "Get the status, output, session_id, token usage, and tool events of a single worker task. Optionally wait up to wait_seconds (max 60).",
    inputSchema: {
      type: "object",
      required: ["task_id"],
      properties: {
        task_id: { type: "string", description: "Task ID returned by worker_start_task." },
        wait_seconds: { type: "number", description: "Seconds (0-60) to wait for completion.", default: 0 },
        max_output_chars: {
          type: "number",
          description: "Optional max characters to return in output (0 = unlimited).",
          default: 0,
        },
      },
    },
  },
  {
    name: "worker_wait_tasks",
    description:
      "Wait for multiple parallel worker tasks in a single MCP call (mode='all' waits for every task; mode='any' returns as soon as the first task finishes). Eliminates repeated polling round-trips.",
    inputSchema: {
      type: "object",
      required: ["task_ids"],
      properties: {
        task_ids: {
          type: "array",
          items: { type: "string" },
          description: "List of task IDs to wait on.",
        },
        mode: {
          type: "string",
          enum: ["all", "any"],
          description: "Wait for 'all' tasks or return as soon as 'any' task finishes (default: 'all').",
          default: "all",
        },
        wait_seconds: { type: "number", description: "Max seconds (0-60) to wait (default: 25).", default: 25 },
        max_output_chars: { type: "number", description: "Optional max output chars per task (0 = unlimited).", default: 0 },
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
          enum: ["running", "completed", "failed", "cancelled", "timed_out"],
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
  {
    name: "worker_cleanup_worktree",
    description:
      "Cleanly remove a temporary git worktree created for parallel worker edits (safely unlinks node_modules/.venv junctions first, runs git worktree remove & prune, and optionally deletes the worker/<name> branch).",
    inputSchema: {
      type: "object",
      required: ["worktree"],
      properties: {
        worktree: { type: "string", description: "Worktree name passed to worker_start_task." },
        cwd: { type: "string", description: "Path inside the git repository (defaults to server cwd)." },
        delete_branch: {
          type: "boolean",
          description: "Also delete the temporary worker/<name> git branch (default false).",
          default: false,
        },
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
const SERVER_INSTRUCTIONS = [
  "You are the Lead orchestrating local AI CLI workers via cli-orchestrator-mcp.",
  "1. Call worker_list_providers first to see which CLIs are installed and available_as_worker=true (never invoke is_host_client=true).",
  "2. Fan out independent tasks in parallel using worker_start_task(..., wait_seconds: 0), then collect them in one call with worker_wait_tasks.",
  "3. When 2+ workers edit the same git repo concurrently, pass a distinct worktree name to each editing worker, and clean up afterwards with worker_cleanup_worktree.",
  "4. Keep auto_approve=false for read-only reviews; ask user confirmation before setting auto_approve=true directly on an active branch without a worktree.",
  "5. Verify outputs/git diff as Lead, and iterate on revisions by passing session_id back to worker_start_task.",
].join("\n");

    if (method === "initialize") {
      if (!hostProvider && params?.clientInfo?.name) {
        hostProvider = detectHostProvider(params.clientInfo.name);
      }
      // Proactive non-blocking warm-up of installed daemons so first task has zero cold-start
      warmUpInstalledDaemons();
      sendResult(id, {
        protocolVersion: params?.protocolVersion || "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
        instructions: SERVER_INSTRUCTIONS,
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
        case "worker_list_providers": {
          const providers = listProviders(Boolean(args.refresh)).map((p) => {
            const isHost = hostProvider === p.provider;
            const excluded = EXCLUDED_PROVIDERS.has(p.provider);
            return {
              ...p,
              is_host_client: isHost,
              excluded,
              available_as_worker: p.installed && !isHost && !excluded,
            };
          });
          data = {
            host_provider: hostProvider,
            recursion_depth: CURRENT_DEPTH,
            max_depth: MAX_DEPTH,
            providers,
          };
          break;
        }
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
        case "worker_wait_tasks":
          data = await waitForTasks(args);
          break;
        case "worker_list_tasks":
          data = listTasks(args);
          break;
        case "worker_cancel_task":
          data = cancelTask(args);
          break;
        case "worker_cleanup_worktree":
          data = await cleanupWorktree(args);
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

async function runDoctor() {
  const providers = listProviders(true);
  const installed = providers.filter((p) => p.installed);
  console.log(`\n${SERVER_INFO.name} v${SERVER_INFO.version} — Environment Doctor\n`);
  console.log(`  Node.js:   ${process.version}`);
  console.log(`  Platform:  ${process.platform} (${process.arch})`);
  console.log(`  Tasks dir: ${TASKS_DIR || "(in-memory only)"}`);
  console.log(`  Detected:  ${installed.length} of ${providers.length} CLI providers\n`);

  for (const p of providers) {
    const badge = p.installed ? "[INSTALLED]" : "[not found]";
    const pad = p.provider.padEnd(13, " ");
    console.log(`  ${badge}  ${pad} ${p.display_name}${p.binary ? `  -> ${p.binary}` : ""}`);
  }

  if (installed.some((p) => p.provider === "opencode")) {
    try {
      const oc = getAdapter("opencode");
      const svc = await oc.checkService(false);
      console.log(`\n  OpenCode daemon: ${svc.running ? `RUNNING (${svc.url})` : "stopped (auto-starts on first task)"}`);
    } catch {}
  }

  console.log(`\n  Ready! Add to your IDE MCP config:\n`);
  console.log(`    "command": "npx", "args": ["-y", "github:cancakmk/cli-orchestrator-mcp"]\n`);
}

const cliArgs = process.argv.slice(2);
if (cliArgs.includes("--version") || cliArgs.includes("-v")) {
  console.log(`${SERVER_INFO.name} v${SERVER_INFO.version}`);
  process.exit(0);
} else if (cliArgs.includes("--help") || cliArgs.includes("-h")) {
  console.log(`${SERVER_INFO.name} v${SERVER_INFO.version} — Universal Multi-CLI Async MCP Server\n`);
  console.log("Usage:");
  console.log("  cli-orchestrator-mcp            Start MCP server over stdio (default)");
  console.log("  cli-orchestrator-mcp --doctor   Check installed local AI CLIs and environment");
  console.log("  cli-orchestrator-mcp --version  Print version");
  process.exit(0);
} else if (cliArgs.includes("--doctor")) {
  await runDoctor();
  process.exit(0);
} else {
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
}
