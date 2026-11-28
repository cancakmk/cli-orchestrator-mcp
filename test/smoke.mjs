import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, "..", "server", "index.mjs");

function createClient(extraEnv = {}) {
  const proc = spawn(process.execPath, [serverPath], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...extraEnv },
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

// --- Test 1: Host self-invocation guard + CLI_ORCHESTRATOR_EXCLUDE ---
const c1 = createClient({ CLI_ORCHESTRATOR_EXCLUDE: "aider" });
try {
  const init = await c1.rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "claude-code", version: "2.1.110" },
  });
  assert.equal(init.result.serverInfo.name, "cli-orchestrator-mcp");
  assert.equal(init.result.serverInfo.version, "2.2.0");
  assert.match(init.result.instructions, /worker_list_providers/);
  console.log("PASS: initialize (cli-orchestrator-mcp v2.2.0 + built-in instructions)");

  const toolsRes = await c1.rpc("tools/list");
  assert.equal(toolsRes.result.tools.length, 9);
  console.log("PASS: tools/list (9 tools)");

  const prov = parseToolText(await c1.rpc("tools/call", { name: "worker_list_providers", arguments: {} }));
  assert.equal(prov.host_provider, "claude-code");
  const cc = prov.providers.find((p) => p.provider === "claude-code");
  assert.equal(cc.is_host_client, true);
  assert.equal(cc.available_as_worker, false);
  const aider = prov.providers.find((p) => p.provider === "aider");
  assert.equal(aider.excluded, true);
  console.log("PASS: host detection (claude-code marked is_host_client=true) & exclude (aider)");

  const selfCall = await c1.rpc("tools/call", {
    name: "worker_start_task",
    arguments: { provider: "claude-code", prompt: "hello" },
  });
  assert.equal(selfCall.result.isError, true);
  assert.match(selfCall.result.content[0].text, /Self-invocation blocked/);
  console.log("PASS: self-invocation guard blocked claude-code -> claude-code");

  const exclCall = await c1.rpc("tools/call", {
    name: "worker_start_task",
    arguments: { provider: "aider", prompt: "hello" },
  });
  assert.equal(exclCall.result.isError, true);
  assert.match(exclCall.result.content[0].text, /CLI_ORCHESTRATOR_EXCLUDE/);
  console.log("PASS: CLI_ORCHESTRATOR_EXCLUDE blocked aider");
} finally {
  c1.close();
}

// --- Test 2: Hard Recursion Guard (CLI_ORCHESTRATOR_DEPTH=1) ---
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
  console.log("PASS: hard recursion guard blocked nested worker at depth=1");
} finally {
  c2.close();
}
