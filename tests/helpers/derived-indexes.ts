import { openDb, type Database } from '../../src/db/schema.js';
import type { EmbeddingProvider } from '../../src/embeddings/embedder.js';
import type { BaselineDerivedInput } from '../../src/services/contracts.js';
import { insertTestFile, insertTestSymbol } from './testDb.js';

interface FileOptions {
  branch?: string;
  generation?: number;
  layer?: 'baseline' | 'overlay';
  source?: string;
  language?: string;
}

interface SymbolOptions {
  generation?: number;
  layer?: 'baseline' | 'overlay';
  line?: number;
  end?: number;
  signature?: string | null;
  kind?: string;
  startCharacter?: number | null;
  selectionLine?: number | null;
  selectionCharacter?: number | null;
}

export function openDerivedDb(branches = ['main', 'feature']): Database.Database {
  const db = openDb(':memory:');
  const insert = db.prepare('INSERT INTO baseline_generations (branch, generation) VALUES (?, 1)');
  for (const branch of branches) insert.run(branch);
  return db;
}

export function derivedFile(db: Database.Database, path: string, options: FileOptions = {}): number {
  const source = options.source ?? '';
  return insertTestFile(db, {
    path, branch: options.branch ?? 'main', generation: options.generation ?? 1,
    layer: options.layer ?? 'baseline', language: options.language ?? 'typescript',
    source, sizeBytes: Buffer.byteLength(source, 'utf8'),
  });
}

export function derivedSymbol(db: Database.Database, fileId: number, name: string, options: SymbolOptions = {}): number {
  const line = options.line ?? 0;
  return insertTestSymbol(db, {
    fileId, name, kind: options.kind ?? 'function', startLine: line, endLine: options.end ?? line,
    startCharacter: options.startCharacter === undefined ? 0 : options.startCharacter,
    selectionLine: options.selectionLine === undefined ? line : options.selectionLine,
    selectionCharacter: options.selectionCharacter === undefined ? 0 : options.selectionCharacter,
    signature: options.signature === undefined ? '(): void' : options.signature,
    layer: options.layer ?? 'baseline', generation: options.generation ?? 1,
  });
}

export function baselineInput(branch = 'main', generation = 1): BaselineDerivedInput {
  return { branch, generation, sources: { get: () => undefined }, control: { checkpoint() {} } };
}

export function mockEmbeddingProvider(embedded: string[] = []): EmbeddingProvider {
  return {
    modelName: 'test-model', dims: 4,
    async init() {},
    async dispose() {},
    async embed(texts) {
      embedded.push(...texts);
      return texts.map(() => [1, 0, 0, 0]);
    },
  };
}

export function derivedIds(
  db: Database.Database,
  table: 'symbols_fts' | 'symbol_embeddings' | 'symbol_embeddings_hashes' | 'symbol_metrics',
): number[] {
  const column = table === 'symbol_metrics' ? 'symbol_id' : 'rowid';
  return (db.prepare(`SELECT ${column} AS id FROM ${table} ORDER BY ${column}`).all() as Array<{ id: number }>)
    .map((row) => row.id);
}
