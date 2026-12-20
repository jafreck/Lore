import { describe, expect, it } from 'vitest';
import { openDb } from '../../src/db/schema.js';
import { IndexWriter } from '../../src/indexer/fact-writer.js';
import { OverlayDelta, createIndexRun } from '../../src/indexer/run-state.js';

describe('index fact and run contracts', () => {
  it('writes shared facts and derives signatures without coupling to a provider', () => {
    const db = openDb(':memory:');
    try {
      const writer = new IndexWriter(db, 'baseline', 1);
      const file = writer.replaceFile({ path: '/repo/a.ts', branch: 'main', language: 'typescript', source: 'a' });
      const symbol = writer.symbol(file, { name: 'a', kind: 'function', startLine: 0, endLine: 0,
        signature: 'function a(): string', isExported: true });
      const target = writer.symbol(file, { name: 'b', kind: 'function', startLine: 1, endLine: 1 });
      writer.call(file, { callerId: symbol, targetId: target, targetName: 'b', line: 0, method: 'scip_definition' });
      writer.type(file, { symbolId: symbol, targetId: target, name: 'B', bareName: 'B', line: 0 });
      writer.relationship(file, { sourceId: symbol, targetId: target, targetName: 'b', kind: 'implements', method: 'scip_definition' });
      writer.import(file, { raw: './b' });
      writer.resolveScipImport(file, './b', file);
      expect(db.prepare('SELECT is_exported, resolved_return_type FROM symbols WHERE id = ?').get(symbol))
        .toEqual({ is_exported: 1, resolved_return_type: 'string' });
      expect(db.prepare('SELECT callee_id, resolution_method FROM symbol_refs').get()).toEqual({ callee_id: target, resolution_method: 'scip_definition' });
      expect(db.prepare('SELECT target_symbol_id FROM symbol_relationships').get()).toEqual({ target_symbol_id: target });
      expect(db.prepare('SELECT resolved_id, resolution_method FROM file_imports').get()).toEqual({ resolved_id: file, resolution_method: 'scip_definition' });
      expect(writer.replaceFile({ path: '/repo/a.ts', branch: 'main', language: 'typescript', source: 'new' })).not.toBe(file);
      expect(db.prepare('SELECT COUNT(*) AS count FROM symbols').get()).toEqual({ count: 0 });
    } finally { db.close(); }
  });

  it('distinguishes changed snapshots, affected deletions, and stale IDs without duplicates', () => {
    const run = createIndexRun('main', { kind: 'overlay', changedFiles: ['/a'] });
    expect(run.kind).toBe('overlay');
    if (run.kind !== 'overlay') throw new Error('expected overlay');
    const delta: OverlayDelta = run.delta;
    delta.changed('/a'); delta.changed('/a'); delta.affected('/deleted'); delta.stale([1, 1, 0, -1]);
    expect([...delta.changedPaths]).toEqual(['/a']);
    expect([...delta.affectedPaths]).toEqual(['/a', '/deleted']);
    expect([...delta.staleSymbolIds]).toEqual([1]);
    expect(createIndexRun('main', { kind: 'baseline', generation: 8 })).toMatchObject({ kind: 'baseline', generation: 8 });
  });

  it('persists known targets for source-less relationships without rewriting sibling rows', () => {
    const db = openDb(':memory:');
    try {
      const writer = new IndexWriter(db, 'baseline', 1);
      const file = writer.replaceFile({ path: '/repo/a.ts', branch: 'main', language: 'typescript', source: 'a' });
      const first = writer.symbol(file, { name: 'first', kind: 'class', startLine: 0, endLine: 0 });
      const second = writer.symbol(file, { name: 'second', kind: 'class', startLine: 1, endLine: 1 });
      const a = writer.relationship(file, { targetId: first, targetName: 'target', kind: 'implements', method: 'scip_definition' });
      const b = writer.relationship(file, { sourceId: null, targetId: second, targetName: 'target', kind: 'implements', method: 'scip_definition' });
      const c = writer.relationship(file, { targetName: 'target', kind: 'implements' });
      expect(db.prepare('SELECT id, source_symbol_id, target_symbol_id FROM symbol_relationships ORDER BY id').all()).toEqual([
        { id: a, source_symbol_id: null, target_symbol_id: first },
        { id: b, source_symbol_id: null, target_symbol_id: second },
        { id: c, source_symbol_id: null, target_symbol_id: null },
      ]);
    } finally { db.close(); }
  });

  it('deduplicates numeric virtual-dispatch mappings before inserting edges', () => {
    const db = openDb(':memory:');
    try {
      const writer = new IndexWriter(db, 'baseline', 1);
      const file = writer.file({ path: '/repo/a.ts', branch: 'main', language: 'typescript', source: 'a' });
      const caller = writer.symbol(file, { name: 'caller', kind: 'function', startLine: 0, endLine: 0 });
      const iface = writer.symbol(file, { name: 'iface', kind: 'method', startLine: 1, endLine: 1 });
      const concrete = writer.symbol(file, { name: 'concrete', kind: 'method', startLine: 2, endLine: 2 });
      writer.call(file, { callerId: caller, targetId: iface, targetName: 'iface', line: 10, method: 'scip_definition' });
      const mapping = { interfaceMethodId: iface, concreteMethodId: concrete, concreteName: 'concrete',
        concreteDefUri: null, concreteDefPath: null, concreteDefLine: null, concreteDefChar: null };
      expect(writer.virtualDispatch([mapping, mapping])).toBe(1);
      expect(writer.virtualDispatch([mapping])).toBe(0);
      expect(db.prepare("SELECT COUNT(*) AS count FROM symbol_refs WHERE call_kind = 'virtual_dispatch'").get()).toEqual({ count: 1 });
    } finally { db.close(); }
  });

  it('keeps dispatch writes atomic and drops temporary mappings on failure', () => {
    const db = openDb(':memory:');
    try {
      const writer = new IndexWriter(db, 'baseline', 1);
      const file = writer.file({ path: '/repo/a.ts', branch: 'main', language: 'typescript', source: 'a' });
      const caller = writer.symbol(file, { name: 'caller', kind: 'function', startLine: 0, endLine: 0 });
      const iface = writer.symbol(file, { name: 'iface', kind: 'method', startLine: 1, endLine: 1 });
      const concrete = writer.symbol(file, { name: 'concrete', kind: 'method', startLine: 2, endLine: 2 });
      writer.call(file, { callerId: caller, targetId: iface, targetName: 'iface', line: 10, method: 'scip_definition' });
      db.exec(`CREATE TRIGGER fail_dispatch BEFORE INSERT ON symbol_refs
        WHEN NEW.call_kind = 'virtual_dispatch' BEGIN SELECT RAISE(ABORT, 'dispatch failed'); END`);
      expect(() => writer.virtualDispatch([{ interfaceMethodId: iface, concreteMethodId: concrete, concreteName: 'concrete',
        concreteDefUri: null, concreteDefPath: null, concreteDefLine: null, concreteDefChar: null }])).toThrow('dispatch failed');
      expect(db.inTransaction).toBe(false);
      expect(db.prepare("SELECT COUNT(*) AS count FROM symbol_refs WHERE call_kind = 'virtual_dispatch'").get()).toEqual({ count: 0 });
      expect(db.prepare("SELECT name FROM sqlite_temp_master WHERE name = '_vdispatch_map'").get()).toBeUndefined();
    } finally { db.close(); }
  });
});
