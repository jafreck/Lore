import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { openDb } from '../../src/db/schema.js';
import {
  beginIndexRun,
  finishIndexRun,
  recordIndexerRun,
} from '../../src/db/index-runs.js';
import { walkFiles } from '../../src/discovery/walker.js';
import {
  canonicalScopeRequest,
  resolveScipScope,
} from '../../src/scip/scope.js';
import {
  parseCliArgs,
  scipScopeFromArgs,
} from '../../src/cli/args.js';
import {
  loadValidationPolicyFromLoreConfig,
  resolveIndexValidationPolicy,
} from '../../src/validation/config.js';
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

function createTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function addProjectUnit(
  db: ReturnType<typeof openDb>,
  unit: {
    unitKey: string;
    rootPath: string;
    ecosystem: string;
    tier?: 'required' | 'best-effort';
    manifestPath?: string | null;
  },
): number {
  return Number(db.prepare(
    `INSERT INTO project_units
       (unit_key, branch, root_path, ecosystem, manifest_path, source, tier, layer, generation)
     VALUES (?, 'main', ?, ?, ?, 'auto', ?, 'baseline', 1)`,
  ).run(
    unit.unitKey,
    unit.rootPath,
    unit.ecosystem,
    unit.manifestPath ?? null,
    unit.tier ?? 'required',
  ).lastInsertRowid);
}

function addFile(
  db: ReturnType<typeof openDb>,
  filePath: string,
  language: string,
  source: string,
  unitId: number | null,
): number {
  return Number(db.prepare(
    `INSERT INTO files
       (path, branch, language, source, size_bytes, unit_id, layer, generation)
     VALUES (?, 'main', ?, ?, ?, ?, 'baseline', 1)`,
  ).run(
    filePath,
    language,
    source,
    Buffer.byteLength(source),
    unitId,
  ).lastInsertRowid);
}

function addSymbol(
  db: ReturnType<typeof openDb>,
  fileId: number,
  name: string,
  line = 0,
): number {
  return Number(db.prepare(
    `INSERT INTO symbols
       (file_id, name, kind, start_line, start_character, end_line, end_character,
        selection_line, selection_character, layer, generation)
     VALUES (?, ?, 'function', ?, 0, ?, 5, ?, 0, 'baseline', 1)`,
  ).run(fileId, name, line, line, line).lastInsertRowid);
}

function createPolyglotDb(options: {
  goHasSymbols?: boolean;
  bashTier?: 'required' | 'best-effort';
  bashHasSymbols?: boolean;
  includeProtoWithoutSymbols?: boolean;
} = {}): ReturnType<typeof openDb> {
  const db = openDb(':memory:');
  const webUnitId = addProjectUnit(db, {
    unitKey: 'js-ts:web',
    rootPath: 'web',
    ecosystem: 'js-ts',
    tier: 'required',
    manifestPath: 'web/package.json',
  });
  const apiUnitId = addProjectUnit(db, {
    unitKey: 'go:services/api',
    rootPath: 'services/api',
    ecosystem: 'go',
    tier: 'required',
    manifestPath: 'services/api/go.mod',
  });
  const scriptsUnitId = addProjectUnit(db, {
    unitKey: 'bash:scripts',
    rootPath: 'scripts',
    ecosystem: 'bash',
    tier: options.bashTier ?? 'best-effort',
  });

  const webFileId = addFile(
    db,
    '/repo/web/app.ts',
    'typescript',
    'export function render() { return 1; }\nexport function mount() { return render(); }\n',
    webUnitId,
  );
  addSymbol(db, webFileId, 'render', 0);
  addSymbol(db, webFileId, 'mount', 1);

  const apiFileId = addFile(
    db,
    '/repo/services/api/main.go',
    'go',
    'package main\nfunc Serve() {}\nfunc Health() {}\n',
    apiUnitId,
  );
  if (options.goHasSymbols !== false) {
    addSymbol(db, apiFileId, 'Serve', 1);
    addSymbol(db, apiFileId, 'Health', 2);
  }

  const scriptFileId = addFile(
    db,
    '/repo/scripts/deploy.sh',
    'bash',
    '#!/usr/bin/env bash\necho "deploy"\n',
    scriptsUnitId,
  );
  if (options.bashHasSymbols === true) {
    addSymbol(db, scriptFileId, 'deploy', 1);
  }

  if (options.includeProtoWithoutSymbols) {
    const idlUnitId = addProjectUnit(db, {
      unitKey: 'idl:proto',
      rootPath: 'proto',
      ecosystem: 'idl',
      tier: 'required',
    });
    addFile(
      db,
      '/repo/proto/service.proto',
      'protobuf',
      'syntax = "proto3";\nmessage Ping {}\n',
      idlUnitId,
    );
  }

  const runId = beginIndexRun(db, {
    mode: 'build',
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
    unitKey: 'js-ts:web',
    unitRoot: 'web',
    status: 'succeeded',
    attempted: true,
    files: 1,
    symbols: 2,
  });
  recordIndexerRun(db, {
    runId,
    provider: 'scip',
    indexer: 'scip-go',
    languages: ['go'],
    unitKey: 'go:services/api',
    unitRoot: 'services/api',
    status: 'succeeded',
    attempted: true,
    files: 1,
    symbols: options.goHasSymbols === false ? 0 : 2,
  });
  finishIndexRun(db, runId, { status: 'succeeded' });
  db.prepare(
    `INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)
     ON CONFLICT(branch) DO UPDATE SET generation = excluded.generation`,
  ).run();
  return db;
}

