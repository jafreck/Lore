import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { openDb } from '../../src/db/schema.js';
import { beginIndexRun, finishIndexRun, recordIndexerRun } from '../../src/db/index-runs.js';
import { parseCliArgs, scipScopeFromArgs } from '../../src/cli/args.js';
import { walkFiles } from '../../src/discovery/walker.js';
import { resolveScipScope } from '../../src/scip/scope.js';
import { computeIndexFingerprints } from '../../src/validation/fingerprint.js';
import {
  formatIndexHealthReport,
  validateIndex,
} from '../../src/validation/index-health.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createPolyglotDb(options: {
  pythonTier: 'required' | 'best-effort';
  pythonHasSymbols?: boolean;
  pythonIndexerStatus?: 'succeeded' | 'failed';
  tsIndexerStatus?: 'succeeded' | 'failed';
}) {
  const db = openDb(':memory:');
  db.prepare(
    `INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)`,
  ).run();

  const webUnit = db.prepare(
    `INSERT INTO project_units (unit_key, branch, root_path, ecosystem, manifest_path, tier, generation)
     VALUES ('js-ts:packages/web', 'main', 'packages/web', 'js-ts', 'packages/web/package.json', 'required', 1)
     RETURNING id`,
  ).get() as { id: number };
  const apiUnit = db.prepare(
    `INSERT INTO project_units (unit_key, branch, root_path, ecosystem, manifest_path, tier, generation)
     VALUES ('python:services/api', 'main', 'services/api', 'python', 'services/api/pyproject.toml', ?, 1)
     RETURNING id`,
  ).get(options.pythonTier) as { id: number };

  const webFile = db.prepare(
    `INSERT INTO files (path, branch, language, size_bytes, last_hash, source, layer, generation, unit_id)
     VALUES ('/repo/packages/web/src/app.ts', 'main', 'typescript', 32, 'h1', 'export function webMain() {}\n', 'baseline', 1, ?)
     RETURNING id`,
  ).get(webUnit.id) as { id: number };
  db.prepare(
    `INSERT INTO symbols (file_id, name, kind, start_line, start_character, end_line, end_character, is_exported, layer, generation)
     VALUES (?, 'webMain', 'function', 0, 0, 0, 28, 1, 'baseline', 1)`,
  ).run(webFile.id);

  const apiFile = db.prepare(
    `INSERT INTO files (path, branch, language, size_bytes, last_hash, source, layer, generation, unit_id)
     VALUES ('/repo/services/api/app.py', 'main', 'python', 24, 'h2', 'def api_main():\n    pass\n', 'baseline', 1, ?)
     RETURNING id`,
  ).get(apiUnit.id) as { id: number };
  if (options.pythonHasSymbols) {
    db.prepare(
      `INSERT INTO symbols (file_id, name, kind, start_line, start_character, end_line, end_character, is_exported, layer, generation)
       VALUES (?, 'api_main', 'function', 0, 0, 1, 8, 1, 'baseline', 1)`,
    ).run(apiFile.id);
  }

  const runId = beginIndexRun(db, {
    mode: 'rebuild',
    rootDir: '/repo',
    branch: 'main',
    layer: 'baseline',
    generation: 1,
  });
  recordIndexerRun(db, {
    runId,
    provider: 'scip',
    indexer: 'scip-typescript',
    languages: ['typescript'],
    status: options.tsIndexerStatus ?? 'succeeded',
    attempted: true,
    unitKey: 'js-ts:packages/web',
    unitRoot: 'packages/web',
  });
  recordIndexerRun(db, {
    runId,
    provider: 'scip',
    indexer: 'scip-python',
    languages: ['python'],
    status: options.pythonIndexerStatus ?? 'succeeded',
    attempted: true,
    unitKey: 'python:services/api',
    unitRoot: 'services/api',
  });
  finishIndexRun(db, runId, { status: 'succeeded' });
  return db;
}

