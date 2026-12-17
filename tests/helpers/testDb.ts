/**
 * Shared SQLite & PipelineContext fixture helpers for unit/integration tests.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Database } from '../../src/db/schema.js';
import { openDb } from '../../src/db/schema.js';
import type { PipelineContext } from '../../src/indexer/pipeline.js';
import { getLogger } from '../../src/logger.js';
import { testPipelineContext } from './pipeline-context.js';

export interface InsertFileOpts {
  path: string;
  language?: string;
  branch?: string;
  layer?: 'baseline' | 'overlay';
  generation?: number;
  sizeBytes?: number;
  source?: string;
  lastHash?: string;
}

export function insertTestFile(db: Database.Database, opts: InsertFileOpts): number {
  const branch = opts.branch ?? '';
  const layer = opts.layer ?? 'baseline';
  const generation = opts.generation ?? 0;
  if (layer === 'baseline') {
    db.prepare(
      'INSERT OR IGNORE INTO baseline_generations (branch, generation) VALUES (?, ?)',
    ).run(branch, generation);
  }
  const source = opts.source ?? '';
  return Number(
    db
      .prepare(
        `INSERT INTO files (path, branch, language, size_bytes, last_hash, source, layer, generation)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        opts.path,
        branch,
        opts.language ?? 'typescript',
        opts.sizeBytes ?? (source ? Buffer.byteLength(source, 'utf8') : 100),
        opts.lastHash ?? null,
        source,
        layer,
        generation,
      ).lastInsertRowid,
  );
}

export interface InsertSymbolOpts {
  fileId: number;
  name: string;
  kind?: string;
  startLine?: number;
  endLine?: number;
  startCharacter?: number | null;
  endCharacter?: number | null;
  selectionLine?: number | null;
  selectionCharacter?: number | null;
  isExported?: number;
  signature?: string | null;
  docComment?: string | null;
  parentSymbolId?: number | null;
  resolvedTypeSignature?: string | null;
  resolvedReturnType?: string | null;
  definitionUri?: string | null;
  definitionPath?: string | null;
  layer?: 'baseline' | 'overlay';
  generation?: number;
}

export function insertTestSymbol(db: Database.Database, opts: InsertSymbolOpts): number {
  return Number(
    db
      .prepare(
        `INSERT INTO symbols (
           file_id, name, kind, start_line, start_character, end_line, end_character,
           selection_line, selection_character, is_exported, signature, doc_comment,
           parent_symbol_id, resolved_type_signature, resolved_return_type,
           definition_uri, definition_path, layer, generation
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        opts.fileId,
        opts.name,
        opts.kind ?? 'function',
        opts.startLine ?? 1,
        opts.startCharacter ?? null,
        opts.endLine ?? 10,
        opts.endCharacter ?? null,
        opts.selectionLine ?? null,
        opts.selectionCharacter ?? null,
        opts.isExported ?? 0,
        opts.signature ?? null,
        opts.docComment ?? null,
        opts.parentSymbolId ?? null,
        opts.resolvedTypeSignature ?? null,
        opts.resolvedReturnType ?? null,
        opts.definitionUri ?? null,
        opts.definitionPath ?? null,
        opts.layer ?? 'baseline',
        opts.generation ?? 0,
      ).lastInsertRowid,
  );
}

export function insertTestCommit(
  db: Database.Database,
  sha: string,
  author = 'Alice',
  email = 'alice@example.com',
  timestamp = 1700000000,
  message = 'fix: something',
  parents = '[]',
): void {
  db.prepare(
    `INSERT INTO commits (sha, author, author_email, timestamp, message, parents)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(sha, author, email, timestamp, message, parents);
}

export function makeTempDir(prefix = 'lore-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function writeTestSource(
  rootDir: string,
  relativePath: string,
  content: string,
  cache?: Map<string, string>,
): string {
  const absPath = path.resolve(rootDir, relativePath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, content, 'utf8');
  cache?.set(absPath, content);
  return absPath;
}

export function createTestPipelineContext(
  rootDir: string,
  overrides: Parameters<typeof testPipelineContext>[1] = {},
): PipelineContext {
  const db = overrides.db ?? openDb(':memory:');
  return testPipelineContext({
    db,
    dbPath: ':memory:',
    walkerConfig: {
      rootDir,
      includeGlobs: ['**/*'],
      excludeGlobs: [],
    },
    branch: 'main',
    lsp: null,
    scip: null,
    embedder: null,
    log: getLogger(),
    files: [],
    history: false,
    staleSymbolIds: [],
    changedSourcePaths: [],
    sourceCache: new Map(),
    layer: 'baseline',
    generation: 1,
    ...overrides,
  });
}
