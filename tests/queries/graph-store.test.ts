import { describe, expect, it } from 'vitest';
import { openDb } from '../../src/db/schema.js';
import { batches, fileScope, placeholders } from '../../src/db/queries/helpers.js';
import { getDependents } from '../../src/queries/dependents.js';
import { GraphStore } from '../../src/queries/graph-store.js';
import { depthFirst, shortestPath, walkFrontiers } from '../../src/queries/graph-traversal.js';
import { traceCalls } from '../../src/queries/trace.js';

describe('graph and SQL query primitives', () => {
  it('shares scope and parameter batching without interpolating input', () => {
    expect(fileScope('f', { branch: 'main', unit: './packages/a/', pathPrefix: 'a%_' })).toEqual({
      clauses: ['f.branch = ?', 'EXISTS (SELECT 1 FROM effective_project_units u WHERE u.id = f.unit_id AND (u.unit_key = ? OR u.root_path = ?))', "f.path LIKE ? ESCAPE '\\'"],
      params: ['main', 'packages/a', 'packages/a', 'a\\%\\_%'],
    });
    expect(batches([1, 2, 3], 2)).toEqual([[1, 2], [3]]);
    expect(placeholders([1, 2])).toBe('?, ?');
  });

  it('preserves DFS, BFS, cycles and frontier limits', () => {
    const edges = new Map([[1, [2, 3]], [2, [4]], [3, [4]], [4, [1]]]);
    const fetch = (id: number) => edges.get(id) ?? [];
    expect(depthFirst(1, 5, 10, fetch, (id) => id).frames.map((frame) => frame.id)).toEqual([1, 2, 4, 3]);
    expect(shortestPath(1, 4, 5, fetch, (id) => id)?.map((frame) => frame.id)).toEqual([1, 2, 4]);
    expect(shortestPath(1, 1, 5, fetch, (id) => id)).toEqual([{ id: 1, depth: 0 }]);
    expect(walkFrontiers(1, 5, 2, fetch, (id) => String(id), (id) => id).edges).toHaveLength(2);
  });

  it('handles more than SQLite parameter limits for file dependents and shares outgoing call queries', () => {
    const db = openDb(':memory:');
    try {
      db.prepare("INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)").run();
      db.prepare("INSERT INTO files (id, path, branch, language, layer, generation) VALUES (1, '/repo/target.ts', 'main', 'typescript', 'baseline', 1), (2, '/repo/caller.ts', 'main', 'typescript', 'baseline', 1)").run();
      const symbol = db.prepare("INSERT INTO symbols (id, file_id, name, kind, start_line, end_line, layer, generation) VALUES (?, ?, ?, 'function', 0, 0, 'baseline', 1)");
      for (let id = 1; id <= 1001; id++) symbol.run(id, 1, `target${id}`);
      symbol.run(1002, 2, 'caller');
      db.prepare("INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, resolution_method, layer, generation) VALUES (1002, 2, 1001, 'target1001', 3, 'scip_definition', 'baseline', 1)").run();
      const result = getDependents(db, { kind: 'file', query: '/repo/target.ts', branch: 'main', depth: 1 });
      expect(result.dependents.callers).toEqual([expect.objectContaining({ caller_id: 1002, line: 4 })]);
      expect(new GraphStore(db).outgoingCalls(1002, { branch: 'main', languages: ['typescript'] }))
        .toEqual([{ callee_id: 1001, callee_name: 'target1001', call_line: 3, resolution_method: 'scip_definition' }]);
    } finally { db.close(); }
  });

  it('never traces effective references to hidden symbols without a branch or language filter', () => {
    const db = openDb(':memory:');
    try {
      db.prepare("INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)").run();
      db.prepare(`INSERT INTO files (id, path, branch, language, source, layer, generation) VALUES
        (1, '/repo/visible.ts', 'main', 'typescript', 'function entry() {}', 'baseline', 1),
        (2, '/repo/hidden.ts', 'main', 'typescript', 'function hidden() {}', 'baseline', 2)`).run();
      db.prepare(`INSERT INTO symbols (id, file_id, name, kind, start_line, end_line, layer, generation) VALUES
        (1, 1, 'entry', 'function', 0, 0, 'baseline', 1),
        (2, 2, 'hidden', 'function', 0, 0, 'baseline', 2)`).run();
      db.prepare(`INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, resolution_method, layer, generation)
        VALUES (1, 1, 2, 'hidden', 0, 'scip_definition', 'baseline', 1)`).run();
      expect(db.prepare('SELECT id FROM effective_symbols WHERE id = 2').get()).toBeUndefined();
      expect(new GraphStore(db).outgoingCalls(1)).toEqual([]);
      expect(new GraphStore(db).outgoingCalls(1, { branch: 'main' })).toEqual([]);
      expect(new GraphStore(db).outgoingCalls(1, { languages: ['typescript'] })).toEqual([]);
      expect(traceCalls(db, { from: 1 })).toMatchObject({ total_nodes: 1, steps: [{ symbol_id: 1 }] });
      expect(() => traceCalls(db, { from: 1, to: 2 })).toThrow(/No call path found/);
    } finally { db.close(); }
  });
});
