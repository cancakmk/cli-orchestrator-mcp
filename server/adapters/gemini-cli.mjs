import fs from "node:fs";
import { findInPath, resolveNpmJs, tryParseJsonObject } from "./utils.mjs";

function resolveBin() {
  if (process.env.GEMINI_BIN && fs.existsSync(process.env.GEMINI_BIN)) {
    return { command: process.env.GEMINI_BIN, prefixArgs: [] };
  }
  const js = resolveNpmJs(["@google", "gemini-cli", "bundle", "gemini.js"]);
  if (js) return { command: process.execPath, prefixArgs: [js] };
  const inPath = findInPath(["gemini"]);
  if (inPath) return { command: inPath, prefixArgs: [] };
  return null;
}

export const geminiCliAdapter = {
  id: "gemini-cli",
  displayName: "Gemini CLI",
  supportsSession: true,
  supportsNativeWorktree: false,
  supportsModelList: false,
  defaultModelHint: "gemini-2.5-pro | gemini-2.5-flash",

  detect() {
    const resolved = resolveBin();
    return {
      installed: Boolean(resolved),
      binary: resolved ? (resolved.prefixArgs[0] || resolved.command) : null,
    };
  },

  buildSpawnSpec({ prompt, model, sessionId, autoApprove }) {
    const resolved = resolveBin();
    if (!resolved) throw new Error("Gemini CLI (gemini) is not installed.");
    const args = [...resolved.prefixArgs, "-p", prompt, "--output-format", "json"];
    if (model) args.push("-m", model);
    if (sessionId) args.push("--resume", sessionId);
    args.push("--approval-mode", autoApprove === true ? "yolo" : "plan");
    return { command: resolved.command, args };
  },

  parseFinalStdout(rawStdout, task) {
    const obj = tryParseJsonObject(rawStdout);
    if (!obj) {
      if (rawStdout.trim()) task.textParts.push(rawStdout.trim());
      return;
    }
    if (obj.session_id) task.sessionId = obj.session_id;
    if (typeof obj.response === "string") task.textParts.push(obj.response);
    else if (typeof obj.result === "string") task.textParts.push(obj.result);
    if (obj.stats?.models) {
      const first = Object.values(obj.stats.models)[0];
      if (first?.tokens) {
        task.tokens = {
          input: first.tokens.prompt ?? 0,
          output: first.tokens.candidates ?? 0,
          reasoning: first.tokens.thoughts ?? 0,
          cache: { read: first.tokens.cached ?? 0, write: 0 },
        };
      }
    }
    if (obj.error && !task.error) {
      task.error = obj.error.message || JSON.stringify(obj.error);
    }
  },
};
