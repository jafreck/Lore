import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';
import {
  indexCodebase,
  openLore,
  resolveExecutable,
  type EdgeKind,
  type LoreIndex,
} from '../../src/index.js';
import { assertIndexInvariants } from '../helpers/index-invariants.js';
import {
  ensureCorpusRepo,
  formatCorpusSummaryMarkdown,
  resolveCorpusDir,
  writeCorpusReport,
} from './prepare.js';
import type {
  CorpusManifest,
  CorpusProbe,
  CorpusRepoSpec,
  CorpusRepoTelemetry,
  CorpusTier,
} from './types.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..', '..');
const MANIFEST_PATH = join(THIS_DIR, 'repos.json');

function loadCorpusManifest(): CorpusManifest {
  const raw = fs.readFileSync(MANIFEST_PATH, 'utf8');
  return JSON.parse(raw) as CorpusManifest;
}

function parseCsvEnv(name: string): string[] | null {
  const raw = process.env[name]?.trim();
  if (!raw || raw.toLowerCase() === 'all') return null;
  const items = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return items.length > 0 ? items : null;
}

function selectCorpusRepos(manifest: CorpusManifest): CorpusRepoSpec[] {
  const requestedRepos = parseCsvEnv('LORE_CORPUS_REPOS');
  const requestedLanguages = parseCsvEnv('LORE_CORPUS_LANGUAGES');
  const tierRaw = (process.env.LORE_CORPUS_TIER ?? 'standard').trim().toLowerCase();

  if (tierRaw !== 'standard' && tierRaw !== 'stress' && tierRaw !== 'all') {
    throw new Error(
      `Invalid LORE_CORPUS_TIER="${tierRaw}". Expected "standard", "stress", or "all".`,
    );
  }

  let selected: CorpusRepoSpec[];
  if (requestedRepos) {
    const byId = new Map(manifest.repos.map((r) => [r.id.toLowerCase(), r]));
    const unknown = requestedRepos.filter((id) => !byId.has(id));
    if (unknown.length > 0) {
      throw new Error(
        `Unknown repo ID(s) in LORE_CORPUS_REPOS: ${unknown.join(', ')}. Available: ${manifest.repos.map((r) => r.id).join(', ')}`,
      );
    }
    const requestedSet = new Set(requestedRepos);
    selected = manifest.repos.filter((r) => requestedSet.has(r.id.toLowerCase()));
  } else if (tierRaw === 'all') {
    selected = [...manifest.repos];
  } else {
    const tier: CorpusTier = tierRaw;
    selected = manifest.repos.filter((r) => r.tier === tier);
  }

  if (requestedLanguages) {
    const langSet = new Set(requestedLanguages);
    selected = selected.filter((r) => r.languages.some((lang) => langSet.has(lang.toLowerCase())));
  }

  return selected;
}

function readEdgeKindCounts(dbPath: string): Partial<Record<EdgeKind, number>> {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const rows = db
      .prepare('SELECT kind, COUNT(*) AS count FROM edges GROUP BY kind')
      .all() as Array<{ kind: EdgeKind; count: number }>;
    const counts: Partial<Record<EdgeKind, number>> = {};
    for (const row of rows) {
      counts[row.kind] = row.count;
    }
    return counts;
  } finally {
    db.close();
  }
}

function runProbe(lore: LoreIndex, repoId: string, probe: CorpusProbe): void {
  switch (probe.type) {
    case 'inspectSymbol': {
      const inspected = lore.inspectSymbol(probe.selector, { includeSource: true });
      const label = `[${repoId}] inspectSymbol(${JSON.stringify(probe.selector)})`;
      if (probe.expectKind !== undefined) {
        expect(inspected.symbol.kind, `${label} kind`).toBe(probe.expectKind);
      }
      if (probe.expectFileContains !== undefined) {
        expect(inspected.symbol.filePath, `${label} filePath`).toContain(probe.expectFileContains);
      }
      if (probe.expectExported !== undefined) {
        expect(inspected.symbol.isExported, `${label} isExported`).toBe(probe.expectExported);
      }
      if (probe.expectMultiline) {
        expect(inspected.symbol.endLine, `${label} multiline span`).toBeGreaterThan(
          inspected.symbol.startLine,
        );
      }
      expect(inspected.source?.content.length ?? 0, `${label} source content`).toBeGreaterThan(0);
      break;
    }
    case 'search': {
      const result = lore.search({
        query: probe.query,
        target: 'symbols',
        ...(probe.kind ? { kind: probe.kind } : {}),
        ...(probe.pathPrefix ? { pathPrefix: probe.pathPrefix } : {}),
        limit: 25,
      });
      const label = `[${repoId}] search("${probe.query}")`;
      const matching = result.symbols.filter((sym) => {
        if (sym.name !== probe.expectName) return false;
        if (probe.expectFileContains && !sym.filePath.includes(probe.expectFileContains)) {
          return false;
        }
        return true;
      });
      expect(
        matching.length,
        `${label} expected symbol "${probe.expectName}"${probe.expectFileContains ? ` in *${probe.expectFileContains}*` : ''}, got: ${result.symbols.slice(0, 5).map((s) => `${s.name}(${s.filePath})`).join(', ')}`,
      ).toBeGreaterThan(0);
      break;
    }
    case 'trace': {
      const trace = lore.trace({
        from: probe.from,
        to: probe.to,
        ...(probe.maxDepth !== undefined ? { maxDepth: probe.maxDepth } : {}),
      });
      const label = `[${repoId}] trace(${JSON.stringify(probe.from)} -> ${JSON.stringify(probe.to)})`;
      const expectFound = probe.expectFound ?? true;
      expect(trace.found, `${label} found`).toBe(expectFound);
      if (expectFound && probe.expectMinSteps !== undefined) {
        expect(trace.steps.length, `${label} steps.length`).toBeGreaterThanOrEqual(
          probe.expectMinSteps,
        );
      }
      break;
    }
  }
}

