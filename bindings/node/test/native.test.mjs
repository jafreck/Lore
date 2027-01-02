import assert from 'node:assert/strict';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AmbiguousSymbolError, Index, LoreError, LoreIndexingError, LoreSchemaError,
  indexCodebase, openLore,
} from '@jafreck/lore';

const rootDir = resolve('../../tests/fixtures/golden/ts-demo');
const scipFiles = [join(rootDir, 'index.scip')];
function fixture(t) {
  const dir = resolve(`.test-native-${process.pid}-${t.name.split(' ')[0]}`);
  mkdirSync(dir);
  t.after(() => rmSync(dir, { recursive: true }));
  return { rootDir, scipFiles, dbPath: join(dir, 'lore.db'), runIndexers: false };
}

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
