import fs from "node:fs";
import { execCmd, findInPath, resolveNpmBin } from "./utils.mjs";

let lastServiceOkAt = 0;
let serviceUrlCache = null;
let modelsCache = { at: 0, list: [] };

function resolveBin() {
  if (process.env.OPENCODE_BIN && fs.existsSync(process.env.OPENCODE_BIN)) {
    return { command: process.env.OPENCODE_BIN, prefixArgs: [] };
  }
  const winExe = resolveNpmBin(["@opencode", "cli", "bin", "opencode.exe"]);
  if (winExe) return { command: winExe, prefixArgs: [] };
  const inPath = findInPath(["opencode"]);
  if (inPath) return { command: inPath, prefixArgs: [] };
  return null;
}

export const opencodeAdapter = {
  id: "opencode",
  displayName: "OpenCode CLI",
  supportsSession: true,
  supportsNativeWorktree: true,
  supportsModelList: true,
  defaultModelHint: "opencode-go/deepseek-v4.1-flash",

  detect() {
    const resolved = resolveBin();
    return {
      installed: Boolean(resolved),
      binary: resolved?.command || null,
    };
  },

  async checkService(ensureRunning = false) {
    const resolved = resolveBin();
    if (!resolved) throw new Error("opencode CLI is not installed.");
    try {
      const { stdout } = await execCmd(resolved.command, ["service", "status"], { timeoutMs: 10000 });
      if (stdout && stdout.toLowerCase() !== "stopped") {
        lastServiceOkAt = Date.now();
        serviceUrlCache = stdout;
        return { running: true, url: stdout };
      }
    } catch {}
    if (!ensureRunning) return { running: false, url: null };
    const { stdout } = await execCmd(resolved.command, ["service", "start"], { timeoutMs: 20000 });
    lastServiceOkAt = Date.now();
    serviceUrlCache = stdout;
    return { running: true, url: stdout, startedNow: true };
  },

  async beforeRun() {
    if (Date.now() - lastServiceOkAt < 30_000 && serviceUrlCache) return;
    await this.checkService(true);
  },

  async listModels(filter = "", refresh = false) {
    const resolved = resolveBin();
    if (!resolved) throw new Error("opencode CLI is not installed.");
    if (refresh || Date.now() - modelsCache.at > 60_000 || modelsCache.list.length === 0) {
      const { stdout } = await execCmd(resolved.command, ["models"], { timeoutMs: 15000 });
      modelsCache = {
        at: Date.now(),
        list: stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
      };
    }
    const q = (filter || "").trim().toLowerCase();
    const filtered = q ? modelsCache.list.filter((m) => m.toLowerCase().includes(q)) : modelsCache.list;
    return { provider: "opencode", total: modelsCache.list.length, returned: filtered.length, models: filtered };
  },

  buildSpawnSpec({ prompt, model, sessionId, worktree, autoApprove, archived, title }) {
    const resolved = resolveBin();
    if (!resolved) throw new Error("opencode CLI is not installed.");
    const args = ["run", "--format", "json"];
    if (model) args.push("-m", model);
    if (archived !== false) args.push("--archived");
    if (sessionId) args.push("--session", sessionId);
    if (worktree) args.push("--worktree", worktree);
    if (autoApprove === true) args.push("--auto");
    if (title) args.push("--title", title);
    args.push(prompt);
    return { command: resolved.command, args };
  },

  parseStreamLine(line, task) {
    try {
      const ev = JSON.parse(line);
      if (ev.sessionID && !task.sessionId) task.sessionId = ev.sessionID;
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
    } catch {}
  },
};
