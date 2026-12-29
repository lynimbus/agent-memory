/**
 * Zero-dependency read-only local HTTP viewer for agent-memory.
 * Exposes synthesized memory files (MEMORY.md, INDEX.md, RECENT.md, explicit memories),
 * Git commit history with inline unified diffs, and instant archive search.
 */

import fs from "node:fs";
import http from "node:http";

import { isEnabled } from "./config.mjs";
import { diffMemoryCommits, getHeadCommit, getHistory, readCurrentMemory } from "./dreaming.mjs";
import { formatExplicitMemoriesMarkdown } from "./explicit.mjs";
import { SERVER_INFO } from "./meta.mjs";
import { readRecentConversations } from "./recent.mjs";
import { createStoreApi } from "./store.mjs";

export const DEFAULT_VIEWER_HOST = "127.0.0.1";
export const DEFAULT_VIEWER_PORT = 3777;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "script-src 'unsafe-inline'",
  "connect-src 'self'",
  "img-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

export function isLoopbackHost(host) {
  const normalized = String(host ?? "").trim().toLowerCase();
  if (!normalized) return false;
  if (LOOPBACK_HOSTS.has(normalized)) return true;
  const ipv4Match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(normalized);
  if (ipv4Match) {
    return ipv4Match.slice(1).every((part) => Number(part) >= 0 && Number(part) <= 255);
  }
  return false;
}

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function countLines(text) {
  const str = String(text ?? "");
  return str ? str.split("\n").length : 0;
}

export function readMemorySnapshot(cfg) {
  const current = readCurrentMemory(cfg);
  const memoryExists = Boolean(cfg.memoryMdPath && fs.existsSync(cfg.memoryMdPath));
  const indexExists = Boolean(cfg.indexMdPath && fs.existsSync(cfg.indexMdPath));

  const recentEnabled = isEnabled(cfg.recentConversations);
  const recentExists = Boolean(recentEnabled && cfg.recentMdPath && fs.existsSync(cfg.recentMdPath));
  const recentMd = recentEnabled ? readRecentConversations(cfg) : "";

  const explicitEnabled = isEnabled(cfg.explicitMemories, true);
  const store = createStoreApi(cfg);
  const explicitMemories = store.listExplicit({ status: "active", limit: 200 });
  const explicitMd = explicitEnabled ? formatExplicitMemoriesMarkdown(cfg, explicitMemories) : "";

  const missingFiles = [];
  const disabledFiles = [];
  if (!memoryExists) missingFiles.push("MEMORY.md");
  if (!indexExists) missingFiles.push("INDEX.md");
  if (!recentEnabled) {
    disabledFiles.push("RECENT.md");
  } else if (!recentExists) {
    missingFiles.push("RECENT.md");
  }
  if (!explicitEnabled) {
    disabledFiles.push("EXPLICIT.md");
  }

  return {
    memory: {
      target: "memory",
      file: "MEMORY.md",
      path: cfg.memoryMdPath ?? null,
      exists: memoryExists,
      disabled: false,
      chars: current.memoryMd.length,
      lines: countLines(current.memoryMd),
      content: current.memoryMd,
    },
    index: {
      target: "index",
      file: "INDEX.md",
      path: cfg.indexMdPath ?? null,
      exists: indexExists,
      disabled: false,
      chars: current.indexMd.length,
      lines: countLines(current.indexMd),
      content: current.indexMd,
    },
    recent: {
      target: "recent",
      file: "RECENT.md",
      path: cfg.recentMdPath ?? null,
      exists: recentExists,
      disabled: !recentEnabled,
      chars: recentMd.length,
      lines: countLines(recentMd),
      content: recentMd,
    },
    explicit: {
      target: "explicit",
      file: "EXPLICIT.md",
      path: cfg.archiveDbPath ?? null,
      exists: explicitMemories.length > 0,
      disabled: !explicitEnabled,
      count: explicitMemories.length,
      chars: explicitMd.length,
      lines: countLines(explicitMd),
      content: explicitMd,
      memories: explicitMemories,
    },
    initialized: missingFiles.length === 0,
    missingFiles,
    disabledFiles,
  };
}