const manifest = loadCorpusManifest();
const selectedRepos = selectCorpusRepos(manifest);
const corpusDir = resolveCorpusDir(REPO_ROOT);
const telemetryResults: CorpusRepoTelemetry[] = [];

function computeTestTimeoutMs(spec: CorpusRepoSpec): number {
  const prepMs = (spec.prepare ?? []).reduce((sum, step) => sum + (step.timeoutMs ?? 300_000), 0);
  const indexMs = spec.indexOptions?.timeoutMs ?? 300_000;
  // Clone + prepare + index + invariant verification buffer
  return Math.max(600_000, prepMs + indexMs + 300_000);
}

describe('real-repo corpus suite', () => {
  if (selectedRepos.length === 0) {
    it('matched no corpus repositories for the current env filters', () => {
      expect(selectedRepos.length).toBeGreaterThan(0);
    });
  }

  for (const spec of selectedRepos) {
    it(
      `indexes and verifies ${spec.id} (${spec.languages.join(', ')} @ ${spec.rev.slice(0, 7)})`,
      async () => {
        const startedAt = Date.now();
        let peakRssBytes = process.memoryUsage().rss;
        const sampleRss = (): void => {
          const current = process.memoryUsage().rss;
          if (current > peakRssBytes) peakRssBytes = current;
        };
        const rssTimer = setInterval(sampleRss, 250);
        rssTimer.unref();

        const tmpDir = fs.mkdtempSync(join(tmpdir(), `lore-corpus-${spec.id}-`));
        const dbPath = join(tmpDir, `${spec.id}.db`);

        let files = 0;
        let scipIndexedFiles = 0;
        let coveragePercent = 0;
        let symbols = 0;
        let edges = 0;
        let imports = 0;
        let dbSizeBytes = 0;
        let edgeKindCounts: Partial<Record<EdgeKind, number>> = {};
        let units: CorpusRepoTelemetry['units'] = [];
        let probesPassed = 0;
        let passed = false;
        let failureMessage: string | undefined;

        try {
          // 1. Verify required SCIP indexers are available
          for (const indexer of spec.requiredIndexers) {
            const resolved = resolveExecutable(indexer);
            expect(
              resolved,
              `[${spec.id}] Required SCIP indexer "${indexer}" not found on PATH or Lore bin dirs`,
            ).toBeTruthy();
          }

          // 2. Ensure commit-pinned checkout & idempotent preparation
          const repoDir = ensureCorpusRepo(spec, corpusDir);
          sampleRss();

          // 3. Batch-index into an isolated temporary SQLite database
          const summary = await indexCodebase({
            rootDir: repoDir,
            dbPath,
            runIndexers: true,
            timeoutMs: spec.indexOptions?.timeoutMs ?? 300_000,
            ...(spec.indexOptions?.languages ? { languages: spec.indexOptions.languages } : {}),
            ...(spec.indexOptions?.exclude ? { exclude: spec.indexOptions.exclude } : {}),
            ...(spec.indexOptions?.strict !== undefined ? { strict: spec.indexOptions.strict } : {}),
          });
          sampleRss();

          files = summary.files;
          scipIndexedFiles = summary.scipIndexedFiles;
          symbols = summary.symbols;
          edges = summary.edges;
          imports = summary.imports;
          units = summary.units;
          dbSizeBytes = fs.statSync(summary.dbPath).size;

          const lore = openLore(summary.dbPath);
          try {
            const overview = lore.overview();
            coveragePercent = overview.coveragePercent;
            edgeKindCounts = readEdgeKindCounts(summary.dbPath);

            // 4. Storage and query invariants
            assertIndexInvariants(summary.dbPath, lore, {
              ...(spec.expectations.minMultilineSpanRatio !== undefined
                ? { minMultilineSpanRatio: spec.expectations.minMultilineSpanRatio }
                : {}),
            });
            sampleRss();

            // 5. Required indexed ecosystem(s)
            const requiredEcosystems = spec.expectations.requiredIndexedEcosystems ?? [spec.ecosystem];
            for (const eco of requiredEcosystems) {
              expect(
                summary.units.some((u) => u.ecosystem === eco && u.status === 'indexed'),
                `[${spec.id}] expected at least one indexed "${eco}" unit; units=${JSON.stringify(summary.units.map((u) => ({ id: u.id, ecosystem: u.ecosystem, status: u.status, error: u.error })))}`,
              ).toBe(true);
            }

            // 6. Quantitative floor bounds
            const exp = spec.expectations;
            expect(summary.files, `[${spec.id}] files >= ${exp.minFiles}`).toBeGreaterThanOrEqual(
              exp.minFiles,
            );
            expect(
              overview.coveragePercent,
              `[${spec.id}] coveragePercent >= ${exp.minCoveragePercent}`,
            ).toBeGreaterThanOrEqual(exp.minCoveragePercent);
            expect(
              summary.symbols,
              `[${spec.id}] symbols >= ${exp.minSymbols}`,
            ).toBeGreaterThanOrEqual(exp.minSymbols);
            expect(summary.edges, `[${spec.id}] edges >= ${exp.minEdges}`).toBeGreaterThanOrEqual(
              exp.minEdges,
            );
            expect(
              summary.imports,
              `[${spec.id}] imports >= ${exp.minImports}`,
            ).toBeGreaterThanOrEqual(exp.minImports);

            // 7. Required edge kinds & optional telemetry ceilings
            for (const kind of exp.requiredEdgeKinds) {
              expect(
                edgeKindCounts[kind] ?? 0,
                `[${spec.id}] expected > 0 "${kind}" edges (counts: ${JSON.stringify(edgeKindCounts)})`,
              ).toBeGreaterThan(0);
            }
            if (exp.maxDurationMs !== undefined) {
              expect(
                summary.durationMs,
                `[${spec.id}] durationMs (${summary.durationMs}) <= ${exp.maxDurationMs}`,
              ).toBeLessThanOrEqual(exp.maxDurationMs);
            }
            if (exp.maxDbSizeBytes !== undefined) {
              expect(
                dbSizeBytes,
                `[${spec.id}] dbSizeBytes (${dbSizeBytes}) <= ${exp.maxDbSizeBytes}`,
              ).toBeLessThanOrEqual(exp.maxDbSizeBytes);
            }

            // 8. Canonical symbol, search, and trace probes
            for (const probe of exp.probes) {
              runProbe(lore, spec.id, probe);
              probesPassed++;
            }
            sampleRss();
            passed = true;
          } finally {
            lore.close();
          }
        } catch (error) {
          failureMessage = error instanceof Error ? error.message : String(error);
          throw error;
        } finally {
          clearInterval(rssTimer);
          sampleRss();
          telemetryResults.push({
            id: spec.id,
            tier: spec.tier,
            rev: spec.rev,
            languages: spec.languages,
            ecosystem: spec.ecosystem,
            durationMs: Date.now() - startedAt,
            peakRssMb: Number((peakRssBytes / (1024 * 1024)).toFixed(2)),
            dbSizeBytes,
            files,
            scipIndexedFiles,
            coveragePercent,
            symbols,
            edges,
            imports,
            edgeKindCounts,
            units,
            probesPassed,
            passed,
            ...(failureMessage ? { error: failureMessage } : {}),
          });
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      },
      computeTestTimeoutMs(spec),
    );
  }

  afterAll(() => {
    if (telemetryResults.length === 0) return;

    const reportPath = process.env.LORE_CORPUS_REPORT?.trim();
    const markdown = reportPath
      ? writeCorpusReport(telemetryResults, reportPath).markdown
      : formatCorpusSummaryMarkdown(telemetryResults);

    const stepSummaryPath = process.env.GITHUB_STEP_SUMMARY?.trim();
    if (stepSummaryPath) {
      fs.appendFileSync(stepSummaryPath, `${markdown}\n`, 'utf8');
    }
  });
});
