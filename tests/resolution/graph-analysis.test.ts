import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openDb } from '../../src/db/schema.js';
import type { Database } from '../../src/db/schema.js';
import {
  computeNonOverlappingLines,
  findStronglyConnectedComponents,
  findUndirectedConnectedComponents,
  detectSymbolCycles,
  findConnectedComponents,
  clusterSymbols,
  buildCodebaseSummary,
} from '../../src/resolution/graph-analysis.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function insertFile(db: Database.Database, opts: { path: string; language?: string; branch?: string; layer?: string }): number {
  const branch = opts.branch ?? '';
  if ((opts.layer ?? 'baseline') === 'baseline') {
    db.prepare(
      'INSERT OR IGNORE INTO baseline_generations (branch, generation) VALUES (?, 0)',
    ).run(branch);
  }
  return db.prepare(
    `INSERT INTO files (path, language, branch, layer) VALUES (?, ?, ?, ?)`,
  ).run(opts.path, opts.language ?? 'typescript', branch, opts.layer ?? 'baseline').lastInsertRowid as number;
}

function insertSymbol(db: Database.Database, opts: {
  fileId: number; name: string; kind?: string; startLine?: number; endLine?: number; layer?: string;
}): number {
  return db.prepare(
    `INSERT INTO symbols (file_id, name, kind, start_line, end_line, layer)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(opts.fileId, opts.name, opts.kind ?? 'function', opts.startLine ?? 1, opts.endLine ?? 10, opts.layer ?? 'baseline').lastInsertRowid as number;
}

function insertResolvedSymbolRef(db: Database.Database, opts: {
  callerId: number; fileId: number; calleeId: number; calleeName: string;
  resolutionMethod?: string;
}): void {
  db.prepare(
    `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, resolution_method)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(opts.callerId, opts.fileId, opts.calleeId, opts.calleeName, 1, opts.resolutionMethod ?? 'name_unique');
}

