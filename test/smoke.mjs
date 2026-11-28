import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, "..", "server", "index.mjs");
const proc = spawn(process.execPath, [serverPath], { stdio: ["pipe", "pipe", "pipe"] });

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

proc.stderr.on("data", (d) => process.stderr.write(`[server stderr] ${d}`));

function rpc(method, params = {}) {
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
}

function parseToolText(res) {
  assert.ok(!res.result?.isError, `Tool error: ${res.result?.content?.[0]?.text}`);
  return JSON.parse(res.result.content[0].text);
}

try {
  const init = await rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "smoke-test", version: "2.1.0" },
  });
  assert.equal(init.result.serverInfo.name, "cli-orchestrator-mcp");
  assert.equal(init.result.serverInfo.version, "2.1.0");
  console.log("PASS: initialize (cli-orchestrator-mcp v2.1.0)");

  const toolsRes = await rpc("tools/list");
  const names = toolsRes.result.tools.map((t) => t.name);
  for (const expected of [
    "worker_list_providers",
    "worker_service_status",
    "worker_list_models",
    "worker_start_task",
    "worker_get_task",
    "worker_wait_tasks",
    "worker_list_tasks",
    "worker_cancel_task",
    "worker_cleanup_worktree",
  ]) {
    assert.ok(names.includes(expected), `Missing tool: ${expected}`);
  }
  console.log("PASS: tools/list (" + names.length + " tools)");

  const t0 = Date.now();
  const providers = parseToolText(await rpc("tools/call", { name: "worker_list_providers", arguments: {} }));
  const firstMs = Date.now() - t0;
  const t1 = Date.now();
  await rpc("tools/call", { name: "worker_list_providers", arguments: {} });
  const cachedMs = Date.now() - t1;
  assert.equal(providers.providers.length, 7);
  const installed = providers.providers.filter((p) => p.installed).map((p) => p.provider);
  console.log(`PASS: worker_list_providers (7 adapters, cold ${firstMs}ms -> cached ${cachedMs}ms, installed: ${installed.join(", ") || "none"})`);

  const listEmpty = parseToolText(await rpc("tools/call", { name: "worker_list_tasks", arguments: {} }));
  assert.equal(listEmpty.count, 0);
  console.log("PASS: worker_list_tasks (empty)");

  if (process.env.LIVE_TEST === "1" && installed.includes("opencode")) {
    const svc = parseToolText(
      await rpc("tools/call", {
        name: "worker_service_status",
        arguments: { provider: "opencode", ensure_running: true },
      })
    );
    assert.equal(svc.running, true);
    console.log("PASS: worker_service_status (opencode) ->", svc.url);

    // Test batch worker_wait_tasks + max_output_chars
    const s1 = parseToolText(await rpc("tools/call", {
      name: "worker_start_task",
      arguments: { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", prompt: "Sadece 'ALPHA' yaz.", wait_seconds: 0 },
    }));
    const s2 = parseToolText(await rpc("tools/call", {
      name: "worker_start_task",
      arguments: { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", prompt: "Sadece 'BETA' yaz.", wait_seconds: 0 },
    }));
    const waited = parseToolText(await rpc("tools/call", {
      name: "worker_wait_tasks",
      arguments: { task_ids: [s1.task_id, s2.task_id], mode: "all", wait_seconds: 30, max_output_chars: 100 },
    }));
    assert.equal(waited.all_done, true);
    assert.equal(waited.tasks.length, 2);
    console.log("PASS: worker_wait_tasks (2 parallel tasks in 1 call ->", waited.tasks.map((t) => t.output.trim()).join(", "), ")");
  }
} finally {
  proc.kill();
}
