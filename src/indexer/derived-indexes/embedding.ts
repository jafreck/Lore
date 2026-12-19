/**
 * @module indexer/derived-indexes/embedding
 *
 * Embed symbol signature/type text and commit messages into
 * vec0 virtual tables for semantic search.
 *
 * Optimisations:
 *   - **Streaming batching**: symbols are processed incrementally; only one
 *     batch of text is held in memory at a time.
 *   - **Skip-unchanged**: in update mode, symbols whose embedding input text
 *     has not changed (by SHA-256 hash) are skipped entirely.
 *   - **Double-buffered I/O**: the next `embed()` call fires while the
 *     current batch's vectors are written to SQLite.
 */

import type { Database } from '../../db/schema.js';
import type { EmbeddingProvider } from '../../embeddings/embedder.js';
import { createVec0Tables } from '../../db/vec.js';
import { getLoreMeta } from '../../db/meta.js';
import { hasTable } from '../../db/queries/helpers.js';
import type { BaselineDerivedInput, OverlayDerivedInput, RunControl } from '../../services/contracts.js';
import type { DerivedInvalidation, DerivedStoreOptions } from './types.js';
import { buildStructuralEmbeddingText, hashEmbeddingText, tokenAwareBatch, estimateTokens, MAX_BATCH_TOKENS, MAX_BATCH_ITEMS } from '../../embeddings/embedder.js';

/**
 * Embed symbol signature/type text and commit messages.
 *
 * Skips entirely when no `EmbeddingProvider` is configured in the context.
 */
export async function refreshEmbeddings(
  options: DerivedStoreOptions,
  input: BaselineDerivedInput | OverlayDerivedInput,
  invalidation?: DerivedInvalidation,
): Promise<void> {
  // Without the configured provider Lore cannot recreate replacement vectors.
  // Keep old, now-inert rowids; searches join through effective_symbols.
  const { db, embedder } = options;
  if (!embedder) return;

  options.log?.indexing('embedding started', { model: embedder.modelName });
  await embedder.init();
  assertCompatibleEmbeddingMetadata(db, embedder);
  createVec0Tables(db, embedder.dims);
  const transaction = <T>(work: () => T): T => options.transaction ? options.transaction(work) : db.transaction(work)();
  if (invalidation) {
    transaction(() => deleteSymbolEmbeddings(db, invalidation.staleSymbolIds));
    const changedFileIds = resolveFileIds(db, invalidation.changedPaths, input.branch);
    transaction(() => deleteIneligibleSymbolEmbeddings(db, changedFileIds));
    await embedStructural(db, embedder, input.control, transaction, changedFileIds, /* skipUnchanged */ true);
  } else {
    await embedStructural(db, embedder, input.control, transaction, undefined, false, input as BaselineDerivedInput);
  }

  if (options.history) await embedCommitMessages(db, embedder, input.control, transaction);

  // A failed refresh therefore continues to describe the prior vectors.
  options.metadata('embedding_model', embedder.modelName);
  options.metadata('embedding_dims', String(embedder.dims));
  options.log?.indexing('embedding complete');
}

function assertCompatibleEmbeddingMetadata(
  db: Database.Database,
  embedder: EmbeddingProvider,
): void {
  const persistedModel = getLoreMeta(db, 'embedding_model');
  const persistedDims = getLoreMeta(db, 'embedding_dims');
  if (persistedModel && persistedModel !== embedder.modelName) {
    throw new Error(
      `Embedding model mismatch: database uses "${persistedModel}" but refresh requested "${embedder.modelName}"; rebuild into a new database to change models`,
    );
  }
  if (persistedDims !== undefined && Number.parseInt(persistedDims, 10) !== embedder.dims) {
    throw new Error(
      `Embedding dimension mismatch: database uses ${persistedDims} dimensions but provider returned ${embedder.dims}`,
    );
  }
}

// ─── Structural symbol embeddings ─────────────────────────────────────────────

interface SymbolRow {
  id: number;
  name: string;
  kind: string;
  signature: string | null;
  doc_comment: string | null;
  resolved_type_signature: string | null;
  resolved_return_type: string | null;
}

