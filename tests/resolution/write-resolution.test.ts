import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Database } from '../../src/db/schema.js';
import { WriteResolutionService } from '../../src/resolution/call-graph.js';

let db: Database.Database;

function file(path: string, options: { language?: string; source?: string; layer?: 'baseline' | 'overlay'; generation?: number } = {}): number {
  const { language = 'typescript', source = '', layer = 'baseline', generation = 1 } = options;
  return Number(db.prepare(
    "INSERT INTO files (path, branch, language, source, layer, generation) VALUES (?, 'main', ?, ?, ?, ?)",
  ).run(path, language, source, layer, generation).lastInsertRowid);
}

function symbol(fileId: number, name: string, layer: 'baseline' | 'overlay' = 'baseline', generation = 1): number {
  return Number(db.prepare(
    'INSERT INTO symbols (file_id, name, kind, start_line, end_line, layer, generation) VALUES (?, ?, ?, 0, 0, ?, ?)',
  ).run(fileId, name, 'function', layer, generation).lastInsertRowid);
}

function importRow(fileId: number, raw: string, target: number | null = null, method = 'unresolved'): number {
  return Number(db.prepare(
    "INSERT INTO file_imports (file_id, raw_import, resolved_id, resolution_method, layer, generation) VALUES (?, ?, ?, ?, 'baseline', 1)",
  ).run(fileId, raw, target, method).lastInsertRowid);
}

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)").run();
});

afterEach(() => db.close());

