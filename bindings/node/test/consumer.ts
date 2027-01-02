import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  Index, InvalidPartitionError, indexCodebase, openLore, type DependencyEvidence,
  type DependencyGraph, type DependencyRequest, type Membership, type SearchResult, type Snapshot, type SymbolRecord,
} from '@jafreck/lore';

const rootDir = process.argv[2];
const messages: string[] = [];
const { dbPath } = await indexCodebase({
  rootDir, dbPath: 'consumer.db', runIndexers: false, scipFiles: [join(rootDir, 'index.scip')],
  onProgress: message => messages.push(message),
});
assert.match(messages.at(-1)!, /^Indexed/);
using index = await Index.open(dbPath);
using snapshot: Snapshot = await index.snapshot();
const query: Promise<SearchResult> = snapshot.search({ query: 'run', limit: null });
const id = (await query).symbols[0].id;
const symbols: (SymbolRecord | null)[] = await index.symbolsById([id, 'missing']);
assert.equal(symbols[0]?.name, 'run');
assert.equal(symbols[1], null);
using sync = openLore(dbPath);
const result: SearchResult = sync.search('run');
assert.equal(result.symbols[0].id, id);

using pinned = sync.snapshot();
const groups = [
  { id: 'app', scope: { files: ['src/main.ts'] } },
  { id: 'auth', scope: { ranges: [{ path: 'src/auth.ts', start: 1, end: 11 }] } },
  { id: 'format', scope: { ranges: [{ path: 'src/auth.ts', start: 13, end: 15 }] } },
] as const;
const request = {
  projection: { type: 'partition', groups }, kinds: ['call'], impact: 'format',
  dependenciesOf: { type: 'group', id: 'app' },
} as const satisfies DependencyRequest;
const graph: DependencyGraph = await snapshot.dependencyGraph(request);
const members: ReadonlyMap<string, Membership> = (await snapshot.resolvePartition(groups)).groups;
assert.deepEqual(members.get('app')?.files, ['src/main.ts']);
const same: DependencyGraph = pinned.dependencyGraph(request);
assert.deepEqual(same, graph);
assert.deepEqual(graph.total, { weight: 3, byKind: { call: 3 } });
assert.deepEqual(graph.edges.map(e => [e.from.id, e.to.id, e.weight, e.byKind.call]),
  [['app', 'auth', 1, 1], ['auth', 'format', 1, 1]]);
assert.deepEqual(graph.nodes.map(n => [n.id.id, n.internal.weight]), [['app', 1], ['auth', 0], ['format', 0]]);
assert.deepEqual(graph.impact?.map(v => v.id), ['app', 'auth']);
assert.deepEqual(graph.dependencies?.map(v => v.id), ['auth', 'format']);
const { components, dependencyOrder } = graph.condensation;
assert.deepEqual(dependencyOrder.map(i => components[i][0].id), ['format', 'auth', 'app']);
assert.deepEqual(graph.cycles, []);

const pair = { from: 'auth', to: 'format' };
const proof = await snapshot.dependencyEvidence(request, pair);
const evidence: DependencyEvidence[] = [];
await snapshot.scanDependencyEvidence(request, pair, async batch => { evidence.push(...batch); });
assert.deepEqual(proof, { items: evidence, truncated: false });
assert.equal(evidence.length, 1);
const [call] = evidence;
assert.deepEqual([call.sourceFile, call.line, call.col, call.kind], ['src/auth.ts', 9, 12, 'call']);
assert.equal(call.sourceId, pinned.resolveSymbol('JwtAuth::verify').id);
assert.equal(call.targetId, pinned.resolveSymbol('validateFormat').id);
assert.equal(call.target?.id, call.targetId);
assert.deepEqual([call.target?.startLine, call.target?.endLine], [13, 15]);
const conflict = [...groups, { id: 'second', scope: { symbols: [pinned.resolveSymbol('JwtAuth').id] } }];
const diagnostics = pinned.validatePartition(conflict);
assert.ok(diagnostics.some(d => d.code === 'duplicateDeclaration' && d.selector === 'src/auth.ts'
  && d.groups.join(',') === 'auth,second'));
await assert.rejects(snapshot.dependencyGraph({ projection: { type: 'partition', groups: conflict } }), e => {
  assert.ok(e instanceof InvalidPartitionError);
  assert.deepEqual(e.diagnostics, diagnostics);
  return true;
});

if (false) {
  // @ts-expect-error Exactly one target is required.
  index.relations({ file: 'src/main.ts', symbol: 'run' });
  // @ts-expect-error Invalid kinds cannot silently widen the filter.
  snapshot.search({ query: 'run', kind: 'bogus' });
  // @ts-expect-error Async reads must be awaited.
  index.status().symbols;
  // @ts-expect-error Directory depth must be explicit.
  snapshot.dependencyGraph({ projection: { type: 'directory' } });
  // @ts-expect-error A boundary is not a vertex in the graph.
  snapshot.dependencyGraph({ ...request, impact: { type: 'external' } });
  // @ts-expect-error A synchronous visitor cannot return a promise.
  pinned.scanEdges({}, async batch => { console.log(batch); });
}
