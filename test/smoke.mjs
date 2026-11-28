import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const serverPath = path.resolve(repoRoot, "server", "index.mjs");
const mockWorkerPath = path.resolve(__dirname, "mock-worker.mjs");
const testTasksDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-orch-test-"));

function createClient(extraEnv = {}) {
  const proc = spawn(process.execPath, [serverPath], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      CLI_ORCHESTRATOR_TASKS_DIR: testTasksDir,
      ...extraEnv,
    },
  });
  const pending = new Map();
  let nextId = 1;
  const rl = readline.createInterface({ input: proc.stdout });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id && pending.has(msg.id)) {
      const { resolve } = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  });
  return {
    rpc(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`Timeout on ${method}`)), 30000);
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(t);
            resolve(v);
          },
        });
        proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    close() {
      proc.kill();
    },
  };
}

function parseToolText(res) {
  assert.ok(!res.result?.isError, `Tool error: ${res.result?.content?.[0]?.text}`);
  return JSON.parse(res.result.content[0].text);
}

// --- Suite 1: Guards (Host Self-Invocation, Exclude, Built-in Instructions) ---
const c1 = createClient({ CLI_ORCHESTRATOR_EXCLUDE: "aider" });
try {
  const init = await c1.rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "claude-code", version: "2.1.110" },
  });
  assert.equal(init.result.serverInfo.name, "cli-orchestrator-mcp");
  assert.equal(init.result.serverInfo.version, "3.1.1");
  assert.match(init.result.instructions, /worker_list_providers/);
  console.log("PASS: initialize (v3.1.1 + built-in instructions)");

  const toolsRes = await c1.rpc("tools/list");
  assert.equal(toolsRes.result.tools.length, 12);
  console.log("PASS: tools/list (12 tools)");

  const prov = parseToolText(await c1.rpc("tools/call", { name: "worker_list_providers", arguments: {} }));
  assert.equal(prov.host_provider, "claude-code");
  assert.equal(prov.providers.find((p) => p.provider === "claude-code").is_host_client, true);
  assert.equal(prov.providers.find((p) => p.provider === "aider").excluded, true);
  console.log("PASS: host detection & provider exclusion");

  const selfCall = await c1.rpc("tools/call", {
    name: "worker_start_task",
    arguments: { provider: "claude-code", prompt: "hello" },
  });
  assert.equal(selfCall.result.isError, true);
  assert.match(selfCall.result.content[0].text, /Self-invocation blocked/);
  console.log("PASS: self-invocation guard");

  const exclCall = await c1.rpc("tools/call", {
    name: "worker_start_task",
    arguments: { provider: "aider", prompt: "hello" },
  });
  assert.equal(exclCall.result.isError, true);
  assert.match(exclCall.result.content[0].text, /CLI_ORCHESTRATOR_EXCLUDE/);
  console.log("PASS: CLI_ORCHESTRATOR_EXCLUDE guard");
} finally {
  c1.close();
}

// --- Suite 2: Hard Recursion Guard ---
const c2 = createClient({ CLI_ORCHESTRATOR_DEPTH: "1" });
try {
  await c2.rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "nested-worker", version: "1.0.0" },
  });
  const recCall = await c2.rpc("tools/call", {
    name: "worker_start_task",
    arguments: { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", prompt: "loop" },
  });
  assert.equal(recCall.result.isError, true);
  assert.match(recCall.result.content[0].text, /Recursion blocked/);
  console.log("PASS: hard recursion guard (depth=1)");
} finally {
  c2.close();
}

