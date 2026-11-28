import fs from "node:fs";
import path from "node:path";
import { execCmd, findInPath, tryParseJsonObject } from "./utils.mjs";

let modelsCache = { at: 0, list: [] };

function resolveBin() {
  if (process.env.AGY_BIN && fs.existsSync(process.env.AGY_BIN)) {
    return { command: process.env.AGY_BIN, prefixArgs: [] };
  }
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    const winExe = path.join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe");
    if (fs.existsSync(winExe)) return { command: winExe, prefixArgs: [] };
  }
  const inPath = findInPath(["agy"]);
  if (inPath) return { command: inPath, prefixArgs: [] };
  return null;
}

export const antigravityAdapter = {
  id: "antigravity",
  displayName: "Antigravity CLI (agy)",
  supportsSession: true,
  supportsNativeWorktree: false,
  supportsModelList: true,
  defaultModelHint: "(default account model)",

  detect() {
    const resolved = resolveBin();
    return {
      installed: Boolean(resolved),
      binary: resolved?.command || null,
    };
  },

  async listModels(filter = "", refresh = false) {
    const resolved = resolveBin();
    if (!resolved) throw new Error("Antigravity CLI (agy) is not installed.");
    if (refresh || Date.now() - modelsCache.at > 60_000 || modelsCache.list.length === 0) {
      const { stdout } = await execCmd(resolved.command, ["models"], { timeoutMs: 15000 });
      modelsCache = {
        at: Date.now(),
        list: stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
      };
    }
    const q = (filter || "").trim().toLowerCase();
    const filtered = q ? modelsCache.list.filter((m) => m.toLowerCase().includes(q)) : modelsCache.list;
    return { provider: "antigravity", total: modelsCache.list.length, returned: filtered.length, models: filtered };
  },

  buildSpawnSpec({ prompt, model, sessionId, autoApprove }) {
    const resolved = resolveBin();
    if (!resolved) throw new Error("Antigravity CLI (agy) is not installed.");
    const args = ["--print", prompt, "--output-format", "json"];
    if (model) args.push("--model", model);
    if (sessionId) args.push("--conversation", sessionId);
    if (autoApprove === true) {
      args.push("--mode", "auto");
    } else {
      args.push("--mode", "plan");
    }
    return { command: resolved.command, args };
  },

  parseFinalStdout(rawStdout, task) {
    const obj = tryParseJsonObject(rawStdout);
    if (!obj) {
      if (rawStdout.trim()) task.textParts.push(rawStdout.trim());
      return;
    }
    if (obj.conversation_id) task.sessionId = obj.conversation_id;
    if (typeof obj.response === "string") task.textParts.push(obj.response);
    if (obj.usage) {
      task.tokens = {
        input: obj.usage.input_tokens ?? 0,
        output: obj.usage.output_tokens ?? 0,
        reasoning: obj.usage.thinking_tokens ?? 0,
        cache: { read: obj.usage.cache_read_tokens ?? 0, write: 0 },
      };
    }
    if (obj.status && obj.status !== "SUCCESS" && !task.error) {
      task.error = `Antigravity status: ${obj.status}`;
    }
  },
};
