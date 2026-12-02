import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Database } from '../../src/db/schema.js';
import { openPromotedTestDb as openDb } from '../helpers/promotedDb.js';
import { handler as dependentsHandler } from '../../src/server/tools/dependents.js';
import { handler as graphHandler, handlerAsync as graphHandlerAsync } from '../../src/server/tools/graph.js';
import { handler as traceHandler } from '../../src/server/tools/trace.js';
import type { EmbeddingProvider } from '../../src/embeddings/embedder.js';

const ROOT = '/workspace/app';

describe('lore_dependents SQL correctness, hop depth, and disambiguation', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = openDb(':memory:');
    db.prepare(
      `INSERT INTO index_runs (id, mode, root_dir, branch, layer, generation, status)
       VALUES ('run-1', 'build', ?, 'main', 'baseline', 0, 'completed')`,
    ).run(ROOT);

    db.prepare(
      `INSERT INTO files (id, path, branch, language, source) VALUES
         (1, ?, 'main', 'typescript', ''),
         (2, ?, 'main', 'typescript', ''),
         (3, ?, 'main', 'typescript', ''),
         (4, ?, 'main', 'typescript', '')`,
    ).run(
      `${ROOT}/src/target.ts`,
      `${ROOT}/src/caller.ts`,
      `${ROOT}/src/entry.ts`,
      `${ROOT}/src/unrelated.ts`,
    );

    db.prepare(
      `INSERT INTO symbols (id, file_id, name, kind, start_line, end_line) VALUES
         (1, 1, 'targetFn', 'function', 0, 5),
         (2, 2, 'midCaller', 'function', 0, 50),
         (3, 3, 'topEntry', 'function', 0, 10),
         (4, 4, 'unrelatedFn', 'function', 0, 5),
         (5, 4, 'targetFn', 'function', 6, 10)`,
    ).run();

    // midCaller calls unrelatedFn on line 1 (earlier) and targetFn on line 41 (0-based -> 42 1-based)
    db.prepare(
      `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_character, resolution_method) VALUES
         (2, 2, 4, 'unrelatedFn', 1, 2, 'name_same_file'),
         (2, 2, 1, 'targetFn', 41, 6, 'scip_definition'),
         (3, 3, 2, 'midCaller', 5, 4, 'scip_definition')`,
    ).run();

    // caller.ts imports './aaa_unrelated' (alphabetically first) AND './target'
    db.prepare(
      `INSERT INTO file_imports (file_id, raw_import, resolved_id) VALUES
         (2, './aaa_unrelated', 4),
         (2, './target', 1),
         (3, './caller', 2)`,
    ).run();
  });

  afterEach(() => {
    db.close();
  });

  it('returns call-site metadata only from edges targeting the reachable subgraph', () => {
    const result = dependentsHandler(db, {
      kind: 'symbol',
      query: 'targetFn',
      path: 'src/target.ts',
      branch: 'main',
    });
    const mid = result.dependents.callers.find((c) => c.caller_name === 'midCaller') as unknown as {
      hop: number;
      line: number;
      character: number;
      resolution_method: string;
    };
    expect(mid).toBeDefined();
    expect(mid.hop).toBe(1);
    // Must match line 41 (0-based -> 42 1-based), NOT line 1 (unrelatedFn)
    expect(mid.line).toBe(42);
    expect(mid.character).toBe(7);
    expect(mid.resolution_method).toBe('scip_definition');

    const top = result.dependents.callers.find((c) => c.caller_name === 'topEntry') as { hop: number };
    expect(top).toBeDefined();
    expect(top.hop).toBe(2);
  });

  it('returns raw_import only from the import edge into the target file', () => {
    const result = dependentsHandler(db, {
      kind: 'file',
      query: 'src/target.ts',
      branch: 'main',
    });
    const callerImp = result.dependents.importers.find((i) => i.file_id === 2) as unknown as {
      raw_import: string;
      hop: number;
    };
    expect(callerImp).toBeDefined();
    expect(callerImp.hop).toBe(1);
    expect(callerImp.raw_import).toBe('./target');
  });

  it('respects configurable depth=1 vs depth=2 and disambiguates by symbol_id or path', () => {
    const directOnly = dependentsHandler(db, {
      kind: 'symbol',
      query: 'targetFn',
      symbol_id: 1,
      depth: 1,
      branch: 'main',
    });
    expect(directOnly.depth_used).toBe(1);
    expect(directOnly.dependents.callers.map((c) => c.caller_name)).toEqual(['midCaller']);
    expect(directOnly.dependents.importers.map((i) => i.file_id)).toEqual([2]);

    const twoHops = dependentsHandler(db, {
      kind: 'symbol',
      query: 'targetFn',
      path: 'src/target.ts',
      depth: 2,
      branch: 'main',
    });
    expect(twoHops.dependents.callers.map((c) => c.caller_name)).toEqual(['midCaller', 'topEntry']);
  });
});

