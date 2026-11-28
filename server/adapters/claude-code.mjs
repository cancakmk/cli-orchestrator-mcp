import fs from "node:fs";
import { findInPath, resolveNpmJs, tryParseJsonObject } from "./utils.mjs";

function resolveBin() {
  if (process.env.CLAUDE_BIN && fs.existsSync(process.env.CLAUDE_BIN)) {
    return { command: process.env.CLAUDE_BIN, prefixArgs: [] };
  }
  const js = resolveNpmJs(["@anthropic-ai", "claude-code", "cli.js"]);
  if (js) return { command: process.execPath, prefixArgs: [js] };
  const inPath = findInPath(["claude"]);
  if (inPath) return { command: inPath, prefixArgs: [] };
  return null;
}

export const claudeCodeAdapter = {
  id: "claude-code",
  displayName: "Claude Code CLI",
  supportsSession: true,
  supportsNativeWorktree: false,
  supportsModelList: false,
  defaultModelHint: "sonnet | opus | claude-sonnet-4-6",

  detect() {
    const resolved = resolveBin();
    return {
      installed: Boolean(resolved),
      binary: resolved ? (resolved.prefixArgs[0] || resolved.command) : null,
    };
  },

  buildSpawnSpec({ prompt, model, sessionId, autoApprove }) {
    const resolved = resolveBin();
    if (!resolved) throw new Error("Claude Code CLI (claude) is not installed.");
    const args = [...resolved.prefixArgs, "-p", prompt, "--output-format", "json"];
    if (model) args.push("--model", model);
    if (sessionId) args.push("--resume", sessionId);
    args.push("--permission-mode", autoApprove === true ? "acceptEdits" : "plan");
    return { command: resolved.command, args };
  },

  parseFinalStdout(rawStdout, task) {
    const obj = tryParseJsonObject(rawStdout);
    if (!obj) {
      if (rawStdout.trim()) task.textParts.push(rawStdout.trim());
      return;
    }
    if (obj.session_id) task.sessionId = obj.session_id;
    if (typeof obj.result === "string") task.textParts.push(obj.result);
    if (typeof obj.total_cost_usd === "number") task.cost = obj.total_cost_usd;
    if (obj.usage) {
      task.tokens = {
        input: obj.usage.input_tokens ?? 0,
        output: obj.usage.output_tokens ?? 0,
        reasoning: 0,
        cache: {
          read: obj.usage.cache_read_input_tokens ?? 0,
          write: obj.usage.cache_creation_input_tokens ?? 0,
        },
      };
    }
    if (obj.is_error && !task.error) {
      task.error = obj.result || "Claude Code returned an error.";
    }
  },
};
