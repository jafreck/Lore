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
import { join, resolve } from 'node:path';
import {
  createFreshDb,
  finalizeAtomicDb,
  makeStagingDbPath,
  rebuildAndEnableFts,
  removeDbFiles,
  setMeta,
} from '../db/schema.js';
import { rebuildCommunities } from './communities.js';
import { discoverUnits } from '../discovery/units.js';
import { readSourceSnapshot, walkWorkspacePaths } from '../discovery/walker.js';
import { ingestScipIndexes } from '../scip/ingest.js';
import { collectScipIndexes, type CollectScipOptions } from '../scip/runner.js';
import { LoreIndexingError, type IndexOptions, type IndexResult, type UnitRecord } from '../types.js';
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
  const emit = options.onProgress;
  options.signal?.throwIfAborted();

  // Step 1: Discover workspace file paths & project units (lightweight metadata only)
  const { canonicalRoot, files: discoveredFiles, isExcluded } = walkWorkspacePaths(options.rootDir, {
    include: options.include,
    exclude: options.exclude,
    languages: options.languages,
    respectGitignore: options.respectGitignore,
    maxFileBytes: options.maxFileBytes,
  });
  const dbPath = resolve(options.dbPath ?? join(canonicalRoot, '.lore', 'lore.db'));
  const { units, fileToUnitId } = discoverUnits(canonicalRoot, discoveredFiles);
  emit?.(`Discovered ${discoveredFiles.length} file${discoveredFiles.length === 1 ? '' : 's'} across ${units.length} unit${units.length === 1 ? '' : 's'}`);

  // Step 2: Collect SCIP indexes (precomputed and/or executed per unit)
  const precomputedCount = options.scipFiles?.length ?? 0;
  const willRunIndexers = options.runIndexers ?? true;
  if (precomputedCount > 0 && willRunIndexers) {
    emit?.(`Loading ${precomputedCount} precomputed SCIP index${precomputedCount === 1 ? '' : 'es'} and running indexers...`);
  } else if (precomputedCount > 0) {
    emit?.(`Loading ${precomputedCount} precomputed SCIP index${precomputedCount === 1 ? '' : 'es'}...`);
  } else if (willRunIndexers && units.length > 0) {
    emit?.(`Running SCIP indexers for ${units.length} unit${units.length === 1 ? '' : 's'}...`);
  }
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
  if (options.strict && precomputedCount === 0) {
    assertStrictUnits(collected.unitRecords);
  }
  emit?.(`Collected ${collected.indexes.length} SCIP index${collected.indexes.length === 1 ? '' : 'es'}; ingesting into SQLite...`);

  // Step 3: Populate staging SQLite database
  const stagingPath = makeStagingDbPath(dbPath);
  const db = createFreshDb(stagingPath, { deferFtsTriggers: true });
  try {
    const insertUnit = db.prepare(`
      INSERT INTO units (id, root_path, ecosystem, manifest_path, manifest_hash, indexer, status, error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertFile = db.prepare(`
      INSERT INTO files (path, language, unit_id, hash, mtime_ms, size_bytes, line_count, source, scip_indexed)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
    `);

    db.transaction(() => {
      for (const u of collected.unitRecords) {
        insertUnit.run(u.id, u.rootPath, u.ecosystem, u.manifestPath, u.manifestHash, u.indexer, u.status, u.error);
      }
      for (const f of discoveredFiles) {
        const snap = readSourceSnapshot(f, options.maxFileBytes);
        if (!snap) continue;
        insertFile.run(snap.path, snap.language, fileToUnitId.get(snap.path) ?? null, snap.hash, snap.mtimeMs, snap.sizeBytes, snap.lineCount, snap.source);
      }
    })();

    const ingestStats = ingestScipIndexes(db, canonicalRoot, collected.indexes.splice(0), {
      isExcluded,
      languages: options.languages,
      maxFileBytes: options.maxFileBytes,
    });

    // Step 4: Bulk-rebuild symbols_fts, install incremental sync triggers,
    // compute persisted hierarchical symbol communities,
    // reconcile precomputed unit statuses, write metadata, and atomically swap DB.
    rebuildAndEnableFts(db);
    const communityCount = rebuildCommunities(db);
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

    if (options.strict) {
      assertStrictUnits(finalUnits);
    }

    const totalFiles = (db.prepare('SELECT COUNT(*) AS c FROM files').get() as { c: number }).c;
    emit?.(`Finalizing database (${ingestStats.symbols} symbols, ${ingestStats.edges} edges)...`);
    finalizeAtomicDb(db, stagingPath, dbPath);
    const durationMs = Math.round(performance.now() - startedAt);
    emit?.(`Indexed ${totalFiles} file${totalFiles === 1 ? '' : 's'} (${ingestStats.scipIndexedFiles} SCIP-indexed, ${ingestStats.symbols} symbols) in ${durationMs}ms`);

    return {
      dbPath,
      rootDir: canonicalRoot,
      durationMs,
      files: totalFiles,
      scipIndexedFiles: ingestStats.scipIndexedFiles,
      symbols: ingestStats.symbols,
      edges: ingestStats.edges,
      imports: ingestStats.imports,
      communities: communityCount,
      units: finalUnits,
    };
  } catch (error) {
    try { db.close(); } catch { /* ignore */ }
    removeDbFiles(stagingPath);
    throw error;
  }
}

function assertStrictUnits(units: readonly UnitRecord[]): void {
  const failedUnits = units.filter((u) => u.status !== 'indexed');
  if (failedUnits.length === 0) return;
  const details = failedUnits
    .map((u) => `${u.id} (${u.status}${u.error ? `: ${u.error}` : ''})`)
    .join('; ');
  throw new LoreIndexingError(
    `Strict indexing failed for ${failedUnits.length} unit${failedUnits.length === 1 ? '' : 's'}: ${details}`,
    failedUnits,
  );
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
