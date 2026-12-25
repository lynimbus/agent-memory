import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../src/config.mjs";
import { formatInitTty, runInitWizard } from "../src/init.mjs";
import { SERVER_INFO } from "../src/mcp.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_BIN = path.join(REPO_ROOT, "bin", "agent-memory.mjs");
const MCP_BIN = path.join(REPO_ROOT, "bin", "agent-memory-mcp.mjs");

function makeTempDir(prefix = "agent-memory-init-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCli(args, { env = {} } = {}) {
  return spawnSync(process.execPath, [CLI_BIN, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      AGENT_MEMORY_API_KEY: "",
      AGENT_MEMORY_API_KEY_FILE: "",
      OPENAI_API_KEY: "",
      AGENT_MEMORY_CONFIG: "",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

test("package.json has zero runtime dependencies, matching version, engines, files, and executable bin entries", () => {
  const pkgPath = path.join(REPO_ROOT, "package.json");
  assert.ok(fs.existsSync(pkgPath), "package.json should exist at repo root");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));

  assert.equal(pkg.name, "agent-memory");
  assert.equal(pkg.type, "module");
  assert.equal(pkg.version, SERVER_INFO.version);
  assert.equal(pkg.version, "0.1.0");
  assert.equal(pkg.engines?.node, ">=24.0.0");
  assert.deepEqual(pkg.bin, {
    "agent-memory": "./bin/agent-memory.mjs",
    "agent-memory-mcp": "./bin/agent-memory-mcp.mjs",
  });
  assert.deepEqual(pkg.files, ["bin", "src", "extensions", "README.md"]);
  assert.equal(Object.keys(pkg.dependencies || {}).length, 0);
  assert.equal(Object.keys(pkg.devDependencies || {}).length, 0);
  assert.equal(Object.keys(pkg.optionalDependencies || {}).length, 0);
  assert.equal(Object.keys(pkg.peerDependencies || {}).length, 0);

  if (process.platform !== "win32") {
    assert.ok((fs.statSync(CLI_BIN).mode & 0o111) !== 0, "bin/agent-memory.mjs should be executable");
    assert.ok((fs.statSync(MCP_BIN).mode & 0o111) !== 0, "bin/agent-memory-mcp.mjs should be executable");
  }
});

test("bin/agent-memory.mjs and bin/agent-memory-mcp.mjs emit zero ExperimentalWarning stderr noise", () => {
  const cliRes = spawnSync(process.execPath, [CLI_BIN, "--version"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  assert.equal(cliRes.status, 0);
  assert.equal(cliRes.stdout, `agent-memory ${SERVER_INFO.version}\n`);
  assert.equal(cliRes.stderr, "");

  const mcpRes = spawnSync(process.execPath, [MCP_BIN, "--version"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  assert.equal(mcpRes.status, 0);
  assert.equal(mcpRes.stdout, `agent-memory ${SERVER_INFO.version}\n`);
  assert.equal(mcpRes.stderr, "");
});

test("agent-memory init --yes --detect writes valid config, enables only detected targets, and registers MCP entries", () => {
  const root = makeTempDir();
  try {
    const fakeHome = path.join(root, "home");
    const cfgPath = path.join(root, "config", "config.json");
    fs.mkdirSync(path.join(fakeHome, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".cursor"), { recursive: true });

    const res = runCli(["init", "--yes", "--detect", "--language", "en", "--config", cfgPath], {
      env: {
        HOME: fakeHome,
        XDG_CONFIG_HOME: path.join(fakeHome, ".config"),
        XDG_STATE_HOME: path.join(fakeHome, ".local", "state"),
      },
    });
    assert.equal(res.status, 0, `init failed: ${res.stderr}`);
    assert.equal(res.stderr, "");

    const payload = JSON.parse(res.stdout);
    assert.equal(payload.dryRun, false);
    assert.equal(payload.configPath, cfgPath);
    assert.equal(payload.configAction, "created");
    assert.equal(payload.language, "en");
    assert.deepEqual(payload.detectedTargets, ["claude", "cursor"]);
    assert.deepEqual(payload.selectedTargets, ["claude", "cursor"]);
    assert.equal(payload.targets.claudeMcp.changed, true);
    assert.equal(payload.targets.cursorMcp.changed, true);

    assert.ok(fs.existsSync(cfgPath), "config.json should be written");
    const written = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    assert.equal(written.language, "en");
    assert.equal(written.targets.claude.enable, true);
    assert.equal(written.targets.cursor.enable, true);
    assert.equal(written.targets.alma.enable, false);
    assert.equal(written.targets.pi.enable, false);
    assert.equal(written.targets.antigravity.enable, false);
    assert.equal(written.targets.codex.enable, false);
    assert.equal("apiKey" in written, false);

    // Loading the written config must produce zero unknown_config_key warnings
    const loaded = loadConfig({ configPath: cfgPath, strictConfig: true });
    assert.deepEqual(
      loaded.configWarnings.filter((w) => w.code === "unknown_config_key"),
      [],
    );

    // Target MCP files should be configured with agent-memory-mcp
    const claudeJson = JSON.parse(fs.readFileSync(path.join(fakeHome, ".claude.json"), "utf8"));
    assert.equal(claudeJson.mcpServers["agent-memory"].command, "agent-memory-mcp");

    const cursorJson = JSON.parse(fs.readFileSync(path.join(fakeHome, ".cursor", "mcp.json"), "utf8"));
    assert.equal(cursorJson.mcpServers["agent-memory"].command, "agent-memory-mcp");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("agent-memory init --dry-run makes zero filesystem mutations and reports planned actions", () => {
  const root = makeTempDir();
  try {
    const fakeHome = path.join(root, "home");
    const cfgDir = path.join(root, "never-created-dir");
    const cfgPath = path.join(cfgDir, "config.json");
    fs.mkdirSync(path.join(fakeHome, ".claude"), { recursive: true });

    const res = runCli(["init", "--yes", "--detect", "--dry-run", "--config", cfgPath], {
      env: {
        HOME: fakeHome,
        XDG_CONFIG_HOME: path.join(fakeHome, ".config"),
        XDG_STATE_HOME: path.join(fakeHome, ".local", "state"),
      },
    });
    assert.equal(res.status, 0, `dry-run failed: ${res.stderr}`);
    assert.equal(res.stderr, "");

    const payload = JSON.parse(res.stdout);
    assert.equal(payload.dryRun, true);
    assert.equal(payload.configPath, cfgPath);
    assert.equal(payload.configAction, "create");
    assert.deepEqual(payload.detectedTargets, ["claude"]);
    assert.equal(payload.targets.dryRun, true);
    assert.equal(payload.targets.claudeMcp.action, "create");

    // Verify ZERO filesystem mutations
    assert.equal(fs.existsSync(cfgDir), false, "dry-run must not create config directory");
    assert.equal(fs.existsSync(cfgPath), false, "dry-run must not create config.json");
    assert.equal(
      fs.existsSync(path.join(fakeHome, ".claude.json")),
      false,
      "dry-run must not create target MCP config",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("agent-memory init preserves existing unrelated config settings unless --force is passed", () => {
  const root = makeTempDir();
  try {
    const fakeHome = path.join(root, "home");
    const cfgPath = path.join(root, "config.json");
    fs.mkdirSync(fakeHome, { recursive: true });

    const existing = {
      language: "zh",
      apiUrl: "https://custom.example.com/v1/chat/completions",
      dreaming: {
        model: "custom-dream-model",
        lookbackHours: 48,
      },
      privacy: {
        excludedProjects: ["/private/repo"],
      },
      targets: {
        claude: {
          enable: true,
          injectPrompt: false,
        },
      },
    };
    fs.writeFileSync(cfgPath, `${JSON.stringify(existing, null, 2)}\n`, "utf8");

    // Re-run without --force: unrelated settings must be preserved
    const mergeRes = runCli(
      ["init", "--yes", "--skip-targets", "--language", "ja", "--config", cfgPath],
      { env: { HOME: fakeHome } },
    );
    assert.equal(mergeRes.status, 0, `merge init failed: ${mergeRes.stderr}`);
    const merged = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    assert.equal(merged.language, "ja");
    assert.equal(merged.apiUrl, "https://custom.example.com/v1/chat/completions");
    assert.equal(merged.dreaming.model, "custom-dream-model");
    assert.equal(merged.dreaming.lookbackHours, 48);
    assert.deepEqual(merged.privacy.excludedProjects, ["/private/repo"]);
    assert.equal(merged.targets.claude.enable, true);
    assert.equal(merged.targets.claude.injectPrompt, false);

    // Re-run with --force: overwrites with clean schema
    const forceRes = runCli(
      ["init", "--yes", "--force", "--skip-targets", "--language", "en", "--config", cfgPath],
      { env: { HOME: fakeHome } },
    );
    assert.equal(forceRes.status, 0, `force init failed: ${forceRes.stderr}`);
    const overwritten = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    assert.equal(overwritten.language, "en");
    assert.equal(overwritten.privacy, undefined);
    assert.equal(overwritten.dreaming.lookbackHours, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("interactive init wizard creates chmod 0600 api-key file, never stores plaintext apiKey in config.json, and never leaks secrets", async () => {
  const root = makeTempDir();
  try {
    const cfgPath = path.join(root, "config", "config.json");
    const secretKey = "sk-test-super-secret-value-987654";
    const answers = [
      "en",
      "https://openrouter.ai/api/v1/chat/completions",
      "openai/gpt-4o-mini",
      secretKey,
      "none",
    ];
    let idx = 0;

    const result = await runInitWizard({
      configPath: cfgPath,
      promptFn: async () => answers[idx++] ?? "",
    });

    assert.equal(result.language, "en");
    assert.equal(result.apiUrl, "https://openrouter.ai/api/v1/chat/completions");
    assert.equal(result.models.dreaming, "openai/gpt-4o-mini");
    assert.equal(result.models.recommender, "openai/gpt-4o-mini");
    assert.equal(result.apiKey.configured, true);
    assert.equal(result.apiKey.keyFileAction, "created");
    assert.ok(result.apiKey.apiKeyFile, "apiKeyFile path should be recorded");

    // Secret must never leak to structured output or TTY output
    assert.equal(JSON.stringify(result).includes(secretKey), false);
    const ttyOutput = formatInitTty(result);
    assert.equal(ttyOutput.includes(secretKey), false);
    assert.match(ttyOutput, /agent-memory archive/);
    assert.match(ttyOutput, /agent-memory sync/);

    // config.json must not contain plaintext apiKey
    const rawConfig = fs.readFileSync(cfgPath, "utf8");
    assert.equal(rawConfig.includes(secretKey), false);
    const parsedConfig = JSON.parse(rawConfig);
    assert.equal("apiKey" in parsedConfig, false);
    assert.equal(parsedConfig.apiKeyFile, path.join(root, "config", "api-key"));

    // Key file must exist with 0600 permissions and contain the key
    const keyFilePath = path.join(root, "config", "api-key");
    assert.equal(fs.readFileSync(keyFilePath, "utf8").trim(), secretKey);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(keyFilePath).mode & 0o777, 0o600);
    }

    // loadConfig reads it cleanly with zero warnings
    const loaded = loadConfig({ configPath: cfgPath, strictConfig: true });
    assert.equal(loaded.apiKey, secretKey);
    assert.equal(loaded.apiKeySource, "config:apiKeyFile");
    assert.deepEqual(loaded.configWarnings, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("agent-memory init supports --api-url, --api-key-file, --target, --skip-targets, and --json flags", () => {
  const root = makeTempDir();
  try {
    const fakeHome = path.join(root, "home");
    const cfgPath = path.join(root, "config.json");
    const keyPath = path.join(root, "my-key");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.writeFileSync(keyPath, "sk-from-flag-file\n", { mode: 0o600 });

    const res = runCli(
      [
        "init",
        "--yes",
        "--json",
        "--language",
        "en",
        "--api-url",
        "http://localhost:11434/v1/chat/completions",
        "--api-key-file",
        keyPath,
        "--target",
        "codex",
        "--skip-targets",
        "--config",
        cfgPath,
      ],
      { env: { HOME: fakeHome } },
    );
    assert.equal(res.status, 0, `init failed: ${res.stderr}`);
    assert.equal(res.stderr, "");
    assert.equal(res.stdout.includes("sk-from-flag-file"), false);

    const payload = JSON.parse(res.stdout);
    assert.equal(payload.apiUrl, "http://localhost:11434/v1/chat/completions");
    assert.equal(payload.apiKey.configured, true);
    assert.equal(payload.apiKey.apiKeyFile, keyPath);
    assert.deepEqual(payload.selectedTargets, ["codex"]);
    assert.equal(payload.targetsSkipped, true);
    assert.equal(payload.targets.skipped, true);

    const helpRes = runCli(["init", "--help"]);
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /Usage: agent-memory init/);
    assert.match(helpRes.stdout, /--detect/);
    assert.match(helpRes.stdout, /--dry-run/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("npm pack --dry-run includes only runtime assets and installing packed tarball exposes clean PATH binaries", () => {
  const root = makeTempDir("agent-memory-npm-pack-");
  try {
    const dryRunOut = execFileSync("npm", ["pack", "--dry-run", "--json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const packInfo = JSON.parse(dryRunOut);
    assert.equal(Array.isArray(packInfo), true);
    assert.equal(packInfo.length, 1);
    const filePaths = packInfo[0].files.map((f) => f.path);

    assert.ok(filePaths.includes("package.json"));
    assert.ok(filePaths.includes("README.md"));
    assert.ok(filePaths.includes("bin/agent-memory.mjs"));
    assert.ok(filePaths.includes("bin/agent-memory-mcp.mjs"));
    assert.ok(filePaths.includes("src/init.mjs"));
    assert.ok(filePaths.includes("src/suppress-warnings.mjs"));
    assert.ok(filePaths.includes("extensions/pi-agent-memory.ts"));
    assert.equal(
      filePaths.some((p) => p.startsWith("test/") || p.endsWith(".nix") || p.startsWith("modules/")),
      false,
      `Unexpected non-runtime files packed: ${filePaths.join(", ")}`,
    );

    // Pack tarball and install into temporary prefix
    const packDir = path.join(root, "pack");
    const prefixDir = path.join(root, "prefix");
    fs.mkdirSync(packDir, { recursive: true });
    fs.mkdirSync(prefixDir, { recursive: true });

    const tarballName = execFileSync("npm", ["pack", "--pack-destination", packDir], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
      .trim()
      .split("\n")
      .pop();
    const tarballPath = path.join(packDir, tarballName);
    assert.ok(fs.existsSync(tarballPath), `Tarball should exist at ${tarballPath}`);

    execFileSync("npm", ["install", "-g", "--prefix", prefixDir, tarballPath], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });

    const installedBinDir = path.join(prefixDir, "bin");
    const installedEnv = {
      ...process.env,
      PATH: `${installedBinDir}${path.delimiter}${process.env.PATH || ""}`,
    };

    const cliVer = spawnSync("agent-memory", ["--version"], {
      encoding: "utf8",
      env: installedEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    assert.equal(cliVer.status, 0, `installed agent-memory failed: ${cliVer.stderr}`);
    assert.equal(cliVer.stdout, `agent-memory ${SERVER_INFO.version}\n`);
    assert.equal(cliVer.stderr, "");

    const mcpVer = spawnSync("agent-memory-mcp", ["--version"], {
      encoding: "utf8",
      env: installedEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    assert.equal(mcpVer.status, 0, `installed agent-memory-mcp failed: ${mcpVer.stderr}`);
    assert.equal(mcpVer.stdout, `agent-memory ${SERVER_INFO.version}\n`);
    assert.equal(mcpVer.stderr, "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
