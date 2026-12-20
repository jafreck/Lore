import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Database } from '../../src/db/schema.js';
import { applyFactBatch, createFactStore } from '../../src/indexer/fact-store.js';
import { legacyFactStore } from '../../src/indexer/legacy-fact-adapter.js';
import { IndexWriter } from '../../src/indexer/fact-writer.js';
import { createIndexRun, OverlayDelta } from '../../src/indexer/run-state.js';
import { FileDiscoveryStage } from '../../src/indexer/stages/source-index.js';
import { resolveSymbolEdges } from '../../src/resolution/call-graph.js';
import type { FileKey, SymbolKey } from '../../src/services/contracts.js';
import { fileKey, repoPath } from '../../src/services/keys.js';
import { LoreLogger, LogLevel } from '../../src/logger.js';
import { testPipelineContext } from '../helpers/pipeline-context.js';

let dir: string;
let db: Database.Database;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(process.cwd(), '.test-work-facts-')));
  db = openDb(':memory:');
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function key(path: string, branch = 'main'): FileKey { return fileKey(branch, repoPath(dir, path)); }
function local(file: FileKey, name: string, symbolKind = 'function', line = 0, character = 0, parent?: SymbolKey): SymbolKey {
  return { kind: 'local', file, name, symbolKind, selection: { line, character }, ...(parent && { parent }) };
}
function provider(file: FileKey | undefined, id: string): SymbolKey {
  return { kind: 'provider', provider: 'scip', id, ...(file && { file }) };
}

