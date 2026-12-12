import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openDb, type Database } from '../../src/db/schema.js';
import {
  escapeLikeWildcards,
  clampInt,
  clampLimit,
  MAX_RESULT_LIMIT,
} from '../../src/db/queries/helpers.js';
import {
  getSymbolById,
  getSymbolsByName,
  listSymbols,
  listSymbolRangesByName,
  resolveSymbolRangeByName,
} from '../../src/db/queries/symbols.js';
import {
  getFileById,
  getFileByPath,
  listFiles,
  listFilesByPathPrefix,
} from '../../src/db/queries/files.js';
import {
  listResolvedEdges,
  listTypeRefs,
  listSymbolRelationships,
} from '../../src/db/queries/edges.js';
import {
  getCommitBySha,
  listRecentCommits,
  listCommitsByFile,
  listCommitsByAuthor,
  listCommitFiles,
  listCommitRefs,
  listCommitsByRef,
  hasCommitEmbeddings,
  listCommitsBySemanticQuery,
  listCommitCadence,
  listCommitSizes,
  listCommitChurnByFile,
  listCommitAuthorStats,
  listCommitMessagePrefixes,
  listCommitSchedule,
  listCommitBranchActivity,
} from '../../src/db/queries/commits.js';
import { listAnnotations } from '../../src/db/queries/annotations.js';
import { semanticSearchSymbols } from '../../src/db/queries/semantic.js';
import { resolveSymbolEdges } from '../../src/resolution/call-graph.js';
import { installFakeVec0, removeFakeVec0 } from '../helpers/fakeVec0.js';
import { insertTestCommit, insertTestFile, insertTestSymbol } from '../helpers/testDb.js';

const insertFile = (
  db: Database.Database,
  path: string,
  language = 'typescript',
  branch = '',
  layer: 'baseline' | 'overlay' = 'baseline',
) => insertTestFile(db, { path, language, branch, layer });

const insertSymbol = (
  db: Database.Database,
  fileId: number,
  name: string,
  kind = 'function',
  startLine = 1,
  endLine = 10,
  opts: Omit<Parameters<typeof insertTestSymbol>[1], 'fileId' | 'name' | 'kind' | 'startLine' | 'endLine'> = {},
) => insertTestSymbol(db, { fileId, name, kind, startLine, endLine, ...opts });

describe('queries/helpers', () => {
  it.each([
    ['100%', '100\\%'],
    ['a_b', 'a\\_b'],
    ['a%b_c', 'a\\%b\\_c'],
    ['hello', 'hello'],
    ['', ''],
    ['%%__', '\\%\\%\\_\\_'],
  ])('escapeLikeWildcards(%j) -> %j', (input, expected) => {
    expect(escapeLikeWildcards(input)).toBe(expected);
  });

  it.each<[number | undefined, number | undefined, number | undefined, number]>([
    [undefined, undefined, undefined, 1000],
    [undefined, 500, undefined, 500],
    [50, undefined, undefined, 50],
    [999999, undefined, undefined, MAX_RESULT_LIMIT],
    [0, undefined, undefined, 1],
    [-5, undefined, undefined, 1],
    [250, 20, 200, 200],
  ])('clampLimit(%s, %s, %s) -> %s', (val, def, max, expected) => {
    expect(clampLimit(val, def, max)).toBe(expected);
  });

  it('clampInt clamps to inclusive integer bounds', () => {
    expect(clampInt(undefined, 500, 10, 10_000)).toBe(500);
    expect(clampInt(3.9, 500, 10, 10_000)).toBe(10);
    expect(clampInt(250.8, 500, 10, 10_000)).toBe(250);
    expect(clampInt(99_999, 500, 10, 10_000)).toBe(10_000);
  });
});

