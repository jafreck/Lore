import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../src/db/schema.js';
import type { EmbeddingProvider } from '../../src/embeddings/embedder.js';
import {
  buildCodebaseSummary,
  clusterSymbols,
  detectSymbolCycles,
  findConnectedComponents,
  normalizeUnitFilter,
} from '../../src/resolution/graph-analysis.js';
import {
  handler as architectureHandler,
  type ArchitectureClustersResult,
  type ArchitectureComponentsResult,
  type ArchitectureCyclesResult,
  type ArchitectureOverviewResult,
} from '../../src/server/tools/architecture.js';
import { handler as cohesionHandler } from '../../src/server/tools/cohesion.js';
import { handler as dependentsHandler } from '../../src/server/tools/dependents.js';
import { handler as diffHandler } from '../../src/server/tools/diff.js';
import { handler as graphHandler, type GraphEdge } from '../../src/server/tools/graph.js';
import { clearQueryEmbeddingCache as clearLookupCache, handler as lookupHandler } from '../../src/server/tools/lookup.js';
import { handler as metricsHandler } from '../../src/server/tools/metrics.js';
import { clearQueryEmbeddingCache as clearSearchCache, handler as searchHandler } from '../../src/server/tools/search.js';
import { handler as structureHandler } from '../../src/server/tools/structure.js';
import { installFakeVec0, removeFakeVec0, type FakeVec0SymbolRow } from '../helpers/fakeVec0.js';
import { openPromotedTestDb as openDb } from '../helpers/promotedDb.js';

const ROOT = '/workspace/polyglot';