describe('logical FactStore', () => {
  it('uses canonical storage for standalone SQLite contexts and infers a single-file provider key', () => {
    const context = testPipelineContext({
      db, dbPath: ':memory:', walkerConfig: { rootDir: dir }, lsp: null, scip: null,
      embedder: null, log: new LoreLogger({ level: LogLevel.SILENT }), history: false, sourceCache: new Map(),
      branch: 'main', layer: 'baseline', generation: 1,
    });
    const store = legacyFactStore(context);
    const file = { branch: 'main', path: 'global.ts' as FileKey['path'] };
    const global = provider(undefined, 'global');
    store.apply({ files: [{ file, language: 'typescript', source: 'global' }],
      symbols: [{ key: global, name: 'global', kind: 'function', startLine: 0, endLine: 0 }] });
    expect(store.symbolId(global)).toEqual(expect.any(Number));
    expect(store.symbolId({ ...global, file })).toBe(store.symbolId(global));
    expect(db.prepare('SELECT path FROM files').get()).toEqual({ path: join(dir, 'global.ts') });
  });

  it('bounds synchronous fact transactions without holding them across provider awaits', () => {
    const a = key('a.ts');
    const store = createFactStore(db, 'baseline', 1, { rootDir: dir, branch: 'main' });
    const transaction = vi.spyOn(db, 'transaction');
    applyFactBatch(store, {
      files: [{ file: a, language: 'typescript', source: 'a' }],
      symbols: Array.from({ length: 201 }, (_, index) => ({
        key: local(a, `symbol${index}`, 'function', index), name: `symbol${index}`, kind: 'function',
        startLine: index, endLine: index,
      })),
    });
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(db.inTransaction).toBe(false);
    expect(db.prepare('SELECT COUNT(*) AS count FROM symbols').get()).toEqual({ count: 201 });
  });

  it('materializes dispatch after all ordinary edge chunks', () => {
    const a = key('a.ts');
    const caller = local(a, 'caller');
    const iface = local(a, 'iface', 'method', 1);
    const concrete = local(a, 'concrete', 'method', 2);
    const store = createFactStore(db, 'baseline', 1, { rootDir: dir, branch: 'main' });
    store.apply({ files: [{ file: a, language: 'typescript', source: 'a' }], symbols: [
      { key: caller, name: 'caller', kind: 'function', startLine: 0, endLine: 0 },
      { key: iface, name: 'iface', kind: 'method', startLine: 1, endLine: 1 },
      { key: concrete, name: 'concrete', kind: 'method', startLine: 2, endLine: 2 },
    ] });
    const calls = Array.from({ length: 205 }, (_, index) => ({
      kind: 'call' as const, file: a, source: caller, target: { kind: 'symbol' as const, key: iface },
      data: { targetName: 'iface', line: index, method: 'scip_definition' as const },
    }));
    applyFactBatch(store, { edges: [{
      kind: 'dispatch', interfaceMethod: iface, concreteMethod: concrete,
      data: { concreteName: 'concrete', concreteDefUri: null, concreteDefPath: null, concreteDefLine: null, concreteDefChar: null },
    }, ...calls] });
    expect(db.prepare("SELECT COUNT(*) AS count FROM symbol_refs WHERE call_kind = 'virtual_dispatch'").get()).toEqual({ count: 205 });
  });

  it('preserves unscoped provider identity across bounded batches and files', () => {
    const a = key('a.ts');
    const b = key('b.ts');
    const caller = local(a, 'caller');
    const global = provider(undefined, 'global');
    const store = createFactStore(db, 'baseline', 1, { rootDir: dir, branch: 'main' });
    const declarations = (file: FileKey, prefix: string) => Array.from({ length: 200 }, (_, index) => ({
      key: local(file, `${prefix}${index}`, 'function', index + 1), name: `${prefix}${index}`, kind: 'function',
      startLine: index + 1, endLine: index + 1,
    }));
    applyFactBatch(store, {
      files: [{ file: a, language: 'typescript', source: 'a' }],
      symbols: [{ key: caller, name: 'caller', kind: 'function', startLine: 0, endLine: 0 }, ...declarations(a, 'a'),
        { key: global, name: 'global', kind: 'function', startLine: 0, endLine: 0 }],
      edges: [{ kind: 'call', file: a, source: caller, target: { kind: 'symbol', key: global },
        data: { targetName: 'global', line: 0, method: 'scip_definition' } }],
    });
    const id = store.symbolId(global);
    applyFactBatch(store, {
      files: [{ file: b, language: 'typescript', source: 'b' }],
      symbols: [...declarations(b, 'b'), { key: global, name: 'global', kind: 'function', startLine: 0, endLine: 0 }],
    });
    expect(store.symbolId(global)).toBe(id);
    expect(db.prepare("SELECT COUNT(*) AS count FROM symbols WHERE name = 'global'").get()).toEqual({ count: 1 });
    expect(db.prepare('SELECT callee_id, resolution_method FROM symbol_refs').get())
      .toEqual({ callee_id: id, resolution_method: 'scip_definition' });
  });

  it('persists files, provider/local symbols, edges, imports, and enrichment without exposing numeric IDs', () => {
    const a = key('a.ts');
    const b = key('b.ts');
    const caller = local(a, 'caller');
    const parent = local(a, 'Container', 'class');
    const method = local(a, 'run', 'method', 1, 2, parent);
    const target = provider(b, 'target');
    const store = createFactStore(db, 'baseline', 1, { rootDir: dir, branch: 'main' });
    store.apply({
      files: [{ file: a, language: 'typescript', source: 'a' }, { file: b, language: 'typescript', source: 'b' }],
      symbols: [
        { key: method, name: 'run', kind: 'method', startLine: 1, startCharacter: 2, endLine: 3, endCharacter: 3 },
        { key: caller, name: 'caller', kind: 'function', startLine: 0, endLine: 0 },
        { key: parent, name: 'Container', kind: 'class', startLine: 0, endLine: 4 },
        { key: target, name: 'target', kind: 'function', startLine: 0, endLine: 1 },
      ],
      edges: [
        { kind: 'call', file: a, source: caller, target: { kind: 'symbol', key: provider(undefined, 'target') },
          data: { targetName: 'target', line: 1, character: 2, method: 'scip_definition' } },
        { kind: 'call', file: a, source: method, target: { kind: 'symbol', key: target },
          data: { targetName: 'target', line: 1, character: 2 } },
        { kind: 'type', file: a, source: caller, target: { kind: 'name', name: 'T', definition: { path: b.path, position: { line: 2, character: 3 } } },
          data: { name: 'T', bareName: 'T', line: 2 } },
        { kind: 'relationship', file: a, source: parent, target: { kind: 'symbol', key: target },
          data: { targetName: 'target', kind: 'implements', line: 3 } },
      ],
      imports: [{ file: a, raw: './b', target: { kind: 'file', key: b }, method: 'filesystem_exact' }],
      enrichments: [
        { key: caller, data: { resolvedTypeSignature: '(): string', resolvedReturnType: 'string', definition: { path: a.path } } },
        { key: { file: a, kind: 'call', position: { line: 1, character: 2 }, occurrence: 1 },
          data: { resolvedTypeSignature: '(): number', resolvedReturnType: 'number', definition: { path: b.path, position: { line: 4, character: 5 } } } },
      ],
    });

    expect(store.fileId(a)).toEqual(expect.any(Number));
    expect(store.symbolId(provider(undefined, 'target'))).toBe(store.symbolId(target));
    expect(db.prepare('SELECT parent_symbol_id FROM symbols WHERE id = ?').get(store.symbolId(method)))
      .toEqual({ parent_symbol_id: store.symbolId(parent) });
    expect(db.prepare('SELECT callee_id, resolved_return_type, definition_path, definition_line FROM symbol_refs ORDER BY id').all()).toEqual([
      { callee_id: store.symbolId(target), resolved_return_type: null, definition_path: null, definition_line: null },
      { callee_id: store.symbolId(target), resolved_return_type: 'number', definition_path: join(dir, 'b.ts'), definition_line: 4 },
    ]);
    expect(db.prepare('SELECT definition_path, definition_line, definition_character FROM type_refs').get())
      .toEqual({ definition_path: join(dir, 'b.ts'), definition_line: 2, definition_character: 3 });
    expect(db.prepare('SELECT target_symbol_id FROM symbol_relationships').get()).toEqual({ target_symbol_id: store.symbolId(target) });
    expect(db.prepare('SELECT resolved_id FROM file_imports').get()).toEqual({ resolved_id: store.fileId(b) });
    expect(db.prepare('SELECT resolved_type_signature, resolved_return_type, definition_path FROM symbols WHERE id = ?').get(store.symbolId(caller)))
      .toEqual({ resolved_type_signature: '(): string', resolved_return_type: 'string', definition_path: join(dir, 'a.ts') });
  });

  it('resolves forward symbol/file targets across batches and keeps provider mappings run-local', () => {
    const a = key('a.ts');
    const b = key('b.ts');
    const caller = provider(a, 'caller');
    const target = provider(b, 'later');
    const store = createFactStore(db, 'baseline', 1, { rootDir: dir });
    store.apply({
      files: [{ file: a, language: 'typescript', source: 'a' }],
      symbols: [{ key: caller, name: 'caller', kind: 'function', startLine: 0, endLine: 0 }],
      edges: [{ kind: 'call', file: a, source: caller, target: { kind: 'symbol', key: provider(undefined, 'later') },
        data: { targetName: 'later', line: 0, method: 'scip_definition' } }],
      imports: [{ file: a, raw: './b', target: { kind: 'file', key: b }, method: 'filesystem_exact' }],
    });
    expect(db.prepare('SELECT callee_id, resolution_method FROM symbol_refs').get()).toEqual({ callee_id: null, resolution_method: 'unresolved' });
    store.apply({
      files: [{ file: b, language: 'typescript', source: 'b' }],
      symbols: [{ key: target, name: 'later', kind: 'function', startLine: 0, endLine: 0 }],
    });
    expect(db.prepare('SELECT callee_id, resolution_method FROM symbol_refs').get())
      .toEqual({ callee_id: store.symbolId(target), resolution_method: 'scip_definition' });
    expect(db.prepare('SELECT resolved_id FROM file_imports').get()).toEqual({ resolved_id: store.fileId(b) });
    const fresh = createFactStore(db, 'baseline', 1, { rootDir: dir });
    expect(fresh.symbolId(target)).toBeUndefined();
    expect(fresh.symbolId(local(b, 'later'))).toBe(store.symbolId(target));
  });

  it('infers an unambiguous provider declaration file and preserves external targets', () => {
    const file = key('a.ts');
    const store = createFactStore(db, 'baseline', 1, { rootDir: dir, branch: 'main' });
    store.apply({
      files: [{ file, language: 'typescript', source: 'a' }],
      symbols: [{ key: provider(undefined, 'caller'), name: 'caller', kind: 'function', startLine: 0, endLine: 0 }],
      edges: [{ kind: 'call', file, source: provider(file, 'caller'), target: { kind: 'external', name: 'console.log' },
        data: { targetName: 'console.log', line: 0 } }],
      imports: [{ file, raw: 'external', target: { kind: 'external', name: 'external' } }],
    });
    expect(store.symbolId(provider(file, 'caller'))).toEqual(expect.any(Number));
    expect(db.prepare('SELECT callee_id, resolution_method FROM symbol_refs').get()).toEqual({ callee_id: null, resolution_method: 'external_definition' });
    expect(db.prepare('SELECT resolved_id, resolution_method FROM file_imports').get()).toEqual({ resolved_id: null, resolution_method: 'external_definition' });
  });

  it('uses effective baseline symbols only for lookup, never for overlay writes', () => {
    const file = key('a.ts');
    const symbol = local(file, 'same', 'function', 2, 4);
    const baseline = createFactStore(db, 'baseline', 1, { rootDir: dir, branch: 'main' });
    baseline.apply({
      files: [{ file, language: 'typescript', source: 'old' }],
      symbols: [{ key: symbol, name: 'same', kind: 'function', startLine: 2, startCharacter: 4, endLine: 2,
        endCharacter: 8, signature: 'baseline', resolvedTypeSignature: 'baseline' }],
    });
    db.prepare("INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)").run();
    const baselineFile = baseline.fileId(file)!;
    const baselineSymbol = baseline.symbolId(symbol)!;
    const overlay = createFactStore(db, 'overlay', 0, { rootDir: dir, branch: 'main' });
    expect(overlay.symbolId(symbol)).toBe(baselineSymbol);
    new IndexWriter(db, 'overlay', 0).file({ path: join(dir, 'a.ts'), branch: 'main', language: 'typescript', source: 'manual' });
    expect(overlay.symbolId(symbol)).toBe(baselineSymbol);
    overlay.apply({ enrichments: [{ key: symbol, data: { resolvedTypeSignature: 'overlay', definition: { path: file.path } } }] });
    overlay.reconcileSymbolSpan(baselineSymbol, { startLine: 2, startCharacter: 4, endLine: 9, endCharacter: 10 });
    expect(() => overlay.numericSymbol(baselineFile, { name: 'wrong', kind: 'function', startLine: 0, endLine: 0 }))
      .toThrow('current layer/generation');
    expect(db.prepare('SELECT start_line, end_line, resolved_type_signature, definition_path FROM symbols WHERE id = ?').get(baselineSymbol))
      .toEqual({ start_line: 2, end_line: 2, resolved_type_signature: 'baseline', definition_path: null });

    overlay.apply({ files: [{ file, language: 'typescript', source: 'new' }],
      symbols: [{ key: symbol, name: 'same', kind: 'function', startLine: 2, startCharacter: 4, endLine: 6,
        endCharacter: 10, signature: 'overlay' }] });
    const overlaySymbol = overlay.symbolId(symbol)!;
    expect(overlaySymbol).not.toBe(baselineSymbol);
    expect(db.prepare('SELECT layer, generation, end_line, resolved_type_signature FROM symbols WHERE id = ?').get(overlaySymbol))
      .toEqual({ layer: 'overlay', generation: 0, end_line: 6, resolved_type_signature: 'overlay' });
    expect(db.prepare('SELECT end_line, resolved_type_signature FROM symbols WHERE id = ?').get(baselineSymbol))
      .toEqual({ end_line: 2, resolved_type_signature: 'baseline' });
  });

  it('defaults logical selection coordinates without replacing explicit nulls', () => {
    const file = key('a.ts');
    const implicit = local(file, 'implicit', 'function', 7, 9);
    const explicit = local(file, 'explicit', 'function', 8, 10);
    const store = createFactStore(db, 'baseline', 1, { rootDir: dir, branch: 'main' });
    store.apply({
      files: [{ file, language: 'typescript', source: 'a' }],
      symbols: [
        { key: implicit, name: 'implicit', kind: 'function', startLine: 7, endLine: 7 },
        { key: explicit, name: 'explicit', kind: 'function', startLine: 8, endLine: 8, selectionLine: null, selectionCharacter: null },
      ],
    });
    expect(db.prepare('SELECT selection_line, selection_character FROM symbols WHERE name = ?').get('implicit'))
      .toEqual({ selection_line: 7, selection_character: 9 });
    expect(db.prepare('SELECT selection_line, selection_character FROM symbols WHERE name = ?').get('explicit'))
      .toEqual({ selection_line: null, selection_character: null });
  });

  it('retracts unscoped provider targets and parents when a second candidate makes them ambiguous', () => {
    const a = key('a.ts');
    const b = key('b.ts');
    const callerFile = key('caller.ts');
    const caller = local(callerFile, 'caller');
    const child = local(callerFile, 'child', 'method', 1, 0);
    const global = provider(undefined, 'duplicate');
    const store = createFactStore(db, 'baseline', 1, { rootDir: dir, branch: 'main' });
    store.apply({
      files: [{ file: a, language: 'typescript', source: 'a' }, { file: b, language: 'typescript', source: 'b' },
        { file: callerFile, language: 'typescript', source: 'caller' }],
      symbols: [
        { key: caller, name: 'caller', kind: 'function', startLine: 0, endLine: 0 },
        { key: child, name: 'child', kind: 'method', startLine: 1, endLine: 1, parent: global },
      ],
      edges: [{ kind: 'call', file: callerFile, source: caller, target: { kind: 'symbol', key: global },
        data: { targetName: 'duplicate', line: 0, method: 'scip_definition' } }],
    });
    store.apply({ symbols: [{ key: provider(a, 'duplicate'), name: 'first', kind: 'function', startLine: 0, endLine: 0 }] });
    const first = store.symbolId(provider(a, 'duplicate'))!;
    expect(db.prepare('SELECT callee_id FROM symbol_refs').get()).toEqual({ callee_id: first });
    expect(db.prepare('SELECT parent_symbol_id FROM symbols WHERE name = ?').get('child')).toEqual({ parent_symbol_id: first });
    store.apply({ symbols: [{ key: provider(b, 'duplicate'), name: 'second', kind: 'function', startLine: 0, endLine: 0 }] });
    expect(store.symbolId(global)).toBeUndefined();
    expect(db.prepare('SELECT callee_id, resolution_method FROM symbol_refs').get()).toEqual({ callee_id: null, resolution_method: 'unresolved' });
    expect(db.prepare('SELECT parent_symbol_id FROM symbols WHERE name = ?').get('child')).toEqual({ parent_symbol_id: null });
    expect(store.symbolId(provider(a, 'duplicate'))).toBe(first);
    expect(store.symbolId(provider(b, 'duplicate'))).toEqual(expect.any(Number));
  });

  it('flushes only changed provider keys and resolves each affected key once per batch', () => {
    const callerFile = key('caller.ts');
    const targetFile = key('target.ts');
    const otherFile = key('other.ts');
    const caller = local(callerFile, 'caller');
    const child = local(callerFile, 'child', 'method', 1, 0);
    const global = provider(undefined, 'target');
    const store = createFactStore(db, 'baseline', 1, { rootDir: dir, branch: 'main' });
    store.apply({
      files: [{ file: callerFile, language: 'typescript', source: 'caller' },
        { file: targetFile, language: 'typescript', source: 'target' }, { file: otherFile, language: 'typescript', source: 'other' }],
      symbols: [{ key: caller, name: 'caller', kind: 'function', startLine: 0, endLine: 0 },
        { key: child, name: 'child', kind: 'method', startLine: 1, endLine: 1, parent: global }],
      edges: Array.from({ length: 1_000 }, (_, line) => ({
        kind: 'call' as const, file: callerFile, source: caller, target: { kind: 'symbol' as const, key: global },
        data: { targetName: 'target', line, method: 'scip_definition' },
      })),
      imports: [{ file: callerFile, raw: 'target', target: { kind: 'symbol', key: global }, method: 'scip_definition' }],
    });
    store.apply({ symbols: [{ key: provider(targetFile, 'target'), name: 'target', kind: 'function', startLine: 0, endLine: 0 }] });
    const lookup = vi.spyOn(store, 'symbolId');
    for (let index = 0; index < 10; index++) store.apply({});
    store.apply({ symbols: [{ key: provider(otherFile, 'unrelated'), name: 'unrelated', kind: 'function', startLine: 0, endLine: 0 }] });
    expect(lookup).not.toHaveBeenCalled();
    store.apply({ symbols: [{ key: provider(otherFile, 'target'), name: 'second', kind: 'function', startLine: 1, endLine: 1 }] });
    expect(lookup.mock.calls.filter(([key]) => key.kind === 'provider' && key.id === 'target')).toHaveLength(1);
    expect(db.prepare('SELECT COUNT(*) AS count FROM symbol_refs WHERE callee_id IS NULL').get()).toEqual({ count: 1_000 });
    expect(db.prepare('SELECT parent_symbol_id FROM symbols WHERE name = ?').get('child')).toEqual({ parent_symbol_id: null });
    expect(db.prepare('SELECT resolved_id FROM file_imports').get()).toEqual({ resolved_id: null });
    store.removeFile(otherFile);
    expect(lookup.mock.calls.filter(([key]) => key.kind === 'provider' && key.id === 'target')).toHaveLength(2);
    expect(db.prepare('SELECT COUNT(*) AS count FROM symbol_refs WHERE callee_id IS NOT NULL').get()).toEqual({ count: 1_000 });
    expect(db.prepare('SELECT resolved_id FROM file_imports').get()).toEqual({ resolved_id: store.fileId(targetFile) });
  });

  it('reuses repeated local child declarations while their parent is unresolved', () => {
    const file = key('a.ts');
    const parent = local(file, 'Parent', 'class');
    const child = local(file, 'child', 'method', 1, 2, parent);
    const explicit = local(file, 'explicit', 'method', 2, 2);
    const store = createFactStore(db, 'baseline', 1, { rootDir: dir, branch: 'main' });
    store.apply({ files: [{ file, language: 'typescript', source: 'a' }],
      symbols: [
        { key: child, name: 'child', kind: 'method', startLine: 1, endLine: 1 },
        { key: explicit, name: 'explicit', kind: 'method', startLine: 2, endLine: 2, parent },
      ],
    });
    const childId = store.symbolId(child);
    expect(childId).toEqual(expect.any(Number));
    store.apply({ symbols: [
      { key: child, name: 'child', kind: 'method', startLine: 1, endLine: 3 },
      { key: explicit, name: 'explicit', kind: 'method', startLine: 2, endLine: 4, parent },
    ] });
    expect(store.symbolId(child)).toBe(childId);
    expect(db.prepare("SELECT COUNT(*) AS count FROM symbols WHERE name IN ('child', 'explicit')").get()).toEqual({ count: 2 });
    store.apply({ symbols: [{ key: parent, name: 'Parent', kind: 'class', startLine: 0, endLine: 4 }] });
    const parentId = store.symbolId(parent);
    expect(db.prepare('SELECT parent_symbol_id FROM symbols WHERE name = ?').get('child')).toEqual({ parent_symbol_id: parentId });
    expect(db.prepare('SELECT parent_symbol_id FROM symbols WHERE name = ?').get('explicit')).toEqual({ parent_symbol_id: parentId });
    expect(db.prepare("SELECT COUNT(*) AS count FROM symbols WHERE name IN ('child', 'explicit')").get()).toEqual({ count: 2 });
  });

  it('notifies pending local targets for numeric writes and revisits only unresolved locals on reconcile', () => {
    const file = key('a.ts');
    const caller = local(file, 'caller');
    const numeric = local(file, 'numeric', 'function', 2, 3);
    const external = local(file, 'external', 'function', 3, 4);
    const resolvedProvider = provider(file, 'resolved');
    const store = createFactStore(db, 'baseline', 1, { rootDir: dir, branch: 'main' });
    store.apply({
      files: [{ file, language: 'typescript', source: 'a' }],
      symbols: [{ key: caller, name: 'caller', kind: 'function', startLine: 0, endLine: 0 },
        { key: resolvedProvider, name: 'resolved', kind: 'function', startLine: 1, endLine: 1 }],
      edges: [
        { kind: 'call', file, source: caller, target: { kind: 'symbol', key: numeric },
          data: { targetName: 'numeric', line: 2, method: 'scip_definition' } },
        { kind: 'call', file, source: caller, target: { kind: 'symbol', key: external },
          data: { targetName: 'external', line: 3, method: 'scip_definition' } },
        { kind: 'call', file, source: caller, target: { kind: 'symbol', key: provider(undefined, 'resolved') },
          data: { targetName: 'resolved', line: 4, method: 'scip_definition' } },
      ],
    });
    const fileId = store.fileId(file)!;
    const numericId = store.numericSymbol(fileId, { name: 'numeric', kind: 'function', startLine: 2, startCharacter: 3,
      endLine: 2, selectionLine: 2, selectionCharacter: 3 });
    expect(db.prepare("SELECT callee_id FROM symbol_refs WHERE callee_name = 'numeric'").get()).toEqual({ callee_id: numericId });
    const externalId = new IndexWriter(db, 'baseline', 1).symbol(fileId, { name: 'external', kind: 'function',
      startLine: 3, startCharacter: 4, endLine: 3, selectionLine: 3, selectionCharacter: 4 });
    const lookup = vi.spyOn(store, 'symbolId');
    store.reconcileTargets();
    expect(db.prepare("SELECT callee_id FROM symbol_refs WHERE callee_name = 'external'").get()).toEqual({ callee_id: externalId });
    expect(lookup.mock.calls.some(([key]) => key.kind === 'provider')).toBe(false);
  });

  it('indexes queued calls and dispatches by their affected symbol dependencies', () => {
    const file = key('a.ts');
    const sourceA = provider(undefined, 'source-a');
    const sourceB = provider(undefined, 'source-b');
    const iface = provider(undefined, 'iface');
    const concrete = provider(undefined, 'concrete');
    const store = createFactStore(db, 'baseline', 1, { rootDir: dir, branch: 'main' });
    store.apply({ files: [{ file, language: 'typescript', source: 'a' }],
      edges: [
        { kind: 'call', file, source: sourceA, target: { kind: 'external', name: 'external' },
          data: { targetName: 'external', line: 0 } },
        { kind: 'call', file, source: sourceB, target: { kind: 'external', name: 'external' },
          data: { targetName: 'external', line: 1 } },
        { kind: 'dispatch', interfaceMethod: iface, concreteMethod: concrete,
          data: { concreteName: 'concrete', concreteDefUri: null, concreteDefPath: null, concreteDefLine: null, concreteDefChar: null } },
      ],
    });
    const lookup = vi.spyOn(store, 'symbolId');
    store.apply({ symbols: [{ key: provider(file, 'unrelated'), name: 'unrelated', kind: 'function', startLine: 0, endLine: 0 }] });
    expect(lookup).not.toHaveBeenCalled();
    store.apply({ symbols: [{ key: provider(file, 'source-a'), name: 'source-a', kind: 'function', startLine: 1, endLine: 1 }] });
    expect(lookup.mock.calls.filter(([key]) => key.kind === 'provider' && key.id === 'source-a')).toHaveLength(1);
    expect(lookup.mock.calls.some(([key]) => key.kind === 'provider' && (key.id === 'source-b' || key.id === 'iface' || key.id === 'concrete'))).toBe(false);
    expect(db.prepare('SELECT COUNT(*) AS count FROM symbol_refs').get()).toEqual({ count: 1 });
    store.apply({ symbols: [{ key: provider(file, 'iface'), name: 'iface', kind: 'method', startLine: 2, endLine: 2 }] });
    expect(lookup.mock.calls.filter(([key]) => key.kind === 'provider' && key.id === 'source-b')).toHaveLength(0);
    expect(lookup.mock.calls.filter(([key]) => key.kind === 'provider' && key.id === 'iface')).toHaveLength(1);
    expect(lookup.mock.calls.filter(([key]) => key.kind === 'provider' && key.id === 'concrete')).toHaveLength(1);
    store.apply({ edges: [{ kind: 'call', file, source: provider(file, 'source-a'), target: { kind: 'symbol', key: iface },
      data: { targetName: 'iface', line: 2, method: 'scip_definition' } }] });
    store.apply({ symbols: [{ key: provider(file, 'concrete'), name: 'concrete', kind: 'method', startLine: 3, endLine: 3 }] });
    expect(lookup.mock.calls.filter(([key]) => key.kind === 'provider' && key.id === 'source-b')).toHaveLength(0);
    expect(lookup.mock.calls.filter(([key]) => key.kind === 'provider' && key.id === 'concrete')).toHaveLength(2);
    expect(db.prepare("SELECT callee_id FROM symbol_refs WHERE call_kind = 'virtual_dispatch'").get())
      .toEqual({ callee_id: store.symbolId(provider(file, 'concrete')) });
  });

  it('drains large same-source call queues with constant work per call and no duplicate dependency visits', () => {
    const file = key('a.ts');
    const parent = local(file, 'Parent', 'class');
    const child = local(file, 'child', 'method', 1, 0, parent);
    const other = local(file, 'other', 'method', 2, 0, parent);
    const store = createFactStore(db, 'baseline', 1, { rootDir: dir, branch: 'main' });
    store.apply({
      files: [{ file, language: 'typescript', source: 'a' }],
      edges: [
        ...Array.from({ length: 4_000 }, (_, line) => ({
          kind: 'call' as const, file, source: child, target: { kind: 'external' as const, name: 'external' },
          data: { targetName: 'external', line },
        })),
        { kind: 'call', file, source: other, target: { kind: 'external', name: 'external' },
          data: { targetName: 'external', line: 4_000 } },
      ],
    });
    const queue = (store as unknown as { pendingCalls: Map<string, Set<unknown>> }).pendingCalls;
    let visits = 0;
    const queueEntries = [...queue.entries()];
    for (const [token, work] of queueEntries) {
      if (!(work instanceof Set)) continue;
      const iterator = work[Symbol.iterator].bind(work);
      vi.spyOn(work, Symbol.iterator).mockImplementation(function* (): Generator<unknown, undefined, unknown> {
        for (const item of iterator()) { visits++; yield item; }
        return undefined;
      });
      expect(token).toEqual(expect.any(String));
    }
    const filters = vi.spyOn(Array.prototype, 'filter');
    try {
      store.apply({ symbols: [
        { key: parent, name: 'Parent', kind: 'class', startLine: 0, endLine: 4 },
        { key: child, name: 'child', kind: 'method', startLine: 1, endLine: 1 },
      ] });
      expect(visits).toBe(4_001);
      expect(filters.mock.calls.length).toBeLessThan(20);
    } finally { filters.mockRestore(); }
    expect(db.prepare('SELECT COUNT(*) AS count FROM symbol_refs').get()).toEqual({ count: 4_000 });
    expect([...queue.values()].reduce((count, work) => count + work.size, 0)).toBe(2);
    store.apply({ symbols: [{ key: other, name: 'other', kind: 'method', startLine: 2, endLine: 2 }] });
    expect(db.prepare('SELECT COUNT(*) AS count FROM symbol_refs').get()).toEqual({ count: 4_001 });
    expect(queue.size).toBe(0);
  });

  it('keeps ready dispatch mappings active for calls in later batches', () => {
    const file = key('a.ts');
    const caller = local(file, 'caller');
    const iface = local(file, 'iface', 'method', 1);
    const concrete = local(file, 'concrete', 'method', 2);
    const dispatch = { kind: 'dispatch' as const, interfaceMethod: iface, concreteMethod: concrete,
      data: { concreteName: 'concrete', concreteDefUri: null, concreteDefPath: null, concreteDefLine: null, concreteDefChar: null } };
    const store = createFactStore(db, 'baseline', 1, { rootDir: dir, branch: 'main' });
    store.apply({
      files: [{ file, language: 'typescript', source: 'a' }],
      symbols: [
        { key: caller, name: 'caller', kind: 'function', startLine: 0, endLine: 0 },
        { key: iface, name: 'iface', kind: 'method', startLine: 1, endLine: 1 },
        { key: concrete, name: 'concrete', kind: 'method', startLine: 2, endLine: 2 },
      ],
      edges: [dispatch, dispatch],
    });
    for (const line of [10, 20]) {
      store.apply({ edges: [
        ...(line === 20 ? [dispatch] : []),
        { kind: 'call', file, source: caller, target: { kind: 'symbol', key: iface },
          data: { targetName: 'iface', line, method: 'scip_definition' } },
      ] });
    }
    expect(db.prepare("SELECT call_line FROM symbol_refs WHERE call_kind = 'virtual_dispatch' ORDER BY call_line").all())
      .toEqual([{ call_line: 10 }, { call_line: 20 }]);
  });

  it('batches ready dispatch mappings instead of creating one transaction per mapping', () => {
    const file = key('a.ts');
    const caller = local(file, 'caller');
    const store = createFactStore(db, 'baseline', 1, { rootDir: dir, branch: 'main' });
    const interfaces = Array.from({ length: 3 }, (_, index) => local(file, `iface${index}`, 'method', index + 1));
    const concretes = Array.from({ length: 3 }, (_, index) => local(file, `concrete${index}`, 'method', index + 4));
    store.apply({
      files: [{ file, language: 'typescript', source: 'a' }],
      symbols: [
        { key: caller, name: 'caller', kind: 'function', startLine: 0, endLine: 0 },
        ...interfaces.map((key, index) => ({ key, name: `iface${index}`, kind: 'method', startLine: index + 1, endLine: index + 1 })),
        ...concretes.map((key, index) => ({ key, name: `concrete${index}`, kind: 'method', startLine: index + 4, endLine: index + 4 })),
      ],
    });
    const virtual = vi.spyOn(store, 'virtualDispatch');
    store.apply({ edges: [
      ...interfaces.map((iface, index) => ({
        kind: 'dispatch' as const, interfaceMethod: iface, concreteMethod: concretes[index]!,
        data: { concreteName: `concrete${index}`, concreteDefUri: null, concreteDefPath: null, concreteDefLine: null, concreteDefChar: null },
      })),
      ...interfaces.map((iface, index) => ({
        kind: 'call' as const, file, source: caller, target: { kind: 'symbol' as const, key: iface },
        data: { targetName: `iface${index}`, line: index, method: 'scip_definition' as const },
      })),
    ] });
    expect(virtual.mock.calls.length).toBeGreaterThan(0);
    expect(virtual.mock.calls.every(([mappings]) => mappings.length === 3)).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS count FROM symbol_refs WHERE call_kind = 'virtual_dispatch'").get()).toEqual({ count: 3 });
  });

  it('keeps a queued dispatch retryable after explicit baseline interface deletion', () => {
    const ifaceFile = key('iface.ts');
    const callerFile = key('caller.ts');
    const concreteFile = key('concrete.ts');
    const iface = local(ifaceFile, 'iface', 'method');
    const caller = local(callerFile, 'caller');
    const concrete = local(concreteFile, 'concrete', 'method');
    const store = createFactStore(db, 'baseline', 1, { rootDir: dir, branch: 'main' });
    store.apply({
      files: [{ file: ifaceFile, language: 'typescript', source: 'iface' },
        { file: callerFile, language: 'typescript', source: 'caller' }, { file: concreteFile, language: 'typescript', source: 'concrete' }],
      symbols: [{ key: iface, name: 'iface', kind: 'method', startLine: 0, endLine: 0 },
        { key: caller, name: 'caller', kind: 'function', startLine: 0, endLine: 0 }],
      edges: [{ kind: 'call', file: callerFile, source: caller, target: { kind: 'symbol', key: iface },
        data: { targetName: 'iface', line: 0, method: 'scip_definition' } },
      { kind: 'dispatch', interfaceMethod: iface, concreteMethod: concrete,
        data: { concreteName: 'concrete', concreteDefUri: null, concreteDefPath: null, concreteDefLine: null, concreteDefChar: null } }],
    });
    const oldInterface = store.symbolId(iface)!;
    store.removeFile(ifaceFile);
    expect(store.symbolId(iface)).toBeUndefined();
    store.apply({ symbols: [{ key: concrete, name: 'concrete', kind: 'method', startLine: 0, endLine: 0 }] });
    expect(db.prepare("SELECT COUNT(*) AS count FROM symbol_refs WHERE call_kind = 'virtual_dispatch'").get()).toEqual({ count: 0 });
    store.apply({
      files: [{ file: ifaceFile, language: 'typescript', source: 'restored' }],
      symbols: [{ key: iface, name: 'iface', kind: 'method', startLine: 0, endLine: 0 }],
      edges: [{ kind: 'call', file: callerFile, source: caller, target: { kind: 'symbol', key: iface },
        data: { targetName: 'iface', line: 1, method: 'scip_definition' } }],
    });
    expect(store.symbolId(iface)).not.toBe(oldInterface);
    expect(db.prepare("SELECT callee_id FROM symbol_refs WHERE call_kind = 'virtual_dispatch'").get())
      .toEqual({ callee_id: store.symbolId(concrete) });
  });

  it.each(['logical', 'numeric'] as const)('keeps queued dispatch retryable after a same-generation %s replacement', (mode) => {
    const ifaceFile = key('iface.ts');
    const callerFile = key('caller.ts');
    const concreteFile = key('concrete.ts');
    const iface = local(ifaceFile, 'iface', 'method');
    const caller = local(callerFile, 'caller');
    const concrete = local(concreteFile, 'concrete', 'method');
    const store = createFactStore(db, 'baseline', 1, { rootDir: dir, branch: 'main' });
    store.apply({
      files: [{ file: ifaceFile, language: 'typescript', source: 'iface' },
        { file: callerFile, language: 'typescript', source: 'caller' }, { file: concreteFile, language: 'typescript', source: 'concrete' }],
      symbols: [{ key: iface, name: 'iface', kind: 'method', startLine: 0, endLine: 0 },
        { key: caller, name: 'caller', kind: 'function', startLine: 0, endLine: 0 }],
      edges: [{ kind: 'call', file: callerFile, source: caller, target: { kind: 'symbol', key: iface },
        data: { targetName: 'iface', line: 0, method: 'scip_definition' } },
      { kind: 'dispatch', interfaceMethod: iface, concreteMethod: concrete,
        data: { concreteName: 'concrete', concreteDefUri: null, concreteDefPath: null, concreteDefLine: null, concreteDefChar: null } }],
    });
    const oldInterface = store.symbolId(iface)!;
    if (mode === 'logical') {
      store.apply({ files: [{ file: ifaceFile, language: 'typescript', source: 'replacement' }] });
    } else {
      store.numericReplaceFile({ path: join(dir, 'iface.ts'), branch: 'main', language: 'typescript', source: 'replacement' });
    }
    expect(store.symbolId(iface)).toBeUndefined();
    store.apply({ symbols: [{ key: concrete, name: 'concrete', kind: 'method', startLine: 0, endLine: 0 }] });
    expect(db.prepare("SELECT COUNT(*) AS count FROM symbol_refs WHERE call_kind = 'virtual_dispatch'").get()).toEqual({ count: 0 });
    store.apply({
      symbols: [{ key: iface, name: 'iface', kind: 'method', startLine: 0, endLine: 0 }],
      edges: [{ kind: 'call', file: callerFile, source: caller, target: { kind: 'symbol', key: iface },
        data: { targetName: 'iface', line: 1, method: 'scip_definition' } }],
    });
    expect(store.symbolId(iface)).not.toBe(oldInterface);
    expect(db.prepare("SELECT callee_id FROM symbol_refs WHERE call_kind = 'virtual_dispatch'").get())
      .toEqual({ callee_id: store.symbolId(concrete) });
  });

  it('invalidates cached concrete IDs when their file is deleted', () => {
    const ifaceFile = key('iface.ts');
    const callerFile = key('caller.ts');
    const concreteFile = key('concrete.ts');
    const iface = local(ifaceFile, 'iface', 'method');
    const caller = local(callerFile, 'caller');
    const concrete = local(concreteFile, 'concrete', 'method');
    const store = createFactStore(db, 'baseline', 1, { rootDir: dir, branch: 'main' });
    store.apply({
      files: [{ file: ifaceFile, language: 'typescript', source: 'iface' },
        { file: callerFile, language: 'typescript', source: 'caller' }, { file: concreteFile, language: 'typescript', source: 'concrete' }],
      symbols: [{ key: concrete, name: 'concrete', kind: 'method', startLine: 0, endLine: 0 },
        { key: caller, name: 'caller', kind: 'function', startLine: 0, endLine: 0 }],
      edges: [{ kind: 'dispatch', interfaceMethod: iface, concreteMethod: concrete,
        data: { concreteName: 'concrete', concreteDefUri: null, concreteDefPath: null, concreteDefLine: null, concreteDefChar: null } }],
    });
    const oldConcrete = store.symbolId(concrete)!;
    store.removeFile(concreteFile);
    store.apply({
      symbols: [{ key: iface, name: 'iface', kind: 'method', startLine: 0, endLine: 0 }],
      edges: [{ kind: 'call', file: callerFile, source: caller, target: { kind: 'symbol', key: iface },
        data: { targetName: 'iface', line: 0, method: 'scip_definition' } }],
    });
    expect(db.prepare("SELECT COUNT(*) AS count FROM symbol_refs WHERE call_kind = 'virtual_dispatch'").get()).toEqual({ count: 0 });
    store.apply({ files: [{ file: concreteFile, language: 'typescript', source: 'restored' }],
      symbols: [{ key: concrete, name: 'concrete', kind: 'method', startLine: 0, endLine: 0 }] });
    expect(store.symbolId(concrete)).not.toBe(oldConcrete);
    expect(db.prepare("SELECT callee_id FROM symbol_refs WHERE call_kind = 'virtual_dispatch'").get())
      .toEqual({ callee_id: store.symbolId(concrete) });
  });

  it('retracts materialized virtual dispatch rows when an active interface is removed', () => {
    const ifaceFile = key('iface.ts');
    const callerFile = key('caller.ts');
    const concreteFile = key('concrete.ts');
    const iface = local(ifaceFile, 'iface', 'method');
    const caller = local(callerFile, 'caller');
    const concrete = local(concreteFile, 'concrete', 'method');
    const store = createFactStore(db, 'baseline', 1, { rootDir: dir, branch: 'main' });
    store.apply({
      files: [
        { file: ifaceFile, language: 'typescript', source: 'iface' },
        { file: callerFile, language: 'typescript', source: 'caller' },
        { file: concreteFile, language: 'typescript', source: 'concrete' },
      ],
      symbols: [
        { key: iface, name: 'iface', kind: 'method', startLine: 0, endLine: 0 },
        { key: caller, name: 'caller', kind: 'function', startLine: 0, endLine: 0 },
      ],
      edges: [
        { kind: 'call', file: callerFile, source: caller, target: { kind: 'symbol', key: iface },
          data: { targetName: 'iface', line: 0, method: 'scip_definition' } },
        { kind: 'dispatch', interfaceMethod: iface, concreteMethod: concrete,
          data: { concreteName: 'concrete', concreteDefUri: null, concreteDefPath: null, concreteDefLine: null, concreteDefChar: null } },
      ],
    });
    store.apply({ symbols: [{ key: concrete, name: 'concrete', kind: 'method', startLine: 0, endLine: 0 }] });
    expect(db.prepare("SELECT COUNT(*) AS count FROM symbol_refs WHERE call_kind = 'virtual_dispatch'").get())
      .toEqual({ count: 1 });

    store.removeFile(ifaceFile);
    expect(db.prepare("SELECT COUNT(*) AS count FROM symbol_refs WHERE call_kind = 'virtual_dispatch'").get())
      .toEqual({ count: 0 });
  });

  it('retracts materialized virtual dispatch rows when the active concrete is removed', () => {
    const ifaceFile = key('iface.ts');
    const callerFile = key('caller.ts');
    const concreteFile = key('concrete.ts');
    const iface = local(ifaceFile, 'iface', 'method');
    const caller = local(callerFile, 'caller');
    const concrete = local(concreteFile, 'concrete', 'method');
    const store = createFactStore(db, 'baseline', 1, { rootDir: dir, branch: 'main' });
    store.apply({
      files: [
        { file: ifaceFile, language: 'typescript', source: 'iface' },
        { file: callerFile, language: 'typescript', source: 'caller' },
        { file: concreteFile, language: 'typescript', source: 'concrete' },
      ],
      symbols: [
        { key: iface, name: 'iface', kind: 'method', startLine: 0, endLine: 0 },
        { key: caller, name: 'caller', kind: 'function', startLine: 0, endLine: 0 },
        { key: concrete, name: 'concrete', kind: 'method', startLine: 0, endLine: 0 },
      ],
      edges: [
        { kind: 'call', file: callerFile, source: caller, target: { kind: 'symbol', key: iface },
          data: { targetName: 'iface', line: 0, method: 'scip_definition' } },
        { kind: 'dispatch', interfaceMethod: iface, concreteMethod: concrete,
          data: { concreteName: 'concrete', concreteDefUri: null, concreteDefPath: null, concreteDefLine: null, concreteDefChar: null } },
      ],
    });
    expect(db.prepare("SELECT COUNT(*) AS count FROM symbol_refs WHERE call_kind = 'virtual_dispatch'").get())
      .toEqual({ count: 1 });

    store.removeFile(concreteFile);
    expect(db.prepare("SELECT COUNT(*) AS count FROM symbol_refs WHERE call_kind = 'virtual_dispatch'").get())
      .toEqual({ count: 0 });
  });

  it('does not bind the first provider candidate when ambiguity is present in one batch', () => {
    const a = key('a.ts');
    const b = key('b.ts');
    const caller = local(a, 'caller');
    const child = local(a, 'child', 'method', 1, 0);
    const global = provider(undefined, 'duplicate');
    const store = createFactStore(db, 'baseline', 1, { rootDir: dir, branch: 'main' });
    store.apply({
      files: [{ file: a, language: 'typescript', source: 'a' }, { file: b, language: 'typescript', source: 'b' }],
      symbols: [
        { key: caller, name: 'caller', kind: 'function', startLine: 0, endLine: 0 },
        { key: child, name: 'child', kind: 'method', startLine: 1, endLine: 1, parent: global },
        { key: provider(a, 'duplicate'), name: 'first', kind: 'function', startLine: 2, endLine: 2 },
        { key: provider(b, 'duplicate'), name: 'second', kind: 'function', startLine: 0, endLine: 0 },
      ],
      edges: [{ kind: 'call', file: a, source: caller, target: { kind: 'symbol', key: global },
        data: { targetName: 'duplicate', line: 0, method: 'scip_definition' } }],
    });
    expect(store.symbolId(global)).toBeUndefined();
    expect(db.prepare('SELECT callee_id, resolution_method FROM symbol_refs').get()).toEqual({ callee_id: null, resolution_method: 'unresolved' });
    expect(db.prepare('SELECT parent_symbol_id FROM symbols WHERE name = ?').get('child')).toEqual({ parent_symbol_id: null });
  });

  it('queues unresolved provider import targets and revisits them when registrations become unique or ambiguous', () => {
    const a = key('a.ts');
    const b = key('b.ts');
    const caller = key('caller.ts');
    const store = createFactStore(db, 'baseline', 1, { rootDir: dir, branch: 'main' });
    store.apply({
      files: [{ file: a, language: 'typescript', source: 'a' }, { file: b, language: 'typescript', source: 'b' },
        { file: caller, language: 'typescript', source: 'caller' }],
      imports: [
        { file: caller, raw: 'global', target: { kind: 'symbol', key: provider(undefined, 'duplicate') }, method: 'scip_definition' },
        { file: caller, raw: 'scoped', target: { kind: 'symbol', key: provider(b, 'later') }, method: 'scip_definition' },
      ],
    });
    expect(db.prepare('SELECT raw_import, resolved_id, resolution_method FROM file_imports ORDER BY id').all()).toEqual([
      { raw_import: 'global', resolved_id: null, resolution_method: 'unresolved' },
      { raw_import: 'scoped', resolved_id: null, resolution_method: 'unresolved' },
    ]);
    store.apply({ symbols: [{ key: provider(a, 'duplicate'), name: 'first', kind: 'function', startLine: 0, endLine: 0 }] });
    expect(db.prepare("SELECT resolved_id, resolution_method FROM file_imports WHERE raw_import = 'global'").get())
      .toEqual({ resolved_id: store.fileId(a), resolution_method: 'scip_definition' });
    store.apply({ symbols: [{ key: provider(b, 'duplicate'), name: 'second', kind: 'function', startLine: 0, endLine: 0 },
      { key: provider(b, 'later'), name: 'later', kind: 'function', startLine: 1, endLine: 1 }] });
    expect(db.prepare("SELECT resolved_id, resolution_method FROM file_imports WHERE raw_import = 'global'").get())
      .toEqual({ resolved_id: null, resolution_method: 'unresolved' });
    expect(db.prepare("SELECT resolved_id, resolution_method FROM file_imports WHERE raw_import = 'scoped'").get())
      .toEqual({ resolved_id: store.fileId(b), resolution_method: 'scip_definition' });
  });

  it('rejects foreign branch keys across logical writes and lookups', () => {
    const foreign = key('foreign.ts', 'feature');
    const localForeign = local(foreign, 'foreign');
    const main = key('main.ts');
    const store = createFactStore(db, 'baseline', 1, { rootDir: dir, branch: 'main' });
    expect(() => store.apply({ files: [{ file: main, language: 'typescript', source: 'main' },
      { file: foreign, language: 'typescript', source: 'foreign' }] })).toThrow('branch mismatch');
    expect(db.prepare('SELECT COUNT(*) AS count FROM files').get()).toEqual({ count: 0 });
    expect(() => store.removeFile(foreign)).toThrow('branch mismatch');
    expect(() => store.fileId(foreign)).toThrow('branch mismatch');
    expect(() => store.symbolId(localForeign)).toThrow('branch mismatch');
    expect(() => store.apply({ symbols: [{ key: localForeign, name: 'foreign', kind: 'function', startLine: 0, endLine: 0 }] }))
      .toThrow('branch mismatch');
    expect(() => store.effectiveUnits('feature', dir, [])).toThrow('branch mismatch');
  });

  it('canonicalizes enrichment paths through the repository root and rejects escapes', () => {
    const root = join(dir, 'repo');
    const alias = join(dir, 'alias');
    mkdirSync(root);
    symlinkSync(root, alias, 'dir');
    writeFileSync(join(root, 'real.ts'), 'real');
    symlinkSync(join(root, 'real.ts'), join(root, 'link.ts'));
    const file = fileKey('main', repoPath(alias, 'real.ts'));
    const symbol = local(file, 'symbol');
    const store = createFactStore(db, 'baseline', 1, { rootDir: alias, branch: 'main' });
    store.apply({ files: [{ file, language: 'typescript', source: 'real' }],
      symbols: [{ key: symbol, name: 'symbol', kind: 'function', startLine: 0, endLine: 0 }],
      edges: [{ kind: 'call', file, source: symbol, target: { kind: 'external', name: 'external' },
        data: { targetName: 'external', line: 0 } }],
      enrichments: [
        { key: symbol, data: { definition: { path: 'link.ts' as FileKey['path'] } } },
        { key: { file, kind: 'call', position: { line: 0, character: 0 }, occurrence: 0 },
          data: { definition: { path: join(alias, 'link.ts') as FileKey['path'] } } },
      ],
    });
    expect(db.prepare('SELECT definition_path FROM symbols').get()).toEqual({ definition_path: join(root, 'real.ts') });
    expect(db.prepare('SELECT definition_path FROM symbol_refs').get()).toEqual({ definition_path: join(root, 'real.ts') });
    expect(() => store.apply({ enrichments: [{ key: symbol, data: { definition: { path: '../outside.ts' as FileKey['path'] } } }] }))
      .toThrow('escapes repository root');
  });

  it('owns replacement, deletion, stale logical IDs, and recreation without touching unchanged callers', () => {
    const targetFile = key('target.ts');
    const callerFile = key('caller.ts');
    const targetKey = local(targetFile, 'targetFn');
    const callerKey = local(callerFile, 'caller');
    const baseline = createFactStore(db, 'baseline', 1, { rootDir: dir, branch: 'main' });
    baseline.apply({
      files: [{ file: targetFile, language: 'typescript', source: 'old' }, { file: callerFile, language: 'typescript', source: 'caller' }],
      symbols: [
        { key: targetKey, name: 'targetFn', kind: 'function', startLine: 0, endLine: 0, selectionLine: 0, selectionCharacter: 0 },
        { key: callerKey, name: 'caller', kind: 'function', startLine: 0, endLine: 0 },
      ],
      edges: [{ kind: 'call', file: callerFile, source: callerKey, target: { kind: 'symbol', key: targetKey },
        data: { targetName: 'targetFn', line: 0, method: 'scip_definition', definitionPath: targetFile.path, definitionLine: 0, definitionCharacter: 0 } }],
      imports: [{ file: callerFile, raw: './target', target: { kind: 'file', key: targetFile }, method: 'filesystem_exact' }],
    });
    db.prepare("INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)").run();
    const oldFile = baseline.fileId(targetFile)!;
    const oldSymbol = baseline.symbolId(targetKey)!;
    const callerId = baseline.fileId(callerFile)!;
    const delta = new OverlayDelta([join(dir, 'target.ts')]);
    const overlay = createFactStore(db, 'overlay', 0, {
      rootDir: dir, branch: 'main', staleSymbolIds: (id) => delta.stale([id]),
      staleSymbols: ({ id, key }) => delta.staleSymbol(id, key),
    });

    overlay.apply({ files: [{ file: targetFile, language: 'typescript', source: 'new' }] });
    overlay.reconcileTargets();
    const replacement = overlay.fileId(targetFile)!;
    expect(replacement).not.toBe(oldFile);
    expect(delta.staleSymbolIds).toEqual(new Set([oldSymbol]));
    expect(delta.staleSymbols).toEqual([targetKey]);
    expect(db.prepare('SELECT id FROM symbols WHERE id = ?').get(oldSymbol)).toBeDefined();
    expect(db.prepare('SELECT callee_id, resolution_method FROM symbol_refs').get()).toEqual({ callee_id: null, resolution_method: 'unresolved' });
    expect(db.prepare('SELECT resolved_id FROM file_imports').get()).toEqual({ resolved_id: replacement });
    expect(db.prepare('SELECT id FROM effective_files WHERE path = ?').get(join(dir, 'caller.ts'))).toEqual({ id: callerId });

    overlay.apply({ symbols: [{ key: targetKey, name: 'targetFn', kind: 'function', startLine: 0, endLine: 0, selectionLine: 0, selectionCharacter: 0 }] });
    resolveSymbolEdges(db, { overlayOnly: true, branch: 'main' });
    const replacementSymbol = overlay.symbolId(targetKey)!;
    expect(db.prepare('SELECT callee_id FROM symbol_refs').get()).toEqual({ callee_id: replacementSymbol });

    overlay.removeFile(targetFile);
    overlay.reconcileTargets();
    resolveSymbolEdges(db, { overlayOnly: true, branch: 'main' });
    expect(overlay.effectiveFile(targetFile)).toBeUndefined();
    expect(db.prepare('SELECT callee_id, resolution_method FROM symbol_refs').get()).toEqual({ callee_id: null, resolution_method: 'overlay_stale' });
    expect(db.prepare('SELECT resolved_id, resolution_method FROM file_imports').get()).toEqual({ resolved_id: null, resolution_method: 'overlay_stale' });
    expect(db.prepare('SELECT COUNT(*) AS count FROM dirty_files WHERE path = ?').get(join(dir, 'target.ts'))).toEqual({ count: 1 });

    overlay.apply({ files: [{ file: targetFile, language: 'typescript', source: 'restored' }],
      symbols: [{ key: targetKey, name: 'targetFn', kind: 'function', startLine: 0, endLine: 0, selectionLine: 0, selectionCharacter: 0 }] });
    overlay.reconcileTargets();
    resolveSymbolEdges(db, { overlayOnly: true, branch: 'main' });
    const restored = overlay.symbolId(targetKey)!;
    expect(restored).not.toBe(replacementSymbol);
    expect(db.prepare('SELECT callee_id, resolution_method FROM symbol_refs').get()).toEqual({ callee_id: restored, resolution_method: 'lsp_definition' });
    expect(delta.staleSymbolIds).toEqual(new Set([oldSymbol, replacementSymbol]));
  });

  it('uses canonical symlink paths for stage replacement, deletion, and recreation', async () => {
    const root = join(dir, 'repo');
    const alias = join(dir, 'alias');
    mkdirSync(root);
    symlinkSync(root, alias, 'dir');
    const target = join(root, 'target.ts');
    const aliasTarget = join(alias, 'target.ts');
    writeFileSync(target, 'old');
    const context = (layer: 'baseline' | 'overlay', changedFiles: string[] = []) => {
      const ctx = testPipelineContext({
        db, dbPath: ':memory:', walkerConfig: { rootDir: alias, branch: 'main', includeGlobs: ['**/*.ts'] },
        lsp: null, scip: null, embedder: null, history: false, sourceCache: new Map(),
        log: new LoreLogger({ level: LogLevel.SILENT }), branch: 'main', layer, generation: layer === 'baseline' ? 1 : 0,
      });
      if (layer === 'overlay') ctx.run = createIndexRun('main', { kind: 'overlay', changedFiles });
      return ctx;
    };
    await new FileDiscoveryStage().execute(context('baseline'), 'build');
    db.prepare("INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)").run();
    writeFileSync(target, 'new');
    const replacement = context('overlay', [aliasTarget]);
    await new FileDiscoveryStage().execute(replacement, 'update');
    expect(replacement.run.scope.files[0]).toMatchObject({ path: target, key: { branch: 'main', path: 'target.ts' } });
    expect(replacement.run.kind === 'overlay' && [...replacement.run.delta.changedPaths]).toEqual([target]);
    expect(db.prepare("SELECT path, source FROM files WHERE layer = 'overlay'").get()).toEqual({ path: target, source: 'new' });
    unlinkSync(target);
    const deletion = context('overlay', [aliasTarget]);
    await new FileDiscoveryStage().execute(deletion, 'update');
    expect(deletion.run.kind === 'overlay' && [...deletion.run.delta.affectedPaths]).toEqual([target]);
    expect(db.prepare('SELECT id FROM effective_files WHERE path = ?').get(target)).toBeUndefined();
    writeFileSync(target, 'restored');
    const recreation = context('overlay', [aliasTarget]);
    await new FileDiscoveryStage().execute(recreation, 'update');
    expect(db.prepare('SELECT path, source FROM effective_files WHERE path = ?').get(target)).toEqual({ path: target, source: 'restored' });
  });

});