describe('queries/files', () => {
  let db: Database.Database;
  beforeEach(() => { db = openDb(':memory:'); });
  afterEach(() => { db?.close(); });

  it('fetches files by id and path with optional branch filtering', () => {
    expect(getFileById(db, 999)).toBeUndefined();
    expect(getFileByPath(db, 'nonexistent.ts')).toBeUndefined();

    const mainId = insertFile(db, 'src/main.ts', 'typescript', 'main');
    expect(getFileById(db, mainId)).toMatchObject({ path: 'src/main.ts', language: 'typescript' });
    expect(getFileById(db, mainId, 'main')).toBeDefined();
    expect(getFileById(db, mainId, 'develop')).toBeUndefined();
    expect(getFileByPath(db, 'src/main.ts', 'main')?.id).toBe(mainId);
    expect(getFileByPath(db, 'src/main.ts', 'other')).toBeUndefined();

    insertFile(db, 'dup.ts', 'typescript', '');
    const featId = insertFile(db, 'dup.ts', 'typescript', 'feature');
    expect(getFileByPath(db, 'dup.ts', 'feature')?.id).toBe(featId);
  });

  it('lists files and matches path prefixes with limits, branches, and LIKE escaping', () => {
    expect(listFiles(db)).toEqual([]);
    insertFile(db, 'src/a.ts', 'typescript', 'main');
    insertFile(db, 'src/deep/b.ts', 'typescript', 'main');
    insertFile(db, 'src/a.ts', 'typescript', 'feat');
    insertFile(db, 'src', 'typescript', 'main');
    insertFile(db, 'lib/c.ts', 'typescript', 'develop');
    insertFile(db, 'a%b/test.ts', 'typescript', 'main');

    expect(listFiles(db)).toHaveLength(6);
    expect(listFiles(db, 2)).toHaveLength(2);
    expect(listFiles(db, undefined, 'develop').map((f) => f.path)).toEqual(['lib/c.ts']);

    expect(listFilesByPathPrefix(db, '')).toEqual([]);
    expect(listFilesByPathPrefix(db, '  ')).toEqual([]);
    expect(listFilesByPathPrefix(db, 'src', 'main')).toHaveLength(3); // exact + 2 nested
    expect(listFilesByPathPrefix(db, 'src/', 'main')).toHaveLength(3);
    expect(listFilesByPathPrefix(db, 'src/deep/', 'main')).toHaveLength(1);
    expect(listFilesByPathPrefix(db, 'src', 'main', 2)).toHaveLength(2);
    expect(listFilesByPathPrefix(db, 'a%b', 'main')).toHaveLength(1);
  });
});

