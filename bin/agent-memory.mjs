#!/usr/bin/env node
import "../src/suppress-warnings.mjs";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const cliMain = await import("../src/cli-main.mjs");

export const {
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
} = cliMain;

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  cliMain.runCliMain().catch((err) => {
    process.stderr.write(`agent-memory: ${err?.message || err}\n`);
    process.exit(1);
  });
}