describe('polyglot unit & tier-aware validation', () => {
  it('aggregates byUnit metrics across a multi-unit polyglot DB and formats a units summary', () => {
    const db = createPolyglotDb({ bashHasSymbols: true });
    try {
      const report = validateIndex(db, { rootDir: '/repo' });
      expect(report.ok).toBe(true);
      expect(Object.keys(report.coverage.byUnit)).toEqual([
        'bash:scripts',
        'go:services/api',
        'js-ts:web',
      ]);
      expect(report.coverage.byUnit['js-ts:web']).toMatchObject({
        unitKey: 'js-ts:web',
        rootPath: 'web',
        ecosystem: 'js-ts',
        tier: 'required',
        languages: ['typescript'],
        files: 1,
        symbols: 2,
        symbolCoverage: 1,
      });
      expect(report.coverage.byUnit['go:services/api']).toMatchObject({
        unitKey: 'go:services/api',
        rootPath: 'services/api',
        ecosystem: 'go',
        tier: 'required',
        languages: ['go'],
        files: 1,
        symbols: 2,
        symbolCoverage: 1,
      });
      expect(report.coverage.byUnit['bash:scripts']).toMatchObject({
        unitKey: 'bash:scripts',
        rootPath: 'scripts',
        ecosystem: 'bash',
        tier: 'best-effort',
        languages: ['bash'],
        files: 1,
        symbols: 1,
        symbolCoverage: 1,
      });
      expect(report.provenance.indexers).toContainEqual(expect.objectContaining({
        indexer: 'scip-go',
        unitKey: 'go:services/api',
        unitRoot: 'services/api',
      }));

      const formatted = formatIndexHealthReport(report);
      expect(formatted).toContain('Units (3):');
      expect(formatted).toContain('go:services/api [required] (services/api)');
      expect(formatted).toContain('bash:scripts [best-effort] (scripts)');
    } finally {
      db.close();
    }
  });

  it('groups files without a project_units row under a synthetic <ecosystem>:. unit key', () => {
    const db = openDb(':memory:');
    try {
      const fileId = addFile(db, '/repo/index.ts', 'typescript', 'export const x = 1;\n', null);
      addSymbol(db, fileId, 'x', 0);
      db.prepare(
        `INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)`,
      ).run();
      const report = validateIndex(db, { rootDir: '/repo' });
      expect(report.coverage.byUnit['js-ts:.']).toMatchObject({
        unitKey: 'js-ts:.',
        rootPath: '.',
        ecosystem: 'js-ts',
        tier: 'required',
        languages: ['typescript'],
        files: 1,
        symbols: 1,
      });
    } finally {
      db.close();
    }
  });

  it('downgrades missing structural symbols in best-effort units to a warning while failing required units', () => {
    const dbBestEffortMissing = createPolyglotDb({ bashTier: 'best-effort', bashHasSymbols: false });
    try {
      const strictReport = validateIndex(dbBestEffortMissing, {
        rootDir: '/repo',
        profile: 'strict',
      });
      expect(strictReport.ok).toBe(true);
      expect(strictReport.status).toBe('degraded');
      expect(strictReport.warnings).toContainEqual(expect.objectContaining({
        severity: 'warning',
        code: 'BEST_EFFORT_STRUCTURAL_MISSING',
        scope: 'bash',
      }));
      expect(strictReport.errors.map((error) => error.code)).not.toContain('STRUCTURAL_INDEX_MISSING');

      const explicitRequire = validateIndex(dbBestEffortMissing, {
        rootDir: '/repo',
        requireStructuralIndex: true,
      });
      expect(explicitRequire.ok).toBe(true);
      expect(explicitRequire.warnings).toContainEqual(expect.objectContaining({
        code: 'BEST_EFFORT_STRUCTURAL_MISSING',
        scope: 'bash',
      }));
      expect(explicitRequire.warnings).toContainEqual(expect.objectContaining({
        code: 'SYMBOL_LESS_FILES',
        severity: 'warning',
      }));
    } finally {
      dbBestEffortMissing.close();
    }

    const dbRequiredMissing = createPolyglotDb({ goHasSymbols: false, bashTier: 'best-effort', bashHasSymbols: false });
    try {
      const report = validateIndex(dbRequiredMissing, {
        rootDir: '/repo',
        profile: 'strict',
      });
      expect(report.ok).toBe(false);
      expect(report.errors).toContainEqual(expect.objectContaining({
        severity: 'error',
        code: 'STRUCTURAL_INDEX_MISSING',
        scope: 'go',
      }));
      expect(report.warnings).toContainEqual(expect.objectContaining({
        severity: 'warning',
        code: 'BEST_EFFORT_STRUCTURAL_MISSING',
        scope: 'bash',
      }));
    } finally {
      dbRequiredMissing.close();
    }
  });

  it('supports bestEffortLanguages, requiredLanguages, and default best-effort IDL languages', () => {
    const db = createPolyglotDb({
      bashTier: 'required',
      bashHasSymbols: false,
      includeProtoWithoutSymbols: true,
    });
    try {
      const byBestEffortLang = validateIndex(db, {
        rootDir: '/repo',
        profile: 'strict',
        bestEffortLanguages: ['bash'],
      });
      expect(byBestEffortLang.ok).toBe(true);
      expect(byBestEffortLang.warnings).toContainEqual(expect.objectContaining({
        code: 'BEST_EFFORT_STRUCTURAL_MISSING',
        scope: 'bash,protobuf',
      }));

      const byRequiredLang = validateIndex(db, {
        rootDir: '/repo',
        profile: 'strict',
        requiredLanguages: ['typescript', 'go'],
      });
      expect(byRequiredLang.ok).toBe(true);
      expect(byRequiredLang.warnings).toContainEqual(expect.objectContaining({
        code: 'BEST_EFFORT_STRUCTURAL_MISSING',
        scope: 'bash,protobuf',
      }));

      const requiredBashFails = validateIndex(db, {
        rootDir: '/repo',
        profile: 'strict',
        requiredLanguages: ['typescript', 'go', 'bash'],
      });
      expect(requiredBashFails.ok).toBe(false);
      expect(requiredBashFails.errors).toContainEqual(expect.objectContaining({
        code: 'STRUCTURAL_INDEX_MISSING',
        scope: 'bash',
      }));
      expect(requiredBashFails.warnings).toContainEqual(expect.objectContaining({
        code: 'BEST_EFFORT_STRUCTURAL_MISSING',
        scope: 'protobuf',
      }));
    } finally {
      db.close();
    }
  });

  it('evaluates per-unit threshold overrides independently of other units and merges config policy', () => {
    const db = createPolyglotDb({ bashHasSymbols: true });
    try {
      const failing = validateIndex(db, {
        rootDir: '/repo',
        units: {
          'go:services/api': { minSymbols: 5 },
          'js-ts:web': { minSymbols: 2 },
        },
      });
      expect(failing.ok).toBe(false);
      expect(failing.errors).toEqual([
        expect.objectContaining({
          code: 'THRESHOLD_MIN_SYMBOLS',
          scope: 'unit:go:services/api',
          actual: 2,
          expected: 5,
        }),
      ]);

      const passing = validateIndex(db, {
        rootDir: '/repo',
        units: {
          'go:services/api': { minSymbols: 2, minSymbolCoverage: 1 },
          'js-ts:web': { minSymbols: 2 },
        },
      });
      expect(passing.ok).toBe(true);
    } finally {
      db.close();
    }

    const root = createTempDir('lore-polyglot-policy-');
    fs.writeFileSync(path.join(root, '.lore.config'), JSON.stringify({
      validation: {
        requiredLanguages: ['typescript', 'go'],
        bestEffortLanguages: ['bash'],
        units: {
          'go:services/api': { minSymbols: 2, minSymbolCoverage: 0.9 },
        },
      },
    }));
    const configured = loadValidationPolicyFromLoreConfig(root);
    const merged = resolveIndexValidationPolicy(configured, {
      units: {
        'go:services/api': { minSymbols: 4 },
        'js-ts:web': { minFiles: 1 },
      },
    });
    expect(merged.requiredLanguages).toEqual(['typescript', 'go']);
    expect(merged.bestEffortLanguages).toEqual(['bash']);
    expect(merged.units).toEqual({
      'go:services/api': { minSymbols: 4, minSymbolCoverage: 0.9 },
      'js-ts:web': { minFiles: 1 },
    });
  });
});