describe('queries/symbols', () => {
  let db: Database.Database;
  beforeEach(() => { db = openDb(':memory:'); });
  afterEach(() => { db?.close(); });

  it('fetches symbol by id with 1-based UTF-16 coordinates and parent name', () => {
    expect(getSymbolById(db, 999)).toBeUndefined();
    const fid = insertFile(db, 'unicode.ts');
    const unicodePrefixWidth = 'é🚀 '.length;
    const parentId = insertSymbol(db, fid, 'MyClass', 'class', 0, 10);
    const childId = insertSymbol(db, fid, 'café', 'method', 2, 4, {
      parentSymbolId: parentId,
      startCharacter: unicodePrefixWidth,
      endCharacter: unicodePrefixWidth + 8,
      selectionLine: 2,
      selectionCharacter: unicodePrefixWidth + 2,
    });

    expect(getSymbolById(db, childId)).toMatchObject({
      name: 'café',
      kind: 'method',
      file_path: 'unicode.ts',
      parent_name: 'MyClass',
      start_line: 3,
      start_character: unicodePrefixWidth + 1,
      end_line: 5,
      end_character: unicodePrefixWidth + 9,
      selection_line: 3,
      selection_character: unicodePrefixWidth + 3,
    });
  });

  it('queries symbols by name across match modes, filters, and LIKE escaping', () => {
    const fMain = insertFile(db, 'src/a.ts', 'typescript', 'main');
    const fDev = insertFile(db, 'src/a.ts', 'typescript', 'dev');
    const fLib = insertFile(db, 'lib/b.py', 'python', 'main');
    insertSymbol(db, fMain, 'handleClick', 'function');
    insertSymbol(db, fMain, 'handleSubmit', 'class');
    insertSymbol(db, fMain, 'my%func', 'function');
    insertSymbol(db, fMain, 'my_func', 'function');
    insertSymbol(db, fDev, 'handleClick', 'function');
    insertSymbol(db, fLib, 'fetchHandle', 'function');

    expect(getSymbolsByName(db, 'HANDLECLICK', { branch: 'main' })).toHaveLength(1);
    expect(getSymbolsByName(db, 'nope')).toEqual([]);
    expect(getSymbolsByName(db, 'handle', { matchMode: 'prefix', branch: 'main' })).toHaveLength(2);
    expect(getSymbolsByName(db, 'handle', { matchMode: 'prefix', kind: 'class', branch: 'main' })).toHaveLength(1);
    expect(getSymbolsByName(db, 'handle', { matchMode: 'contains', branch: 'main' })).toHaveLength(3);
    expect(getSymbolsByName(db, 'handle', { matchMode: 'contains', pathPrefix: 'src/', branch: 'main' })).toHaveLength(2);
    expect(getSymbolsByName(db, 'handle', { matchMode: 'contains', language: 'python' })).toHaveLength(1);
    expect(getSymbolsByName(db, 'my%', { matchMode: 'prefix' }).map((s) => s.name)).toEqual(['my%func']);
  });

  it('paginates listSymbols and resolves unambiguous/missing/ambiguous symbol ranges', () => {
    expect(listSymbols(db)).toEqual([]);
    const f1 = insertFile(db, 'a.ts', 'typescript', 'main');
    const f2 = insertFile(db, 'b.ts', 'typescript', 'dev');
    for (let i = 0; i < 4; i++) insertSymbol(db, f1, `sym${i}`, i === 0 ? 'class' : 'function', 10 + i, 20 + i);
    insertSymbol(db, f2, 'sym0', 'class', 1, 5);

    expect(listSymbols(db, { kind: 'class' })).toHaveLength(2);
    const page1 = listSymbols(db, { limit: 2, offset: 0 });
    const page2 = listSymbols(db, { limit: 2, offset: 2 });
    expect(page1).toHaveLength(2);
    expect(page2).toHaveLength(2);
    expect(page1.map((s) => s.id).filter((id) => page2.some((s) => s.id === id))).toEqual([]);

    expect(listSymbolRangesByName(db, 'nonexistent')).toEqual([]);
    expect(listSymbolRangesByName(db, 'sym1')[0]).toMatchObject({ start_line: 12, end_line: 22, file_path: 'a.ts' });
    expect(listSymbolRangesByName(db, 'sym0', { path: 'a.ts' })).toHaveLength(1);
    expect(listSymbolRangesByName(db, 'sym0', { branch: 'main' })).toHaveLength(1);

    expect(resolveSymbolRangeByName(db, 'sym1').outcome).toBe('resolved');
    expect(resolveSymbolRangeByName(db, 'nope')).toMatchObject({ outcome: 'missing', symbol: 'nope' });
    const amb = resolveSymbolRangeByName(db, 'sym0');
    expect(amb.outcome).toBe('ambiguous');
    if (amb.outcome === 'ambiguous') expect(amb.candidates).toHaveLength(2);
  });
});

