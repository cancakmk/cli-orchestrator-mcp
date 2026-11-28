#!/usr/bin/env node
/**
 * Universal Multi-CLI Benchmark Suite:
 * Direct CLI vs opencode-workers-mcp (v2.0.0) across multiple local AI CLIs
 *
 * Benchmarks:
 *   1. Provider Auto-Discovery (all 7 adapters)
 *   2. Single-Task Latency:
 *      - OpenCode CLI (--standalone cold vs warm service vs MCP async)
 *      - Antigravity CLI (agy direct CLI vs MCP async) [if installed & auth]
 *   3. Same-Provider 3-Task Fan-Out (OpenCode):
 *      - Sequential CLI (--standalone) vs Sequential CLI (warm) vs Async MCP Parallel
 *   4. Cross-IDE Multi-Provider Parallel Fan-Out (OpenCode + Antigravity simultaneously!):
 *      - Sequential Direct CLIs (2x OpenCode + 1x Antigravity)
 *      - Async MCP Parallel Fan-Out (2x OpenCode + 1x Antigravity in one wave)
 *   5. Multi-Turn Session Continuation (OpenCode + Antigravity):
 *      - Turn 1 vs Turn 2 latency & prompt cache hits
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { getAdapter } from "../server/adapters/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, "..", "server", "index.mjs");
const OC_MODEL = process.env.BENCH_MODEL || "opencode-go/deepseek-v4.1-flash";

function runDirect(command, args) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (code) => {
      const elapsedMs = Date.now() - t0;
      if (code !== 0) {
        reject(new Error(`Exit ${code}: ${stderr.slice(0, 200)}`));
        return;
      }
      resolve({ elapsedMs, stdout });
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
      const t = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 90000);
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
    if (res.result?.isError) throw new Error(res.result.content[0].text);
    return JSON.parse(res.result.content[0].text);
  }

  close() {
    this.proc.kill();
  }
}

const results = {
  version: "2.0.0",
  opencodeModel: OC_MODEL,
  platform: `${process.platform} (${process.arch})`,
  node: process.version,
  timestamp: new Date().toISOString(),
  providers: [],
  benchmarks: {},
};

const mcp = new McpClient();

try {
  await mcp.rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "universal-bench", version: "2.0.0" },
  });

  // 1. Provider discovery (redact local home path before saving)
  const provRes = await mcp.call("worker_list_providers");
  const home = os.homedir();
  results.providers = provRes.providers.map((p) => ({
    ...p,
    binary: p.binary ? p.binary.replace(home, "~") : null,
  }));
  const installedIds = new Set(provRes.providers.filter((p) => p.installed).map((p) => p.provider));
  console.log("Installed CLIs:", [...installedIds].join(", "));

  const ocAdapter = getAdapter("opencode");
  const agyAdapter = getAdapter("antigravity");
  const ocBin = ocAdapter.detect().binary;
  const agyBin = agyAdapter.detect().binary;

  await mcp.call("worker_service_status", { provider: "opencode", ensure_running: true });

  // 2. Single-task latency (OpenCode + Antigravity)
  console.log("\n[1/4] Single-task latency...");
  const ocCold = await runDirect(ocBin, ["--standalone", "run", "--archived", "--format", "json", "-m", OC_MODEL, "Sadece 'OK1' yaz."]);
  const ocWarmCli = await runDirect(ocBin, ["run", "--archived", "--format", "json", "-m", OC_MODEL, "Sadece 'OK2' yaz."]);

  const tOcMcp = Date.now();
  const ocMcp = await mcp.call("worker_start_task", {
    provider: "opencode",
    model: OC_MODEL,
    prompt: "Sadece 'OK3' yaz.",
    wait_seconds: 45,
  });
  const ocMcpMs = Date.now() - tOcMcp;

  results.benchmarks.singleTask = {
    opencodeCliStandaloneMs: ocCold.elapsedMs,
    opencodeCliWarmMs: ocWarmCli.elapsedMs,
    opencodeMcpMs: ocMcpMs,
  };
  console.log(`  OpenCode: cold CLI ${ocCold.elapsedMs}ms | warm CLI ${ocWarmCli.elapsedMs}ms | MCP ${ocMcpMs}ms`);

  let agyWorks = false;
  if (installedIds.has("antigravity")) {
    try {
      const agyCli = await runDirect(agyBin, ["--print", "Sadece 'OK4' yaz.", "--output-format", "json", "--mode", "plan"]);
      const tAgyMcp = Date.now();
      const agyMcp = await mcp.call("worker_start_task", {
        provider: "antigravity",
        prompt: "Sadece 'OK5' yaz.",
        wait_seconds: 45,
      });
      const agyMcpMs = Date.now() - tAgyMcp;
      if (agyMcp.status === "completed") {
        agyWorks = true;
        results.benchmarks.singleTask.antigravityCliMs = agyCli.elapsedMs;
        results.benchmarks.singleTask.antigravityMcpMs = agyMcpMs;
        console.log(`  Antigravity (agy): direct CLI ${agyCli.elapsedMs}ms | MCP ${agyMcpMs}ms`);
      }
    } catch (e) {
      console.log("  Antigravity skipped:", e.message);
    }
  }

  // 3. Same-provider 3-task fan-out (OpenCode)
  console.log("\n[2/4] 3-task fan-out (OpenCode)...");
  const prompts3 = [
    "Sadece 'A:10' yaz.",
    "Sadece 'B:20' yaz.",
    "Sadece 'C:30' yaz.",
  ];
  const tSeqCold = Date.now();
  for (const p of prompts3) {
    await runDirect(ocBin, ["--standalone", "run", "--archived", "--format", "json", "-m", OC_MODEL, p]);
  }
  const seqColdMs = Date.now() - tSeqCold;

  const tSeqWarm = Date.now();
  for (const p of prompts3) {
    await runDirect(ocBin, ["run", "--archived", "--format", "json", "-m", OC_MODEL, p]);
  }
  const seqWarmMs = Date.now() - tSeqWarm;

  const tMcp3 = Date.now();
  const s3 = [];
  for (const p of prompts3) {
    s3.push(await mcp.call("worker_start_task", { provider: "opencode", model: OC_MODEL, prompt: p, wait_seconds: 0 }));
  }
  const mcp3DispatchMs = Date.now() - tMcp3;
  await Promise.all(s3.map((s) => mcp.call("worker_get_task", { task_id: s.task_id, wait_seconds: 45 })));
  const mcp3TotalMs = Date.now() - tMcp3;

  results.benchmarks.opencodeThreeTaskFanout = {
    cliStandaloneSeqMs: seqColdMs,
    cliWarmSeqMs: seqWarmMs,
    mcpDispatchBlockingMs: mcp3DispatchMs,
    mcpParallelTotalMs: mcp3TotalMs,
    speedupVsCold: Number((seqColdMs / mcp3TotalMs).toFixed(2)),
    speedupVsWarm: Number((seqWarmMs / mcp3TotalMs).toFixed(2)),
  };
  console.log(`  Cold seq: ${seqColdMs}ms | Warm seq: ${seqWarmMs}ms | MCP dispatch: ${mcp3DispatchMs}ms | MCP parallel: ${mcp3TotalMs}ms`);

  // 4. Cross-IDE Multi-Provider Parallel Fan-Out (2x OpenCode + 1x Antigravity)
  if (agyWorks) {
    console.log("\n[3/4] Cross-IDE parallel fan-out (2x OpenCode + 1x Antigravity)...");
    const tCrossSeq = Date.now();
    await runDirect(ocBin, ["run", "--archived", "--format", "json", "-m", OC_MODEL, "Sadece 'OC1' yaz."]);
    await runDirect(ocBin, ["run", "--archived", "--format", "json", "-m", OC_MODEL, "Sadece 'OC2' yaz."]);
    await runDirect(agyBin, ["--print", "Sadece 'AGY1' yaz.", "--output-format", "json", "--mode", "plan"]);
    const crossSeqMs = Date.now() - tCrossSeq;

    const tCrossPar = Date.now();
    const c1 = await mcp.call("worker_start_task", { provider: "opencode", model: OC_MODEL, prompt: "Sadece 'OC1' yaz.", wait_seconds: 0 });
    const c2 = await mcp.call("worker_start_task", { provider: "opencode", model: OC_MODEL, prompt: "Sadece 'OC2' yaz.", wait_seconds: 0 });
    const c3 = await mcp.call("worker_start_task", { provider: "antigravity", prompt: "Sadece 'AGY1' yaz.", wait_seconds: 0 });
    const crossDispatchMs = Date.now() - tCrossPar;

    const crossDone = await Promise.all([
      mcp.call("worker_get_task", { task_id: c1.task_id, wait_seconds: 45 }),
      mcp.call("worker_get_task", { task_id: c2.task_id, wait_seconds: 45 }),
      mcp.call("worker_get_task", { task_id: c3.task_id, wait_seconds: 45 }),
    ]);
    const crossParMs = Date.now() - tCrossPar;

    results.benchmarks.crossIdeFanout = {
      providersUsed: ["opencode", "opencode", "antigravity"],
      directCliSequentialMs: crossSeqMs,
      mcpAsyncDispatchBlockingMs: crossDispatchMs,
      mcpParallelTotalMs: crossParMs,
      speedup: Number((crossSeqMs / crossParMs).toFixed(2)),
      outputs: crossDone.map((d) => ({ provider: d.provider, output: d.output.trim(), elapsed_ms: d.elapsed_ms })),
    };
    console.log(`  Cross-IDE seq: ${crossSeqMs}ms | MCP dispatch: ${crossDispatchMs}ms | MCP parallel: ${crossParMs}ms (${results.benchmarks.crossIdeFanout.speedup}x)`);
  }

  // 5. Multi-turn session continuation (OpenCode + Antigravity)
  console.log("\n[4/4] Multi-turn session continuation...");
  const tOc1 = Date.now();
  const ocT1 = await mcp.call("worker_start_task", {
    provider: "opencode",
    model: OC_MODEL,
    prompt: "Aklinda '17' sayisini tut ve sadece 'TAMAM' yaz.",
    wait_seconds: 45,
  });
  const ocT1Ms = Date.now() - tOc1;

  const tOc2 = Date.now();
  const ocT2 = await mcp.call("worker_start_task", {
    provider: "opencode",
    model: OC_MODEL,
    session_id: ocT1.session_id,
    prompt: "Aklinda tuttugun sayinin 3 katini sadece rakamla yaz.",
    wait_seconds: 45,
  });
  const ocT2Ms = Date.now() - tOc2;

  results.benchmarks.sessionContinuation = {
    opencode: {
      turn1Ms: ocT1Ms,
      turn2Ms: ocT2Ms,
      turn2Output: ocT2.output.trim(),
      turn2Tokens: ocT2.tokens,
    },
  };
  console.log(`  OpenCode session: T1 ${ocT1Ms}ms -> T2 ${ocT2Ms}ms (output: ${ocT2.output.trim()})`);

  if (agyWorks) {
    const tA1 = Date.now();
    const agyT1 = await mcp.call("worker_start_task", {
      provider: "antigravity",
      prompt: "Aklinda '12' sayisini tut ve sadece 'TAMAM' yaz.",
      wait_seconds: 45,
    });
    const agyT1Ms = Date.now() - tA1;

    const tA2 = Date.now();
    const agyT2 = await mcp.call("worker_start_task", {
      provider: "antigravity",
      session_id: agyT1.session_id,
      prompt: "Aklinda tuttugun sayinin 4 katini sadece rakamla yaz.",
      wait_seconds: 45,
    });
    const agyT2Ms = Date.now() - tA2;

    results.benchmarks.sessionContinuation.antigravity = {
      turn1Ms: agyT1Ms,
      turn2Ms: agyT2Ms,
      turn2Output: agyT2.output.trim(),
      turn2Tokens: agyT2.tokens,
    };
    console.log(`  Antigravity session: T1 ${agyT1Ms}ms -> T2 ${agyT2Ms}ms (output: ${agyT2.output.trim()})`);
  }

  const outPath = path.resolve(__dirname, "latest-results.json");
  fs.writeFileSync(outPath, JSON.stringify(results, null, 2), "utf8");
  console.log(`\nSaved universal benchmark results to ${outPath}`);
} finally {
  mcp.close();
}