function parseBoundedInt(raw, fallback, { min = 0, max = 200 } = {}) {
  if (raw === null || raw === undefined || String(raw).trim() === "") return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

function setBaseSecurityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
}

function sendJson(res, statusCode, payload, { headOnly = false, extraHeaders = {} } = {}) {
  const body = JSON.stringify(payload);
  setBaseSecurityHeaders(res);
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", Buffer.byteLength(body, "utf8"));
  for (const [k, v] of Object.entries(extraHeaders)) {
    res.setHeader(k, v);
  }
  res.statusCode = statusCode;
  if (headOnly) {
    res.end();
    return;
  }
  res.end(body);
}

function sendHtml(res, statusCode, html, { headOnly = false } = {}) {
  setBaseSecurityHeaders(res);
  res.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY);
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Content-Length", Buffer.byteLength(html, "utf8"));
  res.statusCode = statusCode;
  if (headOnly) {
    res.end();
    return;
  }
  res.end(html);
}

export function renderViewerHtml({ dataDir = "", version = SERVER_INFO.version, gitHead = null } = {}) {
  const safeDataDir = escapeHtml(dataDir);
  const safeVersion = escapeHtml(version);
  const safeHead = escapeHtml(gitHead ? String(gitHead).slice(0, 12) : "none");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>agent-memory viewer</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #0f1117;
      --panel: #161a23;
      --panel-alt: #1c2230;
      --border: #2a3142;
      --text: #e6eaf2;
      --muted: #9aa4b8;
      --accent: #6aa6ff;
      --accent-soft: rgba(106, 166, 255, 0.14);
      --add-bg: rgba(46, 160, 67, 0.16);
      --add-fg: #7ee787;
      --del-bg: rgba(248, 81, 73, 0.16);
      --del-fg: #ffa198;
      --hunk-bg: rgba(56, 139, 253, 0.14);
      --hunk-fg: #79c0ff;
      --warn: #d29922;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f6f8fa;
        --panel: #ffffff;
        --panel-alt: #f0f3f7;
        --border: #d0d7de;
        --text: #1f2328;
        --muted: #59636e;
        --accent: #0969da;
        --accent-soft: rgba(9, 105, 218, 0.1);
        --add-bg: #dafbe1;
        --add-fg: #116329;
        --del-bg: #ffebe9;
        --del-fg: #82071e;
        --hunk-bg: #ddf4ff;
        --hunk-fg: #0550ae;
        --warn: #9a6700;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      font-size: 14px;
      line-height: 1.5;
    }
    header {
      position: sticky;
      top: 0;
      z-index: 10;
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      padding: 12px 20px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 12px;
      justify-content: space-between;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
    }
    .brand h1 {
      margin: 0;
      font-size: 16px;
      font-weight: 600;
      letter-spacing: -0.01em;
    }
    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-family: var(--mono);
      background: var(--panel-alt);
      border: 1px solid var(--border);
      color: var(--muted);
      max-width: 320px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .search-box {
      display: flex;
      align-items: center;
      gap: 8px;
      flex: 1 1 280px;
      max-width: 460px;
      position: relative;
    }
    .search-box input {
      width: 100%;
      padding: 7px 64px 7px 12px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
      font-size: 13px;
      outline: none;
    }
    .search-box input:focus {
      border-color: var(--accent);
      box-shadow: 0 0 0 2px var(--accent-soft);
    }
    .kbd-hint {
      position: absolute;
      right: 8px;
      font-family: var(--mono);
      font-size: 11px;
      color: var(--muted);
      background: var(--panel-alt);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 1px 6px;
      pointer-events: none;
    }
    nav {
      display: flex;
      gap: 4px;
      padding: 8px 20px 0;
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      overflow-x: auto;
    }
    .tab {
      appearance: none;
      background: transparent;
      border: none;
      border-bottom: 2px solid transparent;
      color: var(--muted);
      padding: 8px 12px;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      white-space: nowrap;
    }
    .tab:hover { color: var(--text); }
    .tab.active {
      color: var(--accent);
      border-bottom-color: var(--accent);
    }
    .tab .count {
      margin-left: 6px;
      font-family: var(--mono);
      font-size: 11px;
      padding: 1px 6px;
      border-radius: 999px;
      background: var(--panel-alt);
      color: var(--muted);
    }
    main {
      max-width: 1160px;
      margin: 0 auto;
      padding: 20px;
    }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
      overflow: hidden;
    }
    .card-header {
      padding: 10px 16px;
      background: var(--panel-alt);
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
    .card-title {
      font-weight: 600;
      font-size: 13px;
      font-family: var(--mono);
    }
    .card-meta {
      color: var(--muted);
      font-size: 12px;
      font-family: var(--mono);
    }
    .content-pre {
      margin: 0;
      padding: 16px;
      font-family: var(--mono);
      font-size: 13px;
      line-height: 1.6;
      white-space: pre-wrap;
      word-break: break-word;
      overflow-x: auto;
    }
    .empty-state {
      padding: 28px 16px;
      color: var(--muted);
      text-align: center;
      font-size: 13px;
    }
    .explicit-list {
      list-style: none;
      margin: 0;
      padding: 0;
    }
    .explicit-item {
      padding: 12px 16px;
      border-bottom: 1px solid var(--border);
    }
    .explicit-item:last-child { border-bottom: none; }
    .explicit-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-bottom: 4px;
      font-family: var(--mono);
      font-size: 11px;
      color: var(--muted);
    }
    .tag {
      padding: 1px 6px;
      border-radius: 4px;
      background: var(--panel-alt);
      border: 1px solid var(--border);
    }
    .split {
      display: grid;
      grid-template-columns: 320px minmax(0, 1fr);
      gap: 16px;
      align-items: start;
    }
    @media (max-width: 820px) {
      .split { grid-template-columns: 1fr; }
    }
    .commit-list {
      list-style: none;
      margin: 0;
      padding: 0;
      max-height: 70vh;
      overflow-y: auto;
    }
    .commit-btn {
      width: 100%;
      text-align: left;
      background: transparent;
      border: none;
      border-bottom: 1px solid var(--border);
      padding: 10px 14px;
      color: var(--text);
      cursor: pointer;
      display: block;
    }
    .commit-btn:hover { background: var(--panel-alt); }
    .commit-btn.selected {
      background: var(--accent-soft);
      border-left: 3px solid var(--accent);
      padding-left: 11px;
    }
    .commit-hash {
      font-family: var(--mono);
      font-size: 12px;
      color: var(--accent);
      font-weight: 600;
    }
    .commit-date {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--muted);
      margin-left: 8px;
    }
    .commit-subject {
      display: block;
      margin-top: 3px;
      font-size: 12px;
      color: var(--text);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .diff-lines {
      font-family: var(--mono);
      font-size: 12px;
      line-height: 1.5;
      overflow-x: auto;
      padding: 8px 0;
    }
    .diff-line {
      padding: 1px 14px;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .diff-add { background: var(--add-bg); color: var(--add-fg); }
    .diff-del { background: var(--del-bg); color: var(--del-fg); }
    .diff-hunk { background: var(--hunk-bg); color: var(--hunk-fg); font-weight: 600; }
    .diff-meta { color: var(--muted); font-weight: 600; }
    .result-item {
      padding: 12px 16px;
      border-bottom: 1px solid var(--border);
    }
    .result-item:last-child { border-bottom: none; }
    .result-title {
      font-weight: 600;
      font-size: 13px;
      margin-bottom: 4px;
    }
    .result-snippet {
      font-family: var(--mono);
      font-size: 12px;
      color: var(--muted);
      white-space: pre-wrap;
      word-break: break-word;
    }
    .section-gap { height: 16px; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <h1>agent-memory</h1>
      <span class="badge">v${safeVersion}</span>
      <span class="badge" title="${safeDataDir}">${safeDataDir}</span>
      <span class="badge">HEAD ${safeHead}</span>
    </div>
    <div class="search-box">
      <input id="search-input" type="search" placeholder="Search archive &amp; explicit memories..." aria-label="Search memories" autocomplete="off" />
      <span class="kbd-hint">/ or ⌘K</span>
    </div>
  </header>

  <nav role="tablist" aria-label="Memory sections">
    <button class="tab active" data-tab="memory" role="tab" aria-selected="true">MEMORY.md</button>
    <button class="tab" data-tab="index" role="tab" aria-selected="false">INDEX.md</button>
    <button class="tab" data-tab="recent" role="tab" aria-selected="false">RECENT.md</button>
    <button class="tab" data-tab="explicit" role="tab" aria-selected="false">Explicit<span class="count" id="explicit-count">0</span></button>
    <button class="tab" data-tab="history" role="tab" aria-selected="false">History &amp; Diffs<span class="count" id="history-count">0</span></button>
    <button class="tab" data-tab="search" role="tab" aria-selected="false">Archive Search</button>
  </nav>

  <main>
    <section id="panel-memory" class="panel"></section>
    <section id="panel-index" class="panel hidden"></section>
    <section id="panel-recent" class="panel hidden"></section>
    <section id="panel-explicit" class="panel hidden"></section>
    <section id="panel-history" class="panel hidden"></section>
    <section id="panel-search" class="panel hidden"></section>
  </main>

  <script>
    (function () {
      const state = {
        activeTab: "memory",
        memory: null,
        commits: [],
        selectedCommit: null,
        diffData: null,
        sessions: [],
        searchQuery: "",
        searchResults: [],
      };

      const searchInput = document.getElementById("search-input");
      const tabs = Array.from(document.querySelectorAll(".tab"));
      const panels = {
        memory: document.getElementById("panel-memory"),
        index: document.getElementById("panel-index"),
        recent: document.getElementById("panel-recent"),
        explicit: document.getElementById("panel-explicit"),
        history: document.getElementById("panel-history"),
        search: document.getElementById("panel-search"),
      };

      function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
      }

      function setActiveTab(name) {
        state.activeTab = name;
        for (const btn of tabs) {
          const isActive = btn.dataset.tab === name;
          btn.classList.toggle("active", isActive);
          btn.setAttribute("aria-selected", isActive ? "true" : "false");
        }
        for (const [key, panel] of Object.entries(panels)) {
          panel.classList.toggle("hidden", key !== name);
        }
      }

      function renderFileCard(container, info) {
        container.replaceChildren();
        const card = el("div", "card");
        const header = el("div", "card-header");
        header.appendChild(el("span", "card-title", info.file));
        const statusText = info.disabled
          ? "disabled"
          : !info.exists
            ? "missing"
            : info.chars + " chars · " + info.lines + " lines";
        header.appendChild(el("span", "card-meta", statusText));
        card.appendChild(header);

        if (info.disabled) {
          card.appendChild(el("div", "empty-state", info.file + " is disabled in configuration."));
        } else if (!info.exists || !info.content) {
          card.appendChild(el("div", "empty-state", info.file + " has not been generated yet."));
        } else {
          card.appendChild(el("pre", "content-pre", info.content));
        }
        container.appendChild(card);
      }

      function renderExplicit(container, info) {
        container.replaceChildren();
        const card = el("div", "card");
        const header = el("div", "card-header");
        header.appendChild(el("span", "card-title", "Explicit Memories"));
        const metaText = info.disabled ? "disabled" : info.count + " active · " + info.chars + " chars";
        header.appendChild(el("span", "card-meta", metaText));
        card.appendChild(header);

        const items = Array.isArray(info.memories) ? info.memories : [];
        if (info.disabled) {
          card.appendChild(el("div", "empty-state", "Explicit memories are disabled in configuration."));
        } else if (items.length === 0) {
          card.appendChild(el("div", "empty-state", "No active explicit memories saved yet."));
        } else {
          const list = el("ul", "explicit-list");
          for (const m of items) {
            const li = el("li", "explicit-item");
            const meta = el("div", "explicit-meta");
            meta.appendChild(el("span", "tag", m.id));
            if (m.category) meta.appendChild(el("span", "tag", m.category));
            if (m.project) meta.appendChild(el("span", "tag", "project:" + m.project));
            if (m.updated_at) meta.appendChild(el("span", "", String(m.updated_at).slice(0, 19).replace("T", " ")));
            li.appendChild(meta);
            li.appendChild(el("div", "", m.content));
            list.appendChild(li);
          }
          card.appendChild(list);
        }
        container.appendChild(card);
      }

      function renderDiffLines(container, diffText) {
        if (!diffText) {
          container.appendChild(el("div", "empty-state", "No changes in MEMORY.md or INDEX.md for this commit."));
          return;
        }
        const wrap = el("div", "diff-lines");
        for (const line of String(diffText).split("\\n")) {
          let cls = "diff-line";
          if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git") || line.startsWith("index ")) {
            cls += " diff-meta";
          } else if (line.startsWith("@@")) {
            cls += " diff-hunk";
          } else if (line.startsWith("+")) {
            cls += " diff-add";
          } else if (line.startsWith("-")) {
            cls += " diff-del";
          }
          wrap.appendChild(el("div", cls, line));
        }
        container.appendChild(wrap);
      }

      function renderHistory() {
        const container = panels.history;
        container.replaceChildren();
        if (state.commits.length === 0) {
          const card = el("div", "card");
          card.appendChild(el("div", "empty-state", "No Git memory history commits yet."));
          container.appendChild(card);
          return;
        }
        const split = el("div", "split");

        const leftCard = el("div", "card");
        const leftHead = el("div", "card-header");
        leftHead.appendChild(el("span", "card-title", "Commits"));
        leftHead.appendChild(el("span", "card-meta", state.commits.length + " shown"));
        leftCard.appendChild(leftHead);
        const ul = el("ul", "commit-list");
        for (const c of state.commits) {
          const li = el("li");
          const btn = el("button", "commit-btn" + (state.selectedCommit === c.hash ? " selected" : ""));
          btn.appendChild(el("span", "commit-hash", c.shortHash || String(c.hash).slice(0, 7)));
          btn.appendChild(el("span", "commit-date", c.date ? String(c.date).slice(0, 10) : ""));
          btn.appendChild(el("span", "commit-subject", c.subject || "(no subject)"));
          btn.addEventListener("click", () => loadCommitDiff(c.hash));
          li.appendChild(btn);
          ul.appendChild(li);
        }
        leftCard.appendChild(ul);
        split.appendChild(leftCard);

        const rightCard = el("div", "card");
        const rightHead = el("div", "card-header");
        const activeMeta = state.diffData?.commit;
        rightHead.appendChild(
          el("span", "card-title", activeMeta ? activeMeta.shortHash + " — " + (activeMeta.subject || "") : "Unified Diff"),
        );
        rightHead.appendChild(
          el("span", "card-meta", activeMeta?.date ? String(activeMeta.date).slice(0, 19).replace("T", " ") : ""),
        );
        rightCard.appendChild(rightHead);
        renderDiffLines(rightCard, state.diffData?.diff || "");
        split.appendChild(rightCard);

        container.appendChild(split);
      }

      function renderSearch() {
        const container = panels.search;
        container.replaceChildren();

        const resultsCard = el("div", "card");
        const rHead = el("div", "card-header");
        rHead.appendChild(el("span", "card-title", state.searchQuery ? 'Search: "' + state.searchQuery + '"' : "Archive Search"));
        rHead.appendChild(el("span", "card-meta", state.searchResults.length + " results"));
        resultsCard.appendChild(rHead);

        if (!state.searchQuery) {
          resultsCard.appendChild(el("div", "empty-state", "Type in the search box above (press / or ⌘K) to search archived conversations and explicit memories."));
        } else if (state.searchResults.length === 0) {
          resultsCard.appendChild(el("div", "empty-state", "No matches found."));
        } else {
          for (const item of state.searchResults) {
            const row = el("div", "result-item");
            const meta = el("div", "explicit-meta");
            if (item.source) meta.appendChild(el("span", "tag", item.source));
            if (item.project) meta.appendChild(el("span", "tag", item.project));
            if (item.created_at) meta.appendChild(el("span", "", String(item.created_at).slice(0, 19).replace("T", " ")));
            row.appendChild(meta);
            row.appendChild(el("div", "result-title", item.session_title || item.session_id || item.id || "(untitled)"));
            row.appendChild(el("div", "result-snippet", item.snippet || item.content || ""));
            resultsCard.appendChild(row);
          }
        }
        container.appendChild(resultsCard);

        container.appendChild(el("div", "section-gap"));

        const sessCard = el("div", "card");
        const sHead = el("div", "card-header");
        sHead.appendChild(el("span", "card-title", "Recent Archived Sessions"));
        sHead.appendChild(el("span", "card-meta", state.sessions.length + " sessions"));
        sessCard.appendChild(sHead);
        if (state.sessions.length === 0) {
          sessCard.appendChild(el("div", "empty-state", "No archived sessions yet."));
        } else {
          for (const s of state.sessions) {
            const row = el("div", "result-item");
            const meta = el("div", "explicit-meta");
            if (s.source) meta.appendChild(el("span", "tag", s.source));
            if (s.project) meta.appendChild(el("span", "tag", s.project));
            if (s.updated_at || s.created_at) {
              meta.appendChild(el("span", "", String(s.updated_at || s.created_at).slice(0, 19).replace("T", " ")));
            }
            if (typeof s.message_count === "number") {
              meta.appendChild(el("span", "", s.message_count + " msgs"));
            }
            row.appendChild(meta);
            row.appendChild(el("div", "result-title", s.title || s.id || "(untitled)"));
            sessCard.appendChild(row);
          }
        }
        container.appendChild(sessCard);
      }

      async function loadCommitDiff(hash) {
        state.selectedCommit = hash;
        renderHistory();
        try {
          const res = await fetch("/api/diff?ref=" + encodeURIComponent(hash));
          state.diffData = res.ok ? await res.json() : { diff: "" };
        } catch {
          state.diffData = { diff: "" };
        }
        renderHistory();
      }

      let searchTimer = null;
      async function runSearch(query) {
        state.searchQuery = query.trim();
        if (!state.searchQuery) {
          state.searchResults = [];
          renderSearch();
          return;
        }
        try {
          const res = await fetch("/api/search?q=" + encodeURIComponent(state.searchQuery) + "&limit=25");
          const data = res.ok ? await res.json() : { results: [] };
          state.searchResults = Array.isArray(data.results) ? data.results : [];
        } catch {
          state.searchResults = [];
        }
        renderSearch();
      }

      for (const btn of tabs) {
        btn.addEventListener("click", () => {
          setActiveTab(btn.dataset.tab);
          if (location.hash !== "#" + btn.dataset.tab) {
            history.replaceState(null, "", "#" + btn.dataset.tab);
          }
        });
      }

      const initialHash = String(location.hash || "").replace(/^#/, "");
      if (Object.hasOwn(panels, initialHash)) {
        setActiveTab(initialHash);
      }

      searchInput.addEventListener("input", () => {
        if (state.activeTab !== "search") setActiveTab("search");
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => runSearch(searchInput.value), 160);
      });

      document.addEventListener("keydown", (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
          e.preventDefault();
          searchInput.focus();
          searchInput.select();
        } else if (e.key === "/" && document.activeElement !== searchInput && !e.metaKey && !e.ctrlKey && !e.altKey) {
          e.preventDefault();
          searchInput.focus();
        } else if (e.key === "Escape" && document.activeElement === searchInput) {
          searchInput.blur();
        }
      });

      async function init() {
        try {
          const [memRes, histRes, sessRes] = await Promise.all([
            fetch("/api/memory"),
            fetch("/api/history?limit=30"),
            fetch("/api/sessions?limit=25"),
          ]);
          if (memRes.ok) {
            state.memory = await memRes.json();
            renderFileCard(panels.memory, state.memory.memory);
            renderFileCard(panels.index, state.memory.index);
            renderFileCard(panels.recent, state.memory.recent);
            renderExplicit(panels.explicit, state.memory.explicit);
            document.getElementById("explicit-count").textContent = String(state.memory.explicit.count || 0);
          }
          if (histRes.ok) {
            const hData = await histRes.json();
            state.commits = Array.isArray(hData.commits) ? hData.commits : [];
            document.getElementById("history-count").textContent = String(state.commits.length);
            if (state.commits.length > 0) {
              await loadCommitDiff(state.commits[0].hash);
            } else {
              renderHistory();
            }
          }
          if (sessRes.ok) {
            const sData = await sessRes.json();
            state.sessions = Array.isArray(sData.sessions) ? sData.sessions : [];
            renderSearch();
          }
        } catch {
          panels.memory.appendChild(el("div", "empty-state", "Failed to load memory data."));
        }
      }

      init();
    })();
  </script>
