import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function execCmd(command, args, { timeoutMs = 15000, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      {
        cwd,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`${err.message}\n${stderr || ""}`.trim()));
          return;
        }
        resolve({ stdout: (stdout || "").trim(), stderr: (stderr || "").trim() });
      }
    );
    child.stdin?.end();
  });
}

export function findInPath(names) {
  const pathEnv = process.env.PATH || "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === "win32"
      ? [".exe", ".cmd", ".bat", ""]
      : [""];

  for (const name of names) {
    for (const dir of dirs) {
      for (const ext of exts) {
        const full = path.join(dir, name.endsWith(ext) ? name : name + ext);
        if (fs.existsSync(full)) return full;
      }
    }
  }
  return null;
}

export function resolveNpmJs(relPath) {
  if (process.platform === "win32" && process.env.APPDATA) {
    const p = path.join(process.env.APPDATA, "npm", "node_modules", ...relPath);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export function resolveNpmBin(relPath) {
  if (process.platform === "win32" && process.env.APPDATA) {
    const p = path.join(process.env.APPDATA, "npm", "node_modules", ...relPath);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export function tryParseJsonObject(text) {
  const trimmed = (text || "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Some CLIs print warnings before JSON; try last JSON object block
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}
