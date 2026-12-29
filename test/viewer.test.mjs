import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { formatOutput, runDreamCommand, runRecentCommand, runRememberCommand } from "../bin/agent-memory.mjs";
import { collectAll } from "../src/collectors.mjs";
import { escapeHtml, isLoopbackHost, startViewerServer } from "../src/viewer.mjs";
import { makeFixture } from "./helpers.mjs";

test("isLoopbackHost and escapeHtml enforce loopback checks and HTML escaping", () => {
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("[::1]"), true);
  assert.equal(isLoopbackHost("0.0.0.0"), false);
  assert.equal(isLoopbackHost("192.168.1.10"), false);
  assert.equal(isLoopbackHost("example.com"), false);
  assert.equal(isLoopbackHost(""), false);

  assert.equal(
    escapeHtml(`<script>alert("x&'y")</script>`),
    "&lt;script&gt;alert(&quot;x&amp;&#39;y&quot;)&lt;/script&gt;",
  );
});

test("startViewerServer enforces loopback binding by default and serves read-only HTML and JSON endpoints", async () => {
  const { root, cfg } = makeFixture();
  let viewer = null;
  try {
    // Reject non-loopback host unless allowRemote is explicitly set
    await assert.rejects(
      () => startViewerServer(cfg, { host: "0.0.0.0", port: 0 }),
      /Refusing to bind viewer to non-loopback host/,
    );
    await assert.rejects(
      () => startViewerServer(cfg, { host: "127.0.0.1", port: -1 }),
      /Invalid port/,
    );

    // Seed archive, recent, explicit, and two dreaming commits (including XSS-probe payload)
    collectAll(cfg);
    await runRecentCommand(cfg);
    await runRememberCommand(cfg, {
      content: `<script>alert("xss")</script> explicit rule`,
      category: "security",
      project: "agent-memory",
    });
    const d1 = await runDreamCommand(cfg, {
      callApi: async () => ({
        memory_md: "## Profile\n- <img src=x onerror=alert(1)> baseline",
        index_md: "- [2026-12-23 | alma | alma:t1] sing-box baseline",
        summary: "v1 baseline",
      }),
    });
    const d2 = await runDreamCommand(cfg, {
      callApi: async () => ({
        memory_md: "## Profile\n- <img src=x onerror=alert(1)> baseline\n- added viewer feature",
        index_md: "- [2026-12-23 | alma | alma:t1] sing-box updated",
        summary: "v2 viewer",
      }),
    });

    viewer = await startViewerServer(cfg, { host: "127.0.0.1", port: 0 });
    assert.equal(viewer.host, "127.0.0.1");
    assert.ok(viewer.port > 0);
    assert.match(viewer.url, /^http:\/\/127\.0\.0\.1:\d+$/);

    // 1. GET / and /viewer serve escaped HTML with strict CSP and security headers
    for (const route of ["/", "/viewer"]) {
      const res = await fetch(`${viewer.url}${route}`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type") || "", /text\/html/);
      assert.match(res.headers.get("content-security-policy") || "", /default-src 'none'/);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.equal(res.headers.get("x-frame-options"), "DENY");
      const html = await res.text();
      assert.match(html, /agent-memory/);
      assert.doesNotMatch(html, /https?:\/\/cdn\./i);
      assert.doesNotMatch(html, /<img src=x onerror=/);
    }

    // HEAD / succeeds with empty body
    const headRes = await fetch(`${viewer.url}/`, { method: "HEAD" });
    assert.equal(headRes.status, 200);
    assert.equal(await headRes.text(), "");

    // 2. Non-GET/HEAD methods are rejected with 405 Method Not Allowed
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const res = await fetch(`${viewer.url}/api/memory`, { method });
      assert.equal(res.status, 405, `expected 405 for ${method}`);
      assert.equal(res.headers.get("allow"), "GET, HEAD");
    }

    // 3. /api/health
    const healthRes = await fetch(`${viewer.url}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.dataDir, cfg.dataDir);
    assert.equal(health.gitHead, d2.dreamed.git.head);

    // 4. /api/memory
    const memRes = await fetch(`${viewer.url}/api/memory`);
    assert.equal(memRes.status, 200);
    const mem = await memRes.json();
    assert.equal(mem.memory.exists, true);
    assert.match(mem.memory.content, /added viewer feature/);
    assert.equal(mem.index.exists, true);
    assert.equal(mem.recent.exists, true);
    assert.equal(mem.explicit.count, 1);

    // 5. /api/history
    const histRes = await fetch(`${viewer.url}/api/history?limit=10`);
    assert.equal(histRes.status, 200);
    const hist = await histRes.json();
    assert.equal(hist.count, 2);
    assert.equal(hist.commits[0].hash, d2.dreamed.git.head);
    assert.equal(hist.commits[1].hash, d1.dreamed.git.head);

    // 6. /api/diff (valid commit + invalid ref 400)
    const diffRes = await fetch(`${viewer.url}/api/diff?ref=${encodeURIComponent(d2.dreamed.git.head)}`);
    assert.equal(diffRes.status, 200);
    const diffData = await diffRes.json();
    assert.equal(diffData.changed, true);
    assert.match(diffData.diff, /\+.*added viewer feature/);

    const badDiffRes = await fetch(`${viewer.url}/api/diff?ref=--stat`);
    assert.equal(badDiffRes.status, 400);

    // 7. /api/search & /api/sessions
    const searchRes = await fetch(`${viewer.url}/api/search?q=valgrind`);
    assert.equal(searchRes.status, 200);
    const searchData = await searchRes.json();
    assert.ok(searchData.count >= 1);

    const sessionsRes = await fetch(`${viewer.url}/api/sessions?limit=10`);
    assert.equal(sessionsRes.status, 200);
    const sessionsData = await sessionsRes.json();
    assert.ok(sessionsData.count >= 1);

    // 8. Unknown route returns 404
    const notFound = await fetch(`${viewer.url}/api/nonexistent`);
    assert.equal(notFound.status, 404);
  } finally {
    if (viewer) await viewer.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI serve --port 0 starts on 127.0.0.1, serves /api/health, and shuts down cleanly on SIGTERM", async () => {
  const { root, cfg } = makeFixture();
  const cliPath = path.resolve("bin/agent-memory.mjs");
  try {
    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: cfg.dataDir,
        sources: cfg.sources,
        targets: cfg.targets,
      }),
    );

    const child = spawn(process.execPath, [cliPath, "serve", "--port", "0", "--json", "--config", cfgPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdoutBuf = "";
    let stderrBuf = "";
    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
    });

    const startup = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`Timed out waiting for serve startup. stderr=${stderrBuf}`));
      }, 5000);

      child.stdout.on("data", (chunk) => {
        stdoutBuf += chunk.toString("utf8");
        try {
          const parsed = JSON.parse(stdoutBuf.trim());
          clearTimeout(timer);
          resolve(parsed);
        } catch {
          // Wait for complete JSON object
        }
      });

      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`serve exited early with code ${code}. stderr=${stderrBuf}`));
      });
    });

    assert.equal(startup.host, "127.0.0.1");
    assert.ok(startup.port > 0);
    assert.match(startup.url, /^http:\/\/127\.0\.0\.1:\d+$/);

    // Verify TTY format of serve payload
    const ttyText = formatOutput("serve", startup, { isTTY: true, json: false });
    assert.match(ttyText, /Agent Memory Viewer listening at http:\/\/127\.0\.0\.1:/);

    const healthRes = await fetch(`${startup.url}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);

    // Clean shutdown on SIGTERM
    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("Timed out waiting for SIGTERM clean shutdown"));
      }, 5000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      child.kill("SIGTERM");
    });
    assert.equal(exitCode, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
