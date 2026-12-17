import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Database } from '../../../src/db/schema.js';
import { openPromotedTestDb as openDb } from '../../helpers/promotedDb.js';
import {
  handler as architectureHandler,
  toolDef as architectureToolDef,
  type ArchitectureOverviewResult,
  type ArchitectureClustersResult,
  type ArchitectureCyclesResult,
  type ArchitectureComponentsResult,
} from '../../../src/server/tools/architecture.js';
import { handler as metricsHandler } from '../../../src/server/tools/metrics.js';
import { buildCodebaseSummary } from '../../../src/resolution/graph-analysis.js';

const ROOT = '/workspace/sample-app';

function seedArchitectureDb(db: Database.Database): void {
  db.prepare(
    `INSERT INTO index_runs (id, mode, root_dir, branch, layer, generation, status)
     VALUES ('run-1', 'build', ?, 'main', 'baseline', 0, 'completed')`,
  ).run(ROOT);

  db.prepare(
    `INSERT INTO files (id, path, branch, language, source) VALUES
       (1, ?, 'main', 'typescript', ''),
       (2, ?, 'main', 'typescript', ''),
       (3, ?, 'main', 'typescript', ''),
       (4, ?, 'main', 'python', '')`,
  ).run(
    `${ROOT}/src/core/logger.ts`,
    `${ROOT}/src/service/auth.ts`,
    `${ROOT}/src/api/server.ts`,
    `${ROOT}/scripts/deploy.py`,
  );

  db.prepare(
    `INSERT INTO symbols (id, file_id, name, kind, start_line, end_line, is_exported) VALUES
       (1, 1, 'logEvent', 'function', 0, 15, 1),
       (2, 2, 'verifyToken', 'function', 0, 40, 1),
       (3, 2, 'refreshSession', 'function', 41, 70, 0),
       (4, 3, 'handleRequest', 'function', 0, 30, 1),
       (5, 4, 'deployApp', 'function', 0, 20, 1)`,
  ).run();

  // Calls: handleRequest -> verifyToken -> logEvent; handleRequest -> logEvent;
  // Mutual recursion cycle: verifyToken <-> refreshSession; refreshSession -> logEvent
  db.prepare(
    `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, resolution_method) VALUES
       (4, 3, 2, 'verifyToken', 5, 'scip_definition'),
       (4, 3, 1, 'logEvent', 10, 'scip_definition'),
       (2, 2, 1, 'logEvent', 12, 'scip_definition'),
       (2, 2, 3, 'refreshSession', 20, 'scip_definition'),
       (3, 2, 2, 'verifyToken', 50, 'scip_definition'),
       (3, 2, 1, 'logEvent', 55, 'scip_definition')`,
  ).run();

  // Type ref: handleRequest -> verifyToken
  db.prepare(
    `INSERT INTO type_refs (file_id, symbol_id, type_id, type_name, type_name_bare, ref_line, resolution_method) VALUES
       (3, 4, 2, 'verifyToken', 'verifyToken', 2, 'scip_definition')`,
  ).run();

  // File imports
  db.prepare(
    `INSERT INTO file_imports (file_id, raw_import, resolved_id) VALUES
       (3, '../service/auth', 2),
       (2, '../core/logger', 1)`,
  ).run();

  // Complexity metrics
  db.prepare(
    `INSERT INTO symbol_metrics (symbol_id, line_count, param_count, cyclomatic, max_nesting) VALUES
       (1, 16, 1, 2, 0),
       (2, 41, 3, 12, 4),
       (3, 30, 2, 6, 2),
       (4, 31, 4, 5, 1)`,
  ).run();
}

