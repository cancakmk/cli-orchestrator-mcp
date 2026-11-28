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
    clientInfo: { name: "smoke-test", version: "1.0.0" },
  });
  assert.equal(init.result.serverInfo.name, "opencode-workers-mcp");
  console.log("PASS: initialize");

  const toolsRes = await rpc("tools/list");
  const names = toolsRes.result.tools.map((t) => t.name);
  for (const expected of [
    "opencode_service_status",
    "opencode_list_models",
    "opencode_start_task",
    "opencode_get_task",
    "opencode_list_tasks",
    "opencode_cancel_task",
  ]) {
    assert.ok(names.includes(expected), `Missing tool: ${expected}`);
  }
  console.log("PASS: tools/list (" + names.length + " tools)");

  const listEmpty = parseToolText(await rpc("tools/call", { name: "opencode_list_tasks", arguments: {} }));
  assert.equal(listEmpty.count, 0);
  console.log("PASS: opencode_list_tasks (empty)");

  if (process.env.LIVE_TEST === "1") {
    const svc = parseToolText(
      await rpc("tools/call", { name: "opencode_service_status", arguments: { ensure_running: true } })
    );
    assert.equal(svc.running, true);
    console.log("PASS: opencode_service_status ->", svc.url);

    const models = parseToolText(await rpc("tools/call", { name: "opencode_list_models", arguments: {} }));
    assert.ok(models.total > 0, "Expected at least 1 model from opencode");
    console.log("PASS: opencode_list_models ->", models.total, "models");
  }
} finally {
  proc.kill();
}
