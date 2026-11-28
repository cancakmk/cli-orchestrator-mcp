import { opencodeAdapter } from "./opencode.mjs";
import { antigravityAdapter } from "./antigravity.mjs";
import { claudeCodeAdapter } from "./claude-code.mjs";
import { geminiCliAdapter } from "./gemini-cli.mjs";
import { codexAdapter, cursorAdapter, aiderAdapter } from "./other-clis.mjs";

export const ADAPTERS = {
  opencode: opencodeAdapter,
  antigravity: antigravityAdapter,
  "claude-code": claudeCodeAdapter,
  "gemini-cli": geminiCliAdapter,
  codex: codexAdapter,
  cursor: cursorAdapter,
  aider: aiderAdapter,
};

const ALIASES = {
  agy: "antigravity",
  claude: "claude-code",
  gemini: "gemini-cli",
  "cursor-agent": "cursor",
};

export function getAdapter(providerName) {
  const key = String(providerName || "opencode").trim().toLowerCase();
  const canonical = ALIASES[key] || key;
  const adapter = ADAPTERS[canonical];
  if (!adapter) {
    throw new Error(
      `Unknown provider '${providerName}'. Supported providers: ${Object.keys(ADAPTERS).join(", ")}`
    );
  }
  return adapter;
}

export function listProviders() {
  return Object.values(ADAPTERS).map((a) => {
    const info = a.detect();
    return {
      provider: a.id,
      display_name: a.displayName,
      installed: info.installed,
      binary: info.binary,
      supports_session: a.supportsSession,
      supports_native_worktree: a.supportsNativeWorktree,
      supports_model_list: a.supportsModelList,
      default_model_hint: a.defaultModelHint,
    };
  });
}
