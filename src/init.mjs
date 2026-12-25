/**
 * Interactive and non-interactive setup wizard for `agent-memory init`.
 * Uses only Node.js built-in modules (node:fs, node:path, node:readline/promises).
 */

import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";

import {
  DEFAULT_CONFIG,
  expandHome,
  getDefaultConfigDir,
  loadConfig,
  normalizeLanguage,
} from "./config.mjs";
import {
  KNOWN_TARGETS,
  installTargetIntegrations,
  isTargetConfigDirDetected,
  normalizeTargetSelection,
} from "./targets.mjs";
import { atomicWriteText } from "./utils.mjs";

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function existingFileMode(filePath) {
  if (process.platform === "win32" || !fs.existsSync(filePath)) return undefined;
  try {
    return fs.statSync(filePath).mode & 0o777;
  } catch {
    return undefined;
  }
}

export function resolveInitConfigPath(explicitConfigPath = null) {
  const explicit = typeof explicitConfigPath === "string" ? explicitConfigPath.trim() : "";
  const envPath =
    typeof process.env.AGENT_MEMORY_CONFIG === "string" ? process.env.AGENT_MEMORY_CONFIG.trim() : "";
  return expandHome(explicit || envPath || path.join(getDefaultConfigDir(), "config.json"));
}