describe('queries/edges', () => {
  let db: Database.Database;
  let fid: number;
  let callerId: number;
  let calleeId: number;

  beforeEach(() => {
    db = openDb(':memory:');
    fid = insertFile(db, 'a.ts');
    callerId = insertSymbol(db, fid, 'caller');
    calleeId = insertSymbol(db, fid, 'callee');
  });
  afterEach(() => { db?.close(); });

  it('lists and filters call edges, type refs, and symbol relationships with 1-based coords', () => {
    expect(listResolvedEdges(db)).toEqual([]);
    expect(listTypeRefs(db)).toEqual([]);
    expect(listSymbolRelationships(db)).toEqual([]);

    const fFeat = insertFile(db, 'b.ts', 'typescript', 'feature');
    const featSym = insertSymbol(db, fFeat, 'featFn');

    db.prepare(`INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_character, resolution_method) VALUES (?, ?, ?, 'callee', 5, 8, 'scip')`).run(callerId, fid, calleeId);
    db.prepare(`INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, resolution_method) VALUES (?, ?, NULL, 'other', 10, 'heuristic')`).run(callerId, fid);
    db.prepare(`INSERT INTO symbol_refs (caller_id, file_id, callee_name, call_line, resolution_method) VALUES (?, ?, 'featCallee', 2, 'scip')`).run(featSym, fFeat);

    expect(listResolvedEdges(db, { resolvedOnly: true })[0]).toMatchObject({
      caller_name: 'caller', callee_name: 'callee', call_line: 6, call_character: 9,
    });
    expect(listResolvedEdges(db, { fileId: fid })).toHaveLength(2);
    expect(listResolvedEdges(db, { methods: ['scip'] })).toHaveLength(2);
    expect(listResolvedEdges(db, { branch: 'feature' })).toHaveLength(1);
    expect(listResolvedEdges(db, { limit: 2 })).toHaveLength(2);

    db.prepare(`INSERT INTO type_refs (file_id, symbol_id, type_id, type_name, type_name_bare, ref_line, ref_character, resolution_method) VALUES (?, ?, ?, 'Promise<string>', 'Promise', 5, 7, 'scip')`).run(fid, callerId, calleeId);
    db.prepare(`INSERT INTO type_refs (file_id, symbol_id, type_name, type_name_bare, ref_line, resolution_method) VALUES (?, ?, 'Unres', 'Unres', 2, 'heuristic')`).run(fid, callerId);
    db.prepare(`INSERT INTO type_refs (file_id, symbol_id, type_name, type_name_bare, ref_line, resolution_method) VALUES (?, ?, 'FeatT', 'FeatT', 1, 'scip')`).run(fFeat, featSym);

    expect(listTypeRefs(db, { resolvedOnly: true })[0]).toMatchObject({
      type_name: 'Promise<string>', type_name_bare: 'Promise', ref_line: 6, ref_character: 8,
    });
    expect(listTypeRefs(db, { fileId: fid })).toHaveLength(2);
    expect(listTypeRefs(db, { methods: ['scip'] })).toHaveLength(2);
    expect(listTypeRefs(db, { branch: 'feature' })).toHaveLength(1);
    expect(listTypeRefs(db, { limit: 2 })).toHaveLength(2);

    db.prepare(`INSERT INTO symbol_relationships (file_id, source_symbol_id, target_symbol_id, target_symbol_name, relationship_type, line, character, resolution_method) VALUES (?, ?, ?, 'Base', 'extends', 5, 3, 'scip')`).run(fid, callerId, calleeId);
    db.prepare(`INSERT INTO symbol_relationships (file_id, source_symbol_id, target_symbol_name, relationship_type, line, resolution_method) VALUES (?, ?, 'Iface', 'implements', 10, 'heuristic')`).run(fid, callerId);
    db.prepare(`INSERT INTO symbol_relationships (file_id, source_symbol_id, target_symbol_name, relationship_type, line, resolution_method) VALUES (?, ?, 'FeatBase', 'extends', 1, 'scip')`).run(fFeat, featSym);

    expect(listSymbolRelationships(db, { resolvedOnly: true })[0]).toMatchObject({
      relationship_type: 'extends', target_symbol_name: 'Base', line: 6, character: 4,
    });
    expect(listSymbolRelationships(db, { relationshipType: 'implements' })).toHaveLength(1);
    expect(listSymbolRelationships(db, { methods: ['scip'] })).toHaveLength(2);
    expect(listSymbolRelationships(db, { fileId: fid })).toHaveLength(2);
    expect(listSymbolRelationships(db, { branch: 'feature' })).toHaveLength(1);
    expect(listSymbolRelationships(db, { limit: 2 })).toHaveLength(2);
  });

  it('remaps replacement targets and never returns hidden target IDs', () => {
    const baselineTargetFile = insertFile(db, 'target.ts');
    const oldCallTarget = insertSymbol(db, baselineTargetFile, 'targetFn');
    const oldTypeTarget = insertSymbol(db, baselineTargetFile, 'TargetType', 'class');
    const oldBaseTarget = insertSymbol(db, baselineTargetFile, 'BaseType', 'class');
    db.prepare(`INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, definition_path, definition_line, resolution_method) VALUES (?, ?, ?, 'targetFn', 0, 'target.ts', 0, 'scip_definition')`).run(callerId, fid, oldCallTarget);
    db.prepare(`INSERT INTO type_refs (file_id, symbol_id, type_id, type_name, type_name_bare, ref_line, definition_path, definition_line, resolution_method) VALUES (?, ?, ?, 'TargetType', 'TargetType', 0, 'target.ts', 1, 'scip_definition')`).run(fid, callerId, oldTypeTarget);
    db.prepare(`INSERT INTO symbol_relationships (file_id, source_symbol_id, target_symbol_id, target_symbol_name, relationship_type, line, definition_path, definition_line, resolution_method) VALUES (?, ?, ?, 'BaseType', 'extends', 0, 'target.ts', 2, 'scip_definition')`).run(fid, callerId, oldBaseTarget);

    const overlayTargetFile = insertFile(db, 'target.ts', 'typescript', '', 'overlay');
    const newCallTarget = insertSymbol(db, overlayTargetFile, 'targetFn', 'function', 0, 0, { layer: 'overlay' });
    const newTypeTarget = insertSymbol(db, overlayTargetFile, 'TargetType', 'class', 1, 1, { layer: 'overlay' });
    const newBaseTarget = insertSymbol(db, overlayTargetFile, 'BaseType', 'class', 2, 2, { layer: 'overlay' });
    db.prepare("INSERT INTO dirty_files (path, branch, overlay_gen) VALUES ('target.ts', '', 0)").run();
    resolveSymbolEdges(db, { overlayOnly: true, branch: '' });

    expect(listResolvedEdges(db, { resolvedOnly: true })[0]?.callee_id).toBe(newCallTarget);
    expect(listTypeRefs(db, { resolvedOnly: true })[0]?.type_id).toBe(newTypeTarget);
    expect(listSymbolRelationships(db, { resolvedOnly: true })[0]?.target_symbol_id).toBe(newBaseTarget);

    db.prepare('DELETE FROM files WHERE id = ?').run(overlayTargetFile);
    expect(listResolvedEdges(db, { resolvedOnly: true })).toEqual([]);
    expect(listTypeRefs(db, { resolvedOnly: true })).toEqual([]);
    expect(listSymbolRelationships(db, { resolvedOnly: true })).toEqual([]);
  });
});

