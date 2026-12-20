import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../src/db/schema.js';
import { createDerivedIndexService, executeDerivedStage, DerivedIndexService, sqliteSymbolKey } from '../../src/indexer/derived-indexes.js';
import { getOverlayDelta } from '../../src/indexer/run-state.js';
import { installStagingEffectiveViews } from '../../src/indexer/staging-views.js';
import { getLogger } from '../../src/logger.js';
import type {
  OverlayDeltaRead, OverlayDerivedInput, RepoPath, SourceReader, SymbolKey,
} from '../../src/services/contracts.js';
import {
  baselineInput as baseline, derivedFile, derivedIds, derivedSymbol, mockEmbeddingProvider as embedder, openDerivedDb,
} from '../helpers/derived-indexes.js';
import { testPipelineContext } from '../helpers/pipeline-context.js';

let db: Database.Database;
const file = (path: string, options?: Parameters<typeof derivedFile>[2]) => derivedFile(db, path, options);
const symbol = (fileId: number, name: string, options?: Parameters<typeof derivedSymbol>[3]) => derivedSymbol(db, fileId, name, options);

function importFile(source: number, target: number, generation = 1): void {
  db.prepare(
    "INSERT INTO file_imports (file_id, raw_import, resolved_id, resolution_method, layer, generation) VALUES (?, 'target', ?, 'filesystem_exact', 'baseline', ?)",
  ).run(source, target, generation);
}

function ref(source: number, caller: number, target: number, generation = 1): void {
  db.prepare(
    "INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, resolution_method, layer, generation) VALUES (?, ?, ?, 'target', 0, 'name_same_file', 'baseline', ?)",
  ).run(caller, source, target, generation);
}

function sourceReader(entries: Record<string, string> = {}): SourceReader {
  return { get: (key) => {
    const source = entries[key.path];
    return source === undefined ? undefined : { key, source, hash: 'hash', sizeBytes: source.length };
  } };
}

function overlay(options: {
  changed?: string[]; affected?: string[]; stale?: SymbolKey[]; sources?: SourceReader;
} = {}): OverlayDerivedInput {
  const delta: OverlayDeltaRead = {
    requestedPaths: options.changed ?? [],
    changedPaths: new Set(options.changed ?? []),
    affectedPaths: new Set(options.affected ?? []),
    staleSymbols: options.stale ?? [],
  };
  return { branch: 'main', delta, sources: options.sources ?? sourceReader(), control: { checkpoint: vi.fn() } };
}

function local(path: string, name: string): SymbolKey {
  return { kind: 'local', file: { branch: 'main', path: path as RepoPath }, name, symbolKind: 'function', selection: { line: 0, character: 0 } };
}

function fts(): Array<{ rowid: number; name: string }> {
  return db.prepare('SELECT rowid, name FROM symbols_fts ORDER BY rowid').all() as Array<{ rowid: number; name: string }>;
}

function metrics(): Array<{ symbol_id: number; cyclomatic: number }> {
  return db.prepare('SELECT symbol_id, cyclomatic FROM symbol_metrics ORDER BY symbol_id').all() as Array<{ symbol_id: number; cyclomatic: number }>;
}

function vectorIds(): number[] {
  return derivedIds(db, 'symbol_embeddings');
}

function reverse(): Array<{ file_id: number; dependent_id: number; dep_kind: string }> {
  return db.prepare('SELECT file_id, dependent_id, dep_kind FROM reverse_deps ORDER BY file_id, dependent_id, dep_kind').all() as Array<{ file_id: number; dependent_id: number; dep_kind: string }>;
}

beforeEach(() => {
  db = openDerivedDb();
});

afterEach(() => {
  db.close();
});