// --- Suite 3: P0 Hardening + v3.0.0 Orchestration (Queue, Retry, DAG Workflow, Stats) ---
let savedTaskId = null;
const c3 = createClient({
  AIDER_BIN: mockWorkerPath,
  CLI_ORCHESTRATOR_MAX_STDOUT_BYTES: String(64 * 1024),
  CLI_ORCHESTRATOR_MAX_CONCURRENT: "4",
});
try {
  await c3.rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "ci-harness", version: "1.0.0" },
  });

  // 3A. 10 concurrent workers fan-out + single worker_wait_tasks call
  const started = [];
  for (let i = 0; i < 10; i++) {
    started.push(
      parseToolText(
        await c3.rpc("tools/call", {
          name: "worker_start_task",
          arguments: { provider: "aider", prompt: `ECHO:W${i}`, wait_seconds: 0 },
        })
      )
    );
  }
  const waited = parseToolText(
    await c3.rpc("tools/call", {
      name: "worker_wait_tasks",
      arguments: { task_ids: started.map((s) => s.task_id), mode: "all", wait_seconds: 15 },
    })
  );
  assert.equal(waited.all_done, true);
  assert.equal(waited.tasks.length, 10);
  for (let i = 0; i < 10; i++) {
    assert.equal(waited.tasks[i].status, "completed");
    assert.equal(waited.tasks[i].output.trim(), `W${i}`);
  }
  savedTaskId = started[0].task_id;
  console.log("PASS: 10 concurrent workers + worker_wait_tasks");

  // 3B. Hard timeout -> status === "timed_out"
  const toRes = parseToolText(
    await c3.rpc("tools/call", {
      name: "worker_start_task",
      arguments: { provider: "aider", prompt: "SLEEP:8000", timeout_seconds: 1, wait_seconds: 5 },
    })
  );
  assert.equal(toRes.status, "timed_out");
  assert.match(toRes.error, /timed out/i);
  console.log("PASS: hard timeout_seconds -> timed_out");

  // 3C. Worker crash -> status === "failed" + stderr_tail
  const crashRes = parseToolText(
    await c3.rpc("tools/call", {
      name: "worker_start_task",
      arguments: { provider: "aider", prompt: "CRASH:BOOM_AUTH_ERR", wait_seconds: 5 },
    })
  );
  assert.equal(crashRes.status, "failed");
  assert.match(crashRes.stderr_tail, /BOOM_AUTH_ERR/);
  console.log("PASS: worker crash + stderr_tail capture");

  // 3D. Memory cap on large stdout (128 KB > 64 KB cap)
  const floodRes = parseToolText(
    await c3.rpc("tools/call", {
      name: "worker_start_task",
      arguments: { provider: "aider", prompt: "FLOOD:128", wait_seconds: 10, max_output_chars: 200 },
    })
  );
  assert.equal(floodRes.status, "completed");
  assert.equal(floodRes.memory_capped, true);
  assert.equal(floodRes.truncated, true);
  assert.ok(floodRes.output_length <= 64 * 1024);
  console.log("PASS: bounded stdout memory cap (memory_capped=true)");

  // 3E. Worktree locking + cleanup guard while active
  const wtName = `ci-lock-${Date.now()}`;
  const wtTask = parseToolText(
    await c3.rpc("tools/call", {
      name: "worker_start_task",
      arguments: { provider: "aider", cwd: repoRoot, worktree: wtName, prompt: "SLEEP:1500", wait_seconds: 0 },
    })
  );
  const conflict = await c3.rpc("tools/call", {
    name: "worker_start_task",
    arguments: { provider: "aider", cwd: repoRoot, worktree: wtName, prompt: "ECHO:DUP", wait_seconds: 0 },
  });
  assert.equal(conflict.result.isError, true);
  assert.match(conflict.result.content[0].text, /currently locked by active task/);

  const blockedCleanup = await c3.rpc("tools/call", {
    name: "worker_cleanup_worktree",
    arguments: { cwd: repoRoot, worktree: wtName, delete_branch: true },
  });
  assert.equal(blockedCleanup.result.isError, true);
  assert.match(blockedCleanup.result.content[0].text, /Cannot cleanup worktree/);

  // Wait for task to finish, then cleanup must succeed
  await c3.rpc("tools/call", {
    name: "worker_get_task",
    arguments: { task_id: wtTask.task_id, wait_seconds: 10 },
  });
  const cleaned = parseToolText(
    await c3.rpc("tools/call", {
      name: "worker_cleanup_worktree",
      arguments: { cwd: repoRoot, worktree: wtName, delete_branch: true },
    })
  );
  assert.equal(cleaned.removed_worktree, true);
  assert.equal(cleaned.deleted_branch, true);
  console.log("PASS: worktree concurrency lock + cleanup guard + branch deletion");

  // 3F. Automatic retry (FLAKY fails attempt 1, succeeds attempt 2)
  const flakyMarker = path.join(testTasksDir, "flaky.marker");
  const retryRes = parseToolText(
    await c3.rpc("tools/call", {
      name: "worker_start_task",
      arguments: {
        provider: "aider",
        prompt: `FLAKY:${flakyMarker}`,
        max_retries: 2,
        retry_delay_ms: 100,
        wait_seconds: 10,
      },
    })
  );
  assert.equal(retryRes.status, "completed");
  assert.equal(retryRes.attempts, 2);
  assert.equal(retryRes.output.trim(), "RECOVERED_ON_RETRY");
  console.log("PASS: automatic retry (attempts=2 -> RECOVERED_ON_RETRY)");

  // 3G. Diamond DAG Workflow with {{node.output}} interpolation
  const wfRes = parseToolText(
    await c3.rpc("tools/call", {
      name: "worker_run_workflow",
      arguments: {
        name: "diamond-pipeline",
        wait_seconds: 20,
        tasks: [
          { id: "backend", provider: "aider", prompt: "ECHO:API_OK" },
          { id: "frontend", provider: "aider", prompt: "ECHO:UI_OK" },
          {
            id: "integration",
            provider: "aider",
            depends_on: ["backend", "frontend"],
            prompt: "ECHO:INT({{backend.output}}+{{frontend.output}})",
          },
          {
            id: "review",
            provider: "aider",
            depends_on: ["integration"],
            prompt: "ECHO:REV[{{integration.output}}]",
          },
        ],
      },
    })
  );
  assert.equal(wfRes.status, "completed");
  assert.equal(wfRes.nodes.review.output.trim(), "REV[INT(API_OK+UI_OK)]");
  console.log("PASS: DAG workflow (diamond + {{node.output}} interpolation)");

  // 3H. DAG cycle detection
  const cycRes = await c3.rpc("tools/call", {
    name: "worker_run_workflow",
    arguments: {
      tasks: [
        { id: "a", provider: "aider", depends_on: ["b"], prompt: "ECHO:A" },
        { id: "b", provider: "aider", depends_on: ["a"], prompt: "ECHO:B" },
      ],
    },
  });
  assert.equal(cycRes.result.isError, true);
  assert.match(cycRes.result.content[0].text, /Circular dependency/);
  console.log("PASS: DAG cycle detection");

  // 3I. DAG failure cascade -> downstream node marked skipped
  const failWf = parseToolText(
    await c3.rpc("tools/call", {
      name: "worker_run_workflow",
      arguments: {
        wait_seconds: 15,
        tasks: [
          { id: "step1", provider: "aider", prompt: "CRASH:STEP1_FAIL" },
          { id: "step2", provider: "aider", depends_on: ["step1"], prompt: "ECHO:NEVER" },
        ],
      },
    })
  );
  assert.equal(failWf.status, "failed");
  assert.equal(failWf.nodes.step1.status, "failed");
  assert.equal(failWf.nodes.step2.status, "skipped");
  console.log("PASS: DAG failure cascade (downstream skipped)");

  // 3J. Provider observability stats
  const stats = parseToolText(await c3.rpc("tools/call", { name: "worker_stats", arguments: {} }));
  assert.equal(stats.max_concurrent, 4);
  assert.ok(stats.providers.aider.total >= 15);
  assert.ok(stats.providers.aider.total_retries >= 1);
  assert.ok(stats.providers.aider.success_rate > 0);
  console.log(`PASS: worker_stats (total=${stats.providers.aider.total}, retries=${stats.providers.aider.total_retries}, success_rate=${stats.providers.aider.success_rate}%)`);

  // 3K. Dirty worktree cleanup protection (refuse without force=true, succeed with force=true)
  const dirtyWt = `ci-dirty-${Date.now()}`;
  const touchTask = parseToolText(
    await c3.rpc("tools/call", {
      name: "worker_start_task",
      arguments: { provider: "aider", cwd: repoRoot, worktree: dirtyWt, prompt: "TOUCH:uncommitted-test.txt", wait_seconds: 10 },
    })
  );
  assert.equal(touchTask.status, "completed");

  const refusedClean = await c3.rpc("tools/call", {
    name: "worker_cleanup_worktree",
    arguments: { cwd: repoRoot, worktree: dirtyWt },
  });
  assert.equal(refusedClean.result.isError, true);
  assert.match(refusedClean.result.content[0].text, /Refusing to remove dirty worktree/);

  const forcedClean = parseToolText(
    await c3.rpc("tools/call", {
      name: "worker_cleanup_worktree",
      arguments: { cwd: repoRoot, worktree: dirtyWt, force: true, delete_branch: true },
    })
  );
  assert.equal(forcedClean.removed_worktree, true);
  console.log("PASS: dirty worktree protection (blocked without force, cleaned with force=true)");

  // 3L. Task cancellation (running worker cancelled cleanly)
  const cancelTarget = parseToolText(
    await c3.rpc("tools/call", {
      name: "worker_start_task",
      arguments: { provider: "aider", prompt: "SLEEP:10000", wait_seconds: 0 },
    })
  );
  const cancelled = parseToolText(
    await c3.rpc("tools/call", { name: "worker_cancel_task", arguments: { task_id: cancelTarget.task_id } })
  );
  assert.equal(cancelled.status, "cancelled");
  console.log("PASS: worker_cancel_task (clean process-tree cancellation)");
} finally {
  c3.close();
}

