#!/usr/bin/env node
/**
 * Benchmark: Direct OpenCode CLI vs opencode-workers-mcp (Async Tasks)
 *
 * Measures:
 *   1. Single-task latency:
 *      - CLI (--standalone, cold start)
 *      - CLI (warm service, synchronous)
 *      - MCP (warm service, async task)
 *   2. 3-Task Fan-out (Total wall-clock time & Lead blocking/dispatch time):
 *      - Sequential CLI (--standalone)
 *      - Sequential CLI (warm service)
 *      - Async MCP parallel fan-out (wait_seconds=0 x 3, then collect)
 *   3. Multi-turn Revision (Session continuation via MCP session_id):
 *      - Turn 1 + Turn 2 latency & prompt cache hits
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, "..", "server", "index.mjs");
const MODEL = process.env.BENCH_MODEL || "opencode-go/deepseek-v4.1-flash";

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
    if (fs.existsSync(candidate)) return candidate;
  }
  return process.platform === "win32" ? "opencode.exe" : "opencode";
}

const OPENCODE_BIN = resolveOpenCodeBin();

function runDirectCli(prompt, { standalone = false } = {}) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const args = ["run", "--archived", "--format", "json", "-m", MODEL];
    if (standalone) args.unshift("--standalone");
    args.push(prompt);

    const child = spawn(OPENCODE_BIN, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let out = "";
    let err = "";
    let text = "";
    let tokens = null;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (c) => (out += c));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c) => (err += c));

    child.on("close", (code) => {
      const elapsedMs = Date.now() - t0;
      if (code !== 0) {
        reject(new Error(`CLI exited ${code}: ${err}`));
        return;
      }
      for (const line of out.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.type === "text" && ev.part?.text) text += ev.part.text;
          if (ev.type === "step_finish" && ev.part?.tokens) tokens = ev.part.tokens;
        } catch {}
      }
      resolve({ elapsedMs, output: text.trim(), tokens });
    });
  });
}

class McpClient {
  constructor() {
    this.proc = spawn(process.execPath, [SERVER_PATH], { stdio: ["pipe", "pipe", "pipe"] });
    this.pending = new Map();
    this.nextId = 1;
    const rl = readline.createInterface({ input: this.proc.stdout });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        resolve(msg);
      }
    });
  }

  rpc(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 60000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(t);
          resolve(v);
        },
      });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async call(name, args = {}) {
    const res = await this.rpc("tools/call", { name, arguments: args });
    if (res.result?.isError) {
      throw new Error(res.result.content[0].text);
    }
    return JSON.parse(res.result.content[0].text);
  }

  close() {
    this.proc.kill();
  }
}

const PROMPTS_3 = [
  "Sadece 'A: 10' yaz, baska hicbir sey yazma.",
  "Sadece 'B: 20' yaz, baska hicbir sey yazma.",
  "Sadece 'C: 30' yaz, baska hicbir sey yazma.",
];

const results = {
  model: MODEL,
  platform: `${process.platform} (${process.arch})`,
  node: process.version,
  timestamp: new Date().toISOString(),
  benchmarks: {},
};

const mcp = new McpClient();

try {
  await mcp.rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "benchmark", version: "1.0.0" },
  });
  // Ensure warm service is running before warm tests
  await mcp.call("opencode_service_status", { ensure_running: true });

  console.log(`\nRunning benchmarks on model: ${MODEL}\n`);

  // --- BENCHMARK 1: Single-task latency ---
  console.log("[1/3] Single-task latency...");
  const b1Cold = await runDirectCli("Sadece 'OK1' yaz.", { standalone: true });
  const b1WarmCli = await runDirectCli("Sadece 'OK2' yaz.", { standalone: false });

  const tMcp1 = Date.now();
  const mcp1 = await mcp.call("opencode_start_task", {
    model: MODEL,
    prompt: "Sadece 'OK3' yaz.",
    wait_seconds: 30,
  });
  const b1McpMs = Date.now() - tMcp1;

  results.benchmarks.singleTask = {
    cliStandaloneMs: b1Cold.elapsedMs,
    cliWarmMs: b1WarmCli.elapsedMs,
    mcpWarmMs: b1McpMs,
    outputs: [b1Cold.output, b1WarmCli.output, mcp1.output.trim()],
  };
  console.log("  CLI (--standalone, cold):", b1Cold.elapsedMs, "ms");
  console.log("  CLI (warm service):      ", b1WarmCli.elapsedMs, "ms");
  console.log("  MCP (warm service):      ", b1McpMs, "ms");

  // --- BENCHMARK 2: 3-task fan-out ---
  console.log("\n[2/3] 3-task fan-out (Sequential CLI vs Async MCP parallel)...");

  const tSeqCold = Date.now();
  for (const p of PROMPTS_3) {
    await runDirectCli(p, { standalone: true });
  }
  const seqColdMs = Date.now() - tSeqCold;

  const tSeqWarm = Date.now();
  for (const p of PROMPTS_3) {
    await runDirectCli(p, { standalone: false });
  }
  const seqWarmMs = Date.now() - tSeqWarm;

  const tMcpPar = Date.now();
  const started = [];
  for (const p of PROMPTS_3) {
    started.push(
      await mcp.call("opencode_start_task", {
        model: MODEL,
        prompt: p,
        wait_seconds: 0,
      })
    );
  }
  const mcpDispatchMs = Date.now() - tMcpPar;

  const completed = await Promise.all(
    started.map((s) =>
      mcp.call("opencode_get_task", { task_id: s.task_id, wait_seconds: 30 })
    )
  );
  const mcpParallelTotalMs = Date.now() - tMcpPar;

  results.benchmarks.threeTaskFanout = {
    cliStandaloneSequentialMs: seqColdMs,
    cliWarmSequentialMs: seqWarmMs,
    mcpAsyncDispatchBlockingMs: mcpDispatchMs,
    mcpAsyncParallelTotalMs: mcpParallelTotalMs,
    speedupVsStandalone: Number((seqColdMs / mcpParallelTotalMs).toFixed(2)),
    speedupVsWarmSequential: Number((seqWarmMs / mcpParallelTotalMs).toFixed(2)),
    outputs: completed.map((c) => c.output.trim()),
  };
  console.log("  CLI sequential (--standalone):", seqColdMs, "ms");
  console.log("  CLI sequential (warm):       ", seqWarmMs, "ms");
  console.log("  MCP async dispatch (blocking):", mcpDispatchMs, "ms");
  console.log("  MCP async parallel total:    ", mcpParallelTotalMs, "ms");

  // --- BENCHMARK 3: Multi-turn Session Continuation ---
  console.log("\n[3/3] Multi-turn session continuation (MCP session_id)...");
  const tTurn1 = Date.now();
  const turn1 = await mcp.call("opencode_start_task", {
    model: MODEL,
    prompt: "Aklinda '17' sayisini tut ve sadece 'TAMAM' yaz.",
    wait_seconds: 30,
  });
  const turn1Ms = Date.now() - tTurn1;

  const tTurn2 = Date.now();
  const turn2 = await mcp.call("opencode_start_task", {
    model: MODEL,
    session_id: turn1.session_id,
    prompt: "Aklinda tuttugun sayinin 3 katini sadece rakamla yaz.",
    wait_seconds: 30,
  });
  const turn2Ms = Date.now() - tTurn2;

  results.benchmarks.sessionContinuation = {
    turn1Ms,
    turn2Ms,
    turn1Output: turn1.output.trim(),
    turn2Output: turn2.output.trim(),
    turn2Tokens: turn2.tokens,
    sessionId: turn1.session_id,
  };
  console.log("  Turn 1:", turn1Ms, "ms ->", turn1.output.trim());
  console.log("  Turn 2 (same session):", turn2Ms, "ms ->", turn2.output.trim());

  const outPath = path.resolve(__dirname, "latest-results.json");
  fs.writeFileSync(outPath, JSON.stringify(results, null, 2), "utf8");
  console.log(`\nSaved raw results to ${outPath}`);
} finally {
  mcp.close();
}