describe('WriteResolutionService', () => {
  it('preserves import precedence and writes literal includes through its fact port', () => {
    const a = file('/repo/src/a.ts');
    const b = file('/repo/src/b.ts');
    const c = file('/repo/src/main.c', {
      language: 'c',
      source: '#include "config.h"\n#include "generated.h"\n#include <stdio.h>',
    });
    file('/repo/other/config.h', { language: 'c' });
    const selected = file('/repo/include/config.h', { language: 'c' });
    const exact = importRow(a, './b');
    const stale = importRow(a, './b', null, 'overlay_stale');
    const external = importRow(a, 'external-package');
    const scip = importRow(a, 'provided-by-scip', b, 'scip_definition');
    const compilePaths = {};
    const writeImport = vi.fn((fileId: number, raw: string) => {
      db.prepare("INSERT INTO file_imports (file_id, raw_import, layer, generation) VALUES (?, ?, 'baseline', 1)").run(fileId, raw);
    });
    const getCompilationIncludePaths = vi.fn(() => [compilePaths]);
    const includePathsForFile = vi.fn(() => ['/repo/include']);

    new WriteResolutionService(db).resolveImports({
      branch: 'main', layer: 'baseline', generation: 1, rootDir: '/repo', paths: [],
      getCompilationIncludePaths, includePathsForFile, writeImport, checkpoint: vi.fn(),
    });

    expect(db.prepare('SELECT resolved_id, resolution_method FROM file_imports WHERE id = ?').get(exact))
      .toEqual({ resolved_id: b, resolution_method: 'filesystem_exact' });
    expect(db.prepare('SELECT resolved_id, resolution_method FROM file_imports WHERE id = ?').get(stale))
      .toEqual({ resolved_id: b, resolution_method: 'filesystem_exact' });
    expect(db.prepare('SELECT resolved_id, resolution_method FROM file_imports WHERE id = ?').get(external))
      .toEqual({ resolved_id: null, resolution_method: 'external_dependency' });
    expect(db.prepare('SELECT resolved_id, resolution_method FROM file_imports WHERE id = ?').get(scip))
      .toEqual({ resolved_id: b, resolution_method: 'scip_definition' });
    expect(db.prepare('SELECT raw_import, resolved_id, resolution_method FROM file_imports WHERE file_id = ? ORDER BY raw_import').all(c))
      .toEqual([
        { raw_import: '<stdio.h>', resolved_id: null, resolution_method: 'external_dependency' },
        { raw_import: 'config.h', resolved_id: selected, resolution_method: 'compilation_database' },
        { raw_import: 'generated.h', resolved_id: null, resolution_method: 'unresolved' },
      ]);
    expect(writeImport).toHaveBeenCalledWith(c, 'config.h');
    expect(getCompilationIncludePaths).toHaveBeenCalled();
    expect(includePathsForFile).toHaveBeenCalledWith(compilePaths, '/repo/src/main.c');
  });

  it('reconciles effective symbol targets without overwriting provider provenance', () => {
    const a = file('/repo/src/a.ts');
    const b = file('/repo/src/b.ts');
    const caller = symbol(a, 'caller');
    const old = symbol(b, 'target');
    db.prepare(
      "INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, resolution_method, definition_path, definition_line, layer, generation) VALUES (?, ?, ?, 'target', 0, 'scip_definition', '/repo/src/b.ts', 0, 'baseline', 1)",
    ).run(caller, a, old);
    const stable = symbol(a, 'stable');
    db.prepare(
      "INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, resolution_method, layer, generation) VALUES (?, ?, ?, 'stable', 1, 'scip_definition', 'baseline', 1)",
    ).run(caller, a, stable);

    const replacement = file('/repo/src/b.ts', { layer: 'overlay', generation: 0 });
    const target = symbol(replacement, 'target', 'overlay', 0);
    db.prepare("INSERT INTO dirty_files (path, branch, overlay_gen) VALUES ('/repo/src/b.ts', 'main', 0)").run();
    new WriteResolutionService(db).resolveSymbols({ branch: 'main', overlayOnly: true });

    expect(db.prepare('SELECT callee_id, resolution_method FROM symbol_refs WHERE call_line = 0').get())
      .toEqual({ callee_id: target, resolution_method: 'lsp_definition' });
    expect(db.prepare('SELECT callee_id, resolution_method FROM symbol_refs WHERE call_line = 1').get())
      .toEqual({ callee_id: stable, resolution_method: 'scip_definition' });
  });

  it('runs target reconciliation through an injected transaction', () => {
    const a = file('/repo/src/a.ts');
    file('/repo/src/b.ts');
    const caller = symbol(a, 'caller');
    db.prepare(
      "INSERT INTO symbol_refs (caller_id, file_id, callee_name, call_line, resolution_method, definition_path, layer, generation) VALUES (?, ?, 'target', 0, 'overlay_stale', '/repo/src/b.ts', 'baseline', 1)",
    ).run(caller, a);
    const calls = vi.fn();
    const transaction = <T>(work: () => T): T => {
      calls();
      return db.transaction(() => {
        expect(db.inTransaction).toBe(true);
        return work();
      })();
    };

    const result = new WriteResolutionService(db, transaction).reconcileTargets('main');

    expect(calls).toHaveBeenCalledOnce();
    expect(result.symbolRefsRequeued).toBe(1);
    expect(db.prepare('SELECT resolution_method FROM symbol_refs').get()).toEqual({ resolution_method: 'unresolved' });
  });

  it('uses a database transaction for target reconciliation when none is injected', () => {
    const a = file('/repo/src/a.ts');
    file('/repo/src/b.ts');
    const caller = symbol(a, 'caller');
    db.prepare(
      "INSERT INTO symbol_refs (caller_id, file_id, callee_name, call_line, resolution_method, definition_path, layer, generation) VALUES (?, ?, 'target', 0, 'overlay_stale', '/repo/src/b.ts', 'baseline', 1)",
    ).run(caller, a);
    const transaction = vi.spyOn(db, 'transaction');

    const result = new WriteResolutionService(db).reconcileTargets('main');

    expect(transaction).toHaveBeenCalledOnce();
    expect(result.symbolRefsRequeued).toBe(1);
    expect(db.prepare('SELECT resolution_method FROM symbol_refs').get()).toEqual({ resolution_method: 'unresolved' });
  });
});