describe('queries/commits', () => {
  let db: Database.Database;
  beforeEach(() => { db = openDb(':memory:'); });
  afterEach(() => { db?.close(); });

  it('looks up commits by exact/prefix SHA, recency, author, files, renames, and refs', () => {
    expect(listRecentCommits(db)).toEqual([]);
    expect(hasCommitEmbeddings(db)).toBe(false);
    expect(listCommitsBySemanticQuery(db, [])).toEqual([]);
    expect(listCommitsBySemanticQuery(db, [1, 2, 3])).toEqual([]);

    insertTestCommit(db, 'abc123def456', 'Alice Johnson', 'alice@example.com', 1700000000, 'fix: bug');
    insertTestCommit(db, 'abc123999999', 'Bob', 'bob@corp.io', 1700001000, 'feat: feature');
    insertTestCommit(db, 'def999000111', 'Alice Johnson', 'alice@example.com', 1700100000, 'no prefix');

    expect(getCommitBySha(db, 'abc123def456')?.author).toBe('Alice Johnson');
    expect(getCommitBySha(db, 'def999')?.sha).toBe('def999000111');
    expect(getCommitBySha(db, 'abc123')).toBeUndefined(); // ambiguous
    expect(getCommitBySha(db, 'zzz')).toBeUndefined();

    expect(listRecentCommits(db, 2).map((c) => c.sha)).toEqual(['def999000111', 'abc123999999']);
    expect(listCommitsByAuthor(db, 'Alice')).toHaveLength(2);
    expect(listCommitsByAuthor(db, 'corp.io')).toHaveLength(1);

    const insFile = db.prepare('INSERT INTO commit_files (commit_sha, file_path, change_type, insertions, deletions) VALUES (?, ?, ?, ?, ?)');
    insFile.run('abc123def456', 'src/main.ts', 'modified', 10, 5);
    insFile.run('abc123def456', 'src/{old.ts => new.ts}', 'renamed', 2, 1);
    insFile.run('abc123999999', 'old.ts => new.ts', 'renamed', 20, 3);
    insFile.run('def999000111', 'src/main.ts', 'modified', 30, 5);

    expect(listCommitsByFile(db, 'src/main.ts')).toHaveLength(2);
    expect(listCommitsByFile(db, 'src/main.ts', 1)).toHaveLength(1);
    expect(listCommitsByFile(db, 'missing.ts')).toEqual([]);
    expect(listCommitsByFile(db, 'src/new.ts')).toHaveLength(1);
    expect(listCommitsByFile(db, 'src/old.ts')).toHaveLength(1);
    expect(listCommitsByFile(db, 'new.ts')).toHaveLength(1);
    expect(listCommitsByFile(db, 'old.ts')).toHaveLength(1);

    expect(listCommitFiles(db, 'abc123def456')).toHaveLength(2);
    expect(listCommitFiles(db, 'nosha')).toEqual([]);

    const insRef = db.prepare('INSERT INTO commit_refs (commit_sha, ref_name, ref_type) VALUES (?, ?, ?)');
    insRef.run('abc123def456', 'refs/heads/main', 'branch');
    insRef.run('abc123999999', 'refs/heads/feature-x', 'branch');

    expect(listCommitRefs(db, 'abc123def456')[0]?.ref_name).toBe('refs/heads/main');
    expect(listCommitRefs(db, 'def999000111')).toEqual([]);
    expect(listCommitsByRef(db, 'refs/heads/main')).toHaveLength(1);
    expect(listCommitsByRef(db, 'feature-x')).toHaveLength(1);
    expect(listCommitsByRef(db, '')).toHaveLength(2);
  });

  it('computes commit statistics (cadence, sizes, churn, authors, prefixes, schedule, branch activity, date/author/limit filters)', () => {
    insertTestCommit(db, 'old', 'Alice', 'alice@e.com', 1600000000, 'fix: old');
    insertTestCommit(db, 'c1', 'Alice', 'alice@e.com', 1700000000, 'fix: bug');
    insertTestCommit(db, 'c2', 'Bob', 'bob@e.com', 1700001000, 'feat: thing');
    insertTestCommit(db, 'c3', 'Alice', 'alice@e.com', 1700100000, 'no prefix here');

    const insFile = db.prepare('INSERT INTO commit_files (commit_sha, file_path, change_type, insertions, deletions) VALUES (?, ?, ?, ?, ?)');
    insFile.run('c1', 'hot.ts', 'modified', 50, 10);
    insFile.run('c1', 'cold.ts', 'modified', 2, 1);
    insFile.run('c2', 'hot.ts', 'modified', 30, 5);
    db.prepare("INSERT INTO commit_refs (commit_sha, ref_name, ref_type) VALUES ('c1', 'main', 'branch'), ('c3', 'main', 'branch')").run();

    expect(listCommitCadence(db, 'day', { since: '2023-11-01' })).toHaveLength(2);
    expect(listCommitCadence(db, 'month', { since: '2023-11-01' })).toHaveLength(1);
    expect(listCommitCadence(db, 'day', { author: 'Bob' }).reduce((s, r) => s + r.commits, 0)).toBe(1);

    expect(listCommitSizes(db, { since: '2023-11-14T00:00:00Z' }).find((r) => r.sha === 'c1')).toMatchObject({ insertions: 52, deletions: 11 });
    expect(listCommitSizes(db, { until: '2021-01-01' }).map((r) => r.sha)).toEqual(['old']);
    expect(listCommitSizes(db, { since: 'not-a-date' })).toHaveLength(4);
    expect(listCommitSizes(db, { limit: 2 })).toHaveLength(2);

    const churn = listCommitChurnByFile(db);
    expect(churn[0]).toMatchObject({ file_path: 'hot.ts', total_churn: 95, commit_count: 2 });
    expect(listCommitChurnByFile(db, { author: 'Bob' })).toHaveLength(1);

    const authors = listCommitAuthorStats(db);
    expect(authors.find((a) => a.author === 'Alice')?.commit_count).toBe(3);

    const prefixes = listCommitMessagePrefixes(db);
    expect(prefixes.find((p) => p.prefix === 'fix:')?.count).toBe(2);
    expect(prefixes.find((p) => p.prefix === '(other)')).toBeDefined();

    const schedule = listCommitSchedule(db);
    expect(schedule.length).toBeGreaterThan(0);
    expect(typeof schedule[0]!.day_of_week).toBe('number');
    expect(typeof schedule[0]!.hour_of_day).toBe('number');

    expect(listCommitBranchActivity(db)).toEqual([expect.objectContaining({ ref_name: 'main', commits: 2 })]);
  });
});