async function embedStructural(
  db: Database.Database,
  embedder: EmbeddingProvider,
  control: RunControl,
  transaction: <T>(work: () => T) => T,
  fileIds?: number[],
  skipUnchanged = false,
  baseline?: BaselineDerivedInput,
): Promise<void> {
  // Ensure the hash tracking column exists (idempotent).
  ensureEmbeddingHashColumn(db, 'symbol_embeddings');

  const baseQuery =
    `SELECT s.id, s.name, s.kind, s.signature, s.doc_comment, s.resolved_type_signature, s.resolved_return_type
     FROM ${baseline ? 'symbols' : 'effective_symbols'} s
     ${baseline ? "JOIN files f ON f.id = s.file_id" : ''}
     WHERE (signature IS NOT NULL
        OR resolved_type_signature IS NOT NULL
        OR resolved_return_type IS NOT NULL
        OR (doc_comment IS NOT NULL AND length(trim(doc_comment)) > 0))`;

  let symbols: SymbolRow[];

  if (fileIds !== undefined) {
    symbols = [];
    const batchSize = 400;
    for (let offset = 0; offset < fileIds.length; offset += batchSize) {
      control.checkpoint();
      const batch = fileIds.slice(offset, offset + batchSize);
      symbols.push(...db
        .prepare(`${baseQuery} AND file_id IN (${batch.map(() => '?').join(', ')})`)
        .all(...batch) as SymbolRow[]);
    }
  } else {
    symbols = baseline
      ? db.prepare(`${baseQuery} AND f.branch = ? AND f.layer = 'baseline' AND f.generation = ?`).all(baseline.branch, baseline.generation) as SymbolRow[]
      : db.prepare(baseQuery).all() as SymbolRow[];
  }

  // Build texts incrementally and flush into embedding batches as they fill.
  // This avoids holding all embedding text in memory simultaneously.
  const existingHashes = skipUnchanged ? loadExistingHashes(db, 'symbol_embeddings', symbols.map(s => s.id)) : new Map<number, string>();

  const deleteEmbed = db.prepare('DELETE FROM symbol_embeddings WHERE rowid = ?');
  const insertEmbed = db.prepare(
    'INSERT INTO symbol_embeddings(rowid, embedding) VALUES (CAST(? AS INTEGER), json(?))',
  );
  const insertHash = db.prepare(
    'INSERT OR REPLACE INTO symbol_embeddings_hashes(rowid, content_hash) VALUES (?, ?)',
  );

  const writeBatch = (batch: Array<{ sym: SymbolRow; text: string; hash: string }>, embeddings: number[][]) => {
    transaction(() => {
      for (let j = 0; j < batch.length; j++) {
        const item = batch[j];
        if (item) {
          deleteEmbed.run(item.sym.id);
          insertEmbed.run(item.sym.id, JSON.stringify(embeddings[j]));
          insertHash.run(item.sym.id, item.hash);
        }
      }
    });
  };

  let currentBatch: Array<{ sym: SymbolRow; text: string; hash: string }> = [];
  let currentBatchTokens = 0;
  let pendingEmbed: Promise<number[][]> | null = null;
  let pendingBatch: Array<{ sym: SymbolRow; text: string; hash: string }> = [];

  // Double-buffered flush: starts embedding currentBatch while the previous
  // batch's results are being written to the DB.
  const flushBatch = async () => {
    if (currentBatch.length === 0) return;
    if (pendingEmbed) {
      const embeddings = await pendingEmbed;
      control.checkpoint();
      writeBatch(pendingBatch, embeddings);
    }
    control.checkpoint();
    pendingEmbed = embedder.embed(currentBatch.map(item => item.text));
    pendingBatch = currentBatch;
    currentBatch = [];
    currentBatchTokens = 0;
  };

  for (const [index, sym] of symbols.entries()) {
    if ((index & 255) === 0) control.checkpoint();
    const text = buildStructuralEmbeddingText({
      name: sym.name,
      kind: sym.kind,
      signature: sym.signature,
      docComment: sym.doc_comment,
      resolvedTypeSignature: sym.resolved_type_signature,
      resolvedReturnType: sym.resolved_return_type,
    });
    const hash = hashEmbeddingText(text);
    if (skipUnchanged && existingHashes.get(sym.id) === hash) continue;

    const itemTokens = estimateTokens(text);
    if (currentBatch.length >= MAX_BATCH_ITEMS || currentBatchTokens + itemTokens > MAX_BATCH_TOKENS) {
      await flushBatch();
    }
    currentBatch.push({ sym, text, hash });
    currentBatchTokens += itemTokens;
  }

  // Flush remaining items and drain the last pending batch.
  await flushBatch();
  if (pendingEmbed) {
    const embeddings = await pendingEmbed;
    control.checkpoint();
    writeBatch(pendingBatch, embeddings);
  }
}

// ─── Commit message embeddings ────────────────────────────────────────────────

async function embedCommitMessages(
  db: Database.Database,
  embedder: EmbeddingProvider,
  control: RunControl,
  transaction: <T>(work: () => T) => T,
): Promise<void> {
  const commits = db.prepare(
    `SELECT c.rowid, c.message
     FROM commits c
     LEFT JOIN commit_embeddings ce ON ce.rowid = c.rowid
     WHERE length(trim(c.message)) > 0
       AND ce.rowid IS NULL
     ORDER BY c.rowid`,
  ).all() as Array<{ rowid: number; message: string }>;
  if (commits.length === 0) return;

  const insertEmbed = db.prepare(
    'INSERT OR REPLACE INTO commit_embeddings(rowid, embedding) VALUES (CAST(? AS INTEGER), json(?))',
  );

  const batches = tokenAwareBatch(commits, (c) => c.message);
  await embedBatchesDoubleBuffered(batches, embedder, control,
    (c) => c.message,
    (batch, embeddings) => {
      transaction(() => {
        for (let j = 0; j < batch.length; j++) {
          const commit = batch[j];
          if (commit) insertEmbed.run(commit.rowid, JSON.stringify(embeddings[j]));
        }
      });
    },
  );
}