function insertResolvedTypeRef(db: Database.Database, opts: {
  fileId: number; symbolId: number; typeId: number; typeName: string;
  resolutionMethod?: string;
}): void {
  db.prepare(
    `INSERT INTO type_refs (file_id, symbol_id, type_id, type_name, type_name_bare, ref_line, resolution_method)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(opts.fileId, opts.symbolId, opts.typeId, opts.typeName, opts.typeName, 1, opts.resolutionMethod ?? 'name_unique');
}

function insertFileImport(db: Database.Database, fileId: number, rawImport: string, resolvedId: number | null): void {
  db.prepare(
    `INSERT INTO file_imports (file_id, raw_import, resolved_id) VALUES (?, ?, ?)`,
  ).run(fileId, rawImport, resolvedId);
}

// ─── detectSymbolCycles ───────────────────────────────────────────────────────

describe('detectSymbolCycles', () => {
  let db: Database.Database;

  beforeEach(() => { db = openDb(':memory:'); });
  afterEach(() => { db?.close(); });

  it('returns empty when no edges', () => {
    const fid = insertFile(db, { path: 'a.ts' });
    insertSymbol(db, { fileId: fid, name: 'foo' });
    expect(detectSymbolCycles(db)).toEqual([]);
  });

  it('detects mutual recursion (A→B, B→A)', () => {
    const fid = insertFile(db, { path: 'a.ts' });
    const symA = insertSymbol(db, { fileId: fid, name: 'fnA' });
    const symB = insertSymbol(db, { fileId: fid, name: 'fnB' });

    insertResolvedSymbolRef(db, { callerId: symA, fileId: fid, calleeId: symB, calleeName: 'fnB' });
    insertResolvedSymbolRef(db, { callerId: symB, fileId: fid, calleeId: symA, calleeName: 'fnA' });

    const sccs = detectSymbolCycles(db);
    expect(sccs).toHaveLength(1);
    expect(new Set(sccs[0])).toEqual(new Set([symA, symB]));
  });

  it('detects self-loop', () => {
    const fid = insertFile(db, { path: 'a.ts' });
    const sym = insertSymbol(db, { fileId: fid, name: 'recursive' });
    insertResolvedSymbolRef(db, { callerId: sym, fileId: fid, calleeId: sym, calleeName: 'recursive' });

    const sccs = detectSymbolCycles(db);
    expect(sccs).toHaveLength(1);
    expect(sccs[0]).toEqual([sym]);
  });

  it('ignores acyclic chains', () => {
    const fid = insertFile(db, { path: 'a.ts' });
    const a = insertSymbol(db, { fileId: fid, name: 'a' });
    const b = insertSymbol(db, { fileId: fid, name: 'b' });
    const c = insertSymbol(db, { fileId: fid, name: 'c' });
    insertResolvedSymbolRef(db, { callerId: a, fileId: fid, calleeId: b, calleeName: 'b' });
    insertResolvedSymbolRef(db, { callerId: b, fileId: fid, calleeId: c, calleeName: 'c' });

    expect(detectSymbolCycles(db)).toEqual([]);
  });

  it('filters by edgeKinds=call (ignores type_refs)', () => {
    const fid = insertFile(db, { path: 'a.ts' });
    const symA = insertSymbol(db, { fileId: fid, name: 'fnA' });
    const symB = insertSymbol(db, { fileId: fid, name: 'fnB' });

    // Type-ref cycle only
    insertResolvedTypeRef(db, { fileId: fid, symbolId: symA, typeId: symB, typeName: 'fnB' });
    insertResolvedTypeRef(db, { fileId: fid, symbolId: symB, typeId: symA, typeName: 'fnA' });

    const sccs = detectSymbolCycles(db, { edgeKinds: 'call' });
    expect(sccs).toEqual([]);
  });

  it('filters by edgeKinds=type (ignores symbol_refs)', () => {
    const fid = insertFile(db, { path: 'a.ts' });
    const symA = insertSymbol(db, { fileId: fid, name: 'fnA' });
    const symB = insertSymbol(db, { fileId: fid, name: 'fnB' });

    // Call-ref cycle only
    insertResolvedSymbolRef(db, { callerId: symA, fileId: fid, calleeId: symB, calleeName: 'fnB' });
    insertResolvedSymbolRef(db, { callerId: symB, fileId: fid, calleeId: symA, calleeName: 'fnA' });

    const sccs = detectSymbolCycles(db, { edgeKinds: 'type' });
    expect(sccs).toEqual([]);
  });

  it('returns empty when methods filter is empty', () => {
    const fid = insertFile(db, { path: 'a.ts' });
    const symA = insertSymbol(db, { fileId: fid, name: 'fnA' });
    const symB = insertSymbol(db, { fileId: fid, name: 'fnB' });
    insertResolvedSymbolRef(db, { callerId: symA, fileId: fid, calleeId: symB, calleeName: 'fnB' });
    insertResolvedSymbolRef(db, { callerId: symB, fileId: fid, calleeId: symA, calleeName: 'fnA' });

    expect(detectSymbolCycles(db, { methods: [] })).toEqual([]);
  });
});

// ─── findConnectedComponents ──────────────────────────────────────────────────

describe('findConnectedComponents', () => {
  let db: Database.Database;

  beforeEach(() => { db = openDb(':memory:'); });
  afterEach(() => { db?.close(); });

  it('returns empty when no edges at symbol scope', () => {
    const fid = insertFile(db, { path: 'a.ts' });
    insertSymbol(db, { fileId: fid, name: 'isolated' });
    expect(findConnectedComponents(db)).toEqual([]);
  });

  it('finds symbol-level connected components', () => {
    const fid = insertFile(db, { path: 'a.ts' });
    const a = insertSymbol(db, { fileId: fid, name: 'a' });
    const b = insertSymbol(db, { fileId: fid, name: 'b' });
    insertSymbol(db, { fileId: fid, name: 'c' });

    // a→b, c is isolated
    insertResolvedSymbolRef(db, { callerId: a, fileId: fid, calleeId: b, calleeName: 'b' });

    const comps = findConnectedComponents(db);
    // a and b form a component, c is isolated (filtered out because size=1)
    expect(comps).toHaveLength(1);
    expect(new Set(comps[0])).toEqual(new Set([a, b]));
  });

  it('finds file-level connected components', () => {
    const f1 = insertFile(db, { path: 'a.ts' });
    const f2 = insertFile(db, { path: 'b.ts' });
    insertFile(db, { path: 'c.ts' });
    insertFileImport(db, f1, './b', f2);
    // c.ts is isolated

    const comps = findConnectedComponents(db, { scope: 'file' });
    expect(comps).toHaveLength(1);
    expect(new Set(comps[0])).toEqual(new Set([f1, f2]));
  });

  it('filters by branch at file scope', () => {
    const f1 = insertFile(db, { path: 'a.ts', branch: 'main' });
    const f2 = insertFile(db, { path: 'b.ts', branch: 'main' });
    insertFile(db, { path: 'a.ts', branch: 'feature' });
    insertFileImport(db, f1, './b', f2);

    const comps = findConnectedComponents(db, { scope: 'file', branch: 'main' });
    expect(comps).toHaveLength(1);
    expect(new Set(comps[0])).toEqual(new Set([f1, f2]));
  });
});

// ─── clusterSymbols ───────────────────────────────────────────────────────────

describe('clusterSymbols', () => {
  let db: Database.Database;

  beforeEach(() => { db = openDb(':memory:'); });
  afterEach(() => { db?.close(); });

  it('returns empty for empty DB', () => {
    expect(clusterSymbols(db)).toEqual([]);
  });

  it('creates one cluster per isolated symbol', () => {
    const fid = insertFile(db, { path: 'a.ts' });
    insertSymbol(db, { fileId: fid, name: 'foo', startLine: 1, endLine: 10 });
    insertSymbol(db, { fileId: fid, name: 'bar', startLine: 20, endLine: 30 });

    const clusters = clusterSymbols(db);
    // Same-file symbols get merged into one cluster (step 2)
    expect(clusters.length).toBe(1);
    expect(clusters[0]!.fileIds).toEqual([fid]);
    // Total lines should be the sum
    const totalLines = clusters.reduce((s, c) => s + c.totalLines, 0);
    expect(totalLines).toBe(21); // (10-1+1) + (30-20+1) = 10 + 11 = 21
  });

  it('keeps unconnected symbols in separate files in distinct clusters with populated fileIds', () => {
    const fid1 = insertFile(db, { path: 'a.ts' });
    const fid2 = insertFile(db, { path: 'b.ts' });
    const a = insertSymbol(db, { fileId: fid1, name: 'fnA', startLine: 1, endLine: 40 });
    const b = insertSymbol(db, { fileId: fid2, name: 'fnB', startLine: 1, endLine: 40 });

    const clusters = clusterSymbols(db);
    expect(clusters).toHaveLength(2);
    const clusterA = clusters.find(c => c.symbolIds.includes(a));
    const clusterB = clusters.find(c => c.symbolIds.includes(b));
    expect(clusterA?.fileIds).toEqual([fid1]);
    expect(clusterB?.fileIds).toEqual([fid2]);
  });

  it('populates fileIds when filtering by branch', () => {
    const fidMain = insertFile(db, { path: 'a.ts', branch: 'main' });
    const fidFeat = insertFile(db, { path: 'b.ts', branch: 'feature' });
    const a = insertSymbol(db, { fileId: fidMain, name: 'mainFn', startLine: 1, endLine: 40 });
    insertSymbol(db, { fileId: fidFeat, name: 'featFn', startLine: 1, endLine: 40 });

    const clusters = clusterSymbols(db, { branch: 'main' });
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.symbolIds).toEqual([a]);
    expect(clusters[0]!.fileIds).toEqual([fidMain]);
  });

  it('merges SCC members into the same cluster', () => {
    const fid = insertFile(db, { path: 'a.ts' });
    const a = insertSymbol(db, { fileId: fid, name: 'a', startLine: 1, endLine: 5 });
    const b = insertSymbol(db, { fileId: fid, name: 'b', startLine: 10, endLine: 15 });
    insertResolvedSymbolRef(db, { callerId: a, fileId: fid, calleeId: b, calleeName: 'b' });
    insertResolvedSymbolRef(db, { callerId: b, fileId: fid, calleeId: a, calleeName: 'a' });

    const clusters = clusterSymbols(db);
    // a and b should be in the same cluster (scc + same file)
    expect(clusters).toHaveLength(1);
    expect(new Set(clusters[0]!.symbolIds)).toEqual(new Set([a, b]));
  });

  it('respects maxLinesPerCluster', () => {
    const fid1 = insertFile(db, { path: 'a.ts' });
    const fid2 = insertFile(db, { path: 'b.ts' });
    const a = insertSymbol(db, { fileId: fid1, name: 'bigFn', startLine: 1, endLine: 300 });
    const b = insertSymbol(db, { fileId: fid2, name: 'otherBigFn', startLine: 1, endLine: 300 });
    insertResolvedSymbolRef(db, { callerId: a, fileId: fid1, calleeId: b, calleeName: 'otherBigFn' });

    const clusters = clusterSymbols(db, { maxLinesPerCluster: 350 });
    // Each is 300 lines; they shouldn't merge (combined 600 > 350)
    expect(clusters.length).toBe(2);
  });

  it('reports internalEdges and externalEdges correctly', () => {
    const fid = insertFile(db, { path: 'a.ts' });
    const fid2 = insertFile(db, { path: 'b.ts' });
    const a = insertSymbol(db, { fileId: fid, name: 'a', startLine: 1, endLine: 5 });
    const b = insertSymbol(db, { fileId: fid, name: 'b', startLine: 10, endLine: 15 });
    const c = insertSymbol(db, { fileId: fid2, name: 'c', startLine: 1, endLine: 300 });

    insertResolvedSymbolRef(db, { callerId: a, fileId: fid, calleeId: b, calleeName: 'b' });
    insertResolvedSymbolRef(db, { callerId: a, fileId: fid, calleeId: c, calleeName: 'c' });

    const clusters = clusterSymbols(db, { maxLinesPerCluster: 20 });
    // a and b should be in same cluster (same file, fits in 20 lines)
    // c should be separate (300 lines)
    const clusterWithAB = clusters.find(cl => cl.symbolIds.includes(a) && cl.symbolIds.includes(b));
    expect(clusterWithAB).toBeDefined();
    expect(clusterWithAB!.internalEdges).toBe(1); // a→b
    expect(clusterWithAB!.externalEdges).toBe(1); // a→c
  });
});

// ─── buildCodebaseSummary ─────────────────────────────────────────────────────

describe('buildCodebaseSummary', () => {
  let db: Database.Database;

  beforeEach(() => { db = openDb(':memory:'); });
  afterEach(() => { db?.close(); });

  it('returns zero counts for empty DB', () => {
    const summary = buildCodebaseSummary(db);
    expect(summary.totalFiles).toBe(0);
    expect(summary.totalSymbols).toBe(0);
    expect(summary.totalEdges).toBe(0);
    expect(summary.modules).toEqual([]);
    expect(summary.connectedComponents).toEqual([]);
    expect(summary.cyclicGroups).toEqual([]);
  });

  it('counts files and symbols correctly', () => {
    const fid = insertFile(db, { path: 'src/a.ts' });
    insertSymbol(db, { fileId: fid, name: 'foo', startLine: 1, endLine: 10 });
    insertSymbol(db, { fileId: fid, name: 'bar', startLine: 15, endLine: 25 });

    const summary = buildCodebaseSummary(db);
    expect(summary.totalFiles).toBe(1);
    expect(summary.totalSymbols).toBe(2);
  });

  it('counts resolved edges', () => {
    const fid = insertFile(db, { path: 'src/a.ts' });
    const a = insertSymbol(db, { fileId: fid, name: 'a', startLine: 1, endLine: 10 });
    const b = insertSymbol(db, { fileId: fid, name: 'b', startLine: 15, endLine: 25 });
    insertResolvedSymbolRef(db, { callerId: a, fileId: fid, calleeId: b, calleeName: 'b' });

    const summary = buildCodebaseSummary(db);
    expect(summary.totalEdges).toBe(1);
  });

  it('produces modules from symbols', () => {
    const fid = insertFile(db, { path: 'src/util.ts' });
    insertSymbol(db, { fileId: fid, name: 'helper', startLine: 1, endLine: 10 });

    const summary = buildCodebaseSummary(db);
    expect(summary.modules.length).toBeGreaterThanOrEqual(1);
    // With a single file, there should be exactly one module
    const mod = summary.modules[0]!;
    expect(mod.symbolCount).toBe(1);
    expect(mod.totalLines).toBe(10);
    expect(mod.files).toEqual(['src/util.ts']);
  });

  it('filters by branch when provided', () => {
    const fMain = insertFile(db, { path: 'src/a.ts', branch: 'main' });
    const fFeat = insertFile(db, { path: 'src/b.ts', branch: 'feature' });
    insertSymbol(db, { fileId: fMain, name: 'mainFn', startLine: 1, endLine: 10 });
    insertSymbol(db, { fileId: fFeat, name: 'featFn', startLine: 1, endLine: 10 });

    const summary = buildCodebaseSummary(db, { branch: 'main' });
    expect(summary.totalFiles).toBe(1);
    expect(summary.totalSymbols).toBe(1);
  });

  it('detects inter-module dependencies', () => {
    const fid1 = insertFile(db, { path: 'src/a.ts' });
    const fid2 = insertFile(db, { path: 'src/b.ts' });
    const a = insertSymbol(db, { fileId: fid1, name: 'a', startLine: 1, endLine: 300 });
    const b = insertSymbol(db, { fileId: fid2, name: 'b', startLine: 1, endLine: 300 });
    insertResolvedSymbolRef(db, { callerId: a, fileId: fid1, calleeId: b, calleeName: 'b' });

    const summary = buildCodebaseSummary(db, { maxLinesPerModule: 350 });
    // With maxLines=350, a (300) and b (300) won't merge → 2 modules
    expect(summary.modules.length).toBe(2);
    // One module should depend on the other
    const withDeps = summary.modules.find(m => m.dependsOn.length > 0);
    expect(withDeps).toBeDefined();
    const depTarget = summary.modules.find(m => m.dependedOnBy.length > 0);
    expect(depTarget).toBeDefined();
  });

  it('uses only effective rows for overlay replacement and deletion', () => {
    db.prepare(
      `INSERT INTO files (id, path, branch, language, source, layer, generation)
       VALUES (1, 'src/replaced.ts', 'main', 'typescript', '', 'baseline', 1),
              (2, 'src/dependency.ts', 'main', 'typescript', '', 'baseline', 1),
              (3, 'src/replaced.ts', 'main', 'typescript', '', 'overlay', 0)`,
    ).run();
    db.prepare(
      "INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)",
    ).run();
    db.prepare(
      `INSERT INTO symbols (id, file_id, name, kind, start_line, end_line, layer, generation)
       VALUES (1, 1, 'oldA', 'function', 0, 9, 'baseline', 1),
              (2, 1, 'oldB', 'function', 10, 19, 'baseline', 1),
              (3, 2, 'dependency', 'function', 0, 9, 'baseline', 1),
              (4, 3, 'replacement', 'function', 0, 9, 'overlay', 0)`,
    ).run();
    insertResolvedSymbolRef(db, { callerId: 1, fileId: 1, calleeId: 2, calleeName: 'oldB' });
    insertResolvedSymbolRef(db, { callerId: 2, fileId: 1, calleeId: 1, calleeName: 'oldA' });
    insertFileImport(db, 1, './dependency', 2);
    db.prepare(
      "INSERT INTO dirty_files (path, branch, overlay_gen) VALUES ('src/replaced.ts', 'main', 0)",
    ).run();

    expect(detectSymbolCycles(db, { branch: 'main' })).toEqual([]);
    expect(findConnectedComponents(db, { branch: 'main', scope: 'symbol' })).toEqual([]);
    expect(findConnectedComponents(db, { branch: 'main', scope: 'file' })).toEqual([]);
    expect(clusterSymbols(db, { branch: 'main' }).flatMap((cluster) => cluster.symbolIds).sort())
      .toEqual([3, 4]);
    expect(buildCodebaseSummary(db, { branch: 'main' })).toMatchObject({
      totalFiles: 2,
      totalSymbols: 2,
      totalEdges: 0,
    });

    db.prepare('DELETE FROM files WHERE id = 3').run();
    expect(buildCodebaseSummary(db, { branch: 'main' })).toMatchObject({
      totalFiles: 1,
      totalSymbols: 1,
      totalEdges: 0,
    });
  });
});

// ─── UnionFind rank branches ──────────────────────────────────────────────────

describe('findConnectedComponents — UnionFind rank branches', () => {
  let db: Database.Database;

  beforeEach(() => { db = openDb(':memory:'); });
  afterEach(() => { db?.close(); });

  it('covers rankA < rankB branch via asymmetric merge', () => {
    // Build a graph where union-find creates trees of different depths.
    // Union(1,2) → rank 1; Union(3,4) → rank 1; Union(1,3) → rank 2.
    // Then Union(5,1): find(5) rank 0 < find(1) rank 2 → rankA < rankB.
    const fid = insertFile(db, { path: 'a.ts' });
    const s1 = insertSymbol(db, { fileId: fid, name: 's1' });
    const s2 = insertSymbol(db, { fileId: fid, name: 's2' });
    const s3 = insertSymbol(db, { fileId: fid, name: 's3' });
    const s4 = insertSymbol(db, { fileId: fid, name: 's4' });
    const s5 = insertSymbol(db, { fileId: fid, name: 's5' });

    // Edges in specific order to create depth-2 tree then attach a leaf
    insertResolvedSymbolRef(db, { callerId: s1, fileId: fid, calleeId: s2, calleeName: 's2' });
    insertResolvedSymbolRef(db, { callerId: s3, fileId: fid, calleeId: s4, calleeName: 's4' });
    insertResolvedSymbolRef(db, { callerId: s1, fileId: fid, calleeId: s3, calleeName: 's3' });
    // s5 → s1: source=s5 (rank 0), target=s1 (root rank 2) → union(s5, s1) hits rankA < rankB
    insertResolvedSymbolRef(db, { callerId: s5, fileId: fid, calleeId: s1, calleeName: 's1' });

    const comps = findConnectedComponents(db);
    expect(comps).toHaveLength(1);
    expect(comps[0]!.length).toBe(5);
  });

  it('covers rankA > rankB branch via reversed edge direction', () => {
    const fid = insertFile(db, { path: 'a.ts' });
    const s1 = insertSymbol(db, { fileId: fid, name: 's1' });
    const s2 = insertSymbol(db, { fileId: fid, name: 's2' });
    const s3 = insertSymbol(db, { fileId: fid, name: 's3' });
    const s4 = insertSymbol(db, { fileId: fid, name: 's4' });
    const s5 = insertSymbol(db, { fileId: fid, name: 's5' });
    const s6 = insertSymbol(db, { fileId: fid, name: 's6' });

    // Build deep tree: union(s1,s2)→rank1, union(s3,s4)→rank1, union(s1,s3)→rank2
    insertResolvedSymbolRef(db, { callerId: s1, fileId: fid, calleeId: s2, calleeName: 's2' });
    insertResolvedSymbolRef(db, { callerId: s3, fileId: fid, calleeId: s4, calleeName: 's4' });
    insertResolvedSymbolRef(db, { callerId: s1, fileId: fid, calleeId: s3, calleeName: 's3' });
    // s1 → s5: source=s1 (root rank 2), target=s5 (rank 0) → union(s1, s5) hits rankA > rankB
    insertResolvedSymbolRef(db, { callerId: s1, fileId: fid, calleeId: s5, calleeName: 's5' });
    // s6 isolated — for disconnected coverage
    insertResolvedSymbolRef(db, { callerId: s5, fileId: fid, calleeId: s6, calleeName: 's6' });

    const comps = findConnectedComponents(db);
    expect(comps).toHaveLength(1);
    expect(comps[0]!.length).toBe(6);
  });

  it('union of already-same-root nodes is a no-op', () => {
    const fid = insertFile(db, { path: 'a.ts' });
    const s1 = insertSymbol(db, { fileId: fid, name: 's1' });
    const s2 = insertSymbol(db, { fileId: fid, name: 's2' });

    // Two edges between same pair → second union finds same root
    insertResolvedSymbolRef(db, { callerId: s1, fileId: fid, calleeId: s2, calleeName: 's2' });
    insertResolvedSymbolRef(db, { callerId: s2, fileId: fid, calleeId: s1, calleeName: 's1' });

    const comps = findConnectedComponents(db);
    expect(comps).toHaveLength(1);
    expect(new Set(comps[0])).toEqual(new Set([s1, s2]));
  });
});

// ─── clusterSymbols — greedy merge ────────────────────────────────────────────

describe('clusterSymbols — greedy cross-file merge', () => {
  let db: Database.Database;

  beforeEach(() => { db = openDb(':memory:'); });
  afterEach(() => { db?.close(); });

  it('greedy merge step combines cross-file clusters when size fits', () => {
    const fid1 = insertFile(db, { path: 'a.ts' });
    const fid2 = insertFile(db, { path: 'b.ts' });
    const a = insertSymbol(db, { fileId: fid1, name: 'aFn', startLine: 1, endLine: 50 });
    const b = insertSymbol(db, { fileId: fid2, name: 'bFn', startLine: 1, endLine: 50 });

    // Cross-file edge
    insertResolvedSymbolRef(db, { callerId: a, fileId: fid1, calleeId: b, calleeName: 'bFn' });

    const clusters = clusterSymbols(db, { maxLinesPerCluster: 500 });
    // a and b should merge (50+50=100 ≤ 500)
    expect(clusters).toHaveLength(1);
    expect(new Set(clusters[0]!.symbolIds)).toEqual(new Set([a, b]));
  });

  it('greedy merge prefers higher-weight edges first', () => {
    const fid1 = insertFile(db, { path: 'a.ts' });
    const fid2 = insertFile(db, { path: 'b.ts' });
    const fid3 = insertFile(db, { path: 'c.ts' });

    const a = insertSymbol(db, { fileId: fid1, name: 'a', startLine: 1, endLine: 50 });
    const b = insertSymbol(db, { fileId: fid2, name: 'b', startLine: 1, endLine: 50 });
    const c = insertSymbol(db, { fileId: fid3, name: 'c', startLine: 1, endLine: 50 });

    // 3 edges a→b (high weight to same target)
    insertResolvedSymbolRef(db, { callerId: a, fileId: fid1, calleeId: b, calleeName: 'b' });
    // 1 edge a→c (lower weight)
    insertResolvedSymbolRef(db, { callerId: a, fileId: fid1, calleeId: c, calleeName: 'c' });

    const clusters = clusterSymbols(db, { maxLinesPerCluster: 500 });
    // All three should merge (150 ≤ 500)
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.symbolIds.length).toBe(3);
  });

  it('greedy merge skips when combined size exceeds limit', () => {
    const fid1 = insertFile(db, { path: 'a.ts' });
    const fid2 = insertFile(db, { path: 'b.ts' });
    const a = insertSymbol(db, { fileId: fid1, name: 'big', startLine: 1, endLine: 200 });
    const b = insertSymbol(db, { fileId: fid2, name: 'alsoBig', startLine: 1, endLine: 200 });

    insertResolvedSymbolRef(db, { callerId: a, fileId: fid1, calleeId: b, calleeName: 'alsoBig' });

    const clusters = clusterSymbols(db, { maxLinesPerCluster: 250 });
    // 200+200=400 > 250 → can't merge
    expect(clusters).toHaveLength(2);
  });
});

// ─── buildCodebaseSummary — module-level cycles (tarjanScc) ───────────────────

describe('buildCodebaseSummary — module-level cycles', () => {
  let db: Database.Database;

  beforeEach(() => { db = openDb(':memory:'); });
  afterEach(() => { db?.close(); });

  it('prevents artificial module-level cycles by default and detects them when preserveAcyclicity is false', () => {
    // Create 4 symbols: s1→s2 (file A), s3→s4 (file B).
    // Cross-file edges: s1→s3, s4→s2 — merging both files creates a module-level cycle
    // without any symbol-level SCC (no mutual recursion between any pair).
    const fid1 = insertFile(db, { path: 'a.ts' });
    const fid2 = insertFile(db, { path: 'b.ts' });

    const s1 = insertSymbol(db, { fileId: fid1, name: 's1', startLine: 1, endLine: 50 });
    const s2 = insertSymbol(db, { fileId: fid1, name: 's2', startLine: 51, endLine: 100 });
    const s3 = insertSymbol(db, { fileId: fid2, name: 's3', startLine: 1, endLine: 50 });
    const s4 = insertSymbol(db, { fileId: fid2, name: 's4', startLine: 51, endLine: 100 });

    insertResolvedSymbolRef(db, { callerId: s1, fileId: fid1, calleeId: s2, calleeName: 's2' });
    insertResolvedSymbolRef(db, { callerId: s3, fileId: fid2, calleeId: s4, calleeName: 's4' });
    insertResolvedSymbolRef(db, { callerId: s1, fileId: fid1, calleeId: s3, calleeName: 's3' });
    insertResolvedSymbolRef(db, { callerId: s4, fileId: fid2, calleeId: s2, calleeName: 's2' });

    // Default preserveAcyclicity: true blocks the cycle-introducing merge
    const acyclicSummary = buildCodebaseSummary(db, { maxLinesPerModule: 120 });
    expect(acyclicSummary.cyclicGroups).toEqual([]);

    // Opting out allows both files to merge into 2 mutually dependent modules
    const cyclicSummary = buildCodebaseSummary(db, { maxLinesPerModule: 120, preserveAcyclicity: false });
    expect(cyclicSummary.modules.length).toBe(2);
    expect(cyclicSummary.cyclicGroups.length).toBeGreaterThanOrEqual(1);
  });

  it('handles disconnected modules (tarjanScc visits unvisited nodes)', () => {
    // Create separate modules with no cross-module edges.
    // Use large enough symbols so they can't merge (50+50 > maxLines).
    const fid1 = insertFile(db, { path: 'a.ts' });
    const fid2 = insertFile(db, { path: 'b.ts' });
    const fid3 = insertFile(db, { path: 'c.ts' });

    insertSymbol(db, { fileId: fid1, name: 'a', startLine: 1, endLine: 50 });
    insertSymbol(db, { fileId: fid2, name: 'b', startLine: 1, endLine: 50 });
    insertSymbol(db, { fileId: fid3, name: 'c', startLine: 1, endLine: 50 });

    const summary = buildCodebaseSummary(db, { maxLinesPerModule: 60 });
    // Each symbol can't merge with others (50+50=100 > 60)
    expect(summary.modules.length).toBe(3);
    // No cycles among disconnected modules
    expect(summary.cyclicGroups).toEqual([]);
  });

  it('connectedComponents detects groups at module level', () => {
    const fid1 = insertFile(db, { path: 'a.ts' });
    const fid2 = insertFile(db, { path: 'b.ts' });
    const fid3 = insertFile(db, { path: 'c.ts' });

    const a = insertSymbol(db, { fileId: fid1, name: 'a', startLine: 1, endLine: 80 });
    const b = insertSymbol(db, { fileId: fid2, name: 'b', startLine: 1, endLine: 80 });
    insertSymbol(db, { fileId: fid3, name: 'c', startLine: 1, endLine: 80 });

    // a → b — modules A and B are connected; C is isolated
    insertResolvedSymbolRef(db, { callerId: a, fileId: fid1, calleeId: b, calleeName: 'b' });

    const summary = buildCodebaseSummary(db, { maxLinesPerModule: 100 });
    // 80+80=160 > 100, so each stays separate → 3 modules
    expect(summary.modules.length).toBe(3);
    // Connected components should group modules A and B
    expect(summary.connectedComponents.length).toBeGreaterThanOrEqual(1);
  });
});

// ─── clusterSymbols — undersized cluster folding ──────────────────────────────

describe('clusterSymbols — undersized cluster folding', () => {
  let db: Database.Database;

  beforeEach(() => { db = openDb(':memory:'); });
  afterEach(() => { db?.close(); });

  it('folds undersized clusters (<30 lines) into heaviest neighbor', () => {
    // Create a small cluster (< 30 lines) connected to a larger one
    const fid1 = insertFile(db, { path: 'small.ts' });
    const fid2 = insertFile(db, { path: 'big.ts' });

    // Small symbol: only 10 lines — below MIN_CLUSTER_LINES (30)
    const small = insertSymbol(db, { fileId: fid1, name: 'tiny', startLine: 1, endLine: 10 });
    // Bigger symbol: 50 lines — above threshold
    const big = insertSymbol(db, { fileId: fid2, name: 'large', startLine: 1, endLine: 50 });

    // Edge between them
    insertResolvedSymbolRef(db, { callerId: small, fileId: fid1, calleeId: big, calleeName: 'large' });

    const clusters = clusterSymbols(db, { maxLinesPerCluster: 500 });
    // The small cluster should be folded into the big one
    expect(clusters).toHaveLength(1);
    expect(new Set(clusters[0]!.symbolIds)).toEqual(new Set([small, big]));
  });

  it('undersized fold via inbound edge (ct === root path)', () => {
    // Small cluster with inbound edge from neighbor
    const fid1 = insertFile(db, { path: 'tiny.ts' });
    const fid2 = insertFile(db, { path: 'caller.ts' });
    const fid3 = insertFile(db, { path: 'other.ts' });

    const tiny = insertSymbol(db, { fileId: fid1, name: 'tiny', startLine: 1, endLine: 10 });
    const caller = insertSymbol(db, { fileId: fid2, name: 'caller', startLine: 1, endLine: 50 });
    // A third large symbol that can't merge with others
    const other = insertSymbol(db, { fileId: fid3, name: 'other', startLine: 1, endLine: 400 });

    // caller → tiny (inbound edge to tiny's cluster)
    insertResolvedSymbolRef(db, { callerId: caller, fileId: fid2, calleeId: tiny, calleeName: 'tiny' });
    // tiny → other (but combined would be too large at tight limit)
    insertResolvedSymbolRef(db, { callerId: tiny, fileId: fid1, calleeId: other, calleeName: 'other' });

    const clusters = clusterSymbols(db, { maxLinesPerCluster: 100 });
    // tiny (10 lines) should fold into caller (50 lines), since 10+50=60 ≤ 100
    // other (400 lines) can't merge with anyone
    const tinyCluster = clusters.find(c => c.symbolIds.includes(Number(tiny)));
    const callerCluster = clusters.find(c => c.symbolIds.includes(Number(caller)));
    // tiny and caller should be in the same cluster
    expect(tinyCluster).toBe(callerCluster);
  });

  it('undersized cluster stays separate when no fitting neighbor', () => {
    // Small cluster with only connections to clusters too large to merge
    const fid1 = insertFile(db, { path: 'tiny.ts' });
    const fid2 = insertFile(db, { path: 'huge.ts' });

    const tiny = insertSymbol(db, { fileId: fid1, name: 'tiny', startLine: 1, endLine: 10 });
    const huge = insertSymbol(db, { fileId: fid2, name: 'huge', startLine: 1, endLine: 200 });

    insertResolvedSymbolRef(db, { callerId: tiny, fileId: fid1, calleeId: huge, calleeName: 'huge' });

    // maxLines=150: tiny(10)+huge(200)=210 > 150 → can't merge
    const clusters = clusterSymbols(db, { maxLinesPerCluster: 150 });
    expect(clusters).toHaveLength(2);
  });
});

// ─── clusterSymbols — greedy merge already-same-cluster ───────────────────────

describe('clusterSymbols — greedy merge dedup', () => {
  let db: Database.Database;

  beforeEach(() => { db = openDb(':memory:'); });
  afterEach(() => { db?.close(); });

  it('handles pairs already in same cluster during greedy merge', () => {
    // Create three symbols all in the same file (auto-grouped in step 1)
    // with cross-edges that would try to merge already-merged clusters
    const fid = insertFile(db, { path: 'a.ts' });
    const s1 = insertSymbol(db, { fileId: fid, name: 'fn1', startLine: 1, endLine: 30 });
    const s2 = insertSymbol(db, { fileId: fid, name: 'fn2', startLine: 31, endLine: 60 });
    const s3 = insertSymbol(db, { fileId: fid, name: 'fn3', startLine: 61, endLine: 90 });

    // Cross-edges between same-file symbols (all same cluster from step 1)
    insertResolvedSymbolRef(db, { callerId: s1, fileId: fid, calleeId: s2, calleeName: 'fn2' });
    insertResolvedSymbolRef(db, { callerId: s2, fileId: fid, calleeId: s3, calleeName: 'fn3' });

    const clusters = clusterSymbols(db, { maxLinesPerCluster: 500 });
    // All in same file → same cluster
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.symbolIds.length).toBe(3);
  });

  it('greedy merge skips pair already merged through transitive union (ca===cb)', () => {
    // Three separate files with edges: A→B (weight 3), B→C (weight 2), A→C (weight 1)
    // Greedy merge processes highest weight first:
    //   A:B merged, then B:C merged, then A:C → find(A)===find(C) → continue
    const fid1 = insertFile(db, { path: 'x.ts' });
    const fid2 = insertFile(db, { path: 'y.ts' });
    const fid3 = insertFile(db, { path: 'z.ts' });

    const a = insertSymbol(db, { fileId: fid1, name: 'a', startLine: 1, endLine: 40 });
    const b = insertSymbol(db, { fileId: fid2, name: 'b', startLine: 1, endLine: 40 });
    const c = insertSymbol(db, { fileId: fid3, name: 'c', startLine: 1, endLine: 40 });

    // A→B: 3 edges (weight 3)
    insertResolvedSymbolRef(db, { callerId: a, fileId: fid1, calleeId: b, calleeName: 'b' });
    insertResolvedSymbolRef(db, { callerId: a, fileId: fid1, calleeId: b, calleeName: 'b' });
    insertResolvedSymbolRef(db, { callerId: a, fileId: fid1, calleeId: b, calleeName: 'b' });
    // B→C: 2 edges (weight 2)
    insertResolvedSymbolRef(db, { callerId: b, fileId: fid2, calleeId: c, calleeName: 'c' });
    insertResolvedSymbolRef(db, { callerId: b, fileId: fid2, calleeId: c, calleeName: 'c' });
    // A→C: 1 edge (weight 1) — this pair will have ca===cb after the other merges
    insertResolvedSymbolRef(db, { callerId: a, fileId: fid1, calleeId: c, calleeName: 'c' });

    const clusters = clusterSymbols(db, { maxLinesPerCluster: 500 });
    // All three should merge into one cluster
    expect(clusters).toHaveLength(1);
    expect(new Set(clusters[0]!.symbolIds)).toEqual(new Set([a, b, c]));
  });
});

// ─── buildCodebaseSummary — dependsOn/dependedOnBy sort ───────────────────────

describe('buildCodebaseSummary — module dependencies sorting', () => {
  let db: Database.Database;

  beforeEach(() => { db = openDb(':memory:'); });
  afterEach(() => { db?.close(); });

  it('sorts dependsOn and dependedOnBy arrays numerically', () => {
    // Create 3 separate modules (large enough to not merge and not be undersized)
    const fid1 = insertFile(db, { path: 'a.ts' });
    const fid2 = insertFile(db, { path: 'b.ts' });
    const fid3 = insertFile(db, { path: 'c.ts' });

    // Each symbol ≥30 lines (MIN_CLUSTER_LINES) so they won't be folded as undersized
    const s1 = insertSymbol(db, { fileId: fid1, name: 's1', startLine: 1, endLine: 100 });
    const s2 = insertSymbol(db, { fileId: fid2, name: 's2', startLine: 1, endLine: 100 });
    const s3 = insertSymbol(db, { fileId: fid3, name: 's3', startLine: 1, endLine: 100 });

    // s1 depends on both s2 and s3 → module with s1 has dependsOn with 2 entries
    insertResolvedSymbolRef(db, { callerId: s1, fileId: fid1, calleeId: s2, calleeName: 's2' });
    insertResolvedSymbolRef(db, { callerId: s1, fileId: fid1, calleeId: s3, calleeName: 's3' });
    // s3 also depends on s2 → module with s2 has 2 dependedOnBy entries
    insertResolvedSymbolRef(db, { callerId: s3, fileId: fid3, calleeId: s2, calleeName: 's2' });

    // maxLines=120: symbols can't merge (100+100=200 > 120) → 3 separate modules
    const summary = buildCodebaseSummary(db, { maxLinesPerModule: 120 });
    expect(summary.modules.length).toBe(3);

    // One module should have ≥2 dependsOn entries (the one containing s1)
    const moduleWithDeps = summary.modules.find(m => m.dependsOn.length >= 2);
    expect(moduleWithDeps).toBeDefined();
    // dependsOn should be sorted numerically
    expect(moduleWithDeps!.dependsOn[0]!).toBeLessThan(moduleWithDeps!.dependsOn[1]!);

    // At least one module should have ≥1 dependedOnBy entry
    const depended = summary.modules.filter(m => m.dependedOnBy.length >= 1);
    expect(depended.length).toBeGreaterThanOrEqual(1);
  });
});

// ─── tarjanScc — self-loop for single-node SCC ───────────────────────────────

describe('buildCodebaseSummary — module-level self-loop in tarjanScc', () => {
  let db: Database.Database;

  beforeEach(() => { db = openDb(':memory:'); });
  afterEach(() => { db?.close(); });

  it('detects module-level self-loop when a module depends on itself', () => {
    // This is unusual but can happen if a cluster has intra-module edges that
    // map to the same module in the adjacency list. Create a scenario where
    // the module adjacency includes a self-edge.
    //
    // Two symbols in different files, each calling the other.
    // With a large maxLines they merge into one module.
    // That module has self-edges in the module adjacency (both symbols are in same module).
    const fid1 = insertFile(db, { path: 'a.ts' });
    const fid2 = insertFile(db, { path: 'b.ts' });

    const s1 = insertSymbol(db, { fileId: fid1, name: 's1', startLine: 1, endLine: 40 });
    const s2 = insertSymbol(db, { fileId: fid2, name: 's2', startLine: 1, endLine: 40 });

    // Mutual references (they'll merge into one module)
    insertResolvedSymbolRef(db, { callerId: s1, fileId: fid1, calleeId: s2, calleeName: 's2' });
    insertResolvedSymbolRef(db, { callerId: s2, fileId: fid2, calleeId: s1, calleeName: 's1' });

    const summary = buildCodebaseSummary(db, { maxLinesPerModule: 500 });
    // Should merge into single module
    expect(summary.modules.length).toBe(1);
    // No module-level cycles since there's only one module
    expect(summary.cyclicGroups).toEqual([]);
  });
});

// ─── Overlap-aware lines, cycle-safe merging, generic primitives, fileMetrics ─

describe('graph-analysis v0.5.0 primitives and invariants', () => {
  let db: Database.Database;

  beforeEach(() => { db = openDb(':memory:'); });
  afterEach(() => { db?.close(); });

  it('merges overlapping/nested symbol line ranges without double counting', () => {
    expect(computeNonOverlappingLines([
      { fileId: 1, startLine: 0, endLine: 199 },
      { fileId: 1, startLine: 10, endLine: 49 },
      { fileId: 1, startLine: 50, endLine: 99 },
      { fileId: 2, startLine: 0, endLine: 29 },
    ])).toBe(230);

    const fid = insertFile(db, { path: 'src/cls.ts' });
    // Class covers lines 0..199 (200 lines); methods nested inside 10..49 and 60..99
    insertSymbol(db, { fileId: fid, name: 'BigClass', kind: 'class', startLine: 0, endLine: 199 });
    insertSymbol(db, { fileId: fid, name: 'methodA', kind: 'method', startLine: 10, endLine: 49 });
    insertSymbol(db, { fileId: fid, name: 'methodB', kind: 'method', startLine: 60, endLine: 99 });

    const clusters = clusterSymbols(db, { maxLinesPerCluster: 200 });
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.totalLines).toBe(200);
  });

  it('populates sequential cluster IDs and dependsOn edges on SymbolCluster', () => {
    const f1 = insertFile(db, { path: 'src/a.ts' });
    const f2 = insertFile(db, { path: 'src/b.ts' });
    const a = insertSymbol(db, { fileId: f1, name: 'caller', startLine: 0, endLine: 199 });
    const b = insertSymbol(db, { fileId: f2, name: 'callee', startLine: 0, endLine: 99 });
    insertResolvedSymbolRef(db, { callerId: a, fileId: f1, calleeId: b, calleeName: 'callee' });

    const clusters = clusterSymbols(db, { maxLinesPerCluster: 250 });
    expect(clusters).toHaveLength(2);
    expect(clusters.map(c => c.id)).toEqual([0, 1]);
    // Cluster 0 has 200 lines (caller), cluster 1 has 100 lines (callee)
    expect(clusters[0]!.dependsOn).toEqual([1]);
    expect(clusters[1]!.dependsOn).toEqual([]);
  });

  it('prevents indirect-path greedy merge cycles (A -> B -> C with heavy A-C edge)', () => {
    const fA = insertFile(db, { path: 'a.ts' });
    const fB = insertFile(db, { path: 'b.ts' });
    const fC = insertFile(db, { path: 'c.ts' });

    // B is 180 lines so it cannot merge with A (60) or C (60) under maxLines=200,
    // while A + C = 120 <= 200. Merging A and C would create cycle {A,C} -> B -> {A,C}.
    const a = insertSymbol(db, { fileId: fA, name: 'a', startLine: 0, endLine: 59 });
    const b = insertSymbol(db, { fileId: fB, name: 'b', startLine: 0, endLine: 179 });
    const c = insertSymbol(db, { fileId: fC, name: 'c', startLine: 0, endLine: 59 });

    insertResolvedSymbolRef(db, { callerId: a, fileId: fA, calleeId: b, calleeName: 'b' });
    insertResolvedSymbolRef(db, { callerId: b, fileId: fB, calleeId: c, calleeName: 'c' });
    insertResolvedSymbolRef(db, { callerId: a, fileId: fA, calleeId: c, calleeName: 'c' });
    insertResolvedSymbolRef(db, { callerId: a, fileId: fA, calleeId: c, calleeName: 'c' });

    const clusters = clusterSymbols(db, { maxLinesPerCluster: 200 });
    expect(clusters).toHaveLength(3);
    const adj = new Map(clusters.map(cl => [cl.id, cl.dependsOn]));
    expect(findStronglyConnectedComponents(clusters.map(cl => cl.id), adj)).toEqual([]);
  });

  it('populates totalLines, fileMetrics, and module symbols on buildCodebaseSummary', () => {
    const f1 = insertFile(db, { path: 'src/a.ts' });
    const f2 = insertFile(db, { path: 'src/b.ts' });
    // Storage lines 0..49 -> presentation max line 50; 0..199 -> 200
    insertSymbol(db, { fileId: f1, name: 'fnA', startLine: 0, endLine: 49 });
    insertSymbol(db, { fileId: f2, name: 'fnB', startLine: 0, endLine: 199 });

    const summary = buildCodebaseSummary(db);
    expect(summary.totalLines).toBe(250);
    expect(summary.fileMetrics).toEqual({
      'src/a.ts': { lines: 50, symbolCount: 1 },
      'src/b.ts': { lines: 200, symbolCount: 1 },
    });
    expect(summary.modules.flatMap(m => m.symbols).sort()).toEqual(['fnA', 'fnB']);
  });

  it('exports generic findStronglyConnectedComponents and findUndirectedConnectedComponents', () => {
    const adj = new Map<string, string[]>([
      ['a', ['b']],
      ['b', ['a']],
      ['c', ['c']],
      ['d', []],
    ]);
    expect(findStronglyConnectedComponents(['a', 'b', 'c', 'd'], adj)).toEqual([['b', 'a']]);
    expect(findStronglyConnectedComponents(['a', 'b', 'c', 'd'], adj, { includeSelfLoops: true })).toHaveLength(2);

    const ccs = findUndirectedConnectedComponents(['a', 'b', 'c', 'd'], adj, { minSize: 1 });
    expect(ccs).toHaveLength(3);
    const nonSingleton = findUndirectedConnectedComponents(['a', 'b', 'c', 'd'], adj, { minSize: 2 });
    expect(nonSingleton).toHaveLength(1);
    expect(new Set(nonSingleton[0])).toEqual(new Set(['a', 'b']));
  });

  it('detects self-loops with single-use MapIterator and generator adjacency iterables', () => {
    const targetMap = new Map<string, number>([['self', 1]]);
    const mapIterAdj = new Map<string, Iterable<string>>([
      ['self', targetMap.keys()],
      ['other', new Map<string, number>().keys()],
    ]);
    expect(
      findStronglyConnectedComponents(['self', 'other'], mapIterAdj, { includeSelfLoops: true }),
    ).toEqual([['self']]);

    function* singleUseNeighbors(): Generator<string> {
      yield 'gen';
    }
    const genAdj = new Map<string, Iterable<string>>([['gen', singleUseNeighbors()]]);
    expect(
      findStronglyConnectedComponents(['gen'], genAdj, { includeSelfLoops: true }),
    ).toEqual([['gen']]);
  });
});

// ─── Polyglot language and unit scoping ───────────────────────────────────────

describe('graph-analysis language and unit scoping', () => {
  let db: Database.Database;

  beforeEach(() => { db = openDb(':memory:'); });
  afterEach(() => { db?.close(); });

  it('scopes cycles, components, clusters, and summary by language and unit', () => {
    db.prepare("INSERT OR IGNORE INTO baseline_generations (branch, generation) VALUES ('main', 1)").run();
    const webUnit = db.prepare(
      `INSERT INTO project_units (unit_key, branch, root_path, ecosystem, tier, generation)
       VALUES ('js-ts:apps/web', 'main', 'apps/web', 'js-ts', 'required', 1)`,
    ).run().lastInsertRowid as number;
    const pyUnit = db.prepare(
      `INSERT INTO project_units (unit_key, branch, root_path, ecosystem, tier, generation)
       VALUES ('python:services/ml', 'main', 'services/ml', 'python', 'required', 1)`,
    ).run().lastInsertRowid as number;

    const webA = db.prepare(
      `INSERT INTO files (path, language, branch, layer, generation, unit_id)
       VALUES ('apps/web/a.ts', 'typescript', 'main', 'baseline', 1, ?)`,
    ).run(webUnit).lastInsertRowid as number;
    const webB = db.prepare(
      `INSERT INTO files (path, language, branch, layer, generation, unit_id)
       VALUES ('apps/web/b.ts', 'typescript', 'main', 'baseline', 1, ?)`,
    ).run(webUnit).lastInsertRowid as number;
    const pyA = db.prepare(
      `INSERT INTO files (path, language, branch, layer, generation, unit_id)
       VALUES ('services/ml/a.py', 'python', 'main', 'baseline', 1, ?)`,
    ).run(pyUnit).lastInsertRowid as number;
    const pyB = db.prepare(
      `INSERT INTO files (path, language, branch, layer, generation, unit_id)
       VALUES ('services/ml/b.py', 'python', 'main', 'baseline', 1, ?)`,
    ).run(pyUnit).lastInsertRowid as number;

    const sWebA = db.prepare(
      `INSERT INTO symbols (file_id, name, kind, start_line, end_line, layer, generation)
       VALUES (?, 'webA', 'function', 0, 39, 'baseline', 1)`,
    ).run(webA).lastInsertRowid as number;
    const sWebB = db.prepare(
      `INSERT INTO symbols (file_id, name, kind, start_line, end_line, layer, generation)
       VALUES (?, 'webB', 'function', 0, 39, 'baseline', 1)`,
    ).run(webB).lastInsertRowid as number;
    const sPyA = db.prepare(
      `INSERT INTO symbols (file_id, name, kind, start_line, end_line, layer, generation)
       VALUES (?, 'pyA', 'function', 0, 39, 'baseline', 1)`,
    ).run(pyA).lastInsertRowid as number;
    const sPyB = db.prepare(
      `INSERT INTO symbols (file_id, name, kind, start_line, end_line, layer, generation)
       VALUES (?, 'pyB', 'function', 0, 39, 'baseline', 1)`,
    ).run(pyB).lastInsertRowid as number;

    // Cycle in TypeScript unit + cycle in Python unit
    db.prepare(
      `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, resolution_method, layer, generation)
       VALUES (?, ?, ?, 'webB', 1, 'name_unit_unique', 'baseline', 1),
              (?, ?, ?, 'webA', 1, 'name_unit_unique', 'baseline', 1),
              (?, ?, ?, 'pyB', 1, 'name_unit_unique', 'baseline', 1),
              (?, ?, ?, 'pyA', 1, 'name_unit_unique', 'baseline', 1)`,
    ).run(sWebA, webA, sWebB, sWebB, webB, sWebA, sPyA, pyA, sPyB, sPyB, pyB, sPyA);

    // File imports within each unit
    db.prepare(
      `INSERT INTO file_imports (file_id, raw_import, resolved_id, layer, generation)
       VALUES (?, './b', ?, 'baseline', 1),
              (?, '.b', ?, 'baseline', 1)`,
    ).run(webA, webB, pyA, pyB);

    // Language filter: python only
    const pyCycles = detectSymbolCycles(db, { branch: 'main', language: 'python' });
    expect(pyCycles).toHaveLength(1);
    expect(new Set(pyCycles[0])).toEqual(new Set([sPyA, sPyB]));

    const pyFileComps = findConnectedComponents(db, { branch: 'main', scope: 'file', language: 'python' });
    expect(pyFileComps).toHaveLength(1);
    expect(new Set(pyFileComps[0])).toEqual(new Set([pyA, pyB]));

    // Unit filter by root_path (with trailing slash normalization) and by unit_key
    const webClusters = clusterSymbols(db, { branch: 'main', unit: './apps/web/' });
    expect(webClusters).toHaveLength(1);
    expect(new Set(webClusters[0]!.symbolIds)).toEqual(new Set([sWebA, sWebB]));

    const webSummary = buildCodebaseSummary(db, { branch: 'main', unit: 'js-ts:apps/web' });
    expect(webSummary.totalFiles).toBe(2);
    expect(webSummary.totalSymbols).toBe(2);
    expect(webSummary.totalEdges).toBe(2);
    expect(Object.keys(webSummary.fileMetrics).sort()).toEqual(['apps/web/a.ts', 'apps/web/b.ts']);
  });
});