describe('lore_graph anchor resolution, depth/hop, target_file_path, call_kind, and semantic query', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = openDb(':memory:');
    db.prepare(
      `INSERT INTO index_runs (id, mode, root_dir, branch, layer, generation, status)
       VALUES ('run-1', 'build', ?, 'main', 'baseline', 0, 'completed')`,
    ).run(ROOT);

    db.prepare(
      `INSERT INTO files (id, path, branch, language, source) VALUES
         (1, ?, 'main', 'typescript', ''),
         (2, ?, 'main', 'typescript', ''),
         (3, ?, 'main', 'typescript', '')`,
    ).run(
      `${ROOT}/src/a.ts`,
      `${ROOT}/src/b.ts`,
      `${ROOT}/src/c.ts`,
    );

    db.prepare(
      `INSERT INTO symbols (id, file_id, name, kind, start_line, end_line) VALUES
         (1, 1, 'fnA', 'function', 0, 5),
         (2, 2, 'fnB', 'function', 0, 5),
         (3, 3, 'fnC', 'function', 0, 5)`,
    ).run();

    // Notice definition_path is NULL — target_file_path must still resolve from effective_files
    db.prepare(
      `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method) VALUES
         (1, 1, 2, 'fnB', 1, 'virtual_dispatch', 'name_unique'),
         (2, 2, 3, 'fnC', 2, 'direct', 'name_unique'),
         (3, 3, 1, 'fnA', 3, 'direct', 'name_unique')`,
    ).run();

    db.prepare(
      `INSERT INTO file_imports (file_id, raw_import, resolved_id) VALUES
         (1, './b', 2),
         (2, './c', 3)`,
    ).run();
  });

  afterEach(() => {
    db.close();
  });

  it('anchors by source_name, respects depth=1, tags hop, populates target_file_path, and preserves call_kind', () => {
    const direct = graphHandler(db, {
      kind: 'call',
      source_name: 'fnA',
      source_path: 'src/a.ts',
      depth: 1,
      compact: true,
      branch: 'main',
    });
    expect(direct.edges).toHaveLength(1);
    const edge = direct.edges[0]!;
    expect(edge.target_name).toBe('fnB');
    expect(edge.target_file_path).toBe(`${ROOT}/src/b.ts`);
    expect(edge.call_kind).toBe('virtual_dispatch');
    expect(edge.hop).toBe(1);

    const twoHops = graphHandler(db, {
      kind: 'call',
      source_name: 'fnA',
      depth: 2,
      branch: 'main',
    });
    expect(twoHops.edges.map((e) => [e.source_name, e.target_name, e.hop])).toEqual([
      ['fnA', 'fnB', 1],
      ['fnB', 'fnC', 2],
    ]);
  });

  it('anchors import graph by repo-relative file path via source_name', () => {
    const result = graphHandler(db, {
      kind: 'import',
      source_name: 'src/a.ts',
      depth: 1,
      branch: 'main',
    });
    expect(result.edges).toHaveLength(1);
    expect(result.edges[0]!.target_name).toBe(`${ROOT}/src/b.ts`);
    expect(result.edges[0]!.hop).toBe(1);
  });

  it('embeds natural-language query in handlerAsync when mode=semantic', async () => {
    let embeddedText: string[] = [];
    const mockEmbedder: EmbeddingProvider = {
      modelName: 'mock',
      dims: 3,
      init: async () => {},
      dispose: async () => {},
      embed: async (texts: string[]) => {
        embeddedText = texts;
        return [[0.1, 0.2, 0.3]];
      },
    };
    const result = await graphHandlerAsync(
      db,
      { kind: 'call', source_name: 'fnA', depth: 1, mode: 'semantic', query: 'find fnB' },
      mockEmbedder,
    );
    expect(embeddedText).toEqual(['find fnB']);
    // No vec0 table in :memory: DB so falls back to structural with no embeddings (not missing query_vector)
    expect(result.mode_used).toBe('structural (fallback: no embeddings)');
  });
});

