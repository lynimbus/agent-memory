/**
 * Zero-cost offline Evidence Recall Ruler for agent-memory.
 * Evaluates L2 retrieval quality (Recall@K, Top-1, MRR, avg returned chars/bytes,
 * and privacy canary leakage) with zero LLM calls and compares
 * neighborTurns=0 vs neighborTurns=N side by side on a synthetic fixture.
 *
 * Compatible with both Node 24+ native type stripping and Bun:
 *   node --disable-warning=ExperimentalWarning scripts/eval-retrieval.ts
 *   bun run eval:retrieval
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { loadConfig } from "../src/config.mjs";
import { recommendContext } from "../src/recommender.mjs";
import { createStoreApi } from "../src/store.mjs";
import { ingestBatch, withArchiveDb } from "../src/store/sqlite.mjs";

interface FixtureMessage {
  id: string;
  role: string;
  created_at: string;
  content: string;
}

interface FixtureSession {
  id: string;
  source: string;
  title: string;
  project?: string | null;
  created_at: string;
  messages: FixtureMessage[];
}

interface EvalCase {
  id: string;
  category: string;
  query: string;
  evidence_ids: string[];
  evidence_terms?: string[];
  project?: string | null;
  source?: string | null;
}

interface EvalFixture {
  schemaVersion: number;
  description?: string;
  excludedProjects?: string[];
  privacyCanaries?: string[];
  sessions: FixtureSession[];
  cases: EvalCase[];
}

interface CaseOutcome {
  id: string;
  category: string;
  query: string;
  hitRank: number | null;
  recalledAt1: boolean;
  recalledAtK: boolean;
  chars: number;
  bytes: number;
  privacyLeaks: number;
  missingIds: string[];
  missingTerms: string[];
}

interface EvalSummary {
  label: string;
  neighborTurns: number;
  neighborMaxChars: number;
  mode: string;
  k: number;
  totalCases: number;
  recallAt1: number;
  recallAtK: number;
  mrr: number;
  avgChars: number;
  avgBytes: number;
  privacyLeaks: number;
  byCategory: Record<string, { total: number; recallAt1: number; recallAtK: number; mrr: number; avgChars: number }>;
  cases: CaseOutcome[];
}

interface SearchHitLike {
  id?: string;
  message_id?: string;
  content?: string;
  context_content?: string;
  neighbors?: Array<{ id?: string; content?: string }>;
}

const DEFAULT_FIXTURE_PATH = path.resolve(import.meta.dirname, "../test/fixtures/retrieval-eval.json");

function parseCliArgs() {
  const { values } = parseArgs({
    options: {
      fixture: { type: "string", default: DEFAULT_FIXTURE_PATH },
      k: { type: "string", default: "3" },
      neighbors: { type: "string", default: "1" },
      "max-chars": { type: "string", default: "800" },
      mode: { type: "string", default: "search" },
      json: { type: "boolean", default: false },
    },
    strict: true,
  });

  const k = Math.max(1, Math.min(20, Math.trunc(Number(values.k) || 3)));
  const neighbors = Math.max(1, Math.min(5, Math.trunc(Number(values.neighbors) || 1)));
  const maxChars = Math.max(100, Math.min(4000, Math.trunc(Number(values["max-chars"]) || 800)));
  const mode = values.mode === "heuristic" || values.mode === "raw" ? values.mode : "search";
  return {
    fixturePath: path.resolve(values.fixture || DEFAULT_FIXTURE_PATH),
    k,
    neighbors,
    maxChars,
    mode,
    json: Boolean(values.json),
  };
}

function buildTempArchive(fixture: EvalFixture) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-eval-"));
  const dataDir = path.join(tmpDir, "state");
  const cfgPath = path.join(tmpDir, "config.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify(
      {
        dataDir,
        privacy: {
          stripPrivateTags: true,
          excludedProjects: fixture.excludedProjects || [],
        },
        sources: {
          alma: { enable: false },
          obelisk: { enable: false },
          antigravity: { enable: false },
          claude: { enable: false },
          codex: { enable: false },
          cursor: { enable: false },
        },
        recommender: {
          enabled: true,
          mode: "heuristic",
          neighborTurns: 0,
          neighborMaxChars: 800,
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  const cfg = loadConfig({ configPath: cfgPath });
  const sessions = fixture.sessions.map((s) => ({
    id: s.id,
    source: s.source,
    title: s.title,
    project: s.project ?? null,
    created_at: s.created_at,
    updated_at: s.messages[s.messages.length - 1]?.created_at || s.created_at,
  }));
  const messages = fixture.sessions.flatMap((s) =>
    s.messages.map((m) => ({
      id: m.id,
      session_id: s.id,
      source: s.source,
      role: m.role,
      content: m.content,
      created_at: m.created_at,
    })),
  );

  withArchiveDb(cfg.archiveDbPath, (db) => {
    ingestBatch(db, { sessions, messages }, { stripPrivateTags: cfg.privacy.stripPrivateTags });
  });

  return { tmpDir, cfg };
}

function hitReturnedText(hit: SearchHitLike, mode: string): string {
  if (mode === "search") {
    return typeof hit.context_content === "string" && hit.context_content.length > 0
      ? hit.context_content
      : String(hit.content ?? "");
  }
  return String(hit.content ?? "");
}

function hitReturnedIds(hit: SearchHitLike): Set<string> {
  const ids = new Set<string>();
  const primaryId = hit.id || hit.message_id;
  if (typeof primaryId === "string" && primaryId) {
    // recommender IDs have format source|session_id|message_id; prefer message_id
    ids.add(typeof hit.message_id === "string" && hit.message_id ? hit.message_id : primaryId);
  }
  if (Array.isArray(hit.neighbors)) {
    for (const n of hit.neighbors) {
      if (n && typeof n.id === "string" && n.id) ids.add(n.id);
    }
  }
  return ids;
}

async function runQuery(
  cfg: ReturnType<typeof loadConfig>,
  store: ReturnType<typeof createStoreApi>,
  c: EvalCase,
  opts: { mode: string; k: number; neighborTurns: number; neighborMaxChars: number },
): Promise<SearchHitLike[]> {
  if (opts.mode === "search") {
    return store.search({
      query: c.query,
      project: c.project ?? null,
      source: c.source ?? null,
      limit: opts.k,
      neighborTurns: opts.neighborTurns,
      neighborMaxChars: opts.neighborMaxChars,
    }) as SearchHitLike[];
  }
  const res = await recommendContext(cfg, {
    prompt: c.query,
    project: c.project ?? null,
    source: c.source ?? null,
    limit: opts.k,
    mode: opts.mode === "raw" ? "raw" : "heuristic",
    explicit: true,
    store,
    neighborTurns: opts.neighborTurns,
    neighborMaxChars: opts.neighborMaxChars,
  });
  return (res.memories || []) as SearchHitLike[];
}

function mean(nums: number[]): number {
  if (nums.length === 0) return 0;
  return nums.reduce((sum, n) => sum + n, 0) / nums.length;
}

function round(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

async function evaluatePass(
  fixture: EvalFixture,
  cfg: ReturnType<typeof loadConfig>,
  store: ReturnType<typeof createStoreApi>,
  opts: { label: string; mode: string; k: number; neighborTurns: number; neighborMaxChars: number },
): Promise<EvalSummary> {
  const canaries = fixture.privacyCanaries || [];
  const outcomes: CaseOutcome[] = [];

  for (const c of fixture.cases) {
    const hits = (await runQuery(cfg, store, c, opts)).slice(0, opts.k);
    const allIds = new Set<string>();
    const allTexts: string[] = [];
    let privacyLeaks = 0;

    let hitRank: number | null = null;
    for (let i = 0; i < hits.length; i += 1) {
      const h = hits[i];
      const text = hitReturnedText(h, opts.mode);
      allTexts.push(text);
      for (const id of hitReturnedIds(h)) allIds.add(id);

      const lowerText = text.toLowerCase();
      for (const canary of canaries) {
        if (lowerText.includes(canary.toLowerCase())) {
          privacyLeaks += 1;
        }
      }

      const itemIds = hitReturnedIds(h);
      const itemTermsOk = (c.evidence_terms || []).every((t) => lowerText.includes(t.toLowerCase()));
      const itemIdsOk = c.evidence_ids.every((id) => itemIds.has(id));
      if (hitRank === null && itemIdsOk && itemTermsOk) {
        hitRank = i + 1;
      }
    }

    const combinedText = allTexts.join("\n");
    const combinedLower = combinedText.toLowerCase();
    const missingIds = c.evidence_ids.filter((id) => !allIds.has(id));
    const missingTerms = (c.evidence_terms || []).filter((t) => !combinedLower.includes(t.toLowerCase()));
    const recalledAtK = hitRank !== null || (missingIds.length === 0 && missingTerms.length === 0);
    const recalledAt1 = hitRank === 1;
    const bytes = Buffer.byteLength(combinedText, "utf8");

    outcomes.push({
      id: c.id,
      category: c.category,
      query: c.query,
      hitRank: hitRank ?? (recalledAtK ? opts.k : null),
      recalledAt1,
      recalledAtK,
      chars: combinedText.length,
      bytes,
      privacyLeaks,
      missingIds,
      missingTerms,
    });
  }

  const byCategory: EvalSummary["byCategory"] = {};
  const categories = [...new Set(outcomes.map((o) => o.category))];
  for (const cat of categories) {
    const group = outcomes.filter((o) => o.category === cat);
    byCategory[cat] = {
      total: group.length,
      recallAt1: round(mean(group.map((o) => (o.recalledAt1 ? 1 : 0)))),
      recallAtK: round(mean(group.map((o) => (o.recalledAtK ? 1 : 0)))),
      mrr: round(mean(group.map((o) => (o.hitRank ? 1 / o.hitRank : 0)))),
      avgChars: Math.round(mean(group.map((o) => o.chars))),
    };
  }

  return {
    label: opts.label,
    neighborTurns: opts.neighborTurns,
    neighborMaxChars: opts.neighborMaxChars,
    mode: opts.mode,
    k: opts.k,
    totalCases: outcomes.length,
    recallAt1: round(mean(outcomes.map((o) => (o.recalledAt1 ? 1 : 0)))),
    recallAtK: round(mean(outcomes.map((o) => (o.recalledAtK ? 1 : 0)))),
    mrr: round(mean(outcomes.map((o) => (o.hitRank ? 1 / o.hitRank : 0)))),
    avgChars: Math.round(mean(outcomes.map((o) => o.chars))),
    avgBytes: Math.round(mean(outcomes.map((o) => o.bytes))),
    privacyLeaks: outcomes.reduce((sum, o) => sum + o.privacyLeaks, 0),
    byCategory,
    cases: outcomes,
  };
}

function fmtPct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

function fmtDeltaPct(after: number, before: number): string {
  const diff = (after - before) * 100;
  const sign = diff > 0 ? "+" : "";
  return `${sign}${diff.toFixed(1)}pp`;
}

function fmtDeltaNum(after: number, before: number, digits = 3): string {
  const diff = after - before;
  const sign = diff > 0 ? "+" : "";
  return `${sign}${diff.toFixed(digits)}`;
}

function printReport(baseline: EvalSummary, expanded: EvalSummary, fixturePath: string) {
  const lines = [
    `Evidence Recall Ruler (zero-LLM, offline)`,
    `  Fixture : ${path.relative(process.cwd(), fixturePath) || fixturePath} (${baseline.totalCases} cases)`,
    `  Mode    : ${baseline.mode} | K=${baseline.k} | neighborMaxChars=${expanded.neighborMaxChars}`,
    "",
    `Metric                | Off (neighbors=0) | On (neighbors=±${expanded.neighborTurns}) | Delta`,
    `----------------------|-------------------|-------------------|----------------`,
    `Recall@${String(baseline.k).padEnd(14)} | ${fmtPct(baseline.recallAtK).padEnd(17)} | ${fmtPct(expanded.recallAtK).padEnd(17)} | ${fmtDeltaPct(expanded.recallAtK, baseline.recallAtK)}`,
    `Top-1 Hit Rate        | ${fmtPct(baseline.recallAt1).padEnd(17)} | ${fmtPct(expanded.recallAt1).padEnd(17)} | ${fmtDeltaPct(expanded.recallAt1, baseline.recallAt1)}`,
    `MRR@${String(baseline.k).padEnd(17)} | ${baseline.mrr.toFixed(3).padEnd(17)} | ${expanded.mrr.toFixed(3).padEnd(17)} | ${fmtDeltaNum(expanded.mrr, baseline.mrr)}`,
    `Avg Chars / Query     | ${String(baseline.avgChars).padEnd(17)} | ${String(expanded.avgChars).padEnd(17)} | ${expanded.avgChars >= baseline.avgChars ? "+" : ""}${expanded.avgChars - baseline.avgChars} (${baseline.avgChars > 0 ? `${(((expanded.avgChars - baseline.avgChars) / baseline.avgChars) * 100).toFixed(1)}%` : "0.0%"})`,
    `Avg UTF-8 Bytes       | ${String(baseline.avgBytes).padEnd(17)} | ${String(expanded.avgBytes).padEnd(17)} | ${expanded.avgBytes >= baseline.avgBytes ? "+" : ""}${expanded.avgBytes - baseline.avgBytes}`,
    `Privacy Canary Leaks  | ${String(baseline.privacyLeaks).padEnd(17)} | ${String(expanded.privacyLeaks).padEnd(17)} | ${expanded.privacyLeaks - baseline.privacyLeaks}`,
    "",
    `By Category (Recall@${baseline.k} / Avg Chars):`,
  ];

  for (const cat of Object.keys(baseline.byCategory)) {
    const b = baseline.byCategory[cat];
    const e = expanded.byCategory[cat];
    lines.push(
      `  - ${cat.padEnd(14)} (n=${String(b.total).padEnd(2)}): ${fmtPct(b.recallAtK).padStart(5)} (${String(b.avgChars).padStart(4)}ch) -> ${fmtPct(e.recallAtK).padStart(5)} (${String(e.avgChars).padStart(4)}ch)  [${fmtDeltaPct(e.recallAtK, b.recallAtK)}]`,
    );
  }

  const stillMissing = expanded.cases.filter((c) => !c.recalledAtK);
  if (stillMissing.length > 0) {
    lines.push("", `Remaining misses with neighbors=±${expanded.neighborTurns}:`);
    for (const m of stillMissing) {
      lines.push(`  - [${m.id}] "${m.query}" (missing ids: ${m.missingIds.join(",") || "none"}; terms: ${m.missingTerms.join(",") || "none"})`);
    }
  }

  process.stdout.write(`${lines.join("\n")}\n`);
}

async function main() {
  const args = parseCliArgs();
  const fixture = JSON.parse(fs.readFileSync(args.fixturePath, "utf8")) as EvalFixture;
  const { tmpDir, cfg } = buildTempArchive(fixture);
  try {
    const store = createStoreApi(cfg);
    const baseline = await evaluatePass(fixture, cfg, store, {
      label: "neighbors_off",
      mode: args.mode,
      k: args.k,
      neighborTurns: 0,
      neighborMaxChars: args.maxChars,
    });
    const expanded = await evaluatePass(fixture, cfg, store, {
      label: `neighbors_${args.neighbors}`,
      mode: args.mode,
      k: args.k,
      neighborTurns: args.neighbors,
      neighborMaxChars: args.maxChars,
    });

    if (args.json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            fixture: path.relative(process.cwd(), args.fixturePath) || args.fixturePath,
            mode: args.mode,
            k: args.k,
            neighborTurns: args.neighbors,
            neighborMaxChars: args.maxChars,
            baseline,
            expanded,
            delta: {
              recallAt1: round(expanded.recallAt1 - baseline.recallAt1),
              recallAtK: round(expanded.recallAtK - baseline.recallAtK),
              mrr: round(expanded.mrr - baseline.mrr),
              avgChars: expanded.avgChars - baseline.avgChars,
              avgBytes: expanded.avgBytes - baseline.avgBytes,
              privacyLeaks: expanded.privacyLeaks - baseline.privacyLeaks,
            },
          },
          null,
          2,
        )}\n`,
      );
    } else {
      printReport(baseline, expanded, args.fixturePath);
    }

    if (baseline.privacyLeaks > 0 || expanded.privacyLeaks > 0) {
      process.exitCode = 1;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

await main();