// --- Suite 5: Security Allowlist (CLI_ORCHESTRATOR_ALLOWED_ROOTS) & Env Stripping (CLI_ORCHESTRATOR_STRIP_ENV) ---
const c5 = createClient({
  AIDER_BIN: mockWorkerPath,
  CLI_ORCHESTRATOR_ALLOWED_ROOTS: repoRoot,
  CLI_ORCHESTRATOR_STRIP_ENV: "SUPER_SECRET_*,DB_PASS",
  SUPER_SECRET_TOKEN: "top-secret-123",
  DB_PASS: "hunter2",
  SAFE_VAR: "visible-ok",
});
try {
  await c5.rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "security-check", version: "1.0.0" },
  });

  // Blocked outside allowed roots
  const outside = await c5.rpc("tools/call", {
    name: "worker_start_task",
    arguments: { provider: "aider", cwd: os.tmpdir(), prompt: "ECHO:NOPE" },
  });
  assert.equal(outside.result.isError, true);
  assert.match(outside.result.content[0].text, /Workspace access denied/);
  console.log("PASS: CLI_ORCHESTRATOR_ALLOWED_ROOTS blocked unauthorized cwd");

  // Stripped secrets vs preserved safe env var inside allowed root
  const secret1 = parseToolText(
    await c5.rpc("tools/call", {
      name: "worker_start_task",
      arguments: { provider: "aider", cwd: repoRoot, prompt: "ENV:SUPER_SECRET_TOKEN", wait_seconds: 10 },
    })
  );
  const secret2 = parseToolText(
    await c5.rpc("tools/call", {
      name: "worker_start_task",
      arguments: { provider: "aider", cwd: repoRoot, prompt: "ENV:DB_PASS", wait_seconds: 10 },
    })
  );
  const safeVar = parseToolText(
    await c5.rpc("tools/call", {
      name: "worker_start_task",
      arguments: { provider: "aider", cwd: repoRoot, prompt: "ENV:SAFE_VAR", wait_seconds: 10 },
    })
  );
  assert.equal(secret1.output.trim(), "MISSING");
  assert.equal(secret2.output.trim(), "MISSING");
  assert.equal(safeVar.output.trim(), "visible-ok");
  console.log("PASS: CLI_ORCHESTRATOR_STRIP_ENV stripped secrets while preserving safe env");
} finally {
  c5.close();
}