describe('queries/annotations', () => {
  let db: Database.Database;
  beforeEach(() => { db = openDb(':memory:'); });
  afterEach(() => { db?.close(); });

  it('lists annotations filtered by kind, path, limit, and joined symbol name', () => {
    expect(listAnnotations(db, 'TODO')).toEqual([]);
    const f1 = insertFile(db, 'a.ts');
    const f2 = insertFile(db, 'b.ts');
    const sid = insertSymbol(db, f1, 'myFunc');
    db.prepare(`INSERT INTO annotations (file_id, kind, line, text, symbol_id) VALUES (?, 'TODO', 10, 'fix this', ?)`).run(f1, sid);
    db.prepare(`INSERT INTO annotations (file_id, kind, line, text) VALUES (?, 'FIXME', 20, 'broken')`).run(f1);
    db.prepare(`INSERT INTO annotations (file_id, kind, line, text) VALUES (?, 'TODO', 1, 'other')`).run(f2);

    const todos = listAnnotations(db, 'TODO', 'a.ts');
    expect(todos).toHaveLength(1);
    expect(todos[0]).toMatchObject({ text: 'fix this', file_path: 'a.ts', line: 11, symbol_name: 'myFunc' });
    expect(listAnnotations(db, 'TODO', undefined, 1)).toHaveLength(1);
  });
});

