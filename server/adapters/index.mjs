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
  const key = String(providerName || "").trim().toLowerCase();
  const canonical = ALIASES[key] || key;
  const adapter = ADAPTERS[canonical];
  if (!adapter) {
    throw new Error(
      `Unknown provider '${providerName}'. Supported providers: ${Object.keys(ADAPTERS).join(", ")}`
    );
  }
  return adapter;
}

let providersCache = { at: 0, list: null };

export function listProviders(refresh = false) {
  if (!refresh && providersCache.list && Date.now() - providersCache.at < 60_000) {
    return providersCache.list;
  }
  const list = Object.values(ADAPTERS).map((a) => {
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
  providersCache = { at: Date.now(), list };
  return list;
}

export function warmUpInstalledDaemons() {
  for (const adapter of Object.values(ADAPTERS)) {
    if (typeof adapter.beforeRun === "function") {
      try {
        if (adapter.detect().installed) {
          void adapter.beforeRun().catch(() => {});
        }
      } catch {}
    }
  }
}