// --- Suite 6: Strict Allowlist Mode (CLI_ORCHESTRATOR_ALLOW_ENV) ---
const c6 = createClient({
  AIDER_BIN: mockWorkerPath,
  CLI_ORCHESTRATOR_ALLOW_ENV: "ALLOWED_*,EXACT_OK",
  ALLOWED_KEY: "yes-1",
  EXACT_OK: "yes-2",
  UNLISTED_SECRET: "must-not-leak",
});
try {
  await c6.rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "allowlist-check", version: "1.0.0" },
  });
  const a1 = parseToolText(
    await c6.rpc("tools/call", {
      name: "worker_start_task",
      arguments: { provider: "aider", cwd: repoRoot, prompt: "ENV:ALLOWED_KEY", wait_seconds: 10 },
    })
  );
  const a2 = parseToolText(
    await c6.rpc("tools/call", {
      name: "worker_start_task",
      arguments: { provider: "aider", cwd: repoRoot, prompt: "ENV:EXACT_OK", wait_seconds: 10 },
    })
  );
  const leaked = parseToolText(
    await c6.rpc("tools/call", {
      name: "worker_start_task",
      arguments: { provider: "aider", cwd: repoRoot, prompt: "ENV:UNLISTED_SECRET", wait_seconds: 10 },
    })
  );
  assert.equal(a1.output.trim(), "yes-1");
  assert.equal(a2.output.trim(), "yes-2");
  assert.equal(leaked.output.trim(), "MISSING");
  console.log("PASS: CLI_ORCHESTRATOR_ALLOW_ENV strict allowlist blocked unlisted secrets");
} finally {
  c6.close();
}

// --- Suite 4: Disk persistence fallback across MCP server restarts ---
const c4 = createClient();
try {
  await c4.rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "restart-check", version: "1.0.0" },
  });
  // Brief pause to allow async disk flush from c3
  await new Promise((r) => setTimeout(r, 150));
  const recovered = parseToolText(
    await c4.rpc("tools/call", { name: "worker_get_task", arguments: { task_id: savedTaskId } })
  );
  assert.equal(recovered.task_id, savedTaskId);
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.output.trim(), "W0");
  console.log("PASS: disk task recovery across server restart");
} finally {
  c4.close();
  fs.rmSync(testTasksDir, { recursive: true, force: true });
}