describe('polyglot validation, unit tiers, and unit-scoped fingerprints', () => {
  it('aggregates byUnit metrics, exposes indexer unit provenance, omits legacyScipMetadata, and formats Units section', () => {
    const db = createPolyglotDb({ pythonTier: 'best-effort', pythonHasSymbols: true });
    try {
      const report = validateIndex(db, { rootDir: '/repo', profile: 'strict' });
      expect(report.ok).toBe(true);
      expect('legacyScipMetadata' in report.provenance).toBe(false);
      expect(report.provenance.indexers).toEqual(expect.arrayContaining([
        expect.objectContaining({
          indexer: 'scip-typescript',
          unitKey: 'js-ts:packages/web',
          unitRoot: 'packages/web',
        }),
        expect.objectContaining({
          indexer: 'scip-python',
          unitKey: 'python:services/api',
          unitRoot: 'services/api',
        }),
      ]));

      expect(report.coverage.byUnit['js-ts:packages/web']).toMatchObject({
        unitKey: 'js-ts:packages/web',
        rootPath: 'packages/web',
        ecosystem: 'js-ts',
        tier: 'required',
        languages: ['typescript'],
        files: 1,
        symbols: 1,
        symbolCoverage: 1,
      });
      expect(report.coverage.byUnit['python:services/api']).toMatchObject({
        unitKey: 'python:services/api',
        rootPath: 'services/api',
        ecosystem: 'python',
        tier: 'best-effort',
        languages: ['python'],
        files: 1,
        symbols: 1,
        symbolCoverage: 1,
      });

      const formatted = formatIndexHealthReport(report);
      expect(formatted).toContain('Units:');
      expect(formatted).toContain('js-ts:packages/web [required] (typescript)');
      expect(formatted).toContain('python:services/api [best-effort] (python)');
    } finally {
      db.close();
    }
  });

  it('treats best-effort unit gaps and degradation as warnings without failing strict coverage thresholds', () => {
    const db = createPolyglotDb({
      pythonTier: 'best-effort',
      pythonHasSymbols: false,
      pythonIndexerStatus: 'failed',
    });
    try {
      const report = validateIndex(db, {
        rootDir: '/repo',
        profile: 'strict',
        thresholds: { minSymbolCoverage: 1 },
      });

      expect(report.ok).toBe(true);
      expect(report.status).toBe('degraded');
      expect(report.errors).toEqual([]);
      expect(report.warnings.map((w) => w.code)).toEqual(expect.arrayContaining([
        'BEST_EFFORT_STRUCTURAL_MISSING',
        'INDEXER_DEGRADED',
      ]));
      expect(report.coverage.overall.files).toBe(2);
      expect(report.coverage.overall.symbolCoverage).toBe(0.5);
    } finally {
      db.close();
    }
  });

  it('emits warning (not error) for SYMBOL_LESS_FILES when maxSymbolLessFiles is unset and only best-effort files lack symbols', () => {
    const db = createPolyglotDb({
      pythonTier: 'best-effort',
      pythonHasSymbols: false,
    });
    try {
      const report = validateIndex(db, {
        rootDir: '/repo',
        profile: 'strict',
        thresholds: { maxSymbolLessFiles: undefined },
      });

      expect(report.ok).toBe(true);
      expect(report.warnings).toContainEqual(expect.objectContaining({
        code: 'SYMBOL_LESS_FILES',
        severity: 'warning',
      }));
    } finally {
      db.close();
    }
  });

  it('still fails strict validation when a required unit lacks structural symbols or its indexer degrades', () => {
    const db = createPolyglotDb({
      pythonTier: 'required',
      pythonHasSymbols: false,
      pythonIndexerStatus: 'failed',
    });
    try {
      const report = validateIndex(db, {
        rootDir: '/repo',
        profile: 'strict',
        thresholds: { minSymbolCoverage: 1 },
      });

      expect(report.ok).toBe(false);
      expect(report.errors.map((e) => e.code)).toEqual(expect.arrayContaining([
        'STRUCTURAL_INDEX_MISSING',
        'INDEXER_DEGRADED',
        'THRESHOLD_MIN_SYMBOL_COVERAGE',
        'THRESHOLD_MAX_SYMBOL_LESS_FILES',
      ]));
    } finally {
      db.close();
    }
  });

  it('parses --scip-scope-unit, resolves unit scope, and hashes SCIP indexer executables for unit-only fingerprints', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lore-poly-fp-')));
    tempDirs.push(dir);
    const repoDir = path.join(dir, 'repo');
    const fakeBinDir = path.join(dir, 'bin');
    fs.mkdirSync(path.join(repoDir, 'services/api'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'packages/web'), { recursive: true });
    fs.mkdirSync(fakeBinDir, { recursive: true });

    fs.writeFileSync(path.join(repoDir, 'services/api/pyproject.toml'), '[project]\nname = "api"\n');
    fs.writeFileSync(path.join(repoDir, 'services/api/main.py'), 'def main():\n    return 1\n');
    fs.writeFileSync(path.join(repoDir, 'packages/web/package.json'), '{"name": "web"}\n');
    fs.writeFileSync(path.join(repoDir, 'packages/web/index.ts'), 'export const x = 1;\n');

    const fakeIndexer = path.join(fakeBinDir, 'scip-python');
    fs.writeFileSync(fakeIndexer, '#!/bin/sh\necho v1\n');
    fs.chmodSync(fakeIndexer, 0o755);

    const parsed = parseCliArgs([
      'index', '--root', repoDir, '--db', path.join(dir, 'lore.db'),
      '--scip-scope-unit', 'services/api',
    ]);
    const scope = scipScopeFromArgs(parsed);
    expect(scope).toEqual({
      languages: [],
      units: ['services/api'],
      includeGlobs: ['**/*'],
      excludeGlobs: [],
    });

    const walker = { rootDir: repoDir };
    const resolved = resolveScipScope(walker, scope!, await walkFiles(walker));
    expect(resolved.effectiveFiles).toEqual([{ path: 'services/api/main.py', language: 'python' }]);
    expect(resolved.languageCounts).toEqual({ python: 1 });
    expect(resolved.unitCounts).toEqual({ 'python:services/api': 1 });

    const config = { scipScope: scope, execution: {} };
    const fp1 = await computeIndexFingerprints(repoDir, walker, config, { hoistedBinDirs: [fakeBinDir] });

    // Changing the executable hashed for the inferred python unit must change the fingerprint.
    fs.writeFileSync(fakeIndexer, '#!/bin/sh\necho v2-updated-binary\n');
    const fp2 = await computeIndexFingerprints(repoDir, walker, config, { hoistedBinDirs: [fakeBinDir] });

    expect(fp2.current).not.toBe(fp1.current);
  });
});