function readExistingConfigFile(configPath, { force = false } = {}) {
  if (!fs.existsSync(configPath)) {
    return { existed: false, raw: null, data: {} };
  }
  let raw;
  try {
    raw = fs.readFileSync(configPath, "utf8");
  } catch (err) {
    throw new Error(`Failed to read existing config ${configPath}: ${err?.message || err}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    if (force) {
      return { existed: true, raw, data: {} };
    }
    throw new Error(
      `Invalid JSON in existing config ${configPath}: ${err?.message || err} (use --force to overwrite)`,
    );
  }
  if (!isPlainObject(parsed)) {
    if (force) {
      return { existed: true, raw, data: {} };
    }
    throw new Error(
      `Invalid existing config ${configPath}: expected a JSON object (use --force to overwrite)`,
    );
  }
  return { existed: true, raw, data: parsed };
}

function resolveDefaultApiKeyFilePaths(configPath) {
  const configDir = path.dirname(configPath);
  const diskPath = path.join(configDir, "api-key");
  const defaultConfigDir = getDefaultConfigDir();
  const isStandardDefaultDir =
    !process.env.XDG_CONFIG_HOME && path.resolve(configDir) === path.resolve(defaultConfigDir);
  const displayPath = isStandardDefaultDir ? "~/.config/agent-memory/api-key" : diskPath;
  return { diskPath, displayPath };
}

export async function runInitWizard({
  configPath: explicitConfigPath = null,
  language = null,
  apiUrl = null,
  model = null,
  apiKeyFile = null,
  targets = null,
  detect = false,
  yes = false,
  skipTargets = false,
  force = false,
  dryRun = false,
  json = false,
  mcpCommand = "agent-memory-mcp",
  cliCommand = "agent-memory",
  piExtensionSrc = null,
  input = process.stdin,
  output = process.stdout,
  promptFn = null,
  installTargetsFn = installTargetIntegrations,
} = {}) {
  const configPath = resolveInitConfigPath(explicitConfigPath);
  const { existed, raw: existingRaw, data: existingData } = readExistingConfigFile(configPath, { force });

  const explicitTargets = targets !== null && targets !== undefined ? normalizeTargetSelection(targets) : null;

  // Load effective baseline config without requiring configPath to exist on disk yet.
  const baseCfg = loadConfig({
    ...(existed && !force ? { configPath } : { configPath: path.join(path.dirname(configPath), ".nonexistent-init-baseline.json") }),
    strictConfig: false,
    ...(language ? { language } : {}),
  });

  const detectedTargets = KNOWN_TARGETS.filter((name) => isTargetConfigDirDetected(baseCfg, name));

  const interactive =
    !yes &&
    !json &&
    (typeof promptFn === "function" || Boolean(input?.isTTY && output?.isTTY));

  let selectedLanguage = normalizeLanguage(
    language || existingData.language || DEFAULT_CONFIG.language,
    DEFAULT_CONFIG.language,
  );
  let selectedApiUrl =
    (typeof apiUrl === "string" && apiUrl.trim()) ||
    (typeof existingData.apiUrl === "string" && existingData.apiUrl.trim()) ||
    DEFAULT_CONFIG.apiUrl;
  let dreamingModel =
    (typeof model === "string" && model.trim()) ||
    (typeof existingData.dreaming?.model === "string" && existingData.dreaming.model.trim()) ||
    DEFAULT_CONFIG.dreaming.model;
  let recommenderModel =
    (typeof model === "string" && model.trim()) ||
    (typeof existingData.recommender?.model === "string" && existingData.recommender.model.trim()) ||
    DEFAULT_CONFIG.recommender.model;
  let selectedApiKeyFile =
    (typeof apiKeyFile === "string" && apiKeyFile.trim()) ||
    (typeof existingData.apiKeyFile === "string" && existingData.apiKeyFile.trim()) ||
    null;

  let enteredApiKey = null;
  let keyFileDiskPath = null;
  let selectedTargets = explicitTargets !== null ? explicitTargets : [...detectedTargets];

  if (interactive) {
    const rl = typeof promptFn === "function" ? null : createInterface({ input, output });
    const ask = async (question) => {
      if (typeof promptFn === "function") {
        return String((await promptFn(question)) ?? "");
      }
      return await rl.question(question);
    };
    const writeLine = (line) => {
      if (rl && output && typeof output.write === "function") {
        output.write(`${line}\n`);
      }
    };

    try {
      writeLine("Agent Memory Setup Wizard");
      if (existed && !force) {
        writeLine(`Existing config found at ${configPath} — unrelated settings will be preserved.`);
      }

      if (!language) {
        const langAnswer = (await ask(`Output language (en, zh, ja, ...) [${selectedLanguage}]: `)).trim();
        if (langAnswer) {
          selectedLanguage = normalizeLanguage(langAnswer, selectedLanguage);
        }
      }

      if (!apiUrl) {
        const urlAnswer = (await ask(`OpenAI-compatible API URL [${selectedApiUrl}]: `)).trim();
        if (urlAnswer) {
          selectedApiUrl = urlAnswer;
        }
      }

      if (!model) {
        const modelAnswer = (await ask(`LLM model for dreaming & recommender [${dreamingModel}]: `)).trim();
        if (modelAnswer) {
          dreamingModel = modelAnswer;
          recommenderModel = modelAnswer;
        }
      }

      if (!apiKeyFile) {
        const defaultKeyPaths = resolveDefaultApiKeyFilePaths(configPath);
        writeLine(
          "Note: Local archiving (`archive`) and search (`search`) work immediately without an API key.",
        );
        const keyHint = selectedApiKeyFile
          ? `current: ${selectedApiKeyFile}`
          : `saved to ${defaultKeyPaths.displayPath} with chmod 600`;
        const keyAnswer = (
          await ask(`API key (leave blank to skip/keep; ${keyHint}): `)
        ).trim();
        if (keyAnswer) {
          enteredApiKey = keyAnswer;
          keyFileDiskPath = defaultKeyPaths.diskPath;
          selectedApiKeyFile = defaultKeyPaths.displayPath;
        }
      }

      if (!skipTargets && explicitTargets === null) {
        writeLine(
          `Detected coding agents: ${detectedTargets.length > 0 ? detectedTargets.join(", ") : "none"}`,
        );
        const defaultTargetsLabel = detectedTargets.length > 0 ? detectedTargets.join(",") : "none";
        const targetsAnswer = (
          await ask(
            `Targets to enable (${KNOWN_TARGETS.join(", ")}; "none" to skip) [${defaultTargetsLabel}]: `,
          )
        ).trim();
        if (targetsAnswer) {
          selectedTargets =
            targetsAnswer.toLowerCase() === "none" ? [] : normalizeTargetSelection(targetsAnswer);
        } else {
          selectedTargets = [...detectedTargets];
        }
      }
    } finally {
      if (rl) rl.close();
    }
  }

  // Build next config strictly aligned with DEFAULT_CONFIG keys while preserving
  // existing unrelated user settings unless --force overwrite was requested.
  const nextConfig = force || !existed ? {} : structuredClone(existingData);

  nextConfig.language = selectedLanguage;
  nextConfig.apiUrl = selectedApiUrl;
  if (selectedApiKeyFile) {
    nextConfig.apiKeyFile = selectedApiKeyFile;
  }
  nextConfig.dreaming = {
    ...(isPlainObject(nextConfig.dreaming) ? nextConfig.dreaming : {}),
    model: dreamingModel,
  };
  nextConfig.recommender = {
    ...(isPlainObject(nextConfig.recommender) ? nextConfig.recommender : {}),
    model: recommenderModel,
  };

  const selectedSet = new Set(selectedTargets);
  const nextTargets = isPlainObject(nextConfig.targets) ? { ...nextConfig.targets } : {};
  const shouldWriteAllTargets = !existed || force || detect || interactive;

  if (shouldWriteAllTargets) {
    for (const name of KNOWN_TARGETS) {
      const prevTarget = isPlainObject(nextTargets[name]) ? { ...nextTargets[name] } : {};
      nextTargets[name] = {
        ...prevTarget,
        enable: selectedSet.has(name),
      };
    }
  } else if (explicitTargets !== null) {
    for (const name of explicitTargets) {
      const prevTarget = isPlainObject(nextTargets[name]) ? { ...nextTargets[name] } : {};
      nextTargets[name] = {
        ...prevTarget,
        enable: true,
      };
    }
  } else {
    for (const name of selectedTargets) {
      const prevTarget = isPlainObject(nextTargets[name]) ? { ...nextTargets[name] } : {};
      nextTargets[name] = {
        ...prevTarget,
        enable: true,
      };
    }
  }
  nextConfig.targets = nextTargets;

  const serializedConfig = `${JSON.stringify(nextConfig, null, 2)}\n`;
  const configChanged = !existed || existingRaw !== serializedConfig;

  let keyFileAction = "none";
  if (enteredApiKey && keyFileDiskPath) {
    keyFileAction = dryRun ? "create" : "created";
    if (!dryRun) {
      atomicWriteText(keyFileDiskPath, `${enteredApiKey}\n`, { mode: 0o600, dirMode: 0o700 });
    }
  } else if (selectedApiKeyFile) {
    keyFileAction = fs.existsSync(expandHome(selectedApiKeyFile)) ? "existing" : "missing";
  }

  if (!dryRun && configChanged) {
    const mode = existingFileMode(configPath);
    atomicWriteText(configPath, serializedConfig, {
      mode: mode !== undefined ? mode : 0o600,
      dirMode: 0o700,
    });
  }

  // Resolve effective config for target installation and API key readiness reporting.
  const effectiveCfg = dryRun
    ? loadConfig({
        configPath,
        strictConfig: false,
        ...nextConfig,
      })
    : loadConfig({
        configPath,
        strictConfig: true,
      });

  let targetResults;
  if (skipTargets) {
    targetResults = { skipped: true, reason: "skipped via --skip-targets" };
  } else if (selectedTargets.length === 0) {
    targetResults = { skipped: true, reason: "no targets selected" };
  } else {
    targetResults = await installTargetsFn(effectiveCfg, {
      mcpCommand,
      cliCommand,
      piExtensionSrc,
      dryRun,
      force,
      targets: selectedTargets,
    });
  }

  const apiKeyConfigured = Boolean(enteredApiKey || effectiveCfg.apiKey);
  const apiKeySource = enteredApiKey ? "config:apiKeyFile" : effectiveCfg.apiKeySource ?? null;

  const configAction = !configChanged
    ? "unchanged"
    : dryRun
      ? existed
        ? force
          ? "overwrite"
          : "update"
        : "create"
      : existed
        ? force
          ? "overwritten"
          : "updated"
        : "created";

  return {
    dryRun: Boolean(dryRun),
    configPath,
    configAction,
    configChanged,
    language: selectedLanguage,
    apiUrl: selectedApiUrl,
    models: {
      dreaming: dreamingModel,
      recommender: recommenderModel,
    },
    apiKey: {
      configured: apiKeyConfigured,
      source: apiKeySource,
      apiKeyFile: selectedApiKeyFile,
      keyFileAction,
    },
    detectedTargets,
    selectedTargets,
    targetsSkipped: Boolean(skipTargets),
    targets: targetResults,
    nextSteps: [
      "Run `agent-memory archive` to index existing conversations locally (no API key required).",
      "Run `agent-memory sync` periodically (e.g. daily) to synthesize long-term memory and refresh targets.",
      "Run `agent-memory status` or `agent-memory doctor` to verify your installation.",
    ],
  };
}

export function formatInitTty(data, { formatTargetResults = null } = {}) {
  const dryTag = data?.dryRun ? " (dry-run — no files modified)" : "";
  const lines = [
    `Agent Memory Setup${dryTag}`,
    `  Config file: ${data.configPath} (${data.configAction})`,
    `  Language: ${data.language}`,
    `  API endpoint: ${data.apiUrl}`,
    `  Models: dreaming=${data.models?.dreaming || ""}, recommender=${data.models?.recommender || ""}`,
  ];

  const apiKey = data.apiKey || {};
  if (apiKey.configured) {
    const detail = apiKey.apiKeyFile
      ? `${apiKey.apiKeyFile} (${apiKey.keyFileAction})`
      : apiKey.source || "configured";
    lines.push(`  API key: configured (${detail})`);
  } else if (apiKey.apiKeyFile) {
    lines.push(`  API key: referenced ${apiKey.apiKeyFile} (${apiKey.keyFileAction})`);
  } else {
    lines.push("  API key: not set (local `archive` and `search` work immediately without a key)");
  }

  const detected = Array.isArray(data.detectedTargets) ? data.detectedTargets : [];
  const selected = Array.isArray(data.selectedTargets) ? data.selectedTargets : [];
  lines.push(`  Detected targets: ${detected.length > 0 ? detected.join(", ") : "none"}`);
  lines.push(`  Enabled targets: ${selected.length > 0 ? selected.join(", ") : "none"}`);

  if (data.targets?.skipped) {
    lines.push(`  Target integrations: skipped (${data.targets.reason || "none"})`);
  } else if (data.targets && typeof data.targets === "object") {
    lines.push("  Target integrations:");
    const rest = Object.fromEntries(
      Object.entries(data.targets).filter(([k]) => k !== "dryRun"),
    );
    if (typeof formatTargetResults === "function") {
      lines.push(...formatTargetResults(rest));
    } else {
      for (const [name, res] of Object.entries(rest)) {
        if (!res || typeof res !== "object") continue;
        const status = res.error
          ? `error (${res.error})`
          : res.skipped
            ? `skipped (${res.reason || ""})`
            : res.changed
              ? res.action || "updated"
              : "unchanged";
        lines.push(`    - ${name}: ${status}${res.path ? ` (${res.path})` : ""}`);
      }
    }
  }

  const nextSteps = Array.isArray(data.nextSteps) ? data.nextSteps : [];
  if (nextSteps.length > 0) {
    lines.push("", "Next steps:");
    for (const step of nextSteps) {
      lines.push(`  - ${step}`);
    }
  }

  return `${lines.join("\n")}\n`;
}
