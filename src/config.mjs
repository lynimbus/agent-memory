/**
 * Configuration loader for agent-memory.
 * Precedence: CLI/explicit overrides > env vars > config.json > defaults.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function expandHome(p) {
  if (!p || typeof p !== "string") return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

export const DEFAULT_CONFIG = {
  dataDir: "~/.local/state/agent-memory",
  configDir: "~/.config/agent-memory",
  apiUrl: "https://api.openai.com/v1/chat/completions",
  apiKey: null,
  dreaming: {
    model: "gpt-4o-mini",
    timeoutMs: 120_000,
    lookbackHours: 72,
    maxInputChars: 32_000,
    maxMsgChars: 1200,
    maxAssistantChars: 450,
    maxMemoryChars: 2600,
    maxIndexChars: 1600,
  },
  recentConversations: {
    enabled: true,
    maxSessions: 40,
    maxMsgChars: 220,
    maxMsgsPerSession: 8,
    maxTotalChars: 10_000,
    filterNoise: true,
  },
  recommender: {
    enabled: true,
    mode: "auto", // auto | llm | heuristic | off
    model: "gpt-4o-mini",
    timeoutMs: 4500,
    maxCandidates: 14,
    maxSelected: 3,
    minScore: 0.28,
    snippetChars: 240,
  },
  sources: {
    alma: {
      enable: true,
      dbPath: "~/.config/alma/chat_threads.db",
    },
    obelisk: {
      enable: true,
      dbPath: "~/.obelisk/obelisk.sqlite",
    },
    antigravity: {
      enable: true,
      brainDir: "~/.gemini/antigravity-cli/brain",
    },
  },
  targets: {
    alma: {
      enable: true,
      dir: "~/.config/alma",
      memoryFile: "~/.config/alma/MEMORY.md",
      mcpServerName: "agent-memory",
      apiUrl: "http://127.0.0.1:23001",
      autoRetrieve: true,
      maxRetrievedMemories: 5,
    },
    pi: {
      enable: true,
      dir: "~/.pi/agent",
      agentsFile: "~/.pi/agent/AGENTS.md",
    },
    antigravity: {
      enable: true,
      geminiFile: "~/.gemini/GEMINI.md",
      mcpConfigPath: "~/.gemini/config/mcp_config.json",
      mcpServerName: "agent-memory",
    },
  },
};

function deepMerge(base, patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (v && typeof v === "object" && !Array.isArray(v) && base[k] && typeof base[k] === "object" && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function loadConfig(overrides = {}) {
  const configPath = expandHome(
    overrides.configPath ||
      process.env.AGENT_MEMORY_CONFIG ||
      path.join(DEFAULT_CONFIG.configDir, "config.json"),
  );

  let fileCfg = {};
  if (configPath && fs.existsSync(configPath)) {
    fileCfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
  }

  let cfg = deepMerge(DEFAULT_CONFIG, fileCfg);
  cfg = deepMerge(cfg, overrides);

  if (process.env.AGENT_MEMORY_DATA_DIR) cfg.dataDir = process.env.AGENT_MEMORY_DATA_DIR;
  if (process.env.AGENT_MEMORY_API_URL) {
    cfg.apiUrl = process.env.AGENT_MEMORY_API_URL;
  } else if (!fileCfg.apiUrl && !overrides.apiUrl && process.env.OPENAI_BASE_URL) {
    cfg.apiUrl = `${process.env.OPENAI_BASE_URL.replace(/\/+$/, "")}/chat/completions`;
  }
  if (process.env.AGENT_MEMORY_API_KEY) {
    cfg.apiKey = process.env.AGENT_MEMORY_API_KEY;
  } else if (!cfg.apiKey && process.env.OPENAI_API_KEY) {
    cfg.apiKey = process.env.OPENAI_API_KEY;
  }
  if (process.env.AGENT_MEMORY_DREAM_MODEL) cfg.dreaming.model = process.env.AGENT_MEMORY_DREAM_MODEL;
  if (process.env.AGENT_MEMORY_REC_MODEL) cfg.recommender.model = process.env.AGENT_MEMORY_REC_MODEL;

  const dataDir = expandHome(cfg.dataDir);
  const configDir = expandHome(cfg.configDir);

  return {
    ...cfg,
    configPath,
    configDir,
    dataDir,
    archiveDbPath: path.join(dataDir, "archive.sqlite"),
    repoDir: path.join(dataDir, "memory"),
    memoryMdPath: path.join(dataDir, "memory", "MEMORY.md"),
    indexMdPath: path.join(dataDir, "memory", "INDEX.md"),
    recentMdPath: path.join(dataDir, "RECENT.md"),
    statePath: path.join(dataDir, "state.json"),
    lockPath: path.join(dataDir, "agent-memory.lock"),
    sources: {
      alma: {
        ...cfg.sources.alma,
        dbPath: expandHome(cfg.sources.alma.dbPath),
      },
      obelisk: {
        ...cfg.sources.obelisk,
        dbPath: expandHome(cfg.sources.obelisk.dbPath),
      },
      antigravity: {
        ...cfg.sources.antigravity,
        brainDir: expandHome(cfg.sources.antigravity.brainDir),
      },
    },
    targets: {
      alma: {
        ...cfg.targets.alma,
        dir: expandHome(cfg.targets.alma.dir),
        memoryFile: expandHome(cfg.targets.alma.memoryFile),
      },
      pi: {
        ...cfg.targets.pi,
        dir: expandHome(cfg.targets.pi.dir),
        agentsFile: expandHome(cfg.targets.pi.agentsFile),
      },
      antigravity: {
        ...cfg.targets.antigravity,
        geminiFile: expandHome(cfg.targets.antigravity.geminiFile),
        mcpConfigPath: expandHome(cfg.targets.antigravity.mcpConfigPath),
      },
    },
  };
}
