#!/usr/bin/env node
/**
 * Universal Multi-CLI Orchestration Benchmark Suite (v3.1)
 * Direct CLI vs cli-orchestrator-mcp across multiple local AI CLIs
 *
 * Benchmarks:
 *   1. MCP Engine Micro-Benchmarks (provider discovery cold vs cached)
 *   2. Single-Task Latency (OpenCode cold/warm/MCP + Antigravity CLI/MCP)
 *   3. Same-Provider 3-Task Fan-Out + Single-Call worker_wait_tasks
 *   4. Cross-IDE Multi-Provider Parallel Fan-Out (2x OpenCode + 1x Antigravity)
 *   5. Live Multi-Stage DAG Workflow (worker_run_workflow with depends_on + {{node.output}})
 *   6. Multi-Turn Session Continuation & Prompt Cache Hit Rate (OpenCode + Antigravity)
 *   7. Final worker_stats Observability Snapshot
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
    this.proc = spawn(process.execPath, [SERVER_PATH], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, CLI_ORCHESTRATOR_MAX_CONCURRENT: "6" },
    });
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
  version: "3.1.1",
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
    clientInfo: { name: "benchmark-runner", version: "3.1.1" },
  });

  // 0. Micro-benchmark: provider discovery cold vs cached
  const tProvCold = Date.now();
  const provRes = await mcp.call("worker_list_providers", { refresh: true });
  const provColdMs = Date.now() - tProvCold;
  const tProvWarm = Date.now();
  await mcp.call("worker_list_providers");
  const provCachedMs = Date.now() - tProvWarm;

  const home = os.homedir();
  results.providers = provRes.providers.map((p) => ({
    ...p,
    binary: p.binary ? p.binary.replace(home, "~") : null,
  }));
  results.benchmarks.engineOverhead = {
    providerDiscoveryColdMs: provColdMs,
    providerDiscoveryCachedMs: provCachedMs,
  };

  const installedIds = new Set(provRes.providers.filter((p) => p.installed).map((p) => p.provider));
  console.log(`Installed CLIs: ${[...installedIds].join(", ")} (discovery: ${provColdMs}ms cold -> ${provCachedMs}ms cached)`);

  const ocAdapter = getAdapter("opencode");
  const agyAdapter = getAdapter("antigravity");
  const ocBin = ocAdapter.detect().binary;
  const agyBin = agyAdapter.detect().binary;

  await mcp.call("worker_service_status", { provider: "opencode", ensure_running: true });

  // 1. Single-task latency
  console.log("\n[1/5] Single-task latency...");
  const ocCold = await runDirect(ocBin, ["--standalone", "run", "--archived", "--format", "json", "-m", OC_MODEL, "Sadece 'OK1' yaz."]);
  const ocWarmCli = await runDirect(ocBin, ["run", "--archived", "--format", "json", "-m", OC_MODEL, "Sadece 'OK2' yaz."]);

  const tOcMcp = Date.now();
  await mcp.call("worker_start_task", {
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

  // 2. Same-provider 3-task fan-out + single-call worker_wait_tasks
  console.log("\n[2/5] 3-task fan-out (OpenCode + worker_wait_tasks)...");
  const prompts3 = ["Sadece 'A:10' yaz.", "Sadece 'B:20' yaz.", "Sadece 'C:30' yaz."];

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
  await mcp.call("worker_wait_tasks", {
    task_ids: s3.map((s) => s.task_id),
    mode: "all",
    wait_seconds: 45,
  });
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

  // 3. Cross-IDE parallel fan-out (2x OpenCode + 1x Antigravity)
  if (agyWorks) {
    console.log("\n[3/5] Cross-IDE parallel fan-out (2x OpenCode + 1x Antigravity)...");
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

    const crossWaited = await mcp.call("worker_wait_tasks", {
      task_ids: [c1.task_id, c2.task_id, c3.task_id],
      mode: "all",
      wait_seconds: 45,
    });
    const crossParMs = Date.now() - tCrossPar;

    results.benchmarks.crossIdeFanout = {
      providersUsed: ["opencode", "opencode", "antigravity"],
      directCliSequentialMs: crossSeqMs,
      mcpAsyncDispatchBlockingMs: crossDispatchMs,
      mcpParallelTotalMs: crossParMs,
      speedup: Number((crossSeqMs / crossParMs).toFixed(2)),
      outputs: crossWaited.tasks.map((d) => ({ provider: d.provider, output: d.output.trim(), elapsed_ms: d.elapsed_ms })),
    };
    console.log(`  Cross-IDE seq: ${crossSeqMs}ms | MCP dispatch: ${crossDispatchMs}ms | MCP parallel: ${crossParMs}ms (${results.benchmarks.crossIdeFanout.speedup}x)`);
  }

  // 4. Live Multi-Stage DAG Workflow (worker_run_workflow)
  console.log("\n[4/5] Live 3-node DAG workflow (2 parallel -> 1 downstream with {{output}})...");
  const tDag = Date.now();
  const dagRes = await mcp.call("worker_run_workflow", {
    name: "live-benchmark-dag",
    wait_seconds: 60,
    tasks: [
      { id: "api", provider: "opencode", model: OC_MODEL, prompt: "Sadece 'API=200' yaz, baska hicbir sey yazma." },
      { id: "ui", provider: "opencode", model: OC_MODEL, prompt: "Sadece 'UI=READY' yaz, baska hicbir sey yazma." },
      {
        id: "merge_check",
        provider: "opencode",
        model: OC_MODEL,
        depends_on: ["api", "ui"],
        prompt: "Gelen iki sonucu birlestirip sadece 'MERGED({{api.output}}+{{ui.output}})' yaz.",
      },
    ],
  });
  const dagMs = Date.now() - tDag;
  results.benchmarks.liveDagWorkflow = {
    status: dagRes.status,
    totalMs: dagMs,
    mcpToolCallsUsed: 1,
    outputs: {
      api: dagRes.nodes.api.output.trim(),
      ui: dagRes.nodes.ui.output.trim(),
      merge_check: dagRes.nodes.merge_check.output.trim(),
    },
  };
  console.log(`  DAG (${dagRes.status}) in ${dagMs}ms (1 MCP call) -> ${dagRes.nodes.merge_check.output.trim()}`);

  // 5. Multi-turn session continuation (OpenCode + Antigravity)
  console.log("\n[5/5] Multi-turn session continuation...");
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

  const ocCacheHitPct = ocT2.tokens
    ? Number(((ocT2.tokens.cache.read / Math.max(1, ocT2.tokens.cache.read + ocT2.tokens.input)) * 100).toFixed(1))
    : null;

  results.benchmarks.sessionContinuation = {
    opencode: {
      turn1Ms: ocT1Ms,
      turn2Ms: ocT2Ms,
      turn2Output: ocT2.output.trim(),
      turn2Tokens: ocT2.tokens,
      cacheHitPercent: ocCacheHitPct,
    },
  };
  console.log(`  OpenCode session: T1 ${ocT1Ms}ms -> T2 ${ocT2Ms}ms (output: ${ocT2.output.trim()}, cache hit: ${ocCacheHitPct}%)`);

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

  // Final observability snapshot from worker_stats
  results.benchmarks.finalWorkerStats = await mcp.call("worker_stats");

  const outPath = path.resolve(__dirname, "latest-results.json");
  fs.writeFileSync(outPath, JSON.stringify(results, null, 2), "utf8");
  console.log(`\nSaved v3.1 benchmark results to ${outPath}`);
} finally {
  mcp.close();
}
