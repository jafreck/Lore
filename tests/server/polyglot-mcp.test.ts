import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../src/db/schema.js';
import type { EmbeddingProvider } from '../../src/embeddings/embedder.js';
import { openPromotedTestDb } from '../helpers/promotedDb.js';
import { handler as architectureHandler, type ArchitectureOverviewResult } from '../../src/server/tools/architecture.js';
import { handler as cohesionHandler } from '../../src/server/tools/cohesion.js';
import { handler as structureHandler } from '../../src/server/tools/structure.js';
import { handler as metricsHandler } from '../../src/server/tools/metrics.js';
import { handler as diffHandler } from '../../src/server/tools/diff.js';
import { handler as searchHandler, clearQueryEmbeddingCache as clearSearchCache } from '../../src/server/tools/search.js';
import { handler as lookupHandler, clearQueryEmbeddingCache as clearLookupCache } from '../../src/server/tools/lookup.js';
import { handler as graphHandler } from '../../src/server/tools/graph.js';
import { handler as dependentsHandler } from '../../src/server/tools/dependents.js';
import { handler as traceHandler } from '../../src/server/tools/trace.js';

function hasVecSupport(db: Database.Database): boolean {
  try {
    db.prepare('CREATE VIRTUAL TABLE IF NOT EXISTS _vec_probe USING vec0(v float[3])').run();
    db.prepare('DROP TABLE IF EXISTS _vec_probe').run();
    return true;
  } catch {
    return false;
  }
}

function makeMockEmbedder(vec: number[] = [1, 0, 0]): EmbeddingProvider {
  return {
    embed: async () => [vec],
    dimensions: vec.length,
    modelName: 'test-polyglot-mock',
  } as unknown as EmbeddingProvider;
}

