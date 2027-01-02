import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  Index, indexCodebase, openLore, type SearchResult, type Snapshot, type SymbolRecord,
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

if (false) {
  // @ts-expect-error Exactly one target is required.
  index.relations({ file: 'src/main.ts', symbol: 'run' });
  // @ts-expect-error Invalid kinds cannot silently widen the filter.
  snapshot.search({ query: 'run', kind: 'bogus' });
  // @ts-expect-error Async reads must be awaited.
  index.status().symbols;
}