function seedPolyglotRepo(db: Database.Database): void {
  db.prepare(
    `INSERT INTO index_runs (id, mode, root_dir, branch, layer, generation, status)
     VALUES ('run-poly', 'build', ?, 'main', 'baseline', 0, 'completed')`,
  ).run(ROOT);

  // Project units: root JS/TS unit, Go service unit, Python ML unit, C native unit, Proto IDL unit
  db.prepare(
    `INSERT INTO project_units (id, unit_key, branch, root_path, ecosystem, manifest_path, source, tier, layer, generation) VALUES
       (1, 'js-ts:.', 'main', '.', 'js-ts', 'package.json', 'auto', 'required', 'baseline', 0),
       (2, 'go:services/api', 'main', 'services/api', 'go', 'services/api/go.mod', 'auto', 'required', 'baseline', 0),
       (3, 'python:ml', 'main', 'ml', 'python', 'ml/pyproject.toml', 'auto', 'required', 'baseline', 0),
       (4, 'c-family:native', 'main', 'native', 'c-family', 'native/CMakeLists.txt', 'auto', 'required', 'baseline', 0),
       (5, 'idl:proto', 'main', 'proto', 'idl', NULL, 'auto', 'best-effort', 'baseline', 0)`,
  ).run();

  // Files across units and languages
  db.prepare(
    `INSERT INTO files (id, path, branch, language, source, unit_id) VALUES
       (1, ?, 'main', 'typescript', '', 1),
       (2, ?, 'main', 'typescript', '', 1),
       (3, ?, 'main', 'go', '', 2),
       (4, ?, 'main', 'go', '', 2),
       (5, ?, 'main', 'python', '', 3),
       (6, ?, 'main', 'python', '', 3),
       (7, ?, 'main', 'c', '', 4),
       (8, ?, 'main', 'protobuf', '', 5)`,
  ).run(
    `${ROOT}/web/client.ts`,
    `${ROOT}/web/types.ts`,
    `${ROOT}/services/api/server.go`,
    `${ROOT}/services/api/handler.go`,
    `${ROOT}/ml/train.py`,
    `${ROOT}/ml/util.py`,
    `${ROOT}/native/engine.c`,
    `${ROOT}/proto/user.proto`,
  );

  // Symbols
  db.prepare(
    `INSERT INTO symbols (id, file_id, name, kind, start_line, end_line, signature, is_exported) VALUES
       (1, 1, 'fetchUser', 'function', 0, 45, 'fetchUser(id: string): Promise<User>', 1),
       (2, 2, 'UserDto', 'interface', 0, 20, 'interface UserDto', 1),
       (3, 3, 'StartServer', 'function', 0, 60, 'func StartServer() error', 1),
       (4, 4, 'HandleGetUser', 'function', 0, 50, 'func HandleGetUser(id string)', 1),
       (5, 4, 'UserHandler', 'class', 55, 95, 'type UserHandler struct', 1),
       (6, 5, 'trainModel', 'function', 0, 70, 'def train_model(cfg):', 1),
       (7, 6, 'normalizeVec', 'function', 0, 15, 'def normalize_vec(v):', 1),
       (8, 7, 'c_fast_hash', 'function', 0, 40, 'uint64_t c_fast_hash(const char*)', 1),
       (9, 8, 'UserService', 'interface', 0, 30, 'service UserService', 1)`,
  ).run();

  // Populate FTS for lore_search
  const insFts = db.prepare(
    'INSERT INTO symbols_fts (rowid, name, signature, kind) VALUES (?, ?, ?, ?)',
  );
  for (const [id, name, sig, kind] of [
    [1, 'fetchUser', 'fetchUser(id: string): Promise<User>', 'function'],
    [2, 'UserDto', 'interface UserDto', 'interface'],
    [3, 'StartServer', 'func StartServer() error', 'function'],
    [4, 'HandleGetUser', 'func HandleGetUser(id string)', 'function'],
    [5, 'UserHandler', 'type UserHandler struct', 'class'],
    [6, 'trainModel', 'def train_model(cfg):', 'function'],
    [7, 'normalizeVec', 'def normalize_vec(v):', 'function'],
    [8, 'c_fast_hash', 'uint64_t c_fast_hash(const char*)', 'function'],
    [9, 'UserService', 'service UserService', 'interface'],
  ] as const) {
    insFts.run(id, name, sig, kind);
  }

  // Intra-language and cross-language call refs
  db.prepare(
    `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method) VALUES
       (1, 1, 2, 'UserDto', 10, 'direct', 'scip_definition'),
       (3, 3, 4, 'HandleGetUser', 12, 'direct', 'scip_definition'),
       (4, 4, 3, 'StartServer', 20, 'direct', 'scip_definition'),
       (6, 5, 7, 'normalizeVec', 15, 'direct', 'scip_definition'),
       (4, 4, 8, 'c_fast_hash', 25, 'ffi', 'ffi_binding'),
       (6, 5, 8, 'c_fast_hash', 30, 'direct', 'ffi_binding'),
       (1, 1, 4, 'HandleGetUser', 18, 'rpc', 'idl_contract')`,
  ).run();

  // Cross-language symbol relationships (IDL contract links in both directions)
  db.prepare(
    `INSERT INTO symbol_relationships (file_id, source_symbol_id, target_symbol_id, target_symbol_name, relationship_type, line, resolution_method) VALUES
       (4, 5, 9, 'UserService', 'implements', 55, 'idl_contract'),
       (8, 9, 2, 'UserDto', 'generates', 5, 'idl_contract')`,
  ).run();

  // File imports across units
  db.prepare(
    `INSERT INTO file_imports (file_id, raw_import, resolved_id, resolution_method) VALUES
       (1, './types', 2, 'filesystem_exact'),
       (2, './client', 1, 'filesystem_exact'),
       (3, './handler', 4, 'filesystem_exact'),
       (4, './server', 3, 'filesystem_exact'),
       (5, './util', 6, 'filesystem_exact')`,
  ).run();

  // Complexity metrics
  db.prepare(
    `INSERT INTO symbol_metrics (symbol_id, line_count, param_count, cyclomatic, max_nesting) VALUES
       (1, 46, 1, 4, 1),
       (3, 61, 0, 8, 2),
       (4, 51, 1, 14, 3),
       (6, 71, 1, 11, 3),
       (7, 16, 1, 2, 1),
       (8, 41, 1, 9, 2)`,
  ).run();
}

describe('normalizeUnitFilter', () => {
  it('strips leading ./ and trailing / while preserving root dot', () => {
    expect(normalizeUnitFilter('.')).toBe('.');
    expect(normalizeUnitFilter('./')).toBe('.');
    expect(normalizeUnitFilter('./services/api/')).toBe('services/api');
    expect(normalizeUnitFilter('services/api///')).toBe('services/api');
    expect(normalizeUnitFilter('go:services/api')).toBe('go:services/api');
    expect(normalizeUnitFilter('././ml/')).toBe('ml');
  });
});