describe('lore_trace branch filtering, max_nodes, and path disambiguation', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = openDb(':memory:');
    db.prepare(
      `INSERT INTO index_runs (id, mode, root_dir, branch, layer, generation, status)
       VALUES ('run-1', 'build', ?, 'main', 'baseline', 0, 'completed')`,
    ).run(ROOT);

    db.prepare(
      `INSERT INTO files (id, path, branch, language, source) VALUES
         (1, ?, 'main', 'typescript', 'function run() { a(); b(); c(); }\nfunction a() {}\nfunction b() {}\nfunction c() {}'),
         (2, ?, 'main', 'typescript', 'function run() {}'),
         (3, ?, 'other', 'typescript', 'function otherTarget() {}')`,
    ).run(
      `${ROOT}/src/one.ts`,
      `${ROOT}/src/two.ts`,
      `${ROOT}/src/other.ts`,
    );

    db.prepare(
      `INSERT INTO symbols (id, file_id, name, kind, start_line, end_line) VALUES
         (1, 1, 'run', 'function', 0, 0),
         (2, 1, 'a', 'function', 1, 1),
         (3, 1, 'b', 'function', 2, 2),
         (4, 1, 'c', 'function', 3, 3),
         (5, 2, 'run', 'function', 0, 0),
         (6, 3, 'otherTarget', 'function', 0, 0)`,
    ).run();

    db.prepare(
      `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, resolution_method) VALUES
         (1, 1, 2, 'a', 0, 'scip_definition'),
         (1, 1, 3, 'b', 0, 'scip_definition'),
         (1, 1, 4, 'c', 0, 'scip_definition'),
         (1, 1, 6, 'otherTarget', 0, 'scip_definition')`,
    ).run();
  });

  afterEach(() => {
    db.close();
  });

  it('disambiguates from_name with from_path and includes file path in ambiguity errors', () => {
    expect(() => traceHandler(db, { from_name: 'run', branch: 'main' })).toThrow(/file=.*src\/one\.ts/);

    const traced = traceHandler(db, {
      from_name: 'run',
      from_path: 'src/one.ts',
      branch: 'main',
    });
    expect(traced.steps[0]!.symbol_id).toBe(1);
    // Branch filter must exclude 'otherTarget' from branch 'other'
    expect(traced.steps.map((s) => s.name)).not.toContain('otherTarget');
  });

  it('caps forward traces at max_nodes and marks truncated=true', () => {
    const capped = traceHandler(db, {
      from_name: 'run',
      from_path: 'src/one.ts',
      branch: 'main',
      max_nodes: 2,
    });
    expect(capped.steps).toHaveLength(2);
    expect(capped.truncated).toBe(true);
  });

  it('formats point-to-point entry with target symbol name', () => {
    const p2p = traceHandler(db, {
      from_name: 'run',
      from_path: 'src/one.ts',
      to_name: 'b',
      branch: 'main',
    });
    expect(p2p.entry).toBe('run → b');
    expect(p2p.steps.map((s) => s.name)).toEqual(['run', 'b']);
  });
});
