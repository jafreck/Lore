import assert from 'node:assert/strict';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import {
  AmbiguousSymbolError, Index, InvalidPartitionError, LoreError, LoreIndexingError, LoreSchemaError,
  indexCodebase, openLore,
} from '@jafreck/lore';
import { unwrap } from '../dist/native.js';

const rootDir = resolve('../../tests/fixtures/golden/ts-demo');
const scipFiles = [join(rootDir, 'index.scip')];
function fixture(t) {
  const dir = resolve(`.test-native-${process.pid}-${t.name.split(' ')[0]}`);
  mkdirSync(dir);
  t.after(() => rmSync(dir, { recursive: true }));
  return { rootDir, scipFiles, dbPath: join(dir, 'lore.db'), runIndexers: false };
}

const app = { id: 'app', scope: { files: ['src/main.ts'] } };
const auth = { id: 'auth', scope: { ranges: [{ path: 'src/auth.ts', start: 1, end: 11 }] } };
const format = { id: 'format', scope: { ranges: [{ path: 'src/auth.ts', start: 13, end: 15 }] } };
const calls = (...groups) => ({ projection: { type: 'partition', groups }, kinds: ['call'] });

test('ownership and coverage can change without changing the pinned facts', async t => {
  const opts = fixture(t);
  await indexCodebase(opts);
  const index = await Index.open(opts.dbPath);
  const view = await index.snapshot();
  index.close();
  t.after(() => view.close());
  const fingerprint = await view.snapshotFingerprint();
  const community = 'c-52bde164ffc0e1bc';
  const merged = { id: 'auth', scope: { communities: [community] } };
  const memberships = await view.resolveCommunities([community]);
  assert.deepEqual(memberships[community], await view.resolveScope(merged.scope));
  const top = await view.declarations(merged.scope, { topLevel: true });
  assert.deepEqual(top.map(d => d.name), ['AuthProvider', 'MAX_RETRIES', 'JwtAuth', 'validateFormat']);
  const jwt = top[2].id;
  const target = top[3].id;
  assert.equal(await view.ownerOf([app, auth], jwt), 'auth');
  assert.equal(await view.ownerOf([app, auth], target), null);
  assert.equal(await view.ownerAt([app, auth, format], 'src/auth.ts', 14), 'format');
  const report = await view.resolvePartition([app, auth]);
  assert.deepEqual(report.groups.get('auth'), await view.resolveScope(auth.scope));
  assert.deepEqual(report.coverage.unassignedSymbols, [target]);
  const partial = await view.dependencyGraph(calls(app, auth));
  assert.equal(partial.nodes[1].outgoingBoundary.weight, 1);
  assert.equal(partial.external.weight, 0);
  assert.deepEqual(partial.boundaries[0].to, { type: 'unassigned' });
  const proof = await view.dependencyEvidence(calls(app, auth), { from: 'auth', to: { type: 'unassigned' } });
  assert.equal(proof.items[0].target.id, target);
  const files = { projection: { type: 'file' } };
  const refs = await view.dependencyGraph(files);
  assert.deepEqual(refs.external, { weight: 7, byKind: { reference: 7 } });
  const external = await view.dependencyEvidence(files, {
    from: { type: 'file', id: 'src/auth.ts' }, to: { type: 'external' },
  });
  assert.equal(external.items.length, 3);
  assert.ok(external.items.every(e => e.target === null));
  const split = await view.dependencyGraph(calls(app, auth, format));
  const combined = await view.dependencyGraph(calls(app, merged));
  assert.equal(combined.nodes[1].internal.weight, 1);
  assert.equal(split.nodes[1].internal.weight, 0);
  assert.notEqual(split.analysisFingerprint, combined.analysisFingerprint);
  assert.equal(await view.snapshotFingerprint(), fingerprint);
  const cut = { path: 'src/auth.ts', start: 7, end: 10 };
  const invalid = [{ id: 'part', scope: { ranges: [cut] } }];
  const diagnostics = await view.validatePartition(invalid);
  assert.ok(diagnostics.some(d => d.code === 'cutDeclaration' && d.symbolId === jwt
    && d.actual.end === 10 && d.expected.start === 7 && d.expected.end === 11));
  await assert.rejects(view.scanDependencyEvidence(calls(...invalid), { from: 'part', to: 'part' }, assert.fail),
    e => e instanceof InvalidPartitionError && e.code === 'INVALID_PARTITION');
  await assert.rejects(view.dependencyGraph({ ...calls(app, auth), impact: 'missing' }), { code: 'INVALID_ARGUMENT' });
});

