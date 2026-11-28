import fs from "node:fs";
import { findInPath, tryParseJsonObject } from "./utils.mjs";

function resolveCodexBin() {
  if (process.env.CODEX_BIN && fs.existsSync(process.env.CODEX_BIN)) {
    return process.env.CODEX_BIN;
  }
  return findInPath(["codex"]);
}

export const codexAdapter = {
  id: "codex",
  displayName: "OpenAI Codex CLI",
  supportsSession: false,
  supportsNativeWorktree: false,
  supportsModelList: false,
  defaultModelHint: "o3 | gpt-5-codex",

  detect() {
    const bin = resolveCodexBin();
    return { installed: Boolean(bin), binary: bin };
  },

  buildSpawnSpec({ prompt, model, autoApprove }) {
    const bin = resolveCodexBin();
    if (!bin) throw new Error("OpenAI Codex CLI (codex) is not installed.");
    const args = ["exec", "--json"];
    if (model) args.push("-m", model);
    if (autoApprove === true) args.push("--full-auto");
    args.push(prompt);
    return { command: bin, args };
  },

  parseStreamLine(line, task) {
    try {
      const ev = JSON.parse(line);
      if (ev.thread_id && !task.sessionId) task.sessionId = ev.thread_id;
      if (ev.type === "item.completed" && ev.item?.type === "agent_message" && ev.item?.text) {
        task.textParts.push(ev.item.text);
      } else if (ev.type === "turn.completed" && ev.usage) {
        task.tokens = {
          input: ev.usage.input_tokens ?? 0,
          output: ev.usage.output_tokens ?? 0,
          reasoning: 0,
          cache: { read: ev.usage.cached_input_tokens ?? 0, write: 0 },
        };
      }
    } catch {}
  },
};

function resolveCursorBin() {
  if (process.env.CURSOR_BIN && fs.existsSync(process.env.CURSOR_BIN)) {
    return process.env.CURSOR_BIN;
  }
  return findInPath(["cursor-agent", "agent"]);
}

export const cursorAdapter = {
  id: "cursor",
  displayName: "Cursor Agent CLI",
  supportsSession: true,
  supportsNativeWorktree: false,
  supportsModelList: false,
  defaultModelHint: "auto | sonnet-4.5 | gpt-5",

  detect() {
    const bin = resolveCursorBin();
    return { installed: Boolean(bin), binary: bin };
  },

  buildSpawnSpec({ prompt, model, sessionId, autoApprove }) {
    const bin = resolveCursorBin();
    if (!bin) throw new Error("Cursor Agent CLI (cursor-agent / agent) is not installed.");
    const args = ["-p", prompt, "--output-format", "json"];
    if (model) args.push("--model", model);
    if (sessionId) args.push("--resume", sessionId);
    if (autoApprove === true) args.push("--force");
    return { command: bin, args };
  },

  parseFinalStdout(rawStdout, task) {
    const obj = tryParseJsonObject(rawStdout);
    if (!obj) {
      if (rawStdout.trim()) task.textParts.push(rawStdout.trim());
      return;
    }
    if (obj.session_id) task.sessionId = obj.session_id;
    if (typeof obj.result === "string") task.textParts.push(obj.result);
    else if (typeof obj.text === "string") task.textParts.push(obj.text);
  },
};

function resolveAiderBin() {
  if (process.env.AIDER_BIN && fs.existsSync(process.env.AIDER_BIN)) {
    return process.env.AIDER_BIN;
  }
  return findInPath(["aider"]);
}

export const aiderAdapter = {
  id: "aider",
  displayName: "Aider CLI",
  supportsSession: false,
  supportsNativeWorktree: false,
  supportsModelList: false,
  defaultModelHint: "sonnet | deepseek | gpt-4o",

  detect() {
    const bin = resolveAiderBin();
    return { installed: Boolean(bin), binary: bin };
  },

  buildSpawnSpec({ prompt, model, autoApprove }) {
    const bin = resolveAiderBin();
    if (!bin) throw new Error("Aider CLI (aider) is not installed.");
    const args = ["--message", prompt, "--no-auto-commits"];
    if (autoApprove === true) args.push("--yes");
    if (model) args.push("--model", model);
    if (bin.endsWith(".mjs") || bin.endsWith(".js")) {
      return { command: process.execPath, args: [bin, ...args] };
    }
    return { command: bin, args };
  },

  parseFinalStdout(rawStdout, task) {
    if (rawStdout.trim()) task.textParts.push(rawStdout.trim());
  },
};
