import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openDb } from '../../src/db/schema.js';
import type { Database } from '../../src/db/schema.js';
import {
  normalizeTypeName,
  extractBareName,
  resolveSymbolEdges,
} from '../../src/resolution/call-graph.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function insertProjectUnit(db: Database.Database, opts: {
  unitKey: string;
  rootPath: string;
  ecosystem: string;
  branch?: string;
  layer?: string;
}): number {
  const branch = opts.branch ?? '';
  if ((opts.layer ?? 'baseline') === 'baseline') {
    db.prepare(
      'INSERT OR IGNORE INTO baseline_generations (branch, generation) VALUES (?, 0)',
    ).run(branch);
  }
  return db.prepare(
    `INSERT INTO project_units (unit_key, branch, root_path, ecosystem, layer) VALUES (?, ?, ?, ?, ?)`,
  ).run(opts.unitKey, branch, opts.rootPath, opts.ecosystem, opts.layer ?? 'baseline').lastInsertRowid as number;
}

function insertFile(db: Database.Database, opts: {
  path: string;
  language?: string;
  branch?: string;
  layer?: string;
  unitId?: number | null;
}): number {
  const branch = opts.branch ?? '';
  if ((opts.layer ?? 'baseline') === 'baseline') {
    db.prepare(
      'INSERT OR IGNORE INTO baseline_generations (branch, generation) VALUES (?, 0)',
    ).run(branch);
  }
  return db.prepare(
    `INSERT INTO files (path, language, branch, layer, unit_id) VALUES (?, ?, ?, ?, ?)`,
  ).run(opts.path, opts.language ?? 'typescript', branch, opts.layer ?? 'baseline', opts.unitId ?? null).lastInsertRowid as number;
}

function insertSymbol(db: Database.Database, opts: {
  fileId: number; name: string; kind?: string; startLine?: number; endLine?: number; layer?: string;
  startCharacter?: number | null; endCharacter?: number | null;
  selectionLine?: number | null; selectionCharacter?: number | null;
}): number {
  return db.prepare(
    `INSERT INTO symbols (
       file_id, name, kind, start_line, start_character, end_line, end_character,
       selection_line, selection_character, layer
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    opts.fileId,
    opts.name,
    opts.kind ?? 'function',
    opts.startLine ?? 1,
    opts.startCharacter ?? null,
    opts.endLine ?? 10,
    opts.endCharacter ?? null,
    opts.selectionLine ?? null,
    opts.selectionCharacter ?? null,
    opts.layer ?? 'baseline',
  ).lastInsertRowid as number;
}

function insertSymbolRef(db: Database.Database, opts: {
  callerId: number; fileId: number; calleeName: string; callLine?: number;
  calleeId?: number | null; resolutionMethod?: string; layer?: string;
  definitionPath?: string | null; definitionLine?: number | null;
  definitionCharacter?: number | null;
}): number {
  return db.prepare(
    `INSERT INTO symbol_refs (caller_id, file_id, callee_name, call_line, callee_id, resolution_method, layer, definition_path, definition_line, definition_character)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    opts.callerId, opts.fileId, opts.calleeName, opts.callLine ?? 5,
    opts.calleeId ?? null, opts.resolutionMethod ?? 'unresolved', opts.layer ?? 'baseline',
    opts.definitionPath ?? null, opts.definitionLine ?? null, opts.definitionCharacter ?? null,
  ).lastInsertRowid as number;
}

