/**
 * @module indexer/pipeline
 *
 * Linear 4-step batch indexing pipeline:
 *   1. Discover workspace files & manifest-anchored project units
 *   2. Collect SCIP indexes (precomputed `.scip` files and/or unit indexers)
 *   3. Ingest files, units, symbols, edges, and imports into a staging SQLite DB
 *   4. Build FTS5 search index, write metadata, and atomically swap into place
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { join, resolve } from 'node:path';
import {
  createFreshDb,
  finalizeAtomicDb,
  makeStagingDbPath,
  removeDbFiles,
  setMeta,
} from '../db/schema.js';
import { discoverUnits } from '../discovery/units.js';
import { walkWorkspaceStream } from '../discovery/walker.js';
import { ingestScipIndexes } from '../scip/ingest.js';
import { collectScipIndexes, type CollectScipOptions } from '../scip/runner.js';
import type { IndexOptions, IndexResult, UnitRecord } from '../types.js';
import { LORE_VERSION } from '../version.js';

export { LORE_VERSION };

export interface InternalIndexOptions extends IndexOptions {
  /** Optional test seams forwarded to the SCIP runner. */
  _runnerSeams?: Pick<CollectScipOptions, 'exec' | 'resolveCommand'>;
}

/**
 * Batch-index an entire codebase into a portable SQLite database.
 * Writes to a temporary staging file and atomically replaces `dbPath` on success.
 */
export async function indexCodebase(options: InternalIndexOptions): Promise<IndexResult> {
  const startedAt = performance.now();
  options.signal?.throwIfAborted();

  // Step 1: Resolve root & create staging DB upfront so discovered file sources stream
  // directly into SQLite instead of staying buffered in RAM during SCIP execution/ingestion.
  const canonicalRoot = fs.realpathSync(resolve(options.rootDir));
  const dbPath = resolve(options.dbPath ?? join(canonicalRoot, '.lore', 'lore.db'));
  const stagingPath = makeStagingDbPath(dbPath);
  const db = createFreshDb(stagingPath);
  try {
    const insertFile = db.prepare(`
      INSERT INTO files (path, language, unit_id, hash, mtime_ms, size_bytes, line_count, source, scip_indexed)
      VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 0)
    `);
    const { files } = db.transaction(() => walkWorkspaceStream(canonicalRoot, {
      exclude: options.exclude,
      respectGitignore: options.respectGitignore,
      maxFileBytes: options.maxFileBytes,
    }, (f) => {
      insertFile.run(f.path, f.language, f.hash, f.mtimeMs, f.sizeBytes, f.lineCount, f.source);
    }))();

    const { units, fileToUnitId } = discoverUnits(canonicalRoot, files);
    options.signal?.throwIfAborted();

    // Step 2: Collect SCIP indexes (precomputed and/or executed per unit)
    const collected = await collectScipIndexes({
      canonicalRoot,
      units,
      scipFiles: options.scipFiles,
      runIndexers: options.runIndexers,
      indexers: options.indexers,
      concurrency: options.concurrency,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      ...options._runnerSeams,
    });
    options.signal?.throwIfAborted();

    // Step 3: Insert units, assign file->unit ownership, and ingest SCIP indexes
    const insertUnit = db.prepare(`
      INSERT INTO units (id, root_path, ecosystem, manifest_path, manifest_hash, indexer, status, error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const updateFileUnit = db.prepare('UPDATE files SET unit_id = ? WHERE path = ?');

    db.transaction(() => {
      for (const u of collected.unitRecords) {
        insertUnit.run(u.id, u.rootPath, u.ecosystem, u.manifestPath, u.manifestHash, u.indexer, u.status, u.error);
      }
      for (const [filePath, unitId] of fileToUnitId) {
        updateFileUnit.run(unitId, filePath);
      }
    })();

    const ingestStats = ingestScipIndexes(db, canonicalRoot, collected.indexes);

    // Step 4: Reconcile precomputed unit statuses, write metadata, and atomically swap DB
    // (symbols_fts is maintained automatically via SQLite triggers on `symbols`).
    const scipCountByUnit = new Map<string, number>();
    const unitScipRows = db.prepare(
      'SELECT unit_id, COUNT(*) AS c FROM files WHERE scip_indexed = 1 AND unit_id IS NOT NULL GROUP BY unit_id',
    ).all() as Array<{ unit_id: string; c: number }>;
    for (const row of unitScipRows) scipCountByUnit.set(row.unit_id, row.c);

    const updateUnitStatus = db.prepare('UPDATE units SET status = ?, indexer = ? WHERE id = ?');
    const finalUnits: UnitRecord[] = collected.unitRecords.map((u) => {
      if (u.indexer === 'precomputed' && u.status === 'unindexed') {
        const covered = (scipCountByUnit.get(u.id) ?? 0) > 0;
        return covered
          ? { ...u, status: 'indexed' }
          : { ...u, indexer: null, status: 'unindexed' };
      }
      return u;
    });

    db.transaction(() => {
      for (const u of finalUnits) {
        if (u.indexer !== collected.unitRecords.find((orig) => orig.id === u.id)?.indexer
            || u.status !== collected.unitRecords.find((orig) => orig.id === u.id)?.status) {
          updateUnitStatus.run(u.status, u.indexer, u.id);
        }
      }
      setMeta(db, 'lore_version', LORE_VERSION);
      setMeta(db, 'root_dir', canonicalRoot);
      setMeta(db, 'indexed_at', new Date().toISOString());
      const gitHead = readGitHead(canonicalRoot);
      if (gitHead) setMeta(db, 'git_head', gitHead);
    })();

    const totalFiles = (db.prepare('SELECT COUNT(*) AS c FROM files').get() as { c: number }).c;
    finalizeAtomicDb(db, stagingPath, dbPath);

    return {
      dbPath,
      rootDir: canonicalRoot,
      durationMs: Math.round(performance.now() - startedAt),
      files: totalFiles,
      scipIndexedFiles: ingestStats.scipIndexedFiles,
      symbols: ingestStats.symbols,
      edges: ingestStats.edges,
      imports: ingestStats.imports,
      units: finalUnits,
    };
  } catch (error) {
    try { db.close(); } catch { /* ignore */ }
    removeDbFiles(stagingPath);
    throw error;
  }
}

function readGitHead(rootDir: string): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3_000,
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}