describe('lore_architecture', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = openDb(':memory:');
    seedArchitectureDb(db);
  });

  afterEach(() => {
    db.close();
  });

  it('has valid toolDef metadata', () => {
    expect(architectureToolDef.name).toBe('lore_architecture');
    expect(architectureToolDef.description).toContain('mode="overview"');
  });

  it('produces architectural overview with repo-relative paths, hubs, entry points, languages, and modules', () => {
    const res = architectureHandler(db, { mode: 'overview', branch: 'main' }) as ArchitectureOverviewResult;
    expect(res.mode).toBe('overview');
    expect(res.totals.files).toBe(4);
    expect(res.totals.symbols).toBe(5);
    expect(res.totals.languages).toEqual({ typescript: 3, python: 1 });

    // Directories are repo-relative (never /workspace)
    const dirNames = res.directories.map((d) => d.directory);
    expect(dirNames).toContain('src/service');
    expect(dirNames).toContain('src/core');
    expect(dirNames).not.toContain('/workspace');

    // Top hub must be logEvent (called by 3 distinct callers)
    expect(res.hubs[0]?.name).toBe('logEvent');
    expect(res.hubs[0]?.fan_in).toBe(3);
    expect(res.hubs[0]?.file).toBe('src/core/logger.ts');

    // Entry point must be handleRequest (exported, fan_in=0, fan_out=2)
    expect(res.entry_points[0]?.name).toBe('handleRequest');
    expect(res.entry_points[0]?.is_exported).toBe(true);
    expect(res.entry_points[0]?.fan_out).toBe(2);

    // Module files are normalized to repo-relative
    expect(res.modules.length).toBeGreaterThanOrEqual(1);
    for (const mod of res.modules) {
      for (const f of mod.files) {
        expect(f.startsWith('/')).toBe(false);
      }
    }
  });

  it('returns human-readable symbol cycles in mode="cycles"', () => {
    const res = architectureHandler(db, { mode: 'cycles', branch: 'main' }) as ArchitectureCyclesResult;
    expect(res.mode).toBe('cycles');
    expect(res.total_cycles).toBe(1);
    expect(res.cycles[0]!.size).toBe(2);
    expect(res.cycles[0]!.symbols.map((s) => s.name).sort()).toEqual(['refreshSession', 'verifyToken']);
    expect(res.cycles[0]!.symbols[0]!.file).toBe('src/service/auth.ts');
  });

  it('returns bounded clusters in mode="clusters"', () => {
    const res = architectureHandler(db, { mode: 'clusters', branch: 'main' }) as ArchitectureClustersResult;
    expect(res.mode).toBe('clusters');
    expect(res.total_clusters).toBeGreaterThanOrEqual(1);
    expect(res.clusters[0]!.symbols.length).toBeGreaterThan(0);
    expect(res.clusters[0]!.files[0]!.startsWith('/')).toBe(false);
  });

  it('returns symbol and file connected components in mode="components"', () => {
    const symComp = architectureHandler(db, {
      mode: 'components',
      scope: 'symbol',
      branch: 'main',
    }) as ArchitectureComponentsResult;
    expect(symComp.scope).toBe('symbol');
    expect(symComp.total_components).toBe(1);

    const fileComp = architectureHandler(db, {
      mode: 'components',
      scope: 'file',
      branch: 'main',
    }) as ArchitectureComponentsResult;
    expect(fileComp.scope).toBe('file');
    expect(fileComp.total_components).toBe(1);
    const first = fileComp.components[0] as { size: number; files: Array<{ id: number; path: string }> };
    expect(first.size).toBe(3);
    expect(first.files.map((f) => f.path).sort()).toEqual([
      'src/api/server.ts',
      'src/core/logger.ts',
      'src/service/auth.ts',
    ]);
  });

  it('buildCodebaseSummary respects edgeKinds=type for totalEdges', () => {
    const typeOnly = buildCodebaseSummary(db, { edgeKinds: 'type', branch: 'main' });
    expect(typeOnly.totalEdges).toBe(1);
    const callOnly = buildCodebaseSummary(db, { edgeKinds: 'call', branch: 'main' });
    expect(callOnly.totalEdges).toBe(6);
    const both = buildCodebaseSummary(db, { edgeKinds: 'both', branch: 'main' });
    expect(both.totalEdges).toBe(7);
  });

  it('lore_metrics supports sort_by, branch, repo-relative path_prefix, and returns file_path', () => {
    const byParams = metricsHandler(db, { sort_by: 'param_count', branch: 'main' });
    expect(byParams.symbols[0]!.name).toBe('handleRequest');
    expect(byParams.symbols[0]!.file_path).toBe(`${ROOT}/src/api/server.ts`);

    const scoped = metricsHandler(db, { path_prefix: 'src/service/', branch: 'main' });
    expect(scoped.symbols.map((s) => s.name)).toEqual(['verifyToken', 'refreshSession']);
  });
});
