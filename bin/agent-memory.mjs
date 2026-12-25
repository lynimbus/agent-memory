#!/usr/bin/env node
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { COMMAND_ORDER, parseCliArgs } from "../src/cli.mjs";
import {
  COMMAND_HANDLERS,
  handleDoctor,
  runArchiveCommand,
  runDreamCommand,
  runForgetCommand,
  runListCommand,
  runRecentCommand,
  runRememberCommand,
  runRollbackCommand,
  runSyncCommand,
} from "../src/cli-commands.mjs";
import { formatOutput } from "../src/cli-format.mjs";
import { loadConfig } from "../src/config.mjs";

export {
  COMMAND_HANDLERS,
  formatOutput,
  runArchiveCommand,
  runDreamCommand,
  runForgetCommand,
  runListCommand,
  runRecentCommand,
  runRememberCommand,
  runRollbackCommand,
  runSyncCommand,
};

function out(cmd, data, flags = {}) {
  process.stdout.write(
    formatOutput(cmd, data, {
      isTTY: Boolean(process.stdout.isTTY),
      json: Boolean(flags.json),
    }),
  );
}

function emitConfigWarnings(cfg) {
  for (const w of cfg.configWarnings || []) {
    process.stderr.write(`agent-memory: warning: ${w.message}\n`);
  }
}

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.action === "help" || parsed.action === "version") {
    process.stdout.write(parsed.text);
    return;
  }

  const { cmd, positional, flags } = parsed;
  const configPath = typeof flags.config === "string" ? flags.config.trim() : null;
  const language = typeof flags.language === "string" ? flags.language.trim() : null;

  if (cmd === "doctor") {
    const report = await handleDoctor({ configPath, language, flags });
    out("doctor", report, flags);
    if (!report.ok) {
      process.exitCode = 1;
    }
    return;
  }

  const overrides = {};
  if (configPath) {
    overrides.configPath = configPath;
    overrides.strictConfig = true;
  }
  if (language) {
    overrides.language = language;
  }
  const cfg = loadConfig(overrides);
  const handler = Object.hasOwn(COMMAND_HANDLERS, cmd) ? COMMAND_HANDLERS[cmd] : null;
  if (!handler) {
    throw new Error(`Unknown command: ${cmd}. Use: ${COMMAND_ORDER.join(" | ")}`);
  }
  emitConfigWarnings(cfg);
  out(cmd, await handler({ cfg, positional, flags }), flags);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().catch((err) => {
    process.stderr.write(`agent-memory: ${err?.message || err}\n`);
    process.exit(1);
  });
}