describe('multi-unit SCIP scope', () => {
  it.each(['index', 'doctor', 'validate'] as const)(
    'parses --scip-scope-unit on %s without requiring --scip-scope-language',
    (command) => {
      const parsed = parseCliArgs([
        command,
        '--scip-scope-unit', './services/api/',
        '--scip-scope-unit', 'js-ts:web',
      ]);
      expect(scipScopeFromArgs(parsed)).toEqual({
        languages: [],
        units: ['js-ts:web', 'services/api'],
        includeGlobs: ['**/*'],
        excludeGlobs: [],
      });
    },
  );

  it('rejects invalid unit specifiers and --no-scip conflicts', () => {
    expect(() => scipScopeFromArgs(['--scip-scope-unit', '../escape'])).toThrow('root-relative unit');
    expect(() => scipScopeFromArgs(['--scip-scope-unit', '/abs/unit'])).toThrow('root-relative unit');
    expect(() => scipScopeFromArgs(['--scip-scope-unit', 'services\\api'])).toThrow('root-relative unit');
    expect(() => scipScopeFromArgs(['--scip-scope-unit', 'services/api', '--no-scip']))
      .toThrow('cannot be used together');
    expect(() => scipScopeFromArgs(['--scip-scope-include', 'web/**']))
      .toThrow('at least one language or unit');
  });

  it('resolves unit-only SCIP scope to only files in the matched unit and preserves language-only hashes', async () => {
    const rootDir = createTempDir('lore-unit-scope-');
    fs.mkdirSync(path.join(rootDir, 'web'), { recursive: true });
    fs.mkdirSync(path.join(rootDir, 'services/api'), { recursive: true });
    fs.mkdirSync(path.join(rootDir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(rootDir, 'web/package.json'), '{"name":"web"}\n');
    fs.writeFileSync(path.join(rootDir, 'web/app.ts'), 'export const app = 1;\n');
    fs.writeFileSync(path.join(rootDir, 'services/api/go.mod'), 'module example.com/api\n');
    fs.writeFileSync(path.join(rootDir, 'services/api/main.go'), 'package main\nfunc main() {}\n');
    fs.writeFileSync(path.join(rootDir, 'scripts/deploy.sh'), '#!/usr/bin/env bash\necho ok\n');

    const walker = { rootDir };
    const walkerFiles = await walkFiles(walker);

    const byRootPath = resolveScipScope(walker, { units: ['services/api'] }, walkerFiles);
    expect(byRootPath.requested).toEqual({
      languages: [],
      units: ['services/api'],
      includeGlobs: ['**/*'],
      excludeGlobs: [],
    });
    expect(byRootPath.effectiveFiles).toEqual([
      { path: 'services/api/main.go', language: 'go' },
    ]);
    expect(byRootPath.languageCounts).toEqual({ go: 1 });
    expect(byRootPath.unitCounts).toEqual({ 'services/api': 1 });

    const byUnitId = resolveScipScope(walker, { units: ['go:services/api', 'js-ts:web'] }, walkerFiles);
    expect(byUnitId.effectiveFiles).toEqual([
      { path: 'services/api/main.go', language: 'go' },
      { path: 'web/app.ts', language: 'typescript' },
    ]);
    expect(byUnitId.languageCounts).toEqual({ go: 1, typescript: 1 });
    expect(byUnitId.unitCounts).toEqual({ 'go:services/api': 1, 'js-ts:web': 1 });

    const unknownUnit = resolveScipScope(walker, { units: ['missing/unit'] }, walkerFiles);
    expect(unknownUnit.effectiveFiles).toEqual([]);
    expect(unknownUnit.unitCounts).toEqual({ 'missing/unit': 0 });

    const langOnly = resolveScipScope(walker, { languages: ['go'] }, walkerFiles);
    expect(langOnly.requested).not.toHaveProperty('units');
    expect(langOnly).not.toHaveProperty('unitCounts');
    expect(canonicalScopeRequest({ languages: ['go'] })).toEqual({
      languages: ['go'],
      includeGlobs: ['**/*'],
      excludeGlobs: [],
    });
  });
});