// ─── Double-buffered batch embedding ──────────────────────────────────────────

/**
 * Embeds pre-batched items using double-buffered I/O: fires the next
 * `embed()` call while writing the current batch's results to the DB.
 */
async function embedBatchesDoubleBuffered<T>(
  batches: T[][],
  embedder: EmbeddingProvider,
  control: RunControl,
  getText: (item: T) => string,
  writeBatch: (batch: T[], embeddings: number[][]) => void,
): Promise<void> {
  let pendingEmbed: Promise<number[][]> | null = null;
  let pendingBatch: T[] = [];

  for (const batch of batches) {
    const texts = batch.map(getText);

    // Write the previous batch while starting the next embed.
    if (pendingEmbed) {
      const embeddings = await pendingEmbed;
      control.checkpoint();
      writeBatch(pendingBatch, embeddings);
    }

    control.checkpoint();
    pendingEmbed = embedder.embed(texts);
    pendingBatch = batch;
  }

  // Drain the last pending batch.
  if (pendingEmbed) {
    const embeddings = await pendingEmbed;
    control.checkpoint();
    writeBatch(pendingBatch, embeddings);
  }
}

// ─── Skip-unchanged helpers ───────────────────────────────────────────────────

/**
 * Idempotently add a `content_hash` column to an embedding virtual table's
 * shadow storage.  vec0 virtual tables don't support ALTER TABLE, so we use
 * a companion regular table for the hash.
 */
function ensureEmbeddingHashColumn(db: Database.Database, tableName: string): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${tableName}_hashes (
      rowid INTEGER PRIMARY KEY,
      content_hash TEXT NOT NULL
    );
  `);

  // Migrate: if we previously stored content_hash inline in the INSERT OR REPLACE
  // statement, the vec0 table ignores unknown columns silently, so nothing to migrate.
}

/**
 * Load existing content hashes for a set of row IDs from the hash companion table.
 */
function loadExistingHashes(db: Database.Database, tableName: string, ids: number[]): Map<number, string> {
  const map = new Map<number, string>();
  if (ids.length === 0) return map;

  const hashTable = `${tableName}_hashes`;
  const hasTable = db.prepare(
    "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(hashTable) as { present: number } | undefined;
  if (!hasTable) return map;

  const CHUNK = 900;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const rows = db.prepare(
      `SELECT rowid, content_hash FROM ${hashTable} WHERE rowid IN (${chunk.map(() => '?').join(', ')})`,
    ).all(...chunk) as Array<{ rowid: number; content_hash: string }>;
    for (const row of rows) {
      map.set(row.rowid, row.content_hash);
    }
  }
  return map;
}

// ─── Update-mode helpers ──────────────────────────────────────────────────────

export function deleteSymbolEmbeddings(db: Database.Database, symbolIds: readonly number[], tolerateMissingExtension = false): void {
  if (symbolIds.length === 0) return;
  // Chunk to stay within SQLite's SQLITE_MAX_VARIABLE_NUMBER limit (default 999).
  const CHUNK = 900;
  for (const table of ['symbol_embeddings', 'symbol_embeddings_hashes'] as const) {
    if (!hasTable(db, table)) continue;
    for (let i = 0; i < symbolIds.length; i += CHUNK) {
      const chunk = symbolIds.slice(i, i + CHUNK);
      try {
        db.prepare(
          `DELETE FROM ${table} WHERE rowid IN (${chunk.map(() => '?').join(', ')})`,
        ).run(...chunk);
      } catch (error) {
        if (!tolerateMissingExtension || table !== 'symbol_embeddings'
          || !(error instanceof Error) || !/no such module.*vec0/iu.test(error.message)) throw error;
      }
    }
  }
}

function deleteIneligibleSymbolEmbeddings(db: Database.Database, fileIds: readonly number[]): void {
  const ids: number[] = [];
  for (let offset = 0; offset < fileIds.length; offset += 400) {
    const batch = fileIds.slice(offset, offset + 400);
    const rows = db.prepare(
      `SELECT s.id FROM effective_symbols s
        WHERE s.file_id IN (${batch.map(() => '?').join(', ')})
          AND s.signature IS NULL AND s.resolved_type_signature IS NULL AND s.resolved_return_type IS NULL
          AND (s.doc_comment IS NULL OR length(trim(s.doc_comment)) = 0)`,
    ).all(...batch) as Array<{ id: number }>;
    ids.push(...rows.map((row) => row.id));
  }
  deleteSymbolEmbeddings(db, ids);
}

function resolveFileIds(db: Database.Database, paths: string[], branch: string): number[] {
  const ids = new Set<number>();
  for (const p of paths) {
    const row = db.prepare('SELECT id FROM effective_files WHERE path = ? AND branch = ?').get(p, branch) as { id: number } | undefined;
    if (row) ids.add(row.id);
  }
  return [...ids];
}