describe('DerivedIndexService', () => {
  it('rebuilds only candidate IDs and keeps active and other-branch rows intact', async () => {
    const oldA = file('/repo/a.ts');
    const oldB = file('/repo/b.ts');
    const oldCaller = symbol(oldA, 'oldCaller');
    const oldTarget = symbol(oldB, 'oldTarget');
    importFile(oldA, oldB);
    ref(oldA, oldCaller, oldTarget);
    const feature = file('/repo/a.ts', { branch: 'feature' });
    const featureSymbol = symbol(feature, 'featureOnly');
    const provider = embedder();
    const service = createDerivedIndexService(db, { embedder: provider });
    expect(service.indexes.map((index) => index.name)).toEqual(['reverse-deps', 'metrics', 'embedding', 'fts-refresh']);
    await service.rebuild(baseline());

    const candidateA = file('/repo/a.ts', { generation: 2 });
    const candidateB = file('/repo/b.ts', { generation: 2 });
    const candidateCaller = symbol(candidateA, 'candidateCaller', { generation: 2 });
    const candidateTarget = symbol(candidateB, 'candidateTarget', { generation: 2 });
    importFile(candidateA, candidateB, 2);
    ref(candidateA, candidateCaller, candidateTarget, 2);
    await service.rebuild(baseline('main', 2));
    await service.rebuild(baseline('main', 2));

    expect(fts()).toEqual([
      { rowid: oldCaller, name: 'oldCaller' }, { rowid: oldTarget, name: 'oldTarget' },
      { rowid: candidateCaller, name: 'candidateCaller' }, { rowid: candidateTarget, name: 'candidateTarget' },
    ]);
    expect(fts().some((row) => row.rowid === featureSymbol)).toBe(false);
    expect(metrics().map((row) => row.symbol_id)).toEqual([oldCaller, oldTarget, candidateCaller, candidateTarget]);
    expect(vectorIds()).toEqual([oldCaller, oldTarget, candidateCaller, candidateTarget]);
    expect(reverse()).toEqual([
      { file_id: oldB, dependent_id: oldA, dep_kind: 'import' },
      { file_id: oldB, dependent_id: oldA, dep_kind: 'ref' },
      { file_id: candidateB, dependent_id: candidateA, dep_kind: 'import' },
      { file_id: candidateB, dependent_id: candidateA, dep_kind: 'ref' },
    ]);
  });

  it('applies one overlay invalidation to all indexes and uses supplied source snapshots', async () => {
    const a = file('/repo/a.ts');
    const b = file('/repo/b.ts');
    const c = file('/repo/c.ts');
    const oldA = symbol(a, 'oldA');
    const stableB = symbol(b, 'stableB');
    const stableC = symbol(c, 'stableC');
    importFile(a, b);
    importFile(b, a);
    importFile(c, b);
    ref(b, stableB, oldA);
    const provider = embedder();
    const service = new DerivedIndexService(db, { rootDir: '/repo', embedder: provider });
    await service.rebuild(baseline());

    const overlayA = file('/repo/a.ts', { layer: 'overlay', generation: 0 });
    const newA = symbol(overlayA, 'newA', { layer: 'overlay', generation: 0, end: 3 });
    db.prepare("INSERT INTO dirty_files (path, branch, overlay_gen) VALUES ('/repo/a.ts', 'main', 0)").run();
    db.prepare("INSERT INTO file_imports (file_id, raw_import, resolved_id, resolution_method, layer, generation) VALUES (?, 'target', ?, 'filesystem_exact', 'overlay', 0)").run(overlayA, c);
    db.prepare("INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, resolution_method, layer, generation) VALUES (?, ?, ?, 'target', 0, 'name_same_file', 'overlay', 0)").run(newA, overlayA, stableC);
    db.prepare("UPDATE symbol_refs SET callee_id = ?, resolution_method = 'name_same_file' WHERE caller_id = ?").run(newA, stableB);

    await service.applyOverlay(overlay({
      changed: ['/repo/a.ts'],
      stale: [local('a.ts', 'oldA')],
      sources: sourceReader({ 'a.ts': 'function newA() {\n if (true) {}\n for (;;) {}\n}' }),
    }));

    expect(fts()).toEqual([
      { rowid: stableB, name: 'stableB' }, { rowid: stableC, name: 'stableC' }, { rowid: newA, name: 'newA' },
    ]);
    expect(metrics()).toEqual([
      { symbol_id: stableB, cyclomatic: 1 }, { symbol_id: stableC, cyclomatic: 1 }, { symbol_id: newA, cyclomatic: 3 },
    ]);
    expect(vectorIds()).toEqual([stableB, stableC, newA]);
    expect(reverse()).toEqual([
      { file_id: b, dependent_id: c, dep_kind: 'import' },
      { file_id: c, dependent_id: overlayA, dep_kind: 'import' },
      { file_id: c, dependent_id: overlayA, dep_kind: 'ref' },
      { file_id: overlayA, dependent_id: b, dep_kind: 'import' },
      { file_id: overlayA, dependent_id: b, dep_kind: 'ref' },
    ]);
  });

  it('keeps stale vectors inert without a provider while refreshing relational indexes', async () => {
    const a = file('/repo/a.ts');
    const old = symbol(a, 'old');
    await createDerivedIndexService(db, { embedder: embedder() }).rebuild(baseline());

    const replacement = file('/repo/a.ts', { layer: 'overlay', generation: 0 });
    const current = symbol(replacement, 'current', { layer: 'overlay', generation: 0 });
    db.prepare("INSERT INTO dirty_files (path, branch, overlay_gen) VALUES ('/repo/a.ts', 'main', 0)").run();
    await createDerivedIndexService(db).applyOverlay(overlay({ changed: ['/repo/a.ts'], stale: [sqliteSymbolKey(old)] }));

    expect(fts()).toEqual([{ rowid: current, name: 'current' }]);
    expect(metrics().map((row) => row.symbol_id)).toEqual([current]);
    expect(vectorIds()).toEqual([old]);
    expect(db.prepare('SELECT rowid FROM symbol_embeddings_hashes').all()).toEqual([{ rowid: old }]);
  });

  it('invalidates an old logical key but does not keep vectors for an ineligible replacement', async () => {
    const a = file('/repo/a.ts');
    const old = symbol(a, 'same');
    const service = createDerivedIndexService(db, { rootDir: '/repo', embedder: embedder() });
    await service.rebuild(baseline());
    const replacement = file('/repo/a.ts', { layer: 'overlay', generation: 0 });
    const current = symbol(replacement, 'same', { layer: 'overlay', generation: 0, signature: null });
    db.prepare("INSERT INTO dirty_files (path, branch, overlay_gen) VALUES ('/repo/a.ts', 'main', 0)").run();

    await service.applyOverlay(overlay({ changed: ['/repo/a.ts'], stale: [local('a.ts', 'same')] }));

    expect(fts()).toEqual([{ rowid: current, name: 'same' }]);
    expect(vectorIds()).toEqual([]);
    expect(db.prepare('SELECT rowid FROM symbol_embeddings_hashes WHERE rowid = ?').get(old)).toBeUndefined();
  });

  it('matches nullable selection coordinates using the FactStore key normalization', async () => {
    const a = file('/repo/a.ts');
    const old = symbol(a, 'same', { selectionCharacter: null });
    const service = createDerivedIndexService(db, { rootDir: '/repo', embedder: embedder() });
    await service.rebuild(baseline());
    const replacement = file('/repo/a.ts', { layer: 'overlay', generation: 0 });
    const current = symbol(replacement, 'same', { layer: 'overlay', generation: 0 });
    db.prepare("INSERT INTO dirty_files (path, branch, overlay_gen) VALUES ('/repo/a.ts', 'main', 0)").run();

    await service.applyOverlay(overlay({ changed: ['/repo/a.ts'], stale: [local('a.ts', 'same')] }));

    expect(fts()).toEqual([{ rowid: current, name: 'same' }]);
    expect(fts().some((row) => row.rowid === old)).toBe(false);
    expect(metrics().map((row) => row.symbol_id)).toEqual([current]);
    expect(vectorIds()).toEqual([current]);
  });

  it('does not invalidate a sole effective local-key match in an overlay', async () => {
    const a = file('/repo/a.ts');
    const live = symbol(a, 'live');
    const embedded: string[] = [];
    const service = createDerivedIndexService(db, { rootDir: '/repo', embedder: embedder(embedded) });
    await service.rebuild(baseline());

    await service.applyOverlay(overlay({ stale: [local('a.ts', 'live')] }));

    expect(fts()).toEqual([{ rowid: live, name: 'live' }]);
    expect(metrics().map((row) => row.symbol_id)).toEqual([live]);
    expect(vectorIds()).toEqual([live]);
    expect(db.prepare('SELECT rowid FROM symbol_embeddings_hashes').all()).toEqual([{ rowid: live }]);
    expect(embedded).toHaveLength(1);
  });

  it('does not invalidate an effective ID returned by a local-key resolver', async () => {
    const a = file('/repo/a.ts');
    const live = symbol(a, 'live');
    const service = createDerivedIndexService(db, {
      rootDir: '/repo',
      embedder: embedder(),
      resolveSymbolKey: (key) => key.kind === 'local' ? live : undefined,
    });
    await service.rebuild(baseline());

    await service.applyOverlay(overlay({ stale: [local('a.ts', 'live')] }));

    expect(fts()).toEqual([{ rowid: live, name: 'live' }]);
    expect(metrics().map((row) => row.symbol_id)).toEqual([live]);
    expect(vectorIds()).toEqual([live]);
  });

  it('excludes effective resolver-backed provider keys but still resolves hidden ones', async () => {
    const liveFile = file('/repo/live.ts');
    const staleFile = file('/repo/stale.ts');
    const live = symbol(liveFile, 'live');
    const stale = symbol(staleFile, 'stale');
    const liveKey: SymbolKey = {
      kind: 'provider', provider: 'scip', id: 'live-key',
      file: { branch: 'main', path: 'live.ts' as RepoPath },
    };
    const staleKey: SymbolKey = {
      kind: 'provider', provider: 'scip', id: 'stale-key',
    };
    const service = createDerivedIndexService(db, {
      rootDir: '/repo',
      embedder: embedder(),
      resolveSymbolKey: (key) => key.kind === 'provider' && key.id === 'live-key' ? live
        : key.kind === 'provider' && key.id === 'stale-key' ? stale : undefined,
    });
    await service.rebuild(baseline());
    db.prepare("INSERT INTO dirty_files (path, branch, overlay_gen) VALUES ('/repo/stale.ts', 'main', 0)").run();

    await service.applyOverlay(overlay({ stale: [liveKey, staleKey] }));

    expect(fts()).toEqual([{ rowid: live, name: 'live' }]);
    expect(metrics().map((row) => row.symbol_id)).toEqual([live]);
    expect(vectorIds()).toEqual([live]);
    expect(db.prepare('SELECT rowid FROM symbol_embeddings_hashes').all()).toEqual([{ rowid: live }]);
  });

  it('honors explicit SQLite numeric bridges even when their ID is effective', async () => {
    const a = file('/repo/a.ts');
    const b = file('/repo/b.ts');
    const explicit = symbol(a, 'explicit');
    const other = symbol(b, 'other');
    const service = createDerivedIndexService(db, {
      embedder: embedder(),
      resolveSymbolKey: () => other,
    });
    await service.rebuild(baseline());

    await service.applyOverlay(overlay({ stale: [sqliteSymbolKey(explicit)] }));

    expect(fts()).toEqual([{ rowid: other, name: 'other' }]);
    expect(metrics().map((row) => row.symbol_id)).toEqual([other]);
    expect(vectorIds()).toEqual([other]);
  });

  it.each([false, true])('keeps numeric invalidation exact while preserving hidden candidate indexes (logical key: %s)', async (logicalKey) => {
    const activeA = file('/repo/a.ts');
    const activeB = file('/repo/b.ts');
    const active = symbol(activeA, 'same');
    const sibling = symbol(activeA, 'sibling');
    const activeTarget = symbol(activeB, 'target');
    importFile(activeA, activeB);
    ref(activeA, active, activeTarget);

    const candidateA = file('/repo/a.ts', { generation: 2 });
    const candidateB = file('/repo/b.ts', { generation: 2 });
    const candidate = symbol(candidateA, 'same', { generation: 2 });
    const candidateSibling = symbol(candidateA, 'candidateSibling', { generation: 2 });
    const candidateTarget = symbol(candidateB, 'target', { generation: 2 });
    importFile(candidateA, candidateB, 2);
    ref(candidateA, candidate, candidateTarget, 2);

    const service = createDerivedIndexService(db, { rootDir: '/repo', embedder: embedder() });
    await service.rebuild(baseline());
    await service.rebuild(baseline('main', 2));
    expect(reverse()).toEqual([
      { file_id: activeB, dependent_id: activeA, dep_kind: 'import' },
      { file_id: activeB, dependent_id: activeA, dep_kind: 'ref' },
      { file_id: candidateB, dependent_id: candidateA, dep_kind: 'import' },
      { file_id: candidateB, dependent_id: candidateA, dep_kind: 'ref' },
    ]);
    db.prepare('DELETE FROM file_imports WHERE file_id = ?').run(activeA);
    db.prepare('DELETE FROM symbol_refs WHERE file_id = ?').run(activeA);

    const stale: SymbolKey[] = [sqliteSymbolKey(active)];
    if (logicalKey) stale.push(local('a.ts', 'same'));
    await service.applyOverlay(overlay({ stale }));

    expect(fts().map((row) => row.rowid)).toEqual([sibling, activeTarget, candidate, candidateSibling, candidateTarget]);
    expect(metrics().map((row) => row.symbol_id)).toEqual([sibling, activeTarget, candidate, candidateSibling, candidateTarget]);
    expect(vectorIds()).toEqual([sibling, activeTarget, candidate, candidateSibling, candidateTarget]);
    expect(derivedIds(db, 'symbol_embeddings_hashes')).toEqual([sibling, activeTarget, candidate, candidateSibling, candidateTarget]);
    expect(reverse()).toEqual([
      { file_id: candidateB, dependent_id: candidateA, dep_kind: 'import' },
      { file_id: candidateB, dependent_id: candidateA, dep_kind: 'ref' },
    ]);
  });

  it('expands explicit file mutations only through the promoted generation', async () => {
    const activeA = file('/repo/a.ts');
    const activeB = file('/repo/b.ts');
    const active = symbol(activeA, 'active');
    const activeTarget = symbol(activeB, 'target');
    importFile(activeA, activeB);
    ref(activeA, active, activeTarget);
    const candidateA = file('/repo/a.ts', { generation: 2 });
    const candidateB = file('/repo/b.ts', { generation: 2 });
    const candidate = symbol(candidateA, 'candidate', { generation: 2 });
    const candidateTarget = symbol(candidateB, 'target', { generation: 2 });
    importFile(candidateA, candidateB, 2);
    ref(candidateA, candidate, candidateTarget, 2);
    const service = createDerivedIndexService(db, { rootDir: '/repo', embedder: embedder() });
    await service.rebuild(baseline());
    await service.rebuild(baseline('main', 2));
    db.prepare("INSERT INTO dirty_files (path, branch, overlay_gen) VALUES ('/repo/a.ts', 'main', 0)").run();

    await service.applyOverlay(overlay({ changed: ['/repo/a.ts'] }));

    expect(fts().map((row) => row.rowid)).toEqual([activeTarget, candidate, candidateTarget]);
    expect(metrics().map((row) => row.symbol_id)).toEqual([activeTarget, candidate, candidateTarget]);
    expect(vectorIds()).toEqual([activeTarget, candidate, candidateTarget]);
    expect(reverse()).toEqual([
      { file_id: candidateB, dependent_id: candidateA, dep_kind: 'import' },
      { file_id: candidateB, dependent_id: candidateA, dep_kind: 'ref' },
    ]);
  });

  it('does not clean a sole effective local-key match from an overlay generation', async () => {
    const a = file('/repo/a.ts', { layer: 'overlay', generation: 0 });
    const live = symbol(a, 'live', { layer: 'overlay', generation: 0 });
    db.prepare("INSERT INTO dirty_files (path, branch, overlay_gen) VALUES ('/repo/a.ts', 'main', 0)").run();
    const service = createDerivedIndexService(db, { rootDir: '/repo', embedder: embedder() });
    await service.applyOverlay(overlay({ changed: ['/repo/a.ts'] }));

    service.cleanup({ branch: 'main', generation: 0, staleSymbols: [local('a.ts', 'live')] });

    expect(fts()).toEqual([{ rowid: live, name: 'live' }]);
    expect(metrics().map((row) => row.symbol_id)).toEqual([live]);
    expect(vectorIds()).toEqual([live]);
    expect(db.prepare('SELECT rowid FROM symbol_embeddings_hashes').all()).toEqual([{ rowid: live }]);
  });

  it('does not wipe live overlay rows during an empty generation-0 cleanup', async () => {
    const a = file('/repo/a.ts', { layer: 'overlay', generation: 0 });
    const live = symbol(a, 'live', { layer: 'overlay', generation: 0 });
    db.prepare("INSERT INTO dirty_files (path, branch, overlay_gen) VALUES ('/repo/a.ts', 'main', 0)").run();
    const service = createDerivedIndexService(db, { rootDir: '/repo', embedder: embedder() });
    await service.applyOverlay(overlay({ changed: ['/repo/a.ts'] }));

    service.cleanup({ branch: 'main', generation: 0, staleSymbols: [] });

    expect(fts()).toEqual([{ rowid: live, name: 'live' }]);
    expect(metrics().map((row) => row.symbol_id)).toEqual([live]);
    expect(vectorIds()).toEqual([live]);
  });

  it('forwards logical keys and numeric bridges through pipeline stages', async () => {
    const a = file('/repo/a.ts');
    const b = file('/repo/b.ts');
    const c = file('/repo/c.ts');
    const stale = symbol(a, 'stale');
    const stable = symbol(b, 'stable');
    const unrelated = symbol(c, 'unrelated');
    importFile(a, b);
    importFile(c, b);
    await createDerivedIndexService(db).rebuild(baseline());
    db.prepare("INSERT INTO dirty_files (path, branch, overlay_gen) VALUES ('/repo/a.ts', 'main', 0)").run();
    db.prepare('DELETE FROM symbols WHERE id = ?').run(stale);
    const context = testPipelineContext({
      db, dbPath: ':memory:', walkerConfig: { rootDir: '/repo' }, branch: 'main',
      lsp: null, scip: null, embedder: null, log: getLogger(), history: false,
      sourceCache: new Map(), layer: 'overlay', generation: 0,
    });
    const delta = getOverlayDelta(context);
    delta.staleSymbol(stale, local('a.ts', 'stale'));
    expect(delta.affectedPaths.size).toBe(0);
    expect(delta.changedPaths.size).toBe(0);

    await executeDerivedStage(context, 'update', 'fts-refresh');
    await executeDerivedStage(context, 'update', 'reverse-deps');

    expect(fts()).toEqual([{ rowid: stable, name: 'stable' }, { rowid: unrelated, name: 'unrelated' }]);
    expect(reverse()).toEqual([{ file_id: b, dependent_id: c, dep_kind: 'import' }]);
  });

  it('refreshes reverse dependencies from a numeric stale key when its file still exists', async () => {
    const a = file('/repo/a.ts');
    const b = file('/repo/b.ts');
    const stale = symbol(a, 'stale');
    const stable = symbol(b, 'stable');
    importFile(a, b);
    const service = createDerivedIndexService(db);
    await service.rebuild(baseline());
    db.prepare('DELETE FROM file_imports WHERE file_id = ?').run(a);

    await service.applyOverlay(overlay({ stale: [sqliteSymbolKey(stale)] }));

    expect(reverse()).toEqual([]);
    expect(fts()).toEqual([{ rowid: stable, name: 'stable' }]);
  });

  it('cleans a failed candidate and retries cleanup without deleting promoted or other-branch indexes', async () => {
    const a = file('/repo/a.ts');
    const old = symbol(a, 'old');
    const feature = file('/repo/a.ts', { branch: 'feature' });
    const featureSymbol = symbol(feature, 'feature');
    const service = createDerivedIndexService(db, { embedder: embedder() });
    await service.rebuild(baseline());
    await service.rebuild(baseline('feature'));

    const candidate = file('/repo/a.ts', { generation: 2 });
    const candidateSymbol = symbol(candidate, 'candidate', { generation: 2 });
    await service.rebuild(baseline('main', 2));
    service.cleanup({ branch: 'main', generation: 2, staleSymbols: [] });
    service.cleanup({ branch: 'main', generation: 2, staleSymbols: [] });

    expect(fts()).toEqual([{ rowid: old, name: 'old' }, { rowid: featureSymbol, name: 'feature' }]);
    expect(metrics().map((row) => row.symbol_id)).toEqual([old, featureSymbol]);
    expect(vectorIds()).toEqual([old, featureSymbol]);
    expect(db.prepare('SELECT rowid FROM symbol_embeddings_hashes WHERE rowid = ?').get(candidateSymbol)).toBeUndefined();
  });

  it('cleans superseded rows after promotion and supports explicit IDs after fact deletion', async () => {
    const oldFile = file('/repo/a.ts');
    const old = symbol(oldFile, 'old');
    const service = createDerivedIndexService(db, { embedder: embedder() });
    await service.rebuild(baseline());
    const candidateFile = file('/repo/a.ts', { generation: 2 });
    const candidate = symbol(candidateFile, 'candidate', { generation: 2 });
    await service.rebuild(baseline('main', 2));
    db.prepare("UPDATE baseline_generations SET generation = 2 WHERE branch = 'main'").run();
    db.prepare('DELETE FROM symbols WHERE id = ?').run(old);

    service.cleanup({ branch: 'main', generation: 2, staleSymbols: [sqliteSymbolKey(old)] });
    service.cleanup({ branch: 'main', generation: 2, staleSymbols: [sqliteSymbolKey(old)] });
    expect(fts()).toEqual([{ rowid: candidate, name: 'candidate' }]);
    expect(metrics().map((row) => row.symbol_id)).toEqual([candidate]);
    expect(vectorIds()).toEqual([candidate]);
  });

  it('limits explicit cleanup to the supplied stale keys', async () => {
    const a = file('/repo/a.ts');
    const b = file('/repo/b.ts');
    const first = symbol(a, 'first');
    const second = symbol(b, 'second');
    const service = createDerivedIndexService(db, { rootDir: '/repo', embedder: embedder() });
    await service.rebuild(baseline());
    db.prepare("UPDATE baseline_generations SET generation = 2 WHERE branch = 'main'").run();

    service.cleanup({ branch: 'main', generation: 2, staleSymbols: [local('a.ts', 'first')] });

    expect(fts()).toEqual([{ rowid: second, name: 'second' }]);
    expect(metrics().map((row) => row.symbol_id)).toEqual([second]);
    expect(vectorIds()).toEqual([second]);
    expect(db.prepare('SELECT rowid FROM symbol_embeddings_hashes WHERE rowid = ?').get(first)).toBeUndefined();

    service.indexes.find((index) => index.name === 'fts-refresh')!.cleanup({
      branch: 'main', generation: 2, staleSymbols: [local('b.ts', 'second')],
    });
    expect(fts()).toEqual([]);
    expect(metrics().map((row) => row.symbol_id)).toEqual([second]);
  });

  it.each([
    ['hidden', false],
    ['effective', true],
  ] as const)('falls back to generation-scoped local cleanup when the resolver returns a %s future ID', async (_label, effective) => {
    const first = symbol(file('/repo/a.ts'), 'same');
    const target = symbol(file('/repo/a.ts', { generation: 2 }), 'same', { generation: 2 });
    const future = symbol(file('/repo/a.ts', { generation: 3 }), 'same', { generation: 3 });
    const service = createDerivedIndexService(db, {
      rootDir: '/repo', embedder: embedder(), resolveSymbolKey: () => future,
    });
    await service.rebuild(baseline('main', 1));
    await service.rebuild(baseline('main', 2));
    await service.rebuild(baseline('main', 3));
    if (effective) installStagingEffectiveViews(db, 'main', 3);
    expect(db.prepare("SELECT generation FROM baseline_generations WHERE branch = 'main'").get())
      .toEqual({ generation: 1 });
    expect(db.prepare('SELECT id FROM effective_symbols WHERE name = ?').get('same'))
      .toEqual({ id: effective ? future : first });

    service.cleanup({ branch: 'main', generation: 2, staleSymbols: [local('a.ts', 'same')] });

    expect(fts().map((row) => row.rowid)).toEqual([first, future]);
    expect(metrics().map((row) => row.symbol_id)).toEqual([first, future]);
    expect(vectorIds()).toEqual([first, future]);
    expect(db.prepare('SELECT rowid FROM symbol_embeddings_hashes ORDER BY rowid').all())
      .toEqual([{ rowid: first }, { rowid: future }]);
    expect(db.prepare('SELECT id FROM symbols WHERE id = ?').get(target)).toEqual({ id: target });
  });

  it.each(['symbol generation', 'file generation', 'symbol layer'] as const)(
    'rejects resolver IDs with an out-of-scope %s and falls back to the matching local row',
    async (mismatch) => {
      const first = symbol(file('/repo/a.ts'), 'same');
      const targetFile = file('/repo/a.ts', { generation: 2 });
      const target = symbol(targetFile, 'same', { generation: 2 });
      const futureFile = file('/repo/a.ts', { generation: 3 });
      const wrong = mismatch === 'file generation'
        ? symbol(futureFile, 'same', { generation: 2 })
        : mismatch === 'symbol layer'
          ? symbol(targetFile, 'same', { layer: 'overlay', generation: 0 })
          : symbol(targetFile, 'same', { generation: 3 });
      const service = createDerivedIndexService(db, {
        rootDir: '/repo', embedder: embedder(), resolveSymbolKey: () => wrong,
      });
      await service.rebuild(baseline('main', 1));
      await service.rebuild(baseline('main', 2));
      await service.rebuild(baseline('main', 3));

      service.cleanup({ branch: 'main', generation: 2, staleSymbols: [local('a.ts', 'same')] });

      expect(fts().map((row) => row.rowid)).toEqual([first, wrong]);
      expect(metrics().map((row) => row.symbol_id)).toEqual([first, wrong]);
      expect(vectorIds()).toEqual([first, wrong]);
      expect(db.prepare('SELECT rowid FROM symbol_embeddings_hashes WHERE rowid = ?').get(target)).toBeUndefined();
    },
  );

  it('skips out-of-scope resolver-backed provider IDs but keeps explicit numeric bridges exempt', async () => {
    const first = symbol(file('/repo/a.ts'), 'first');
    const target = symbol(file('/repo/a.ts', { generation: 2 }), 'target', { generation: 2 });
    const future = symbol(file('/repo/a.ts', { generation: 3 }), 'future', { generation: 3 });
    const providerKey: SymbolKey = { kind: 'provider', provider: 'scip', id: 'future' };
    const service = createDerivedIndexService(db, { embedder: embedder(), resolveSymbolKey: () => future });
    await service.rebuild(baseline('main', 1));
    await service.rebuild(baseline('main', 2));
    await service.rebuild(baseline('main', 3));

    service.cleanup({ branch: 'main', generation: 2, staleSymbols: [providerKey] });
    expect(fts().map((row) => row.rowid)).toEqual([first, target, future]);
    expect(metrics().map((row) => row.symbol_id)).toEqual([first, target, future]);
    expect(vectorIds()).toEqual([first, target, future]);

    service.cleanup({ branch: 'main', generation: 2, staleSymbols: [sqliteSymbolKey(future)] });
    expect(fts().map((row) => row.rowid)).toEqual([first, target]);
    expect(metrics().map((row) => row.symbol_id)).toEqual([first, target]);
    expect(vectorIds()).toEqual([first, target]);
  });

  it('uses bounded adapter transactions and checkpoints instead of an async baseline transaction', async () => {
    const a = file('/repo/a.ts');
    symbol(a, 'one');
    const transactions = vi.fn();
    const transaction = <T>(work: () => T): T => {
      transactions();
      return db.transaction(work)();
    };
    const checkpoint = vi.fn();
    const provider = embedder();
    provider.embed = async (texts) => {
      expect(db.inTransaction).toBe(false);
      return texts.map(() => [1, 0, 0, 0]);
    };
    const service = createDerivedIndexService(db, { embedder: provider, transaction });
    await service.rebuild({ ...baseline(), control: { checkpoint } });
    expect(checkpoint).toHaveBeenCalled();
    expect(transactions.mock.calls.length).toBeGreaterThanOrEqual(4);
  });
});