describe('polyglot graph-analysis & clustering', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = openDb(':memory:');
  });

  afterEach(() => {
    db.close();
  });

  it('does not fold unrelated small modules across different ecosystems', () => {
    db.prepare(
      `INSERT INTO files (id, path, branch, language, source) VALUES
         (1, 'svc/server.go', 'main', 'go', ''),
         (2, 'scripts/tiny.py', 'main', 'python', ''),
         (3, 'scripts/helper.py', 'main', 'python', '')`,
    ).run();
    // Large Go module (100 lines) and two tiny unconnected Python scripts (10 lines each)
    db.prepare(
      `INSERT INTO symbols (id, file_id, name, kind, start_line, end_line) VALUES
         (1, 1, 'ServeHTTP', 'function', 0, 99),
         (2, 2, 'tiny_py', 'function', 0, 9),
         (3, 3, 'helper_py', 'function', 0, 9)`,
    ).run();

    const clusters = clusterSymbols(db, { branch: 'main', maxLinesPerCluster: 500, minClusterLines: 30 });
    expect(clusters).toHaveLength(2);

    const goCluster = clusters.find((c) => c.symbolIds.includes(1));
    const pyCluster = clusters.find((c) => c.symbolIds.includes(2));
    expect(goCluster).toBeDefined();
    expect(pyCluster).toBeDefined();
    expect(goCluster!.id).not.toBe(pyCluster!.id);
    // The two tiny Python utilities fold together within python ecosystem, never into Go
    expect(goCluster!.symbolIds).toEqual([1]);
    expect(goCluster!.ecosystem).toBe('go');
    expect(pyCluster!.symbolIds).toEqual([2, 3]);
    expect(pyCluster!.ecosystem).toBe('python');
  });

  it('keeps a solitary small utility separate from a different-ecosystem module when unconnected', () => {
    db.prepare(
      `INSERT INTO files (id, path, branch, language, source) VALUES
         (1, 'svc/main.go', 'main', 'go', ''),
         (2, 'scripts/deploy.py', 'main', 'python', '')`,
    ).run();
    db.prepare(
      `INSERT INTO symbols (id, file_id, name, kind, start_line, end_line) VALUES
         (1, 1, 'main', 'function', 0, 120),
         (2, 2, 'deploy', 'function', 0, 8)`,
    ).run();

    const clusters = clusterSymbols(db, { branch: 'main', maxLinesPerCluster: 500, minClusterLines: 30 });
    expect(clusters).toHaveLength(2);
    expect(clusters.map((c) => c.ecosystem).sort()).toEqual(['go', 'python']);
  });

  it('allows folding an undersized cross-ecosystem cluster when connected by an explicit edge', () => {
    db.prepare(
      `INSERT INTO files (id, path, branch, language, source) VALUES
         (1, 'svc/main.go', 'main', 'go', ''),
         (2, 'native/shim.c', 'main', 'c', '')`,
    ).run();
    db.prepare(
      `INSERT INTO symbols (id, file_id, name, kind, start_line, end_line) VALUES
         (1, 1, 'callNative', 'function', 0, 60),
         (2, 2, 'c_shim', 'function', 0, 8)`,
    ).run();
    db.prepare(
      `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, resolution_method)
       VALUES (1, 1, 2, 'c_shim', 10, 'ffi_binding')`,
    ).run();

    const clusters = clusterSymbols(db, { branch: 'main', maxLinesPerCluster: 500, minClusterLines: 30 });
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.symbolIds).toEqual([1, 2]);
  });

  it('scopes detectSymbolCycles, findConnectedComponents, clusterSymbols, and buildCodebaseSummary by language and unit', () => {
    seedPolyglotRepo(db);

    // Go has a cycle StartServer <-> HandleGetUser; Python has none
    expect(detectSymbolCycles(db, { branch: 'main', language: 'go' })).toHaveLength(1);
    expect(detectSymbolCycles(db, { branch: 'main', language: 'python' })).toHaveLength(0);
    expect(detectSymbolCycles(db, { branch: 'main', unit: './services/api/' })).toHaveLength(1);
    expect(detectSymbolCycles(db, { branch: 'main', unit: 'python:ml' })).toHaveLength(0);

    // Connected components scoped by unit
    const pyComps = findConnectedComponents(db, { branch: 'main', scope: 'file', unit: 'ml' });
    expect(pyComps).toHaveLength(1);
    expect(pyComps[0]!.sort((a, b) => a - b)).toEqual([5, 6]);

    // Summary scoped by root dot unit
    const rootSummary = buildCodebaseSummary(db, { branch: 'main', unit: './' });
    expect(rootSummary.totalFiles).toBe(2);
    expect(rootSummary.totalSymbols).toBe(2);
  });
});