</body>
</html>
`;
}

export function createViewerServer(cfg, { host = DEFAULT_VIEWER_HOST, allowRemote = false } = {}) {
  const bindHost = String(host || DEFAULT_VIEWER_HOST).trim();
  if (!bindHost) {
    throw new Error("--host requires a non-empty bind address");
  }
  if (!allowRemote && !isLoopbackHost(bindHost)) {
    throw new Error(
      `Refusing to bind viewer to non-loopback host "${bindHost}". Use 127.0.0.1 or ::1, or pass --allow-remote to override.`,
    );
  }

  const server = http.createServer((req, res) => {
    const method = String(req.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      sendJson(
        res,
        405,
        { error: "Method Not Allowed: viewer is strictly read-only (GET and HEAD only)" },
        { headOnly: false, extraHeaders: { Allow: "GET, HEAD" } },
      );
      return;
    }

    const headOnly = method === "HEAD";
    let url;
    try {
      url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    } catch {
      sendJson(res, 400, { error: "Malformed request URL" }, { headOnly });
      return;
    }

    const pathname = url.pathname;

    try {
      if (pathname === "/" || pathname === "/viewer") {
        const html = renderViewerHtml({
          dataDir: cfg.dataDir,
          version: SERVER_INFO.version,
          gitHead: getHeadCommit(cfg.repoDir),
        });
        sendHtml(res, 200, html, { headOnly });
        return;
      }

      if (pathname === "/api/health") {
        sendJson(
          res,
          200,
          {
            ok: true,
            name: SERVER_INFO.name,
            version: SERVER_INFO.version,
            dataDir: cfg.dataDir,
            gitHead: getHeadCommit(cfg.repoDir),
          },
          { headOnly },
        );
        return;
      }

      if (pathname === "/api/memory") {
        sendJson(res, 200, readMemorySnapshot(cfg), { headOnly });
        return;
      }

      if (pathname === "/api/history") {
        const limit = parseBoundedInt(url.searchParams.get("limit"), 30, { min: 1, max: 200 });
        const commits = getHistory(cfg.repoDir, { limit });
        sendJson(res, 200, { count: commits.length, commits }, { headOnly });
        return;
      }

      if (pathname === "/api/diff") {
        const ref = url.searchParams.get("ref") || null;
        const against = url.searchParams.get("against") || null;
        const file = url.searchParams.get("file") || null;
        try {
          const result = diffMemoryCommits(cfg.repoDir, { ref, against, file });
          sendJson(res, 200, result, { headOnly });
        } catch (err) {
          sendJson(res, 400, { error: err?.message || String(err) }, { headOnly });
        }
        return;
      }

      if (pathname === "/api/search") {
        const query = (url.searchParams.get("q") || "").trim();
        const source = url.searchParams.get("source") || null;
        const project = url.searchParams.get("project") || null;
        const limit = parseBoundedInt(url.searchParams.get("limit"), 20, { min: 1, max: 100 });
        if (!query) {
          sendJson(res, 200, { query: "", count: 0, results: [] }, { headOnly });
          return;
        }
        const store = createStoreApi(cfg);
        const results = store.search({ query, source, project, limit });
        sendJson(res, 200, { query, count: results.length, results }, { headOnly });
        return;
      }

      if (pathname === "/api/sessions") {
        const source = url.searchParams.get("source") || null;
        const project = url.searchParams.get("project") || null;
        const since = url.searchParams.get("since") || null;
        const limit = parseBoundedInt(url.searchParams.get("limit"), 25, { min: 1, max: 200 });
        const store = createStoreApi(cfg);
        const sessions = store.sessions({ source, project, since, limit });
        sendJson(res, 200, { count: sessions.length, sessions }, { headOnly });
        return;
      }

      if (pathname === "/api/turns") {
        const sessionId = (url.searchParams.get("session") || "").trim();
        if (!sessionId) {
          sendJson(res, 400, { error: "Missing required query parameter: session" }, { headOnly });
          return;
        }
        const limit = parseBoundedInt(url.searchParams.get("limit"), 30, { min: 1, max: 100 });
        const offset = parseBoundedInt(url.searchParams.get("offset"), 0, { min: 0, max: 100_000 });
        const store = createStoreApi(cfg);
        const turns = store.turns(sessionId, { limit, offset });
        if (!turns) {
          sendJson(res, 404, { error: "Session not found", session_id: sessionId }, { headOnly });
          return;
        }
        sendJson(res, 200, turns, { headOnly });
        return;
      }

      sendJson(res, 404, { error: "Not Found" }, { headOnly });
    } catch (err) {
      sendJson(res, 500, { error: err?.message || "Internal Server Error" }, { headOnly });
    }
  });

  return server;
}

export async function startViewerServer(
  cfg,
  { host = DEFAULT_VIEWER_HOST, port = DEFAULT_VIEWER_PORT, allowRemote = false } = {},
) {
  const bindHost = String(host || DEFAULT_VIEWER_HOST).trim();
  const bindPort = Number(port);
  if (!Number.isInteger(bindPort) || bindPort < 0 || bindPort > 65535) {
    throw new Error(`Invalid port "${port}": expected an integer between 0 and 65535`);
  }

  const server = createViewerServer(cfg, { host: bindHost, allowRemote });
  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(bindPort, bindHost);
  });

  const addr = server.address();
  const actualHost = typeof addr === "object" && addr ? addr.address : bindHost;
  const actualPort = typeof addr === "object" && addr ? addr.port : bindPort;
  const displayHost = actualHost.includes(":") ? `[${actualHost}]` : actualHost;
  const url = `http://${displayHost}:${actualPort}`;

  const close = () =>
    new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });

  return {
    server,
    host: actualHost,
    port: actualPort,
    url,
    dataDir: cfg.dataDir,
    close,
  };
}