function seedPolyglotDb(db: Database.Database): void {
  // Units on main and feature (generation 0 matches openPromotedTestDb)
  db.prepare(
    `INSERT INTO project_units (id, unit_key, branch, root_path, ecosystem, manifest_path, tier, generation)
     VALUES (1, 'js-ts:packages/web', 'main', 'packages/web', 'js-ts', 'packages/web/package.json', 'required', 0),
            (2, 'python:services/api', 'main', 'services/api', 'python', 'services/api/pyproject.toml', 'best-effort', 0),
            (3, 'js-ts:packages/web', 'feature', 'packages/web', 'js-ts', 'packages/web/package.json', 'required', 0),
            (4, 'python:services/api', 'feature', 'services/api', 'python', 'services/api/pyproject.toml', 'best-effort', 0)`,
  ).run();

  // Files on main (1..4) and feature (5..6)
  const insFile = db.prepare(
    `INSERT INTO files (id, path, branch, language, source, unit_id) VALUES (?, ?, ?, ?, ?, ?)`,
  );
  insFile.run(1, '/repo/packages/web/ui/button.ts', 'main', 'typescript', 'export function renderButton() {}', 1);
  insFile.run(2, '/repo/packages/web/core/theme.ts', 'main', 'typescript', 'export class BaseTheme {}\nexport function getTheme() {}', 1);
  insFile.run(3, '/repo/services/api/routes/users.py', 'main', 'python', 'def handle_users(): pass', 2);
  insFile.run(4, '/repo/services/api/models/user.py', 'main', 'python', 'class BaseModel: pass\ndef load_user(): pass', 2);
  insFile.run(5, '/repo/packages/web/ui/button.ts', 'feature', 'typescript', 'export function renderButton(size: string) {}\nexport function webNew() {}', 3);
  insFile.run(6, '/repo/services/api/routes/users.py', 'feature', 'python', 'def handle_users(limit: int): pass\ndef py_new(): pass', 4);

  // Symbols
  const insSym = db.prepare(
    `INSERT INTO symbols (id, file_id, name, kind, start_line, end_line, signature, is_exported)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
  );
  const insFts = db.prepare(
    `INSERT INTO symbols_fts (rowid, name, signature, kind) VALUES (?, ?, ?, ?)`,
  );
  const symbols: Array<[number, number, string, string, number, number, string]> = [
    [1, 1, 'renderButton', 'function', 0, 10, '(): void'],
    [2, 2, 'getTheme', 'function', 0, 5, '(): Theme'],
    [3, 2, 'BaseTheme', 'class', 6, 15, 'class BaseTheme'],
    [4, 1, 'DarkTheme', 'class', 11, 20, 'class DarkTheme extends BaseTheme'],
    [5, 3, 'handleUsers', 'function', 0, 12, 'def handle_users()'],
    [6, 4, 'loadUser', 'function', 0, 8, 'def load_user()'],
    [7, 4, 'BaseModel', 'class', 9, 18, 'class BaseModel'],
    [8, 3, 'UserModel', 'class', 13, 22, 'class UserModel(BaseModel)'],
    // feature branch
    [9, 5, 'renderButton', 'function', 0, 10, '(size: string): void'],
    [10, 5, 'webNew', 'function', 11, 15, '(): void'],
    [11, 6, 'handleUsers', 'function', 0, 12, 'def handle_users(limit: int)'],
    [12, 6, 'pyNew', 'function', 13, 18, 'def py_new()'],
  ];
  for (const [id, fid, name, kind, sl, el, sig] of symbols) {
    insSym.run(id, fid, name, kind, sl, el, sig);
    insFts.run(id, name, sig, kind);
  }

  // Call edges: web ui -> core, api routes -> models
  db.prepare(
    `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method)
     VALUES (1, 1, 2, 'getTheme', 2, 'direct', 'scip_definition'),
            (5, 3, 6, 'loadUser', 3, 'direct', 'scip_definition')`,
  ).run();

  // Type refs
  db.prepare(
    `INSERT INTO type_refs (file_id, symbol_id, type_id, type_name, type_name_bare, ref_line, ref_kind, resolution_method)
     VALUES (1, 1, 3, 'BaseTheme', 'BaseTheme', 1, 'return', 'scip_definition'),
            (3, 5, 7, 'BaseModel', 'BaseModel', 1, 'return', 'scip_definition')`,
  ).run();

  // Inheritance edges
  db.prepare(
    `INSERT INTO symbol_relationships (file_id, source_symbol_id, target_symbol_id, target_symbol_name, relationship_type, line, resolution_method)
     VALUES (1, 4, 3, 'BaseTheme', 'extends', 11, 'scip_definition'),
            (3, 8, 7, 'BaseModel', 'extends', 13, 'scip_definition')`,
  ).run();

  // File import cycles (one in TS web, one in Python api)
  db.prepare(
    `INSERT INTO file_imports (file_id, raw_import, resolved_id, resolution_method)
     VALUES (1, '../core/theme', 2, 'scip_import'),
            (2, '../ui/button', 1, 'scip_import'),
            (3, '../models/user', 4, 'scip_import'),
            (4, '../routes/users', 3, 'scip_import')`,
  ).run();

  // Complexity metrics
  db.prepare(
    `INSERT INTO symbol_metrics (symbol_id, line_count, param_count, cyclomatic, max_nesting)
     VALUES (1, 11, 1, 5, 2),
            (2, 6, 0, 2, 1),
            (5, 13, 2, 9, 3),
            (6, 9, 1, 4, 2)`,
  ).run();

  // Record root_dir for path normalization
  db.prepare(
    `INSERT INTO index_runs (id, mode, root_dir, branch, layer, generation, started_at, completed_at, status)
     VALUES ('run-1', 'rebuild', '/repo', 'main', 'baseline', 1, 1000, 1005, 'succeeded')`,
  ).run();

  if (hasVecSupport(db)) {
    db.prepare('CREATE VIRTUAL TABLE symbol_embeddings USING vec0(embedding float[3])').run();
    const insEmb = db.prepare('INSERT INTO symbol_embeddings (rowid, embedding) VALUES (?, ?)');
    insEmb.run(1, JSON.stringify([0.99, 0.01, 0.0])); // renderButton (TS)
    insEmb.run(2, JSON.stringify([0.95, 0.05, 0.0])); // getTheme (TS)
    insEmb.run(5, JSON.stringify([0.98, 0.02, 0.0])); // handleUsers (Python)
    insEmb.run(6, JSON.stringify([0.90, 0.10, 0.0])); // loadUser (Python)
  }
}

describe('polyglot SQL-pushed MCP tool filters', () => {
  let db: Database.Database;

  beforeEach(() => {
    clearSearchCache();
    clearLookupCache();
    db = openPromotedTestDb(':memory:');
    seedPolyglotDb(db);
  });

  afterEach(() => {
    db.close();
  });

  it('lore_architecture surfaces units in overview and scopes overview/clusters/components by language and unit', () => {
    const overview = architectureHandler(db, { mode: 'overview', branch: 'main' }) as ArchitectureOverviewResult;
    expect(overview.units).toEqual([
      {
        id: 'js-ts:packages/web',
        root_path: 'packages/web',
        ecosystem: 'js-ts',
        languages: ['typescript'],
        files: 2,
        symbols: 4,
        tier: 'required',
      },
      {
        id: 'python:services/api',
        root_path: 'services/api',
        ecosystem: 'python',
        languages: ['python'],
        files: 2,
        symbols: 4,
        tier: 'best-effort',
      },
    ]);

    const pyOverview = architectureHandler(db, {
      mode: 'overview',
      branch: 'main',
      unit: 'services/api',
    }) as ArchitectureOverviewResult;
    expect(pyOverview.totals.files).toBe(2);
    expect(pyOverview.totals.languages).toEqual({ python: 2 });
    expect(pyOverview.units.map((u) => u.id)).toEqual(['python:services/api']);
    expect(pyOverview.hubs.every((h) => h.file.startsWith('services/api/'))).toBe(true);

    const tsComponents = architectureHandler(db, {
      mode: 'components',
      scope: 'file',
      branch: 'main',
      language: 'typescript',
    });
    expect(tsComponents.mode).toBe('components');
    if (tsComponents.mode === 'components') {
      const files = tsComponents.components.flatMap((c) => ('files' in c ? c.files.map((f) => f.path) : []));
      expect(files.length).toBeGreaterThan(0);
      expect(files.every((p) => p.endsWith('.ts'))).toBe(true);
    }
  });

  it('lore_cohesion and lore_structure filter edges by language and unit', () => {
    const pyCohesion = cohesionHandler(db, { branch: 'main', depth: 3, unit: 'python:services/api' });
    expect(pyCohesion.directories.length).toBeGreaterThan(0);
    expect(pyCohesion.directories.every((d) => d.directory.startsWith('services/api/'))).toBe(true);

    const tsCohesion = cohesionHandler(db, { branch: 'main', depth: 3, language: 'typescript' });
    expect(tsCohesion.directories.length).toBeGreaterThan(0);
    expect(tsCohesion.directories.every((d) => d.directory.startsWith('packages/web/'))).toBe(true);

    const pyStructure = structureHandler(db, { analysis: 'cycles', depth: 3, branch: 'main', unit: 'services/api' });
    expect(pyStructure.cycles).toHaveLength(1);
    expect(pyStructure.cycles![0]!.directories).toEqual(['services/api/models', 'services/api/routes']);

    const tsStructure = structureHandler(db, { analysis: 'cycles', depth: 3, branch: 'main', language: 'typescript' });
    expect(tsStructure.cycles).toHaveLength(1);
    expect(tsStructure.cycles![0]!.directories).toEqual(['packages/web/core', 'packages/web/ui']);
  });

  it('lore_metrics and lore_diff filter by language and unit', () => {
    const pyMetrics = metricsHandler(db, { branch: 'main', unit: 'services/api' });
    expect(pyMetrics.symbols.map((s) => s.name)).toEqual(['handleUsers', 'loadUser']);

    const tsMetrics = metricsHandler(db, { branch: 'main', language: 'typescript' });
    expect(tsMetrics.symbols.map((s) => s.name)).toEqual(['renderButton', 'getTheme']);

    const webDiff = diffHandler(db, {
      old_branch: 'main',
      new_branch: 'feature',
      unit: 'packages/web',
    });
    expect(webDiff.added.map((e) => e.name)).toEqual(['webNew']);
    expect(webDiff.changed.map((e) => e.name)).toEqual(['renderButton']);

    const pyDiff = diffHandler(db, {
      old_branch: 'main',
      new_branch: 'feature',
      language: 'python',
    });
    expect(pyDiff.added.map((e) => e.name)).toEqual(['pyNew']);
    expect(pyDiff.changed.map((e) => e.name)).toEqual(['handleUsers']);
  });

  it('lore_search and lore_lookup push unit filtering into SQL for structural, browse, and semantic modes', async () => {
    const ftsPy = await searchHandler(db, { query: 'Base', branch: 'main', unit: 'services/api' });
    expect(ftsPy.results.map((r) => r.name).sort()).toEqual(['BaseModel', 'UserModel']);
    expect(ftsPy.results.every((r) => r.language === 'python')).toBe(true);

    const exactLookup = await lookupHandler(db, {
      kind: 'symbol',
      query: 'Base',
      match_mode: 'prefix',
      branch: 'main',
      unit: 'js-ts:packages/web',
    });
    expect((exactLookup.results as Array<{ name: string }>).map((r) => r.name)).toEqual(['BaseTheme']);

    const browseSymbols = await lookupHandler(db, {
      kind: 'symbol',
      query: '',
      branch: 'main',
      unit: 'services/api',
    });
    expect((browseSymbols.results as Array<{ file_path: string }>).every((r) => r.file_path.includes('/services/api/'))).toBe(true);

    const browseFiles = await lookupHandler(db, {
      kind: 'file',
      query: '',
      branch: 'main',
      unit: 'packages/web',
    });
    expect((browseFiles.results as Array<{ path: string }>).map((r) => r.path)).toEqual([
      '/repo/packages/web/core/theme.ts',
      '/repo/packages/web/ui/button.ts',
    ]);

    const exactFileMismatch = await lookupHandler(db, {
      kind: 'file',
      query: 'packages/web/ui/button.ts',
      branch: 'main',
      unit: 'services/api',
    });
    expect(exactFileMismatch.results).toEqual([]);

    if (hasVecSupport(db)) {
      const embedder = makeMockEmbedder([1, 0, 0]);
      const semSearch = await searchHandler(db, {
        query: 'handle request',
        mode: 'semantic',
        branch: 'main',
        unit: 'services/api',
      }, embedder);
      expect(semSearch.mode_used).toBe('semantic');
      expect(semSearch.results.length).toBeGreaterThan(0);
      expect(semSearch.results.every((r) => r.language === 'python')).toBe(true);

      const semLookup = await lookupHandler(db, {
        kind: 'symbol',
        query: 'theme',
        mode: 'semantic',
        branch: 'main',
        unit: 'packages/web',
      }, embedder);
      expect(semLookup.mode_used).toBe('semantic');
      expect((semLookup.results as Array<{ file_path: string }>).every((r) => r.file_path.includes('/packages/web/'))).toBe(true);
    }
  });

  it('lore_graph filters by language/unit (structural + semantic) and attaches language/unit metadata on non-compact edges', async () => {
    const pyCalls = await graphHandler(db, { kind: 'call', branch: 'main', unit: 'services/api' });
    expect(pyCalls.edges).toHaveLength(1);
    expect(pyCalls.edges[0]).toMatchObject({
      source_name: 'handleUsers',
      target_name: 'loadUser',
      source_language: 'python',
      target_language: 'python',
      source_unit: 'python:services/api',
      target_unit: 'python:services/api',
    });

    const compactCalls = await graphHandler(db, {
      kind: 'call',
      branch: 'main',
      language: 'typescript',
      compact: true,
    });
    expect(compactCalls.edges).toHaveLength(1);
    expect('source_language' in compactCalls.edges[0]!).toBe(false);
    expect('source_unit' in compactCalls.edges[0]!).toBe(false);

    if (hasVecSupport(db)) {
      const semGraph = await graphHandler(db, {
        kind: 'call',
        branch: 'main',
        mode: 'semantic',
        query: 'users',
        unit: 'services/api',
      }, makeMockEmbedder([1, 0, 0]));
      expect(semGraph.mode_used).toBe('semantic');
      expect(semGraph.semantic_nodes?.length).toBeGreaterThan(0);
      expect(semGraph.semantic_nodes?.every((n) => n.file_path?.includes('/services/api/'))).toBe(true);
    }
  });

  it('lore_dependents includes language metadata and filters dependents by language and unit', () => {
    const tsDeps = dependentsHandler(db, {
      kind: 'symbol',
      query: 'BaseTheme',
      branch: 'main',
      language: 'typescript',
    });
    expect(tsDeps.dependents.subclasses).toEqual([
      expect.objectContaining({ symbol_name: 'DarkTheme', language: 'typescript' }),
    ]);
    expect(tsDeps.dependents.type_references).toEqual([
      expect.objectContaining({ symbol_name: 'renderButton', language: 'typescript' }),
    ]);
    expect(tsDeps.dependents.importers).toEqual([
      expect.objectContaining({ file_path: '/repo/packages/web/ui/button.ts', language: 'typescript' }),
    ]);

    const mismatchedUnit = dependentsHandler(db, {
      kind: 'symbol',
      query: 'BaseTheme',
      branch: 'main',
      unit: 'services/api',
    });
    expect(mismatchedUnit.total_count).toBe(0);

    const pyCallDeps = dependentsHandler(db, {
      kind: 'symbol',
      query: 'loadUser',
      branch: 'main',
      unit: 'python:services/api',
      compact: true,
    });
    expect(pyCallDeps.dependents.callers).toEqual([
      expect.objectContaining({ caller_name: 'handleUsers', language: 'python' }),
    ]);
    expect(pyCallDeps.dependents.importers).toEqual([
      expect.objectContaining({ file_path: '/repo/services/api/routes/users.py', language: 'python' }),
    ]);
  });

  it('disambiguates colliding symbol names across units via unit and language filters in lore_dependents and lore_graph', async () => {
    // Seed identical symbol name `handleRequest` in both TS web and Python API units
    db.prepare(
      `INSERT INTO symbols (id, file_id, name, kind, start_line, end_line, signature, is_exported)
       VALUES (20, 1, 'handleRequest', 'function', 21, 25, '(): void', 1),
              (21, 3, 'handleRequest', 'function', 23, 27, 'def handleRequest()', 1)`,
    ).run();
    db.prepare(
      `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method)
       VALUES (1, 1, 20, 'handleRequest', 4, 'direct', 'scip_definition'),
              (20, 1, 2, 'getTheme', 22, 'direct', 'scip_definition'),
              (5, 3, 21, 'handleRequest', 5, 'direct', 'scip_definition'),
              (21, 3, 6, 'loadUser', 24, 'direct', 'scip_definition')`,
    ).run();

    // Without unit/language, both tools still report ambiguity
    expect(() => dependentsHandler(db, { kind: 'symbol', query: 'handleRequest', branch: 'main' }))
      .toThrow(/Ambiguous/u);
    await expect(graphHandler(db, { kind: 'call', source_name: 'handleRequest', branch: 'main' }))
      .rejects.toThrow(/Ambiguous/u);

    // With unit filter, lore_dependents resolves cleanly to the matching unit's symbol
    const webDeps = dependentsHandler(db, {
      kind: 'symbol',
      query: 'handleRequest',
      branch: 'main',
      unit: 'js-ts:packages/web',
      compact: true,
    });
    expect(webDeps.target.file).toBe('/repo/packages/web/ui/button.ts');
    expect(webDeps.dependents.callers.map((c) => c.caller_name)).toEqual(['renderButton']);

    // With language filter, lore_graph resolves cleanly to the Python symbol
    const pyGraph = await graphHandler(db, {
      kind: 'call',
      source_name: 'handleRequest',
      branch: 'main',
      language: 'python',
      depth: 1,
      compact: true,
    });
    expect(pyGraph.edges.map((e) => e.target_name)).toEqual(['loadUser']);

    // When an ambiguous symbol has zero matches in the requested unit/language,
    // report the scope mismatch explicitly instead of asking the caller to pass unit again.
    expect(() =>
      dependentsHandler(db, {
        kind: 'symbol',
        query: 'handleRequest',
        branch: 'main',
        unit: 'go:services/worker',
      }),
    ).toThrow(/none in unit "go:services\/worker"/u);

    await expect(
      graphHandler(db, {
        kind: 'call',
        source_name: 'handleRequest',
        branch: 'main',
        language: 'rust',
      }),
    ).rejects.toThrow(/none in language "rust"/u);
  });

  it('lore_trace supports language ecosystem scoping, same-language multi-unit endpoint disambiguation, and cross-unit tracing', () => {
    // Add two independent TypeScript compilation units (src/project-a and src/project-b)
    // plus a shared JS helper in packages/core to verify:
    //  1) cross-language disambiguation via `language`
    //  2) same-language multi-unit disambiguation via `from_unit` / `to_unit`
    //  3) cross-unit and intra-ecosystem (TS -> JS) traversal without clipping
    db.prepare(
      `INSERT INTO project_units (id, unit_key, branch, root_path, ecosystem, manifest_path, tier, generation)
       VALUES (10, 'js-ts:src/project-a', 'main', 'src/project-a', 'js-ts', 'src/project-a/tsconfig.json', 'required', 0),
              (11, 'js-ts:src/project-b', 'main', 'src/project-b', 'js-ts', 'src/project-b/tsconfig.json', 'required', 0),
              (12, 'js-ts:packages/core', 'main', 'packages/core', 'js-ts', 'packages/core/package.json', 'required', 0)`,
    ).run();

    const insFile = db.prepare(
      `INSERT INTO files (id, path, branch, language, source, unit_id) VALUES (?, ?, 'main', ?, ?, ?)`,
    );
    insFile.run(10, '/repo/src/project-a/handler.ts', 'typescript', 'export function handleRequest() { return sharedCore(); }\n', 10);
    insFile.run(11, '/repo/src/project-b/handler.ts', 'typescript', 'export function handleRequest() { return helperB(); }\nexport function helperB() {}\n', 11);
    insFile.run(12, '/repo/packages/core/shared.js', 'javascript', 'export function sharedCore() { return 42; }\n', 12);

    const insSym = db.prepare(
      `INSERT INTO symbols (id, file_id, name, kind, start_line, end_line, signature, is_exported)
       VALUES (?, ?, ?, 'function', ?, ?, ?, 1)`,
    );
    insSym.run(30, 10, 'handleRequest', 0, 0, '(): number');
    insSym.run(31, 11, 'handleRequest', 0, 0, '(): void');
    insSym.run(32, 11, 'helperB', 1, 1, '(): void');
    insSym.run(33, 12, 'sharedCore', 0, 0, '()');
    insSym.run(34, 3, 'handleRequest', 0, 0, 'def handleRequest()');

    db.prepare(
      `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method)
       VALUES (30, 10, 33, 'sharedCore', 0, 'direct', 'scip_definition'),
              (31, 11, 32, 'helperB', 0, 'direct', 'scip_definition'),
              (34, 3, 6, 'loadUser', 0, 'direct', 'scip_definition')`,
    ).run();

    // 1) Cross-language: `language: "python"` uniquely selects Python's handleRequest
    const pyTrace = traceHandler(db, {
      from_name: 'handleRequest',
      branch: 'main',
      language: 'python',
    });
    expect(pyTrace.steps.map((s) => s.name)).toEqual(['handleRequest', 'loadUser']);
    expect(pyTrace.steps.every((s) => s.language === 'python' && s.unit === 'python:services/api')).toBe(true);

    // 2) Same-language multi-unit: `language: "typescript"` alone is still ambiguous between project-a and project-b
    expect(() =>
      traceHandler(db, {
        from_name: 'handleRequest',
        branch: 'main',
        language: 'typescript',
      }),
    ).toThrow(/Ambiguous symbol name "handleRequest" \(2 matches\)/u);

    // 3) `from_unit` disambiguates project-a AND still traverses cross-unit + TS -> JS into packages/core!
    const projATrace = traceHandler(db, {
      from_name: 'handleRequest',
      from_unit: 'src/project-a',
      branch: 'main',
      language: 'typescript',
    });
    expect(projATrace.steps.map((s) => ({ name: s.name, language: s.language, unit: s.unit }))).toEqual([
      { name: 'handleRequest', language: 'typescript', unit: 'js-ts:src/project-a' },
      { name: 'sharedCore', language: 'javascript', unit: 'js-ts:packages/core' },
    ]);

    // 4) Point-to-point trace across units (`src/project-a` -> `packages/core`) works with `from_unit` + `to_unit`
    const crossUnitP2p = traceHandler(db, {
      from_name: 'handleRequest',
      from_unit: 'js-ts:src/project-a',
      to_name: 'sharedCore',
      to_unit: 'packages/core',
      branch: 'main',
      language: 'typescript',
    });
    expect(crossUnitP2p.steps.map((s) => s.name)).toEqual(['handleRequest', 'sharedCore']);

    // 5) `from_unit` for project-b traces only project-b's call chain
    const projBTrace = traceHandler(db, {
      from_name: 'handleRequest',
      from_unit: 'src/project-b',
      branch: 'main',
      language: 'typescript',
    });
    expect(projBTrace.steps.map((s) => s.name)).toEqual(['handleRequest', 'helperB']);

    // 6) Scope mismatch reports clearly when no candidate lives in the requested language/unit
    expect(() =>
      traceHandler(db, {
        from_name: 'handleRequest',
        branch: 'main',
        language: 'rust',
      }),
    ).toThrow(/none in language "rust"/u);
  });
});