describe('polyglot MCP tools', () => {
  let db: Database.Database;

  beforeEach(() => {
    clearSearchCache();
    clearLookupCache();
    db = openDb(':memory:');
    seedPolyglotRepo(db);
  });

  afterEach(() => {
    removeFakeVec0(db);
    clearSearchCache();
    clearLookupCache();
    db.close();
  });

  it('lore_architecture overview returns units breakdown, cross_language_edges, and respects language & unit filters', () => {
    const overview = architectureHandler(db, { mode: 'overview', branch: 'main' }) as ArchitectureOverviewResult;
    expect(overview.units).toHaveLength(5);

    const goUnit = overview.units.find((u) => u.id === 'go:services/api');
    expect(goUnit).toEqual({
      id: 'go:services/api',
      root_path: 'services/api',
      ecosystem: 'go',
      languages: ['go'],
      files: 2,
      symbols: 3,
      tier: 'required',
    });

    const protoUnit = overview.units.find((u) => u.id === 'idl:proto');
    expect(protoUnit?.tier).toBe('best-effort');
    expect(protoUnit?.languages).toEqual(['protobuf']);

    // Cross-language edges: 2 ffi_binding refs + 1 idl_contract ref + 2 idl_contract relationships = 5 total
    expect(overview.cross_language_edges).toEqual({
      total: 5,
      idl_contract: 3,
      ffi_binding: 2,
      other: 0,
    });

    // Scoped by language="go"
    const goOverview = architectureHandler(db, {
      mode: 'overview',
      branch: 'main',
      language: 'go',
    }) as ArchitectureOverviewResult;
    expect(goOverview.totals.files).toBe(2);
    expect(goOverview.totals.symbols).toBe(3);
    expect(goOverview.totals.languages).toEqual({ go: 2 });
    expect(goOverview.units.map((u) => u.id)).toEqual(['go:services/api']);
    // Touches Go: HandleGetUser->c_fast_hash (ffi_binding), fetchUser->HandleGetUser (idl_contract), UserHandler->UserService (idl_contract)
    expect(goOverview.cross_language_edges).toEqual({
      total: 3,
      idl_contract: 2,
      ffi_binding: 1,
      other: 0,
    });

    // Scoped by unit root_path with ./ and trailing /
    const mlOverview = architectureHandler(db, {
      mode: 'overview',
      branch: 'main',
      unit: './ml/',
    }) as ArchitectureOverviewResult;
    expect(mlOverview.totals.files).toBe(2);
    expect(mlOverview.totals.symbols).toBe(2);
    expect(mlOverview.units.map((u) => u.id)).toEqual(['python:ml']);
    expect(mlOverview.cross_language_edges).toEqual({
      total: 1,
      idl_contract: 0,
      ffi_binding: 1,
      other: 0,
    });

    // Other modes respect language & unit filters
    const goCycles = architectureHandler(db, {
      mode: 'cycles',
      branch: 'main',
      unit: 'go:services/api',
    }) as ArchitectureCyclesResult;
    expect(goCycles.total_cycles).toBe(1);

    const pyCycles = architectureHandler(db, {
      mode: 'cycles',
      branch: 'main',
      language: 'python',
    }) as ArchitectureCyclesResult;
    expect(pyCycles.total_cycles).toBe(0);

    const tsClusters = architectureHandler(db, {
      mode: 'clusters',
      branch: 'main',
      unit: '.',
    }) as ArchitectureClustersResult;
    expect(tsClusters.clusters.flatMap((c) => c.files)).toEqual(['web/client.ts', 'web/types.ts']);

    const pyComponents = architectureHandler(db, {
      mode: 'components',
      scope: 'file',
      branch: 'main',
      unit: 'ml',
    }) as ArchitectureComponentsResult;
    expect(pyComponents.total_components).toBe(1);
  });

  it('lore_cohesion and lore_structure filter by language and unit', () => {
    const goCohesion = cohesionHandler(db, { branch: 'main', language: 'go' });
    const goDirs = goCohesion.directories.map((d) => d.directory);
    expect(goDirs).toContain('services/api');
    expect(goDirs).not.toContain('ml');

    const mlCohesion = cohesionHandler(db, { branch: 'main', unit: './ml/' });
    const mlDirs = mlCohesion.directories.map((d) => d.directory);
    expect(mlDirs).toContain('ml');
    expect(mlDirs).not.toContain('services/api');

    const goStructure = structureHandler(db, { branch: 'main', analysis: 'cycles', language: 'go', depth: 2 });
    expect(goStructure.cycles).toHaveLength(0); // both go files are under services/api at depth 2

    const tsStructure = structureHandler(db, { branch: 'main', analysis: 'all', unit: 'js-ts:.', depth: 2 });
    expect(tsStructure.cycles).toEqual([]);

    // Add a cross-directory cycle in Go vs TS to verify structure filtering isolates them
    db.prepare(
      `INSERT INTO files (id, path, branch, language, source, unit_id) VALUES
         (20, ?, 'main', 'go', '', 2),
         (21, ?, 'main', 'python', '', 3)`,
    ).run(`${ROOT}/services/worker/job.go`, `${ROOT}/ml_extra/eval.py`);
    db.prepare(
      `INSERT INTO file_imports (file_id, raw_import, resolved_id) VALUES
         (3, '../worker/job', 20),
         (20, '../api/server', 3),
         (5, '../ml_extra/eval', 21),
         (21, '../ml/train', 5)`,
    ).run();

    const goCyclesOnly = structureHandler(db, { branch: 'main', analysis: 'cycles', language: 'go', depth: 2 });
    expect(goCyclesOnly.cycles).toHaveLength(1);
    expect(goCyclesOnly.cycles![0]!.directories).toEqual(['services/api', 'services/worker']);

    const pyCyclesOnly = structureHandler(db, { branch: 'main', analysis: 'cycles', unit: 'python:ml', depth: 1 });
    expect(pyCyclesOnly.cycles).toHaveLength(1);
    expect(pyCyclesOnly.cycles![0]!.directories).toEqual(['ml', 'ml_extra']);
  });

  it('lore_cohesion and lore_structure report languages_sampled when truncated on multi-language graphs', () => {
    const bigDb = openDb(':memory:');
    try {
      bigDb.transaction(() => {
        bigDb.prepare(
          `INSERT INTO files (id, path, branch, language, source) VALUES
             (1, 'src/a/one.ts', 'main', 'typescript', ''),
             (2, 'src/b/two.ts', 'main', 'typescript', ''),
             (3, 'ml/a/one.py', 'main', 'python', ''),
             (4, 'ml/b/two.py', 'main', 'python', '')`,
        ).run();
        bigDb.prepare(
          `INSERT INTO symbols (id, file_id, name, kind, start_line, end_line) VALUES
             (1, 1, 'tsA', 'function', 0, 10),
             (2, 2, 'tsB', 'function', 0, 10),
             (3, 3, 'pyA', 'function', 0, 10),
             (4, 4, 'pyB', 'function', 0, 10)`,
        ).run();

        const insRef = bigDb.prepare(
          `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, resolution_method)
           VALUES (?, ?, ?, ?, ?, 'scip_definition')`,
        );
        const insImp = bigDb.prepare(
          `INSERT INTO file_imports (file_id, raw_import, resolved_id, resolution_method)
           VALUES (?, ?, ?, 'filesystem_exact')`,
        );
        for (let i = 0; i < 6000; i++) {
          insRef.run(1, 1, 2, 'tsB', i);
          insImp.run(1, './two', 2);
        }
        for (let i = 0; i < 4500; i++) {
          insRef.run(3, 3, 4, 'pyB', i);
          insImp.run(3, './two', 4);
        }
      })();

      const coh = cohesionHandler(bigDb, { branch: 'main' });
      expect(coh.truncated).toBe(true);
      expect(coh.languages_sampled).toEqual({ typescript: 6000, python: 4000 });

      // Filtering by language removes truncation and omits languages_sampled
      const cohPy = cohesionHandler(bigDb, { branch: 'main', language: 'python' });
      expect(cohPy.truncated).toBeUndefined();
      expect(cohPy.languages_sampled).toBeUndefined();

      const str = structureHandler(bigDb, { branch: 'main', analysis: 'cycles' });
      expect(str.truncated).toBe(true);
      expect(str.languages_sampled).toEqual({ typescript: 6000, python: 4000 });

      const strPy = structureHandler(bigDb, { branch: 'main', analysis: 'cycles', language: 'python' });
      expect(strPy.truncated).toBeUndefined();
      expect(strPy.languages_sampled).toBeUndefined();
    } finally {
      bigDb.close();
    }
  });

  it('lore_metrics filters by language and unit', () => {
    const goMetrics = metricsHandler(db, { branch: 'main', language: 'go' });
    expect(goMetrics.symbols.map((s) => s.name)).toEqual(['HandleGetUser', 'StartServer']);

    const mlMetrics = metricsHandler(db, { branch: 'main', unit: './ml/' });
    expect(mlMetrics.symbols.map((s) => s.name)).toEqual(['trainModel', 'normalizeVec']);

    const nativeMetrics = metricsHandler(db, { branch: 'main', unit: 'c-family:native' });
    expect(nativeMetrics.symbols.map((s) => s.name)).toEqual(['c_fast_hash']);
  });

  it('lore_diff filters by language and unit across branches', () => {
    db.prepare("INSERT OR IGNORE INTO baseline_generations (branch, generation) VALUES ('feat', 0)").run();
    db.prepare(
      `INSERT INTO project_units (id, unit_key, branch, root_path, ecosystem, source, tier, layer, generation) VALUES
         (102, 'go:services/api', 'feat', 'services/api', 'go', 'auto', 'required', 'baseline', 0),
         (103, 'python:ml', 'feat', 'ml', 'python', 'auto', 'required', 'baseline', 0)`,
    ).run();
    db.prepare(
      `INSERT INTO files (id, path, branch, language, source, unit_id) VALUES
         (103, ?, 'feat', 'go', '', 102),
         (105, ?, 'feat', 'python', '', 103)`,
    ).run(`${ROOT}/services/api/server.go`, `${ROOT}/ml/train.py`);
    db.prepare(
      `INSERT INTO symbols (id, file_id, name, kind, start_line, end_line, signature, is_exported) VALUES
         (103, 103, 'StartServer', 'function', 0, 60, 'func StartServer(addr string) error', 1),
         (104, 103, 'StopServer', 'function', 65, 80, 'func StopServer() error', 1),
         (106, 105, 'trainModel', 'function', 0, 70, 'def train_model(cfg, epochs):', 1),
         (107, 105, 'evalModel', 'function', 75, 90, 'def eval_model():', 1)`,
    ).run();

    const goDiff = diffHandler(db, { old_branch: 'main', new_branch: 'feat', language: 'go' });
    expect(goDiff.added.map((e) => e.name)).toEqual(['StopServer']);
    expect(goDiff.changed.map((e) => e.name)).toEqual(['StartServer']);
    expect(goDiff.removed.map((e) => e.name).sort()).toEqual(['HandleGetUser', 'UserHandler']);

    const mlDiff = diffHandler(db, { old_branch: 'main', new_branch: 'feat', unit: 'ml/' });
    expect(mlDiff.added.map((e) => e.name)).toEqual(['evalModel']);
    expect(mlDiff.changed.map((e) => e.name)).toEqual(['trainModel']);
    expect(mlDiff.removed.map((e) => e.name)).toEqual(['normalizeVec']);
  });

  it('lore_search filters by unit in structural, semantic, and fused modes', async () => {
    // Structural mode: unfiltered matches across units, unit-filtered scopes cleanly
    const allFunctions = await searchHandler(db, { query: 'function', branch: 'main' });
    expect(allFunctions.results.map((r) => r.name).sort()).toEqual([
      'HandleGetUser',
      'StartServer',
      'c_fast_hash',
      'fetchUser',
      'normalizeVec',
      'trainModel',
    ]);

    const goSearch = await searchHandler(db, { query: 'function', branch: 'main', unit: 'services/api' });
    expect(goSearch.results.map((r) => r.name).sort()).toEqual(['HandleGetUser', 'StartServer']);

    const rootSearch = await searchHandler(db, { query: 'function', branch: 'main', unit: '.' });
    expect(rootSearch.results.map((r) => r.name)).toEqual(['fetchUser']);

    // Semantic and fused modes with fake vec0
    const fakeRows: FakeVec0SymbolRow[] = [
      {
        result_type: 'symbol',
        symbol_id: 1,
        file_id: 1,
        name: 'fetchUser',
        kind: 'function',
        file_path: `${ROOT}/web/client.ts`,
        start_line: 0,
        end_line: 45,
        score: 0.05,
        branch: 'main',
        language: 'typescript',
      },
      {
        result_type: 'symbol',
        symbol_id: 4,
        file_id: 4,
        name: 'HandleGetUser',
        kind: 'function',
        file_path: `${ROOT}/services/api/handler.go`,
        start_line: 0,
        end_line: 50,
        score: 0.1,
        branch: 'main',
        language: 'go',
      },
      {
        result_type: 'symbol',
        symbol_id: 6,
        file_id: 5,
        name: 'trainModel',
        kind: 'function',
        file_path: `${ROOT}/ml/train.py`,
        start_line: 0,
        end_line: 70,
        score: 0.15,
        branch: 'main',
        language: 'python',
      },
    ];
    installFakeVec0(db, fakeRows);
    const mockEmbedder = {
      embed: async () => [[0.1, 0.2, 0.3]],
      dimensions: 3,
      modelName: 'test-mock',
    } as unknown as EmbeddingProvider;

    const semGo = await searchHandler(
      db,
      { query: 'user request', mode: 'semantic', branch: 'main', unit: 'go:services/api' },
      mockEmbedder,
    );
    expect(semGo.mode_used).toBe('semantic');
    expect(semGo.results.map((r) => r.name)).toEqual(['HandleGetUser']);

    const fusedPy = await searchHandler(
      db,
      { query: 'trainModel', mode: 'fused', branch: 'main', unit: './ml' },
      mockEmbedder,
    );
    expect(fusedPy.mode_used).toBe('fused');
    expect(fusedPy.results.map((r) => r.name)).toEqual(['trainModel']);
  });

  it('lore_lookup filters by unit in symbol exact, browse, semantic, fused, and file modes', async () => {
    // Symbol browse with unit
    const goSymbols = await lookupHandler(db, { kind: 'symbol', query: '', branch: 'main', unit: 'services/api' });
    expect((goSymbols.results as Array<{ name: string }>).map((r) => r.name).sort()).toEqual([
      'HandleGetUser',
      'StartServer',
      'UserHandler',
    ]);

    // Symbol exact with matching vs non-matching unit
    const hit = await lookupHandler(db, { kind: 'symbol', query: 'trainModel', branch: 'main', unit: 'python:ml' });
    expect(hit.results).toHaveLength(1);
    const miss = await lookupHandler(db, { kind: 'symbol', query: 'trainModel', branch: 'main', unit: 'services/api' });
    expect(miss.results).toHaveLength(0);

    // File browse and exact lookup with unit
    const mlFiles = await lookupHandler(db, { kind: 'file', query: '', branch: 'main', unit: 'ml/' });
    expect((mlFiles.results as Array<{ path: string }>).map((f) => f.path).sort()).toEqual([
      `${ROOT}/ml/train.py`,
      `${ROOT}/ml/util.py`,
    ]);
    const fileMiss = await lookupHandler(db, { kind: 'file', query: 'ml/train.py', branch: 'main', unit: 'services/api' });
    expect(fileMiss.results).toHaveLength(0);

    // Semantic and fused symbol lookup with unit
    const fakeRows: FakeVec0SymbolRow[] = [
      {
        symbol_id: 1,
        file_id: 1,
        name: 'fetchUser',
        kind: 'function',
        file_path: `${ROOT}/web/client.ts`,
        start_line: 0,
        end_line: 45,
        score: 0.05,
        branch: 'main',
        language: 'typescript',
      },
      {
        symbol_id: 4,
        file_id: 4,
        name: 'HandleGetUser',
        kind: 'function',
        file_path: `${ROOT}/services/api/handler.go`,
        start_line: 0,
        end_line: 50,
        score: 0.1,
        branch: 'main',
        language: 'go',
      },
    ];
    installFakeVec0(db, fakeRows);
    const mockEmbedder = {
      embed: async () => [[0.1, 0.2, 0.3]],
      dimensions: 3,
      modelName: 'test-mock',
    } as unknown as EmbeddingProvider;

    const semLookup = await lookupHandler(
      db,
      { kind: 'symbol', query: 'user', mode: 'semantic', branch: 'main', unit: 'go:services/api' },
      mockEmbedder,
    );
    expect(semLookup.mode_used).toBe('semantic');
    expect((semLookup.results as Array<{ name: string }>).map((r) => r.name)).toEqual(['HandleGetUser']);

    const fusedLookup = await lookupHandler(
      db,
      { kind: 'symbol', query: 'fetchUser', mode: 'fused', branch: 'main', unit: '.' },
      mockEmbedder,
    );
    expect(fusedLookup.mode_used).toBe('fused');
    expect((fusedLookup.results as Array<{ name: string }>).map((r) => r.name)).toEqual(['fetchUser']);
  });

  it('lore_graph supports cross_language_only, language/unit filters, and returns source_language/target_language', async () => {
    const crossCalls = await graphHandler(db, {
      kind: 'call',
      branch: 'main',
      cross_language_only: true,
    });
    const edges = crossCalls.edges as GraphEdge[];
    expect(edges).toHaveLength(3);
    for (const edge of edges) {
      expect(edge.source_language).toBeDefined();
      expect(edge.target_language).toBeDefined();
      expect(edge.source_language).not.toBe(edge.target_language);
    }

    const goToC = edges.find((e) => e.source_name === 'HandleGetUser' && e.target_name === 'c_fast_hash');
    expect(goToC).toBeDefined();
    expect(goToC!.source_language).toBe('go');
    expect(goToC!.target_language).toBe('c');
    expect(goToC!.source_unit).toBe('go:services/api');
    expect(goToC!.target_unit).toBe('c-family:native');

    // Compact mode omits source_language/target_language/source_unit/target_unit
    const compactCross = await graphHandler(db, {
      kind: 'call',
      branch: 'main',
      cross_language_only: true,
      compact: true,
    });
    expect(compactCross.edges).toHaveLength(3);
    expect((compactCross.edges[0] as GraphEdge).source_language).toBeUndefined();
    expect((compactCross.edges[0] as GraphEdge).target_language).toBeUndefined();
    expect((compactCross.edges[0] as GraphEdge).source_unit).toBeUndefined();

    // Filter by unit + cross_language_only
    const mlCross = await graphHandler(db, {
      kind: 'call',
      branch: 'main',
      unit: 'ml',
      cross_language_only: true,
    });
    expect(mlCross.edges).toHaveLength(1);
    expect(mlCross.edges[0]!.source_name).toBe('trainModel');
    expect(mlCross.edges[0]!.target_name).toBe('c_fast_hash');

    // Filter by language without cross_language_only
    const pyEdges = await graphHandler(db, {
      kind: 'call',
      branch: 'main',
      language: 'python',
    });
    expect(pyEdges.edges.map((e) => `${e.source_name}->${e.target_name}`).sort()).toEqual([
      'trainModel->c_fast_hash',
      'trainModel->normalizeVec',
    ]);
  });

  it('lore_dependents surfaces cross_language_dependents across idl_contract and ffi_binding and filters by language/unit', () => {
    // 1. Target is C function c_fast_hash called via ffi_binding from Go and Python
    const cDeps = dependentsHandler(db, { query: 'c_fast_hash', kind: 'symbol', branch: 'main' });
    expect(cDeps.cross_language_dependents).toBeDefined();
    expect(cDeps.cross_language_dependents!.map((d) => `${d.language}:${d.name}:${d.resolution_method}`).sort()).toEqual([
      'go:HandleGetUser:ffi_binding',
      'python:trainModel:ffi_binding',
    ]);
    // Caller entries carry language
    for (const caller of cDeps.dependents.callers) {
      expect(caller.language).toBeTruthy();
    }

    // Filter c_fast_hash dependents by language="python"
    const cDepsPy = dependentsHandler(db, {
      query: 'c_fast_hash',
      kind: 'symbol',
      branch: 'main',
      language: 'python',
    });
    expect(cDepsPy.dependents.callers.map((c) => c.caller_name)).toEqual(['trainModel']);
    expect(cDepsPy.cross_language_dependents!.map((d) => d.name)).toEqual(['trainModel']);

    // Filter c_fast_hash dependents by unit="services/api"
    const cDepsGoUnit = dependentsHandler(db, {
      query: 'c_fast_hash',
      kind: 'symbol',
      branch: 'main',
      unit: './services/api/',
    });
    expect(cDepsGoUnit.cross_language_dependents!.map((d) => d.name)).toEqual(['HandleGetUser']);

    // 2. Target is Protobuf interface UserService with BOTH inbound (UserHandler -> UserService)
    //    and outbound contract-linked (UserService -> UserDto) idl_contract relationships
    const protoDeps = dependentsHandler(db, { query: 'UserService', kind: 'symbol', branch: 'main' });
    expect(
      protoDeps.cross_language_dependents!
        .map((d) => `${d.language}:${d.name}:${d.relationship_type}:${d.resolution_method}`)
        .sort(),
    ).toEqual([
      'go:UserHandler:implements:idl_contract',
      'typescript:UserDto:generates:idl_contract',
    ]);

    // 3. Target is file proto/user.proto (kind="file")
    const protoFileDeps = dependentsHandler(db, { query: 'proto/user.proto', kind: 'file', branch: 'main' });
    expect(protoFileDeps.cross_language_dependents!.map((d) => d.name).sort()).toEqual([
      'UserDto',
      'UserHandler',
    ]);
  });
});