describe('queries/semantic', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = openDb(':memory:');
    for (const branch of ['', 'main', 'dev']) {
      db.prepare('INSERT INTO baseline_generations (branch, generation) VALUES (?, 0)').run(branch);
    }
  });
  afterEach(() => { db?.close(); });

  it('returns empty for empty vector or missing embeddings table', () => {
    expect(semanticSearchSymbols(db, { queryVector: [] })).toEqual([]);
    expect(semanticSearchSymbols(db, { queryVector: [1, 2, 3], branch: 'main' })).toEqual([]);
  });

  it('searches via real vec0 when available and via fakeVec0 with filters', () => {
    const fMain = insertFile(db, 'src/a.ts', 'typescript', 'main');
    const fDev = insertFile(db, 'lib/b.py', 'python', 'dev');
    const s1 = insertSymbol(db, fMain, 'mainFn', 'function', 1, 5);
    const s2 = insertSymbol(db, fDev, 'devCls', 'class', 1, 5);

    let hasVec = false;
    try {
      db.prepare('CREATE VIRTUAL TABLE symbol_embeddings USING vec0(embedding float[3])').run();
      hasVec = true;
    } catch { /* sqlite-vec unavailable */ }

    if (hasVec) {
      db.prepare('INSERT INTO symbol_embeddings (rowid, embedding) VALUES (?, ?)').run(s1, JSON.stringify([0.1, 0.2, 0.3]));
      db.prepare('INSERT INTO symbol_embeddings (rowid, embedding) VALUES (?, ?)').run(s2, JSON.stringify([0.1, 0.2, 0.3]));
      expect(semanticSearchSymbols(db, { queryVector: [0.1, 0.2, 0.3] }).length).toBeGreaterThanOrEqual(2);
      expect(semanticSearchSymbols(db, { queryVector: [0.1, 0.2, 0.3], branch: 'main', kind: 'function', pathPrefix: 'src/', language: 'typescript' }).every((r) => r.file_branch === 'main')).toBe(true);
      db.exec('DROP TABLE symbol_embeddings');
    }

    installFakeVec0(db, [
      { symbol_id: s1, name: 'mainFn', kind: 'function', file_path: 'src/a.ts', start_line: 1, end_line: 5, score: 0.05, file_branch: 'main', file_language: 'typescript' },
      { symbol_id: s2, name: 'devCls', kind: 'class', file_path: 'lib/b.py', start_line: 1, end_line: 5, score: 0.1, file_branch: 'dev', file_language: 'python' },
    ]);
    try {
      expect(semanticSearchSymbols(db, { queryVector: [0.1, 0.2, 0.3], branch: 'main', kind: 'function', pathPrefix: 'src/', language: 'typescript' }).map((r) => r.name)).toEqual(['mainFn']);
    } finally {
      removeFakeVec0(db);
    }
  });

  it('joins semantic results through effective replacement rows', () => {
    db.exec('CREATE TABLE symbol_embeddings (rowid INTEGER PRIMARY KEY, embedding TEXT)');
    db.prepare(`INSERT INTO files (id, path, branch, language, source, layer, generation) VALUES (1, 'src/semantic.ts', 'main', 'typescript', '', 'baseline', 1), (2, 'src/semantic.ts', 'main', 'typescript', '', 'overlay', 0)`).run();
    db.prepare(`INSERT INTO symbols (id, file_id, name, kind, start_line, end_line, layer, generation) VALUES (1, 1, 'baselineSemantic', 'function', 0, 0, 'baseline', 1), (2, 2, 'overlaySemantic', 'function', 0, 0, 'overlay', 0)`).run();
    db.prepare("INSERT INTO dirty_files (path, branch, overlay_gen) VALUES ('src/semantic.ts', 'main', 0)").run();

    const originalPrepare = db.prepare.bind(db);
    (db as unknown as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
      if (!sql.toLowerCase().includes('embedding match')) return originalPrepare(sql);
      expect(sql).toContain('JOIN effective_symbols');
      expect(sql).toContain('JOIN effective_files');
      return {
        all: () => originalPrepare(
          `SELECT s.*, NULL AS parent_name, f.path AS file_path, f.branch AS file_branch, f.language AS file_language, 0.01 AS score
             FROM effective_symbols s JOIN effective_files f ON f.id = s.file_id`,
        ).all(),
      };
    }) as typeof db.prepare;

    try {
      expect(semanticSearchSymbols(db, { queryVector: [0.1] }).map((r) => r.name)).toEqual(['overlaySemantic']);
      originalPrepare('DELETE FROM files WHERE id = 2').run();
      expect(semanticSearchSymbols(db, { queryVector: [0.1] })).toEqual([]);
    } finally {
      (db as unknown as { prepare: typeof db.prepare }).prepare = originalPrepare;
      db.exec('DROP TABLE symbol_embeddings');
    }
  });
});
