#!/usr/bin/env node
/**
 * Deterministic cross-platform mock CLI worker for CI & stress tests.
 * Reads the prompt after `--message` and behaves according to directives:
 *   - "ECHO:<text>"     -> prints <text> and exits 0
 *   - "SLEEP:<ms>"      -> sleeps <ms> ms, prints DONE, exits 0
 *   - "CRASH:<msg>"     -> prints <msg> to stderr and exits 1
 *   - "FLOOD:<kb>"      -> prints <kb> KB to stdout and exits 0
 */

import fs from "node:fs";

const idx = process.argv.indexOf("--message");
const prompt = idx !== -1 ? process.argv[idx + 1] || "" : "";

if (prompt.startsWith("ECHO:")) {
  process.stdout.write(prompt.slice(5) + "\n");
  process.exit(0);
} else if (prompt.startsWith("FLAKY:")) {
  const marker = prompt.slice(6);
  if (!fs.existsSync(marker)) {
    fs.writeFileSync(marker, "1", "utf8");
    process.stderr.write("TRANSIENT_FAILURE\n");
    process.exit(1);
  }
  process.stdout.write("RECOVERED_ON_RETRY\n");
  process.exit(0);
} else if (prompt.startsWith("ENV:")) {
  const key = prompt.slice(4);
  const val = process.env[key];
  process.stdout.write((val === undefined ? "MISSING" : val) + "\n");
  process.exit(0);
} else if (prompt.startsWith("TOUCH:")) {
  const file = prompt.slice(6);
  fs.writeFileSync(file, "dirty\n", "utf8");
  process.stdout.write("TOUCHED\n");
  process.exit(0);
} else if (prompt.startsWith("SLEEP:")) {
  const ms = Number(prompt.slice(6)) || 500;
  setTimeout(() => {
    process.stdout.write("DONE\n");
    process.exit(0);
  }, ms);
} else if (prompt.startsWith("CRASH:")) {
  process.stderr.write(prompt.slice(6) + "\n");
  process.exit(1);
} else if (prompt.startsWith("FLOOD:")) {
  const kb = Number(prompt.slice(6)) || 128;
  const chunk = "X".repeat(1024);
  for (let i = 0; i < kb; i++) {
    process.stdout.write(chunk);
  }
  process.stdout.end();
} else {
  process.stdout.write("MOCK_OK\n");
  process.exit(0);
}