test('ordered group names preserve numeric and prototype-like strings', async t => {
  const opts = fixture(t);
  await indexCodebase(opts);
  const index = openLore(opts.dbPath);
  t.after(() => index.close());
  const { groups } = index.resolvePartition([
    { id: '2', scope: app.scope },
    { id: '10', scope: format.scope },
    { id: 'constructor', scope: { ranges: [{ path: 'src/auth.ts', start: 1, end: 6 }] } },
    { id: '__proto__', scope: { ranges: [{ path: 'src/auth.ts', start: 7, end: 11 }] } },
  ]);
  assert.deepEqual([...groups.keys()], ['10', '2', '__proto__', 'constructor']);
  assert.equal(groups.get('__proto__').sourceLines, 5);
  assert.equal(groups.get('constructor').sourceLines, 6);
});

test('empty files can own isolated vertices without any SCIP symbols', async t => {
  const opts = fixture(t);
  const rootDir = dirname(opts.dbPath);
  writeFileSync(join(rootDir, 'empty.ts'), '');
  await indexCodebase({ ...opts, rootDir, scipFiles: [] });
  const index = openLore(opts.dbPath);
  t.after(() => index.close());
  const graph = index.dependencyGraph(calls({ id: 'empty', scope: { files: ['empty.ts'] } }));
  assert.deepEqual(graph.condensation.components, [[{ type: 'group', id: 'empty' }]]);
  assert.deepEqual(graph.coverage.unindexedFiles, ['empty.ts']);
  index.scanSymbols({}, assert.fail);
});

