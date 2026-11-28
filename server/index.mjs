#!/usr/bin/env node
/**
 * cli-orchestrator-mcp (v3.0.0 — Universal Multi-CLI Orchestration Engine)
 * Zero-dependency Node.js ESM MCP server (JSON-RPC 2.0 over stdio)
 *
 * Lets ANY MCP-compatible AI IDE act as Lead and orchestrate multiple
 * local CLI coding agents in parallel with DAG workflows, priority concurrency
 * queuing, auto-retry, git worktree locking, and provider stats.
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
  version: "3.1.1",
};

const MAX_STDOUT_BYTES = Math.max(64 * 1024, Number(process.env.CLI_ORCHESTRATOR_MAX_STDOUT_BYTES || 4 * 1024 * 1024));
const MAX_STDERR_BYTES = Math.max(16 * 1024, Number(process.env.CLI_ORCHESTRATOR_MAX_STDERR_BYTES || 512 * 1024));
const MAX_CONCURRENT = Math.max(1, Number(process.env.CLI_ORCHESTRATOR_MAX_CONCURRENT || 4) || 4);
const CURRENT_DEPTH = Math.max(0, Number(process.env.CLI_ORCHESTRATOR_DEPTH || 0) || 0);
const MAX_DEPTH = Math.max(1, Number(process.env.CLI_ORCHESTRATOR_MAX_DEPTH || 1) || 1);
const EXCLUDED_PROVIDERS = new Set(
  String(process.env.CLI_ORCHESTRATOR_EXCLUDE || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
);

const ALLOWED_ROOTS = String(process.env.CLI_ORCHESTRATOR_ALLOWED_ROOTS || "")
  .split(process.platform === "win32" ? /[;,]/ : /[:,]/)
  .map((s) => s.trim())
  .filter(Boolean)
  .map((p) => {
    try {
      return fs.realpathSync(path.resolve(p));
    } catch {
      return path.resolve(p);
    }
  });

const STRIP_ENV_PATTERNS = String(process.env.CLI_ORCHESTRATOR_STRIP_ENV || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const ALLOW_ENV_PATTERNS = String(process.env.CLI_ORCHESTRATOR_ALLOW_ENV || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const ESSENTIAL_OS_ENV = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
]);

function matchesEnvPattern(key, patterns) {
  const upper = key.toUpperCase();
  return patterns.some((pat) => {
    const p = pat.toUpperCase();
    return p.endsWith("*") ? upper.startsWith(p.slice(0, -1)) : upper === p;
  });
}

function assertAllowedWorkspace(targetDir) {
  if (ALLOWED_ROOTS.length === 0) return;
  let resolved;
  try {
    resolved = fs.realpathSync(path.resolve(targetDir));
  } catch {
    resolved = path.resolve(targetDir);
  }
  const norm = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  const targetNorm = norm(resolved);
  const ok = ALLOWED_ROOTS.some((root) => {
    const r = norm(root);
    return targetNorm === r || targetNorm.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
  });
  if (!ok) {
    throw new Error(
      `Workspace access denied: '${resolved}' is outside CLI_ORCHESTRATOR_ALLOWED_ROOTS.`
    );
  }
}

function buildWorkerEnv(providerId) {
  let env;
  if (ALLOW_ENV_PATTERNS.length > 0) {
    // Strict allowlist mode: only essential OS vars + explicitly allowed patterns
    env = {};
    for (const [key, val] of Object.entries(process.env)) {
      if (val === undefined) continue;
      if (ESSENTIAL_OS_ENV.has(key.toUpperCase()) || matchesEnvPattern(key, ALLOW_ENV_PATTERNS)) {
        env[key] = val;
      }
    }
  } else {
    env = { ...process.env };
  }

  if (STRIP_ENV_PATTERNS.length > 0) {
    for (const key of Object.keys(env)) {
      if (matchesEnvPattern(key, STRIP_ENV_PATTERNS)) {
        delete env[key];
      }
    }
  }
  env.CLI_ORCHESTRATOR_DEPTH = String(CURRENT_DEPTH + 1);
  env.CLI_ORCHESTRATOR_PARENT = providerId;
  return env;
}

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
const workflows = new Map();
const worktreeLocks = new Map(); // lockKey -> taskId
const pendingQueue = []; // array of task objects waiting for a concurrency slot
let activeRunningCount = 0;

function getTaskLogPath(taskId) {
  return TASKS_DIR ? path.join(TASKS_DIR, `${taskId}.json`) : null;
}

function persistTaskAsync(task) {
  const logPath = getTaskLogPath(task.id);
  if (!logPath) return;
  const payload = JSON.stringify(formatTask(task, { includeRawErrors: true }), null, 2);
  void fsp.writeFile(logPath, payload, "utf8").catch(() => {});
}

function isTerminalStatus(status) {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "timed_out" ||
    status === "skipped"
  );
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
    priority: task.priority,
    attempts: task.attempts,
    max_retries: task.maxRetries,
    model: task.model || null,
    cwd: task.cwd,
    worktree: task.worktree || null,
    session_id: task.sessionId || null,
    elapsed_ms: task.startedAt ? (task.finishedAt || now) - task.startedAt : 0,
    tokens: task.tokens,
    cost: task.cost,
    tool_events: task.toolEvents,
    output_length: fullOutput.length,
    truncated,
    output,
  };
  if (truncated) result.log_path = getTaskLogPath(task.id);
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
  if (clamped <= 0 || isTerminalStatus(task.status)) return Promise.resolve();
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
    const active = targetTasks.filter((t) => !isTerminalStatus(t.status));
    if (active.length > 0) {
      if (mode === "any") {
        const alreadyDone = targetTasks.some((t) => isTerminalStatus(t.status));
        if (!alreadyDone) {
          await Promise.race(active.map((t) => waitForTask(t, waitSeconds)));
        }
      } else {
        await Promise.all(active.map((t) => waitForTask(t, waitSeconds)));
      }
    }
  }

  return {
    mode,
    all_done: targetTasks.every((t) => isTerminalStatus(t.status)),
    tasks: targetTasks.map((t) => formatTask(t, { maxOutputChars })),
  };
}

function linkWorktreeExtras(topLevel, wtPath, { linkDeps = true, copyEnv = false } = {}) {
  const linked = [];
  if (linkDeps) {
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
    await execCmd("git", ["worktree", "add", "-b", branchName, wtPath], { cwd: topLevel, timeoutMs: 15000 });
  } catch {
    await execCmd("git", ["worktree", "add", wtPath, branchName], { cwd: topLevel, timeoutMs: 15000 });
  }
  linkWorktreeExtras(topLevel, wtPath, { linkDeps, copyEnv });
  return { wtPath, topLevel, safeName };
}

async function cleanupWorktree(params) {
  const baseCwd = params.cwd ? path.resolve(String(params.cwd)) : process.cwd();
  assertAllowedWorkspace(baseCwd);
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
    // Check for uncommitted changes before deleting unless force=true
    if (params.force !== true) {
      const { stdout: dirty } = await execCmd("git", ["status", "--porcelain"], {
        cwd: wtPath,
        timeoutMs: 10000,
      });
      if (dirty) {
        const preview = dirty.split(/\r?\n/).slice(0, 5).join(", ");
        throw new Error(
          `Refusing to remove dirty worktree '${safeName}': uncommitted changes detected (${preview}). Commit/merge first or pass force=true to discard.`
        );
      }
    }

    for (const dirName of ["node_modules", ".venv"]) {
      const dst = path.join(wtPath, dirName);
      try {
        if (fs.lstatSync(dst).isSymbolicLink()) fs.unlinkSync(dst);
      } catch {}
    }
    const rmArgs = ["worktree", "remove"];
    if (params.force === true) rmArgs.push("--force");
    rmArgs.push(wtPath);
    await execCmd("git", rmArgs, { cwd: topLevel, timeoutMs: 15000 });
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
  pendingQueue.length = 0;
  for (const task of tasks.values()) {
    if (task.status === "running" || task.status === "queued") {
      if (task.timeoutHandle) clearTimeout(task.timeoutHandle);
      if (task.retryHandle) clearTimeout(task.retryHandle);
      releaseWorktreeLock(task);
      task.status = "cancelled";
      task.finishedAt = Date.now();
      if (task.child) killProcessTree(task.child);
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

function enqueueTask(task) {
  pendingQueue.push(task);
  // Higher priority runs first; FIFO tie-break via createdAt
  pendingQueue.sort((a, b) => b.priority - a.priority || a.createdAt - b.createdAt);
  drainQueue();
}

function drainQueue() {
  while (activeRunningCount < MAX_CONCURRENT && pendingQueue.length > 0) {
    const next = pendingQueue.shift();
    if (!next || next.status !== "queued") continue;
    void launchTaskExecution(next);
  }
}

async function launchTaskExecution(task) {
  const adapter = getAdapter(task.provider);
  activeRunningCount++;
  task.status = "running";
  task.attempts++;
  if (!task.startedAt) task.startedAt = Date.now();
  task.textParts = [];
  task.stderr = "";
  task.error = null;
  task.memoryCapped = false;

  const finalize = (status, errMsg = null) => {
    if (task.status !== "running") return;
    if (task.timeoutHandle) {
      clearTimeout(task.timeoutHandle);
      task.timeoutHandle = null;
    }
    activeRunningCount = Math.max(0, activeRunningCount - 1);

    // Auto-retry on transient failure (never retry cancelled)
    const canRetry =
      (status === "failed" || status === "timed_out") &&
      task.attempts <= task.maxRetries;

    if (canRetry) {
      const delayMs = task.retryDelayMs * Math.pow(2, task.attempts - 1);
      task.status = "queued";
      task.error = null;
      task.retryHandle = setTimeout(() => {
        task.retryHandle = null;
        if (task.status === "queued") enqueueTask(task);
      }, delayMs);
      task.retryHandle.unref?.();
      drainQueue();
      return;
    }

    releaseWorktreeLock(task);
    task.status = status;
    task.finishedAt = Date.now();
    if (errMsg && !task.error) task.error = errMsg;
    persistTaskAsync(task);

    for (const w of task.waiters) w();
    task.waiters.clear();
    for (const hook of task.onTerminal) hook(task);
    task.onTerminal.clear();

    drainQueue();
  };

  let spec;
  try {
    if (typeof adapter.beforeRun === "function") {
      await adapter.beforeRun();
    }
    spec = adapter.buildSpawnSpec({
      prompt: task.prompt,
      model: task.model,
      sessionId: task.sessionId,
      worktree: task.nativeWorktree,
      autoApprove: task.autoApprove,
      archived: task.archived,
      title: task.title,
    });
  } catch (err) {
    finalize("failed", err instanceof Error ? err.message : String(err));
    return;
  }

  const child = spawn(spec.command, spec.args, {
    cwd: task.cwd,
    env: buildWorkerEnv(adapter.id),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    detached: process.platform !== "win32",
  });

  task.child = child;
  persistTaskAsync(task);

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

  if (task.timeoutSec > 0) {
    task.timeoutHandle = setTimeout(() => {
      if (task.status !== "running") return;
      killProcessTree(child);
      finalize("timed_out", `Task timed out after ${task.timeoutSec}s`);
    }, task.timeoutSec * 1000);
    task.timeoutHandle.unref?.();
  }

  child.on("error", (err) => {
    finalize("failed", `Failed to spawn ${adapter.id}: ${err.message}`);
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
      finalize("completed");
    } else {
      finalize(
        "failed",
        task.error || `${adapter.id} exited with code ${code}${task.stderr ? `: ${task.stderr.trim()}` : ""}`
      );
    }
  });
}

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
    throw new Error(`Provider '${adapter.id}' is disabled via CLI_ORCHESTRATOR_EXCLUDE.`);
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
  assertAllowedWorkspace(cwd);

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

  const task = {
    id,
    provider: adapter.id,
    status: "queued",
    priority: Number(params.priority) || 0,
    attempts: 0,
    maxRetries: Math.max(0, Math.min(3, Number(params.max_retries) || 0)),
    retryDelayMs: Math.max(100, Math.min(10000, Number(params.retry_delay_ms) || 500)),
    timeoutSec: params.timeout_seconds === undefined ? 300 : Math.max(0, Number(params.timeout_seconds) || 0),
    prompt,
    model,
    cwd,
    worktree: requestedWorktree,
    nativeWorktree,
    worktreeLockKey,
    autoApprove: params.auto_approve === true,
    archived: params.archived !== false,
    title: params.title ? String(params.title) : null,
    promptPreview: prompt.slice(0, 140),
    sessionId: params.session_id ? String(params.session_id) : null,
    createdAt: Date.now(),
    startedAt: null,
    finishedAt: null,
    textParts: [],
    toolEvents: [],
    tokens: null,
    cost: 0,
    stderr: "",
    memoryCapped: false,
    error: null,
    child: null,
    timeoutHandle: null,
    retryHandle: null,
    waiters: new Set(),
    onTerminal: new Set(),
  };

  tasks.set(id, task);
  enqueueTask(task);

  if (params.wait_seconds) {
    await waitForTask(task, params.wait_seconds);
  }

  return formatTask(task, { maxOutputChars: Math.max(0, Number(params.max_output_chars) || 0) });
}

// --- DAG Workflow Engine ---
function validateDag(nodes) {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    throw new Error("'tasks' must be a non-empty array of workflow nodes.");
  }
  const byId = new Map();
  for (const n of nodes) {
    const id = String(n.id || "").trim();
    if (!id) throw new Error("Every workflow node requires a non-empty 'id'.");
    if (byId.has(id)) throw new Error(`Duplicate workflow node id: '${id}'`);
    byId.set(id, { ...n, id, depends_on: Array.isArray(n.depends_on) ? n.depends_on.map(String) : [] });
  }
  for (const n of byId.values()) {
    for (const dep of n.depends_on) {
      if (!byId.has(dep)) {
        throw new Error(`Workflow node '${n.id}' depends on unknown node '${dep}'.`);
      }
    }
  }
  // Cycle detection via 3-color DFS
  const color = new Map(); // 0=unvisited, 1=visiting, 2=visited
  const dfs = (id) => {
    color.set(id, 1);
    for (const dep of byId.get(id).depends_on) {
      const c = color.get(dep) || 0;
      if (c === 1) throw new Error(`Circular dependency detected involving node '${dep}'.`);
      if (c === 0) dfs(dep);
    }
    color.set(id, 2);
  };
  for (const id of byId.keys()) {
    if (!color.get(id)) dfs(id);
  }
  return byId;
}

function interpolatePrompt(template, nodeStates) {
  return template.replace(/\{\{\s*([a-zA-Z0-9._-]+)\.(output|session_id)\s*\}\}/g, (match, nodeId, field) => {
    const st = nodeStates.get(nodeId);
    if (!st) return match;
    if (field === "output") return (st.output || "").trim();
    if (field === "session_id") return st.sessionId || "";
    return match;
  });
}

function formatWorkflow(wf) {
  const nodes = {};
  for (const [id, st] of wf.nodeStates.entries()) {
    nodes[id] = {
      status: st.status,
      provider: st.spec.provider,
      task_id: st.taskId || null,
      depends_on: st.spec.depends_on,
      output: st.output || "",
      error: st.error || null,
    };
  }
  return {
    workflow_id: wf.id,
    name: wf.name,
    status: wf.status,
    elapsed_ms: (wf.finishedAt || Date.now()) - wf.startedAt,
    nodes,
  };
}

async function runWorkflow(params) {
  const byId = validateDag(params.tasks);
  const wfId = `wf_${crypto.randomBytes(4).toString("hex")}`;
  const nodeStates = new Map();

  for (const [id, spec] of byId.entries()) {
    nodeStates.set(id, {
      spec,
      status: "pending", // pending | running | completed | failed | skipped
      taskId: null,
      output: "",
      sessionId: null,
      error: null,
    });
  }

  const wf = {
    id: wfId,
    name: params.name ? String(params.name) : wfId,
    status: "running",
    startedAt: Date.now(),
    finishedAt: null,
    nodeStates,
    waiters: new Set(),
  };
  workflows.set(wfId, wf);

  const checkDone = () => {
    const allTerminal = [...nodeStates.values()].every((s) => isTerminalStatus(s.status));
    if (!allTerminal) return;
    const anyFailed = [...nodeStates.values()].some(
      (s) => s.status === "failed" || s.status === "timed_out" || s.status === "cancelled"
    );
    wf.status = anyFailed ? "failed" : "completed";
    wf.finishedAt = Date.now();
    for (const w of wf.waiters) w();
    wf.waiters.clear();
  };

  const scheduleReady = () => {
    // 1. Cascade skip for nodes whose dependencies failed/skipped
    let skippedAny = true;
    while (skippedAny) {
      skippedAny = false;
      for (const st of nodeStates.values()) {
        if (st.status !== "pending") continue;
        const failedDep = st.spec.depends_on.find((d) => {
          const ds = nodeStates.get(d).status;
          return ds === "failed" || ds === "timed_out" || ds === "cancelled" || ds === "skipped";
        });
        if (failedDep && st.spec.continue_on_error !== true) {
          st.status = "skipped";
          st.error = `Skipped because dependency '${failedDep}' did not succeed.`;
          skippedAny = true;
        }
      }
    }

    // 2. Launch all pending nodes whose dependencies are all completed
    for (const st of nodeStates.values()) {
      if (st.status !== "pending") continue;
      const depsReady = st.spec.depends_on.every((d) => {
        const ds = nodeStates.get(d).status;
        return ds === "completed" || (st.spec.continue_on_error === true && isTerminalStatus(ds));
      });
      if (!depsReady) continue;

      st.status = "running";
      const resolvedPrompt = interpolatePrompt(String(st.spec.prompt || ""), nodeStates);
      void startTask({
        ...st.spec,
        prompt: resolvedPrompt,
        wait_seconds: 0,
      })
        .then((res) => {
          st.taskId = res.task_id;
          const t = tasks.get(res.task_id);
          const onEnd = (finishedTask) => {
            st.status = finishedTask.status;
            st.output = finishedTask.textParts.join("");
            st.sessionId = finishedTask.sessionId;
            st.error = finishedTask.error;
            scheduleReady();
          };
          if (t && !isTerminalStatus(t.status)) {
            t.onTerminal.add(onEnd);
          } else if (t) {
            onEnd(t);
          }
        })
        .catch((err) => {
          st.status = "failed";
          st.error = err instanceof Error ? err.message : String(err);
          scheduleReady();
        });
    }

    checkDone();
  };

  scheduleReady();

  const waitSec = Math.max(0, Math.min(60, Number(params.wait_seconds) || 0));
  if (waitSec > 0 && wf.status === "running") {
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        wf.waiters.delete(done);
        resolve();
      }, waitSec * 1000);
      wf.waiters.add(done);
    });
  }

  return formatWorkflow(wf);
}

async function getWorkflow(params) {
  const id = String(params.workflow_id || "").trim();
  const wf = workflows.get(id);
  if (!wf) throw new Error(`Unknown workflow_id: ${id}`);

  const waitSec = Math.max(0, Math.min(60, Number(params.wait_seconds) || 0));
  if (waitSec > 0 && wf.status === "running") {
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        wf.waiters.delete(done);
        resolve();
      }, waitSec * 1000);
      wf.waiters.add(done);
    });
  }

  return formatWorkflow(wf);
}

function getWorkerStats() {
  const byProvider = {};
  for (const task of tasks.values()) {
    if (!byProvider[task.provider]) {
      byProvider[task.provider] = {
        total: 0,
        completed: 0,
        failed: 0,
        timed_out: 0,
        cancelled: 0,
        running: 0,
        queued: 0,
        total_retries: 0,
        total_elapsed_ms: 0,
        finished_count: 0,
        total_input_tokens: 0,
        total_output_tokens: 0,
        total_cache_read_tokens: 0,
        total_cost_usd: 0,
      };
    }
    const p = byProvider[task.provider];
    p.total++;
    if (p[task.status] !== undefined) p[task.status]++;
    if (task.attempts > 1) p.total_retries += task.attempts - 1;
    if (task.finishedAt && task.startedAt) {
      p.total_elapsed_ms += task.finishedAt - task.startedAt;
      p.finished_count++;
    }
    if (task.tokens) {
      p.total_input_tokens += task.tokens.input || 0;
      p.total_output_tokens += task.tokens.output || 0;
      p.total_cache_read_tokens += task.tokens.cache?.read || 0;
    }
    p.total_cost_usd += task.cost || 0;
  }

  const providers = {};
  for (const [name, p] of Object.entries(byProvider)) {
    const terminal = p.completed + p.failed + p.timed_out + p.cancelled;
    providers[name] = {
      total: p.total,
      completed: p.completed,
      failed: p.failed,
      timed_out: p.timed_out,
      cancelled: p.cancelled,
      running: p.running,
      queued: p.queued,
      success_rate: terminal > 0 ? Number(((p.completed / terminal) * 100).toFixed(1)) : null,
      avg_elapsed_ms: p.finished_count > 0 ? Math.round(p.total_elapsed_ms / p.finished_count) : null,
      total_retries: p.total_retries,
      total_input_tokens: p.total_input_tokens,
      total_output_tokens: p.total_output_tokens,
      total_cache_read_tokens: p.total_cache_read_tokens,
      total_cost_usd: Number(p.total_cost_usd.toFixed(6)),
    };
  }

  return {
    active_running: activeRunningCount,
    queued_count: pendingQueue.length,
    max_concurrent: MAX_CONCURRENT,
    active_worktree_locks: worktreeLocks.size,
    workflows_count: workflows.size,
    providers,
  };
}

async function getTask(params) {
  const id = String(params.task_id || "").trim();
  const task = tasks.get(id);
  if (!task) {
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
      priority: task.priority,
      attempts: task.attempts,
      model: task.model,
      session_id: task.sessionId,
      worktree: task.worktree,
      elapsed_ms: task.startedAt ? (task.finishedAt || Date.now()) - task.startedAt : 0,
      prompt_preview: task.promptPreview,
    });
  }
  return { count: items.length, tasks: items };
}

function cancelTask(params) {
  const id = String(params.task_id || "").trim();
  const task = tasks.get(id);
  if (!task) throw new Error(`Unknown task_id: ${id}`);
  if (isTerminalStatus(task.status)) {
    return { task_id: id, status: task.status, message: "Task is already finished." };
  }
  const wasRunning = task.status === "running";
  if (task.timeoutHandle) {
    clearTimeout(task.timeoutHandle);
    task.timeoutHandle = null;
  }
  if (task.retryHandle) {
    clearTimeout(task.retryHandle);
    task.retryHandle = null;
  }
  const qIdx = pendingQueue.indexOf(task);
  if (qIdx !== -1) pendingQueue.splice(qIdx, 1);

  releaseWorktreeLock(task);
  task.status = "cancelled";
  task.finishedAt = Date.now();
  if (wasRunning) {
    activeRunningCount = Math.max(0, activeRunningCount - 1);
    killProcessTree(task.child);
  }
  persistTaskAsync(task);
  for (const w of task.waiters) w();
  task.waiters.clear();
  for (const hook of task.onTerminal) hook(task);
  task.onTerminal.clear();
  drainQueue();
  return { task_id: id, status: "cancelled" };
}

const PROVIDER_ENUM = ["opencode", "antigravity", "claude-code", "gemini-cli", "codex", "cursor", "aider"];

const TOOLS = [
  {
    name: "worker_list_providers",
    description:
      "Auto-detect all 7 supported local AI CLI coding agents on this machine and report host-client status, exclusions, and capabilities.",
    inputSchema: {
      type: "object",
      properties: {
        refresh: { type: "boolean", description: "Bypass the 60s provider detection cache.", default: false },
      },
    },
  },
  {
    name: "worker_service_status",
    description: "Check or warm up the background daemon for a provider that uses one (e.g. 'opencode').",
    inputSchema: {
      type: "object",
      required: ["provider"],
      properties: {
        provider: { type: "string", enum: PROVIDER_ENUM },
        ensure_running: { type: "boolean", default: false },
      },
    },
  },
  {
    name: "worker_list_models",
    description: "List available models for a CLI provider that supports model discovery (e.g. 'opencode', 'antigravity').",
    inputSchema: {
      type: "object",
      required: ["provider"],
      properties: {
        provider: { type: "string", enum: PROVIDER_ENUM },
        filter: { type: "string" },
        refresh: { type: "boolean", default: false },
      },
    },
  },
  {
    name: "worker_start_task",
    description:
      "Start an asynchronous worker task on ANY installed AI CLI with priority concurrency queuing, auto-retry, git worktree locking, and session continuation.",
    inputSchema: {
      type: "object",
      required: ["provider", "prompt"],
      properties: {
        provider: { type: "string", enum: PROVIDER_ENUM },
        prompt: { type: "string" },
        model: { type: "string" },
        cwd: { type: "string" },
        session_id: { type: "string" },
        worktree: { type: "string" },
        link_deps: { type: "boolean", default: true },
        copy_env: { type: "boolean", default: false },
        priority: { type: "number", description: "Queue priority (higher runs first, default 0).", default: 0 },
        max_retries: { type: "number", description: "Automatic retry count on failure/timeout (0-3, default 0).", default: 0 },
        retry_delay_ms: { type: "number", description: "Base exponential backoff delay in ms (default 500).", default: 500 },
        auto_approve: { type: "boolean", default: false },
        allow_self: { type: "boolean", default: false },
        wait_seconds: { type: "number", default: 0 },
        timeout_seconds: { type: "number", default: 300 },
        max_output_chars: { type: "number", default: 0 },
      },
    },
  },
  {
    name: "worker_run_workflow",
    description:
      "Execute a multi-agent Dependency Graph (DAG) workflow across multiple CLIs. Independent nodes run in parallel; downstream nodes wait for depends_on and automatically interpolate {{nodeId.output}} and {{nodeId.session_id}} into their prompts.",
    inputSchema: {
      type: "object",
      required: ["tasks"],
      properties: {
        name: { type: "string", description: "Optional human-readable workflow name." },
        wait_seconds: { type: "number", description: "Optional seconds (0-60) to wait for workflow completion.", default: 0 },
        tasks: {
          type: "array",
          items: {
            type: "object",
            required: ["id", "provider", "prompt"],
            properties: {
              id: { type: "string", description: "Unique node ID inside this workflow (e.g. 'backend', 'frontend', 'review')." },
              provider: { type: "string", enum: PROVIDER_ENUM },
              prompt: { type: "string", description: "Task prompt; may reference upstream outputs via {{nodeId.output}}." },
              depends_on: { type: "array", items: { type: "string" }, description: "Upstream node IDs that must complete first." },
              model: { type: "string" },
              cwd: { type: "string" },
              worktree: { type: "string" },
              priority: { type: "number", default: 0 },
              max_retries: { type: "number", default: 0 },
              auto_approve: { type: "boolean", default: false },
              timeout_seconds: { type: "number", default: 300 },
              continue_on_error: { type: "boolean", default: false },
            },
          },
        },
      },
    },
  },
  {
    name: "worker_get_workflow",
    description: "Get status and per-node outputs of a DAG workflow started by worker_run_workflow.",
    inputSchema: {
      type: "object",
      required: ["workflow_id"],
      properties: {
        workflow_id: { type: "string" },
        wait_seconds: { type: "number", default: 0 },
      },
    },
  },
  {
    name: "worker_get_task",
    description: "Get status, output, session_id, tokens, and tool events of a single worker task.",
    inputSchema: {
      type: "object",
      required: ["task_id"],
      properties: {
        task_id: { type: "string" },
        wait_seconds: { type: "number", default: 0 },
        max_output_chars: { type: "number", default: 0 },
      },
    },
  },
  {
    name: "worker_wait_tasks",
    description: "Wait for multiple parallel worker tasks in a single MCP call (mode='all' or 'any').",
    inputSchema: {
      type: "object",
      required: ["task_ids"],
      properties: {
        task_ids: { type: "array", items: { type: "string" } },
        mode: { type: "string", enum: ["all", "any"], default: "all" },
        wait_seconds: { type: "number", default: 25 },
        max_output_chars: { type: "number", default: 0 },
      },
    },
  },
  {
    name: "worker_list_tasks",
    description: "List all worker tasks started in this MCP session.",
    inputSchema: {
      type: "object",
      properties: {
        provider: { type: "string" },
        status: { type: "string", enum: ["queued", "running", "completed", "failed", "cancelled", "timed_out"] },
      },
    },
  },
  {
    name: "worker_cancel_task",
    description: "Cancel a queued or running worker task.",
    inputSchema: {
      type: "object",
      required: ["task_id"],
      properties: {
        task_id: { type: "string" },
      },
    },
  },
  {
    name: "worker_cleanup_worktree",
    description: "Safely remove a temporary git worktree (blocked if an active task still holds its lock or if uncommitted changes exist unless force=true).",
    inputSchema: {
      type: "object",
      required: ["worktree"],
      properties: {
        worktree: { type: "string" },
        cwd: { type: "string" },
        force: { type: "boolean", description: "Discard uncommitted changes inside the worktree (default false).", default: false },
        delete_branch: { type: "boolean", default: false },
      },
    },
  },
  {
    name: "worker_stats",
    description: "Return per-provider observability metrics: success rate, average latency, retries, token usage, cost, and active queue/concurrency state.",
    inputSchema: { type: "object", properties: {} },
  },
];

const SERVER_INSTRUCTIONS = [
  "You are the Lead orchestrating multiple local AI CLI agents via cli-orchestrator-mcp v3.",
  "1. Call worker_list_providers first to see which CLIs are installed and available_as_worker=true (never invoke is_host_client=true).",
  "2. For independent parallel jobs (e.g. multi-model second opinions, parallel research, or parallel tasks), use worker_start_task(..., wait_seconds: 0) + worker_wait_tasks. For multi-stage pipelines (e.g. research -> synthesize -> review), use worker_run_workflow with depends_on and {{nodeId.output}}.",
  "3. Optional for git repos: when 2+ workers edit the same repository concurrently, pass distinct worktree names and clean up afterwards with worker_cleanup_worktree.",
  "4. Keep auto_approve=false for read-only research, writing, and reviews; confirm with the user before enabling auto_approve=true for file mutations.",
  "5. Check worker_stats for provider latency/reliability, verify outputs as Lead, and iterate via session_id.",
].join("\n");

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
      if (!hostProvider && params?.clientInfo?.name) {
        hostProvider = detectHostProvider(params.clientInfo.name);
      }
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
            max_concurrent: MAX_CONCURRENT,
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
        case "worker_run_workflow":
          data = await runWorkflow(args);
          break;
        case "worker_get_workflow":
          data = await getWorkflow(args);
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
        case "worker_stats":
          data = getWorkerStats();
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
  console.log(`  Node.js:        ${process.version}`);
  console.log(`  Platform:       ${process.platform} (${process.arch})`);
  console.log(`  Tasks dir:      ${TASKS_DIR || "(in-memory only)"}`);
  console.log(`  Max concurrent: ${MAX_CONCURRENT}`);
  console.log(`  Detected:       ${installed.length} of ${providers.length} CLI providers\n`);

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
  console.log(`${SERVER_INFO.name} v${SERVER_INFO.version} — Universal Multi-CLI Orchestration Engine\n`);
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