function insertTypeRef(db: Database.Database, opts: {
  fileId: number; symbolId: number | null; typeName: string; typeNameBare: string;
  refLine?: number; typeId?: number | null; resolutionMethod?: string; layer?: string;
  definitionPath?: string | null; definitionLine?: number | null;
}): number {
  return db.prepare(
    `INSERT INTO type_refs (file_id, symbol_id, type_name, type_name_bare, ref_line, type_id, resolution_method, layer, definition_path, definition_line)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    opts.fileId, opts.symbolId, opts.typeName, opts.typeNameBare,
    opts.refLine ?? 3, opts.typeId ?? null, opts.resolutionMethod ?? 'unresolved',
    opts.layer ?? 'baseline', opts.definitionPath ?? null, opts.definitionLine ?? null,
  ).lastInsertRowid as number;
}

// ─── normalizeTypeName ────────────────────────────────────────────────────────

describe('normalizeTypeName', () => {
  it('returns bare name from simple identifier', () => {
    expect(normalizeTypeName('MyClass')).toBe('MyClass');
  });

  it('strips const/volatile qualifiers', () => {
    expect(normalizeTypeName('const int')).toBe('int');
    expect(normalizeTypeName('volatile double')).toBe('double');
  });

  it('strips struct/enum/union/class keywords', () => {
    expect(normalizeTypeName('struct Node')).toBe('Node');
    expect(normalizeTypeName('enum Color')).toBe('Color');
    expect(normalizeTypeName('class Widget')).toBe('Widget');
    expect(normalizeTypeName('union Data')).toBe('Data');
  });

  it('strips generics (angle brackets)', () => {
    expect(normalizeTypeName('List<String>')).toBe('List');
    expect(normalizeTypeName('Map<String, Integer>')).toBe('Map');
    expect(normalizeTypeName('std::vector<int>')).toBe('vector');
  });

  it('takes last segment after :: or .', () => {
    expect(normalizeTypeName('std::string')).toBe('string');
    expect(normalizeTypeName('com.example.MyClass')).toBe('MyClass');
    expect(normalizeTypeName('a::b::c')).toBe('c');
  });

  it('strips pointer/reference suffixes', () => {
    expect(normalizeTypeName('int*')).toBe('int');
    expect(normalizeTypeName('Node&')).toBe('Node');
    expect(normalizeTypeName('int[]')).toBe('int');
  });

  it('strips nullable suffix', () => {
    expect(normalizeTypeName('String?')).toBe('String');
  });

  it('strips Rust reference/lifetime syntax', () => {
    expect(normalizeTypeName("&'a str")).toBe('str');
    expect(normalizeTypeName('&mut Vec')).toBe('Vec');
    expect(normalizeTypeName('&str')).toBe('str');
  });

  it('returns empty for function pointer syntax', () => {
    expect(normalizeTypeName('void (*)(int)')).toBe('');
  });

  it('handles combined qualifiers', () => {
    expect(normalizeTypeName('const struct Node*')).toBe('Node');
  });

  it('trims whitespace', () => {
    expect(normalizeTypeName('  int  ')).toBe('int');
  });
});

// ─── extractBareName ──────────────────────────────────────────────────────────

describe('extractBareName', () => {
  it('returns the name unchanged when no dot', () => {
    expect(extractBareName('simpleName')).toBe('simpleName');
  });

  it('extracts last segment after dot', () => {
    expect(extractBareName('db.prepare')).toBe('prepare');
    expect(extractBareName('JSON.stringify')).toBe('stringify');
    expect(extractBareName('Math.max')).toBe('max');
  });

  it('handles chained member access', () => {
    expect(extractBareName('node.namedChildren.find')).toBe('find');
  });

  it('handles multiline callee', () => {
    expect(extractBareName('db\n    .prepare')).toBe('prepare');
  });
});

// ─── resolveSymbolEdges ───────────────────────────────────────────────────────

describe('resolveSymbolEdges', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = openDb(':memory:');
  });

  afterEach(() => {
    db?.close();
  });

  it('resolves by containment (lsp_definition) when definition_path/line match', () => {
    const fid = insertFile(db, { path: 'src/foo.ts' });
    const targetSym = insertSymbol(db, { fileId: fid, name: 'targetFn', startLine: 10, endLine: 20 });
    const callerSym = insertSymbol(db, { fileId: fid, name: 'callerFn', startLine: 25, endLine: 35 });

    insertSymbolRef(db, {
      callerId: callerSym, fileId: fid, calleeName: 'targetFn',
      definitionPath: 'src/foo.ts', definitionLine: 15,
    });

    resolveSymbolEdges(db);

    const ref = db.prepare('SELECT callee_id, resolution_method FROM symbol_refs WHERE caller_id = ?').get(callerSym) as any;
    expect(ref.callee_id).toBe(targetSym);
    expect(ref.resolution_method).toBe('lsp_definition');
  });

  it('uses an exact selection character to resolve same-line C++ overloads', () => {
    const targetFile = insertFile(db, { path: 'src/overloads.cpp', language: 'cpp' });
    const firstOverload = insertSymbol(db, {
      fileId: targetFile,
      name: 'convert',
      startLine: 4,
      startCharacter: 0,
      endLine: 4,
      endCharacter: 24,
      selectionLine: 4,
      selectionCharacter: 4,
    });
    const secondOverload = insertSymbol(db, {
      fileId: targetFile,
      name: 'convert',
      startLine: 4,
      startCharacter: 26,
      endLine: 4,
      endCharacter: 55,
      selectionLine: 4,
      selectionCharacter: 30,
    });
    const callerFile = insertFile(db, { path: 'src/main.cpp', language: 'cpp' });
    const caller = insertSymbol(db, { fileId: callerFile, name: 'main' });
    insertSymbolRef(db, {
      callerId: caller,
      fileId: callerFile,
      calleeName: 'convert',
      definitionPath: 'src/overloads.cpp',
      definitionLine: 4,
      definitionCharacter: 30,
    });

    resolveSymbolEdges(db);

    const ref = db.prepare(
      'SELECT callee_id, resolution_method FROM symbol_refs WHERE caller_id = ?',
    ).get(caller) as { callee_id: number; resolution_method: string };
    expect(ref.callee_id).toBe(secondOverload);
    expect(ref.callee_id).not.toBe(firstOverload);
    expect(ref.resolution_method).toBe('lsp_definition');
  });

  it('does not resolve a call to a differently named containing macro', () => {
    const fid = insertFile(db, { path: 'src/macros.h' });
    insertSymbol(db, { fileId: fid, name: 'CHECK', kind: 'macro', startLine: 10, endLine: 20 });
    const callerSym = insertSymbol(db, { fileId: fid, name: 'callerFn', startLine: 25, endLine: 35 });

    insertSymbolRef(db, {
      callerId: callerSym, fileId: fid, calleeName: 'fprintf',
      definitionPath: 'src/macros.h', definitionLine: 15,
    });

    resolveSymbolEdges(db);

    const ref = db.prepare('SELECT callee_id, resolution_method FROM symbol_refs WHERE caller_id = ?').get(callerSym) as any;
    expect(ref.callee_id).toBeNull();
    expect(ref.resolution_method).toBe('unresolved');
  });

  it('marks external_definition when definition_path not in files', () => {
    const fid = insertFile(db, { path: 'src/foo.ts' });
    const callerSym = insertSymbol(db, { fileId: fid, name: 'callerFn' });

    insertSymbolRef(db, {
      callerId: callerSym, fileId: fid, calleeName: 'externalFn',
      definitionPath: 'node_modules/lib/index.ts', definitionLine: 5,
    });

    resolveSymbolEdges(db);

    const ref = db.prepare('SELECT resolution_method FROM symbol_refs WHERE caller_id = ?').get(callerSym) as any;
    expect(ref.resolution_method).toBe('external_definition');
  });

  it('resolves by name_same_file when exactly one match in same file', () => {
    const fid = insertFile(db, { path: 'src/foo.ts' });
    const targetSym = insertSymbol(db, { fileId: fid, name: 'helperFn', startLine: 1, endLine: 5 });
    const callerSym = insertSymbol(db, { fileId: fid, name: 'mainFn', startLine: 10, endLine: 20 });

    insertSymbolRef(db, {
      callerId: callerSym, fileId: fid, calleeName: 'helperFn',
    });

    resolveSymbolEdges(db);

    const ref = db.prepare('SELECT callee_id, resolution_method FROM symbol_refs WHERE caller_id = ?').get(callerSym) as any;
    expect(ref.callee_id).toBe(targetSym);
    expect(ref.resolution_method).toBe('name_same_file');
  });

  it('resolves by name_unique when exactly one match globally', () => {
    const fid1 = insertFile(db, { path: 'src/a.ts' });
    const fid2 = insertFile(db, { path: 'src/b.ts' });
    const targetSym = insertSymbol(db, { fileId: fid2, name: 'uniqueHelper' });
    const callerSym = insertSymbol(db, { fileId: fid1, name: 'callerFn' });

    insertSymbolRef(db, {
      callerId: callerSym, fileId: fid1, calleeName: 'uniqueHelper',
    });

    resolveSymbolEdges(db);

    const ref = db.prepare('SELECT callee_id, resolution_method FROM symbol_refs WHERE caller_id = ?').get(callerSym) as any;
    expect(ref.callee_id).toBe(targetSym);
    expect(ref.resolution_method).toBe('name_unique');
  });

  it('leaves unresolved when multiple cross-file candidates exist', () => {
    const fid1 = insertFile(db, { path: 'src/a.ts' });
    const fid2 = insertFile(db, { path: 'src/b.ts' });
    const fid3 = insertFile(db, { path: 'src/c.ts' });
    insertSymbol(db, { fileId: fid2, name: 'ambiguousFn' });
    insertSymbol(db, { fileId: fid3, name: 'ambiguousFn' });
    const callerSym = insertSymbol(db, { fileId: fid1, name: 'callerFn' });

    insertSymbolRef(db, {
      callerId: callerSym, fileId: fid1, calleeName: 'ambiguousFn',
    });

    resolveSymbolEdges(db);

    const ref = db.prepare('SELECT callee_id, resolution_method FROM symbol_refs WHERE caller_id = ?').get(callerSym) as any;
    expect(ref.callee_id).toBeNull();
  });

  it('resolves by name_single_file when multiple matches but all in same target file', () => {
    const fid1 = insertFile(db, { path: 'src/a.ts' });
    const fid2 = insertFile(db, { path: 'src/b.ts' });
    // Two overloads in same file
    const sym1 = insertSymbol(db, { fileId: fid2, name: 'overloaded', startLine: 1, endLine: 5 });
    insertSymbol(db, { fileId: fid2, name: 'overloaded', startLine: 10, endLine: 15 });
    const callerSym = insertSymbol(db, { fileId: fid1, name: 'callerFn' });

    insertSymbolRef(db, {
      callerId: callerSym, fileId: fid1, calleeName: 'overloaded',
    });

    resolveSymbolEdges(db);

    const ref = db.prepare('SELECT callee_id, resolution_method FROM symbol_refs WHERE caller_id = ?').get(callerSym) as any;
    expect(ref.callee_id).toBe(sym1);
    expect(ref.resolution_method).toBe('name_single_file');
  });

  it('excludes macro/constant/enum_member from cross-file name_unique', () => {
    const fid1 = insertFile(db, { path: 'src/a.ts' });
    const fid2 = insertFile(db, { path: 'src/b.ts' });
    insertSymbol(db, { fileId: fid2, name: 'MAX', kind: 'constant' });
    const callerSym = insertSymbol(db, { fileId: fid1, name: 'callerFn' });

    insertSymbolRef(db, {
      callerId: callerSym, fileId: fid1, calleeName: 'MAX',
    });

    resolveSymbolEdges(db);

    const ref = db.prepare('SELECT callee_id, resolution_method FROM symbol_refs WHERE caller_id = ?').get(callerSym) as any;
    expect(ref.callee_id).toBeNull();
  });

  it('resolves type_refs by containment', () => {
    const fid = insertFile(db, { path: 'src/types.ts' });
    const targetSym = insertSymbol(db, { fileId: fid, name: 'MyInterface', kind: 'interface', startLine: 1, endLine: 10 });
    const usingSym = insertSymbol(db, { fileId: fid, name: 'MyClass', kind: 'class', startLine: 15, endLine: 30 });

    insertTypeRef(db, {
      fileId: fid, symbolId: usingSym, typeName: 'MyInterface', typeNameBare: 'MyInterface',
      definitionPath: 'src/types.ts', definitionLine: 5,
    });

    resolveSymbolEdges(db);

    const ref = db.prepare('SELECT type_id, resolution_method FROM type_refs WHERE symbol_id = ?').get(usingSym) as any;
    expect(ref.type_id).toBe(targetSym);
    expect(ref.resolution_method).toBe('lsp_definition');
  });

  it('resolves type_refs by bare name fallback', () => {
    const fid1 = insertFile(db, { path: 'src/a.ts' });
    const fid2 = insertFile(db, { path: 'src/b.ts' });
    const targetSym = insertSymbol(db, { fileId: fid2, name: 'Widget', kind: 'class' });
    const usingSym = insertSymbol(db, { fileId: fid1, name: 'Consumer', kind: 'function' });

    insertTypeRef(db, {
      fileId: fid1, symbolId: usingSym, typeName: 'com.example.Widget', typeNameBare: 'Widget',
    });

    resolveSymbolEdges(db);

    const ref = db.prepare('SELECT type_id, resolution_method FROM type_refs WHERE symbol_id = ?').get(usingSym) as any;
    expect(ref.type_id).toBe(targetSym);
    expect(ref.resolution_method).toBe('name_unique');
  });

  it('repairs effective baseline callers as well as overlay rows during an overlay update', () => {
    const fid = insertFile(db, { path: 'src/foo.ts', layer: 'baseline' });
    const fidOverlay = insertFile(db, { path: 'src/bar.ts', layer: 'overlay' });
    const targetSym = insertSymbol(db, { fileId: fidOverlay, name: 'overlayFn' });
    const callerBaseline = insertSymbol(db, { fileId: fid, name: 'baselineCaller' });
    const callerOverlay = insertSymbol(db, { fileId: fidOverlay, name: 'overlayCaller' });
    db.prepare(
      "INSERT INTO dirty_files (path, branch, overlay_gen) VALUES ('src/bar.ts', '', 0)",
    ).run();

    // Baseline ref
    insertSymbolRef(db, {
      callerId: callerBaseline, fileId: fid, calleeName: 'overlayFn', layer: 'baseline',
    });
    // Overlay ref
    insertSymbolRef(db, {
      callerId: callerOverlay, fileId: fidOverlay, calleeName: 'overlayFn', layer: 'overlay',
    });

    resolveSymbolEdges(db, { overlayOnly: true });

    // Overlay ref should be resolved
    const overlayRef = db.prepare('SELECT callee_id FROM symbol_refs WHERE caller_id = ?').get(callerOverlay) as any;
    expect(overlayRef.callee_id).toBe(targetSym);

    // The unchanged baseline caller is still effective, so its inbound edge
    // must be repaired against the overlay target too.
    const baselineRef = db.prepare('SELECT callee_id, resolution_method FROM symbol_refs WHERE caller_id = ?').get(callerBaseline) as any;
    expect(baselineRef.callee_id).toBe(targetSym);
    expect(baselineRef.resolution_method).toBe('name_unique');
  });

  it('does not mutate unresolved rows in an inactive baseline generation', () => {
    db.prepare(
      `INSERT INTO files (id, path, branch, language, source, layer, generation)
       VALUES (1, 'src/caller.ts', 'main', 'typescript', '', 'baseline', 1),
              (2, 'src/target.ts', 'main', 'typescript', '', 'baseline', 1),
              (3, 'src/caller.ts', 'main', 'typescript', '', 'baseline', 2),
              (4, 'src/target.ts', 'main', 'typescript', '', 'overlay', 0)`,
    ).run();
    db.prepare(
      "INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)",
    ).run();
    db.prepare(
      `INSERT INTO symbols (id, file_id, name, kind, start_line, end_line, layer, generation)
       VALUES (1, 1, 'activeCaller', 'function', 0, 0, 'baseline', 1),
              (2, 2, 'targetFn', 'function', 0, 0, 'baseline', 1),
              (3, 3, 'inactiveCaller', 'function', 0, 0, 'baseline', 2),
              (4, 4, 'targetFn', 'function', 0, 0, 'overlay', 0)`,
    ).run();
    db.prepare(
      `INSERT INTO symbol_refs
         (id, caller_id, file_id, callee_id, callee_name, call_line, resolution_method, layer, generation)
       VALUES (1, 1, 1, 2, 'targetFn', 0, 'scip_definition', 'baseline', 1),
              (2, 3, 3, NULL, 'targetFn', 0, 'unresolved', 'baseline', 2)`,
    ).run();
    db.prepare(
      "INSERT INTO dirty_files (path, branch, overlay_gen) VALUES ('src/target.ts', 'main', 0)",
    ).run();

    resolveSymbolEdges(db, { overlayOnly: true, branch: 'main' });

    expect(db.prepare(
      'SELECT callee_id, resolution_method FROM symbol_refs WHERE id = 1',
    ).get()).toEqual({ callee_id: 4, resolution_method: 'name_unique' });
    expect(db.prepare(
      'SELECT callee_id, resolution_method FROM symbol_refs WHERE id = 2',
    ).get()).toEqual({ callee_id: null, resolution_method: 'unresolved' });
  });

  it('does not name-resolve a deleted dirty target to an unrelated symbol', () => {
    const callerFile = insertFile(db, { path: 'src/caller.ts', branch: 'main' });
    const deletedFile = insertFile(db, { path: 'src/deleted.ts', branch: 'main' });
    const otherFile = insertFile(db, { path: 'src/other.ts', branch: 'main' });
    const caller = insertSymbol(db, { fileId: callerFile, name: 'caller' });
    const deletedTarget = insertSymbol(db, { fileId: deletedFile, name: 'sameName' });
    insertSymbol(db, { fileId: otherFile, name: 'sameName' });
    insertSymbolRef(db, {
      callerId: caller,
      fileId: callerFile,
      calleeId: deletedTarget,
      calleeName: 'sameName',
      resolutionMethod: 'scip_definition',
      definitionPath: 'src/deleted.ts',
      definitionLine: 1,
    });
    db.prepare(
      "INSERT INTO dirty_files (path, branch, overlay_gen) VALUES ('src/deleted.ts', 'main', 0)",
    ).run();

    resolveSymbolEdges(db, { overlayOnly: true, branch: 'main' });

    expect(db.prepare(
      'SELECT callee_id, resolution_method FROM symbol_refs WHERE caller_id = ?',
    ).get(caller)).toEqual({ callee_id: null, resolution_method: 'overlay_stale' });
  });

  it('resolves bare-name fallback for member-access callee (foo.bar → bar)', () => {
    const fid1 = insertFile(db, { path: 'src/a.ts' });
    const fid2 = insertFile(db, { path: 'src/b.ts' });
    const targetSym = insertSymbol(db, { fileId: fid2, name: 'prepare' });
    const callerSym = insertSymbol(db, { fileId: fid1, name: 'caller' });

    insertSymbolRef(db, {
      callerId: callerSym, fileId: fid1, calleeName: 'db.prepare',
    });

    resolveSymbolEdges(db);

    const ref = db.prepare('SELECT callee_id, resolution_method FROM symbol_refs WHERE caller_id = ?').get(callerSym) as any;
    expect(ref.callee_id).toBe(targetSym);
    expect(ref.resolution_method).toBe('name_unique');
  });

  it('resolves symbol_relationships by containment', () => {
    const fid = insertFile(db, { path: 'src/types.ts' });
    const parentSym = insertSymbol(db, { fileId: fid, name: 'BaseClass', kind: 'class', startLine: 1, endLine: 20 });
    const childSym = insertSymbol(db, { fileId: fid, name: 'DerivedClass', kind: 'class', startLine: 25, endLine: 40 });

    db.prepare(
      `INSERT INTO symbol_relationships (file_id, source_symbol_id, target_symbol_name, relationship_type, definition_path, definition_line, resolution_method)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(fid, childSym, 'BaseClass', 'extends', 'src/types.ts', 10, 'unresolved');

    resolveSymbolEdges(db);

    const rel = db.prepare('SELECT target_symbol_id, resolution_method FROM symbol_relationships WHERE source_symbol_id = ?').get(childSym) as any;
    expect(rel.target_symbol_id).toBe(parentSym);
    expect(rel.resolution_method).toBe('lsp_definition');
  });

  it('does not resolve an unresolved Python call to a uniquely named TypeScript function', () => {
    const pyFile = insertFile(db, { path: 'services/worker/main.py', language: 'python' });
    const tsFile = insertFile(db, { path: 'web/src/utils.ts', language: 'typescript' });
    const caller = insertSymbol(db, { fileId: pyFile, name: 'run_worker' });
    insertSymbol(db, { fileId: tsFile, name: 'formatPayload' });

    insertSymbolRef(db, {
      callerId: caller,
      fileId: pyFile,
      calleeName: 'formatPayload',
    });

    resolveSymbolEdges(db);

    const ref = db.prepare(
      'SELECT callee_id, resolution_method FROM symbol_refs WHERE caller_id = ?',
    ).get(caller) as { callee_id: number | null; resolution_method: string };
    expect(ref.callee_id).toBeNull();
    expect(ref.resolution_method).toBe('unresolved');
  });

  it('resolves across files within compatible language ecosystems (js-ts, c-family, jvm)', () => {
    // TypeScript -> JavaScript (js-ts)
    const tsFile = insertFile(db, { path: 'web/app.ts', language: 'typescript' });
    const jsFile = insertFile(db, { path: 'web/legacy.js', language: 'javascript' });
    const tsCaller = insertSymbol(db, { fileId: tsFile, name: 'bootApp' });
    const jsTarget = insertSymbol(db, { fileId: jsFile, name: 'legacyInit' });
    insertSymbolRef(db, { callerId: tsCaller, fileId: tsFile, calleeName: 'legacyInit' });

    // C++ -> C (c-family)
    const cppFile = insertFile(db, { path: 'native/engine.cpp', language: 'cpp' });
    const cFile = insertFile(db, { path: 'native/codec.c', language: 'c' });
    const cppCaller = insertSymbol(db, { fileId: cppFile, name: 'runEngine' });
    const cTarget = insertSymbol(db, { fileId: cFile, name: 'decode_frame' });
    insertSymbolRef(db, { callerId: cppCaller, fileId: cppFile, calleeName: 'decode_frame' });

    // Kotlin -> Java (jvm)
    const ktFile = insertFile(db, { path: 'jvm/Handler.kt', language: 'kotlin' });
    const javaFile = insertFile(db, { path: 'jvm/Client.java', language: 'java' });
    const ktCaller = insertSymbol(db, { fileId: ktFile, name: 'handleRequest' });
    const javaTarget = insertSymbol(db, { fileId: javaFile, name: 'sendRpc' });
    insertSymbolRef(db, { callerId: ktCaller, fileId: ktFile, calleeName: 'sendRpc' });

    resolveSymbolEdges(db);

    expect(
      db.prepare('SELECT callee_id, resolution_method FROM symbol_refs WHERE caller_id = ?').get(tsCaller),
    ).toEqual({ callee_id: jsTarget, resolution_method: 'name_unique' });
    expect(
      db.prepare('SELECT callee_id, resolution_method FROM symbol_refs WHERE caller_id = ?').get(cppCaller),
    ).toEqual({ callee_id: cTarget, resolution_method: 'name_unique' });
    expect(
      db.prepare('SELECT callee_id, resolution_method FROM symbol_refs WHERE caller_id = ?').get(ktCaller),
    ).toEqual({ callee_id: javaTarget, resolution_method: 'name_unique' });
  });

  it('disambiguates same-ecosystem symbols across project units using name_unit_unique', () => {
    const unitA = insertProjectUnit(db, { unitKey: 'go:services/auth', rootPath: 'services/auth', ecosystem: 'go' });
    const unitB = insertProjectUnit(db, { unitKey: 'go:services/billing', rootPath: 'services/billing', ecosystem: 'go' });

    const authCallerFile = insertFile(db, { path: 'services/auth/main.go', language: 'go', unitId: unitA });
    const authServerFile = insertFile(db, { path: 'services/auth/server.go', language: 'go', unitId: unitA });
    const billingServerFile = insertFile(db, { path: 'services/billing/server.go', language: 'go', unitId: unitB });

    const caller = insertSymbol(db, { fileId: authCallerFile, name: 'main' });
    const authServer = insertSymbol(db, { fileId: authServerFile, name: 'NewServer' });
    insertSymbol(db, { fileId: billingServerFile, name: 'NewServer' });

    insertSymbolRef(db, {
      callerId: caller,
      fileId: authCallerFile,
      calleeName: 'NewServer',
    });

    resolveSymbolEdges(db);

    expect(
      db.prepare('SELECT callee_id, resolution_method FROM symbol_refs WHERE caller_id = ?').get(caller),
    ).toEqual({ callee_id: authServer, resolution_method: 'name_unit_unique' });
  });

  it('leaves ambiguous cross-unit symbols unresolved when caller has no unit_id or targets are in other units', () => {
    const unitA = insertProjectUnit(db, { unitKey: 'go:services/auth', rootPath: 'services/auth', ecosystem: 'go' });
    const unitB = insertProjectUnit(db, { unitKey: 'go:services/billing', rootPath: 'services/billing', ecosystem: 'go' });
    const unitC = insertProjectUnit(db, { unitKey: 'go:services/gateway', rootPath: 'services/gateway', ecosystem: 'go' });

    const noUnitCallerFile = insertFile(db, { path: 'scripts/probe.go', language: 'go', unitId: null });
    const otherUnitCallerFile = insertFile(db, { path: 'services/gateway/main.go', language: 'go', unitId: unitC });
    const authServerFile = insertFile(db, { path: 'services/auth/server.go', language: 'go', unitId: unitA });
    const billingServerFile = insertFile(db, { path: 'services/billing/server.go', language: 'go', unitId: unitB });

    const noUnitCaller = insertSymbol(db, { fileId: noUnitCallerFile, name: 'probe' });
    const otherUnitCaller = insertSymbol(db, { fileId: otherUnitCallerFile, name: 'gatewayMain' });
    insertSymbol(db, { fileId: authServerFile, name: 'NewServer' });
    insertSymbol(db, { fileId: billingServerFile, name: 'NewServer' });

    insertSymbolRef(db, { callerId: noUnitCaller, fileId: noUnitCallerFile, calleeName: 'NewServer' });
    insertSymbolRef(db, { callerId: otherUnitCaller, fileId: otherUnitCallerFile, calleeName: 'NewServer' });

    resolveSymbolEdges(db);

    expect(
      db.prepare('SELECT callee_id, resolution_method FROM symbol_refs WHERE caller_id = ?').get(noUnitCaller),
    ).toEqual({ callee_id: null, resolution_method: 'unresolved' });
    expect(
      db.prepare('SELECT callee_id, resolution_method FROM symbol_refs WHERE caller_id = ?').get(otherUnitCaller),
    ).toEqual({ callee_id: null, resolution_method: 'unresolved' });
  });

  it('preserves explicit cross-language lsp_definition containment matches', () => {
    const goFile = insertFile(db, { path: 'native/bridge.go', language: 'go' });
    const headerFile = insertFile(db, { path: 'native/bridge.h', language: 'c' });
    const caller = insertSymbol(db, { fileId: goFile, name: 'callNative' });
    const cFunc = insertSymbol(db, { fileId: headerFile, name: 'c_bridge_init', startLine: 10, endLine: 12 });

    insertSymbolRef(db, {
      callerId: caller,
      fileId: goFile,
      calleeName: 'c_bridge_init',
      definitionPath: 'native/bridge.h',
      definitionLine: 11,
    });

    resolveSymbolEdges(db);

    expect(
      db.prepare('SELECT callee_id, resolution_method FROM symbol_refs WHERE caller_id = ?').get(caller),
    ).toEqual({ callee_id: cFunc, resolution_method: 'lsp_definition' });
  });
});