test('bounded scans preserve positions, backpressure and explicit evidence truncation', async t => {
  const opts = fixture(t);
  await indexCodebase(opts);
  const index = await Index.open(opts.dbPath);
  const view = await index.snapshot();
  t.after(() => { view.close(); index.close(); });
  const request = calls({ id: 'all', scope: { all: true } });
  const pair = { from: 'all', to: 'all' };
  const proof = await view.dependencyEvidence(request, pair, { limit: 2 });
  assert.equal(proof.truncated, true);
  const batches = [];
  let active = false;
  await view.scanDependencyEvidence(request, pair, async batch => {
    assert.equal(active, false);
    active = true;
    await assert.rejects(view.status(), /busy/);
    await delay(1);
    batches.push(batch);
    active = false;
  }, { batchSize: 2 });
  assert.deepEqual(batches.map(b => b.length), [2, 1]);
  assert.deepEqual(batches[0], proof.items);
  const positions = batches.flat().map(e => [e.sourceFile, e.line, e.col]);
  assert.deepEqual(positions, [['src/auth.ts', 9, 12], ['src/main.ts', 4, 15], ['src/main.ts', 9, 10]]);
  const raw = [];
  await view.scanEdges({ kinds: ['call'] }, batch => { raw.push(...batch); }, { batchSize: 1 });
  assert.deepEqual(raw.map(e => [e.sourceFile, e.line, e.col]), positions);
  // More scans than default libuv workers, each awaiting work on that same pool.
  await Promise.all(Array.from({ length: 6 }, () => index.scanSymbols({}, async batch => {
    assert.equal(batch.length, (await index.status()).symbols);
  })));
  await assert.rejects(view.scanEdges({}, assert.fail, { batchSize: 0 }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(view.dependencyEvidence(request, pair, { limit: 0 }), { code: 'INVALID_ARGUMENT' });
});

test('scan failure, early stop, cancellation and close release the pinned view', async t => {
  const opts = fixture(t);
  await indexCodebase(opts);
  const index = await Index.open(opts.dbPath);
  const view = await index.snapshot();
  index.close();
  t.after(() => view.close());
  const failure = new Error('visitor failure');
  await assert.rejects(view.scanEdges({}, async () => { throw failure; }), e => e === failure);
  let count = 0;
  await view.scanSymbols({}, batch => { count += batch.length; return false; }, { batchSize: 2 });
  assert.equal(count, 2);
  const controller = new AbortController();
  const { signal } = controller;
  await assert.rejects(view.scanSymbols({}, () => {
    controller.abort();
    return new Promise(() => {});
  }, { signal }), { code: 'CANCELLED' });
  await assert.rejects(view.scanEdges({}, assert.fail, { signal }), { code: 'CANCELLED' });
  const pending = new AbortController();
  const read = view.dependencyGraph(calls(app, auth), { signal: pending.signal });
  pending.abort();
  await assert.rejects(read, { code: 'CANCELLED' });
  assert.equal((await view.status()).symbols, 8);
  await assert.rejects(view.scanEdges({}, () => view.close()), { code: 'CANCELLED' });
  await assert.rejects(view.scanEdges({}, assert.fail), /Closed/);
  const sync = openLore(opts.dbPath);
  const pinned = sync.snapshot();
  sync.close();
  t.after(() => pinned.close());
  assert.throws(() => pinned.scanSymbols({}, () => {
    assert.throws(() => pinned.status(), /busy/);
    throw failure;
  }), e => e === failure);
  const foreign = runInNewContext('async () => { throw new Error("foreign rejection"); }');
  assert.throws(() => pinned.scanEdges({}, foreign), { code: 'INVALID_ARGUMENT' });
  assert.equal(pinned.status().symbols, 8);
});

test('analysis JSON decoding rejects nested counts that JavaScript would round', () => {
  assert.throws(() => unwrap({ value: '{"total":{"weight":9007199254740993}}' }, true),
    { code: 'INVALID_ARGUMENT' });
});

test('golden ts-demo uses the native query and indexing APIs', async t => {
  const opts = fixture(t);
  const messages = [];
  const result = await indexCodebase({
    ...opts, strict: true, onProgress: message => messages.push(message),
    indexers: [{ id: 'scip-typescript', languages: ['typescript'], command: 'not-installed', args: [] }],
  });
  assert.match(messages.at(-1), /^Indexed 2 files/);
  assert.equal(result.units[0].indexer, 'precomputed');
  const index = await Index.open(opts.dbPath);
  t.after(() => index.close());
  const view = await index.snapshot();
  t.after(() => view.close());
  const [status, overview, files, imports, graph] = await Promise.all([
    view.status(), view.overview(), view.listFiles(), view.listFileImports(), view.fileGraph(),
  ]);
  assert.equal(status.scipIndexedFiles, 2);
  assert.equal(overview.symbols, 8);
  assert.deepEqual(files.map(f => f.path), ['src/auth.ts', 'src/main.ts']);
  assert.deepEqual(await view.file('src/auth.ts'), files[0]);
  assert.equal(await view.file('missing'), null);
  assert.equal(imports[0].targetFile, 'src/auth.ts');
  assert.deepEqual((await view.inspectFile('src/main.ts')).imports, imports);
  assert.equal(graph.edges[0].sourceFile, 'src/main.ts');

  const ref = { name: 'JwtAuth::verify', kind: 'method' };
  const symbol = await view.resolveSymbol(ref);
  const { id } = symbol;
  assert.equal((await index.search({ query: ref.name, kind: ref.kind })).symbols[0].id, id);
  assert.deepEqual(await view.symbol(id), symbol);
  assert.deepEqual(await view.symbolsById([id, 'missing', id]), [symbol, null, symbol]);
  const inspection = await view.inspectSymbol({ id }, { includeSource: true });
  assert.equal(inspection.parent.name, 'JwtAuth');
  assert.deepEqual(await view.source({ symbolId: id }), inspection.source);
  assert.match((await view.source({ path: symbol.filePath, startLine: 9, endLine: 9 })).content, /validateFormat/);
  assert.equal((await view.callers(ref)).edges[0].sourceName, 'handleRequest');
  assert.equal((await view.callees(ref)).edges[0].targetName, 'validateFormat');
  assert.equal((await view.relations({ file: 'src/main.ts', direction: 'outgoing' })).anchor.type, 'file');
  assert.equal((await view.relations({ symbol: ref, depth: null, limit: null })).anchor.symbol.id, id);
  const trace = await view.trace({ from: 'run', to: 'validateFormat', maxDepth: null });
  assert.deepEqual(trace.steps.map(s => s.symbol.qualifiedName), ['run', 'handleRequest', 'JwtAuth.verify', 'validateFormat']);
  assert.deepEqual(await view.shortestPath('run', 'validateFormat'), trace);
  assert.equal((await view.callTree('run')).mode, 'call_tree');
  const { nodes } = await view.communityGraph();
  assert.equal((await view.resolveCommunity(nodes[0].id)).wholeFiles.length, 1);
  const sync = openLore(opts.dbPath);
  const pinned = sync.snapshot();
  sync.close();
  assert.deepEqual(pinned.status(), status);
  pinned[Symbol.dispose]();
  assert.throws(() => pinned.status(), LoreError);
});

test('symbolsById returns more than a million JSON values without truncation', async t => {
  const opts = fixture(t);
  await indexCodebase(opts);
  const index = await Index.open(opts.dbPath);
  t.after(() => index.close());
  const symbol = await index.resolveSymbol('run');
  const ids = Array(60_000).fill(symbol.id);
  const records = await index.symbolsById(ids);
  assert.equal(records.length, ids.length);
  assert.ok(records.every(record => record.id === symbol.id));
  assert.deepEqual(records.at(-1), symbol);
});

test('snapshots survive close, in-flight reads and POSIX generation swaps', async t => {
  const opts = fixture(t);
  await indexCodebase(opts);
  const index = await Index.open(opts.dbPath);
  const view = await index.snapshot();
  if (process.platform !== 'win32') {
    await indexCodebase({ ...opts, scipFiles: [] });
    assert.equal((await index.status()).symbols, 0);
  }
  index.close();
  const pending = view.search('run');
  view.close();
  view.close();
  assert.equal((await pending).symbols[0].name, 'run');
  await assert.rejects(view.status(), LoreError);
  await assert.rejects(index.snapshot(), LoreError);
});

test('limits distinguish omitted and undefined from null', async t => {
  const opts = fixture(t);
  const copy = join(dirname(opts.dbPath), 'copy');
  cpSync(rootDir, copy, { recursive: true });
  for (let i = 0; i < 20; i++) writeFileSync(join(copy, `extra${i}.ts`), 'export {};');
  await indexCodebase({ ...opts, rootDir: copy });
  const index = await Index.open(opts.dbPath);
  t.after(() => index.close());
  const search = { query: '', target: 'files' };
  assert.equal((await index.search(search)).files.length, 20);
  assert.equal((await index.search({ ...search, limit: undefined })).files.length, 20);
  assert.equal((await index.search({ ...search, limit: null })).files.length, 22);
});

test('errors retain domain codes, ambiguity candidates and failed units', async t => {
  const opts = fixture(t);
  await assert.rejects(Index.open(opts.dbPath), LoreSchemaError);
  await indexCodebase(opts);
  await assert.rejects(indexCodebase({ ...opts, strict: true, scipFiles: [] }),
    e => e instanceof LoreIndexingError && e.failedUnits[0].status === 'skipped');
  const index = await Index.open(opts.dbPath);
  t.after(() => index.close());
  await assert.rejects(index.resolveSymbol('verify'), e => {
    assert.ok(e instanceof AmbiguousSymbolError);
    assert.equal(e.code, 'AMBIGUOUS_SYMBOL');
    assert.deepEqual(e.candidates.map(c => c.line), [2, 8]);
    return true;
  });
  await assert.rejects(index.inspectFile('missing'), { code: 'FILE_NOT_FOUND' });
  await assert.rejects(index.inspectSymbol('missing'), { code: 'SYMBOL_NOT_FOUND' });
  await assert.rejects(index.resolveCommunity('missing'), { code: 'COMMUNITY_NOT_FOUND' });
  await Promise.all([
    index.search({}), index.search({ query: '', limit: -1 }), index.search({ query: '', limit: NaN }),
    index.search({ query: '', limit: 1.25 }), index.relations({ symbol: 'run', file: 'src/main.ts' }),
    index.source({}), index.trace({ from: 'run', maxDepth: 0 }), index.relations({ symbol: 'run', depth: 0 }),
    index.resolveSymbol({ id: 'a', name: 'b' }), indexCodebase({ ...opts, runIndexers: null }),
  ].map(invalid => assert.rejects(invalid, { code: 'INVALID_ARGUMENT' })));
});

test('cancellation is cooperative and progress listener exceptions reject', async t => {
  const opts = fixture(t);
  await assert.rejects(indexCodebase({ ...opts, signal: AbortSignal.abort() }), { code: 'CANCELLED' });
  const controller = new AbortController();
  const pending = indexCodebase({ ...opts, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { code: 'CANCELLED' });
  await assert.rejects(Index.open(opts.dbPath), LoreSchemaError);
  await assert.rejects(indexCodebase({ ...opts, onProgress() { throw new Error('observer'); } }), /observer/);
});

test('rejected progress promises stop delivery and reject indexing with the original error', async t => {
  const error = new Error('observer');
  let calls = 0;
  await assert.rejects(indexCodebase({
    ...fixture(t),
    async onProgress() {
      calls++;
      throw error;
    },
  }), cause => cause === error);
  assert.equal(calls, 1);
});

test('async progress callbacks run serially and drain before indexing settles', async t => {
  const completed = [];
  let active = false;
  await indexCodebase({
    ...fixture(t),
    async onProgress(message) {
      assert.equal(active, false);
      active = true;
      await delay(5);
      completed.push(message.split(' ')[0]);
      active = false;
    },
  });
  assert.deepEqual(completed, ['Discovered', 'Loading', 'Collected', 'Finalizing', 'Indexed']);
});
