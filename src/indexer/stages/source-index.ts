/**
 * @module indexer/stages/file-discovery
 *
 * Pipeline stage: walk files and populate `context.files` and `context.sourceCache`.
 *
 * Its responsibilities are:
 *
 * 1. Walk the project tree to discover source files.
 * 2. Read source file contents into `context.sourceCache` for downstream stages.
 * 3. Insert `files` rows for non-SCIP-sourced files.
 * 4. Handle file deletion in overlay (incremental update) mode.
 *
 * Structural extraction is handled by:
 * - `ScipIndexerStage` (baseline builds)
 * - `LspExtractionStage` (overlay/incremental updates)
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import {
  throwIfPipelineCancelled,
  setPipelineLoreMeta,
  type PipelineContext,
  type PipelineStage,
} from '../pipeline.js';
import { LORE_META_INDEX_CHECKPOINT } from '../../db/meta.js';
import { recordIndexerRun } from '../../db/index-runs.js';
import { walkFiles, detectLanguageForPath } from '../../discovery/walker.js';
import {
  discoverProjectUnits,
  persistProjectUnits,
  type ResolvedProjectUnits,
} from '../../discovery/units.js';
import { getLanguageEcosystem } from '../../languages/registry.js';
import { discoverCompilationDatabase } from '../../scip/compdb.js';
import { reconcileEffectiveTargets } from '../../resolution/effective-targets.js';
import { createFileDeleter } from './stage-helpers.js';

// ─── Stage implementation ────────────────────────────────────────────────────

export class FileDiscoveryStage implements PipelineStage {
  readonly name = 'file-discovery';

  async execute(context: PipelineContext, mode: 'build' | 'update'): Promise<void> {
    const db = context.db;
    const rootDir = context.walkerConfig.rootDir;
    context.compilationDatabase ??= discoverCompilationDatabase(rootDir, undefined, {
      approvedExternalRoots: context.approvedExternalBuildRoots,
      responseFileLimits: context.responseFileLimits,
    });
    const cFamilyOptions = {
      rootDir,
      compilationDatabase: context.compilationDatabase.database,
      sourceCache: context.sourceCache,
    };

    const stats = mode === 'update' && context.changedFiles
      ? await executeOverlayDiscovery(context, cFamilyOptions)
      : await executeBaselineDiscovery(context, cFamilyOptions);

    if (context.runId) {
      recordIndexerRun(db, {
        runId: context.runId,
        provider: 'discovery',
        indexer: 'source-walker',
        languages: [...new Set(context.files.map((file) => file.language))],
        status: 'succeeded',
        attempted: true,
        fallback: stats.discoveredFiles > 0,
        files: stats.discoveredFiles,
        details: { skippedScipFiles: stats.skippedScipFiles },
      });
    }
  }

  async dispose(): Promise<void> {
    // No persistent resources
  }
}

interface DiscoveryStats {
  discoveredFiles: number;
  skippedScipFiles: number;
}

function canonicalizeChangedPath(changedPath: string): string {
  const requestedPath = path.resolve(changedPath);
  try {
    return fs.realpathSync(requestedPath);
  } catch {
    // Deleted paths cannot be canonicalized directly. Canonicalizing the
    // containing directory still handles aliases such as /var → /private/var.
    try {
      return path.join(fs.realpathSync(path.dirname(requestedPath)), path.basename(requestedPath));
    } catch {
      return requestedPath;
    }
  }
}

interface EffectiveProjectUnitRow {
  id: number;
  unit_key: string;
  root_path: string;
  ecosystem: string;
}

function lookupUnitForPath(projectUnits: ResolvedProjectUnits, absPath: string) {
  const direct = projectUnits.fileToUnit.get(absPath);
  if (direct) return direct;
  try {
    return projectUnits.fileToUnit.get(fs.realpathSync(absPath));
  } catch {
    return undefined;
  }
}

function findEnclosingEffectiveUnitId(
  effectiveUnits: readonly EffectiveProjectUnitRow[],
  canonicalRoot: string,
  absPath: string,
  ecosystem: string,
): number | null {
  let canonicalPath = absPath;
  try {
    canonicalPath = fs.realpathSync(absPath);
  } catch {
    // Keep lexical path if file cannot be realpath'd.
  }
  const rel = path.relative(canonicalRoot, canonicalPath);
  if (path.isAbsolute(rel) || rel === '..' || rel.startsWith(`..${path.sep}`)) {
    return null;
  }
  const relPosix = rel === '' ? '.' : rel.split(path.sep).join('/');

  let best: EffectiveProjectUnitRow | null = null;
  let bestDepth = -1;
  for (const unit of effectiveUnits) {
    if (unit.ecosystem !== ecosystem) continue;
    const matches = unit.root_path === '.'
      || relPosix === unit.root_path
      || relPosix.startsWith(`${unit.root_path}/`);
    if (!matches) continue;
    const depth = unit.root_path === '.' ? 0 : unit.root_path.split('/').length;
    if (depth > bestDepth || (depth === bestDepth && best !== null && unit.root_path.length > best.root_path.length)) {
      best = unit;
      bestDepth = depth;
    }
  }
  return best ? best.id : null;
}

async function executeOverlayDiscovery(
  context: PipelineContext,
  cFamilyOptions: Parameters<typeof walkFiles>[1],
): Promise<DiscoveryStats> {
  const { db, log, branch, layer, generation } = context;
  const rootDir = context.walkerConfig.rootDir;
  let canonicalRoot = path.resolve(rootDir);
  try {
    canonicalRoot = fs.realpathSync(canonicalRoot);
  } catch {
    // Keep resolved path when synthetic.
  }

  const insertFile = db.prepare(
    `INSERT INTO files (path, branch, language, size_bytes, last_hash, source, unit_id, layer, generation)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const selectExistingFile = db.prepare(
    'SELECT id FROM files WHERE path = ? AND branch = ? AND layer = ? AND generation = ?',
  );
  const selectEffectiveFile = db.prepare(
    'SELECT id, last_hash FROM effective_files WHERE path = ? AND branch = ?',
  );
  const selectSymbolsForFile = db.prepare('SELECT id FROM symbols WHERE file_id = ?');
  const markDirty = db.prepare(
    'INSERT OR REPLACE INTO dirty_files (path, branch, dirty_since, overlay_gen) VALUES (?, ?, unixepoch(), ?)',
  );
  const deleteExistingFile = createFileDeleter(db, {
    requeueTargets: true,
    staleSymbolIds: context.staleSymbolIds,
  });
  const markEffectiveSymbolsStale = (fileId: number): void => {
    const staleSymbols = selectSymbolsForFile.all(fileId) as Array<{ id: number }>;
    for (const symbol of staleSymbols) context.staleSymbolIds.push(symbol.id);
  };

  const walkedScopedFiles = context.walkedFiles ?? await walkFiles(context.walkerConfig, cFamilyOptions);
  const scopedFiles = new Map(
    walkedScopedFiles.map((file) => [file.path, file.language]),
  );

  context.projectUnits ??= discoverProjectUnits(rootDir, walkedScopedFiles, {
    config: context.unitsConfig,
    allowedRoots: context.approvedExternalBuildRoots,
  });
  const effectiveUnits = db.prepare(
    `SELECT id, unit_key, root_path, ecosystem
       FROM effective_project_units
      WHERE branch = ?`,
  ).all(branch) as EffectiveProjectUnitRow[];
  const effectiveUnitIdByKey = new Map(effectiveUnits.map((unit) => [unit.unit_key, unit.id]));
  const overlayUnitRowIds = new Map<string, number>();

  const resolveOverlayUnitId = (absPath: string, language: string): number | null => {
    const discovered = lookupUnitForPath(context.projectUnits!, absPath);
    if (discovered) {
      const baselineId = effectiveUnitIdByKey.get(discovered.id);
      if (baselineId !== undefined) return baselineId;
    }
    const enclosingId = findEnclosingEffectiveUnitId(
      effectiveUnits,
      canonicalRoot,
      absPath,
      getLanguageEcosystem(language),
    );
    if (enclosingId !== null) return enclosingId;
    if (discovered) {
      const cached = overlayUnitRowIds.get(discovered.id);
      if (cached !== undefined) return cached;
      const persisted = persistProjectUnits(db, branch, layer, generation, [discovered]);
      const rowId = persisted.get(discovered.id) ?? null;
      if (rowId !== null) overlayUnitRowIds.set(discovered.id, rowId);
      return rowId;
    }
    return null;
  };

  context.affectedFilePaths ??= [];
  const affectedPathSet = new Set(context.affectedFilePaths);
  const recordAffectedPath = (filePath: string): void => {
    if (!affectedPathSet.has(filePath)) {
      affectedPathSet.add(filePath);
      context.affectedFilePaths!.push(filePath);
    }
  };
  const removeAndMarkDirty = (absPath: string, persistedId: number | undefined): void => {
    if (persistedId !== undefined) markEffectiveSymbolsStale(persistedId);
    const existing = selectExistingFile.get(absPath, branch, layer, generation) as { id: number } | undefined;
    if (existing) deleteExistingFile(existing.id);
    recordAffectedPath(absPath);
    markDirty.run(absPath, branch, generation);
  };

  let discoveredFiles = 0;
  for (const changedPath of context.changedFiles!) {
    throwIfPipelineCancelled(context);
    const absPath = canonicalizeChangedPath(changedPath);
    const language = scopedFiles.get(absPath)
      ?? detectLanguageForPath(absPath, context.walkerConfig);
    const isInCurrentScope = scopedFiles.has(absPath);
    const persisted = selectEffectiveFile.get(absPath, branch) as
      | { id: number; last_hash: string | null }
      | undefined;

    if (context.scipSourcedFiles?.has(absPath)) continue;

    if (!isInCurrentScope || !language) {
      if (!persisted) continue;
      removeAndMarkDirty(absPath, persisted.id);
      continue;
    }

    let source: string;
    try {
      source = fs.readFileSync(absPath, 'utf8');
    } catch {
      removeAndMarkDirty(absPath, persisted?.id);
      continue;
    }

    context.sourceCache.set(absPath, source);
    const sizeBytes = Buffer.byteLength(source, 'utf8');
    const hash = crypto.createHash('sha256').update(source).digest('hex');
    if (persisted?.last_hash === hash) continue;

    if (persisted) markEffectiveSymbolsStale(persisted.id);
    const existing = selectExistingFile.get(absPath, branch, layer, generation) as { id: number } | undefined;
    if (existing) deleteExistingFile(existing.id);

    const unitId = resolveOverlayUnitId(absPath, language);
    insertFile.run(absPath, branch, language, sizeBytes, hash, source, unitId, layer, generation);
    recordAffectedPath(absPath);
    markDirty.run(absPath, branch, generation);

    context.files.push({ path: absPath, language });
    context.changedSourcePaths.push(absPath);
    discoveredFiles++;
  }

  const reconciliation = reconcileEffectiveTargets(db, branch);
  log.indexing('file-discovery: overlay files processed', {
    files: context.files.length,
    affectedPaths: context.affectedFilePaths.length,
    ...reconciliation,
  });
  return { discoveredFiles, skippedScipFiles: 0 };
}

async function executeBaselineDiscovery(
  context: PipelineContext,
  cFamilyOptions: Parameters<typeof walkFiles>[1],
): Promise<DiscoveryStats> {
  const { db, log, branch, layer, generation } = context;
  const rootDir = context.walkerConfig.rootDir;
  const insertFile = db.prepare(
    `INSERT INTO files (path, branch, language, size_bytes, last_hash, source, unit_id, layer, generation)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const selectExistingFile = db.prepare(
    'SELECT id FROM files WHERE path = ? AND branch = ? AND layer = ? AND generation = ?',
  );
  const deleteExistingFile = createFileDeleter(db, {
    requeueTargets: true,
    staleSymbolIds: context.staleSymbolIds,
  });

  const allFiles = context.walkedFiles ?? await walkFiles(context.walkerConfig, cFamilyOptions);
  context.projectUnits ??= discoverProjectUnits(rootDir, allFiles, {
    config: context.unitsConfig,
    allowedRoots: context.approvedExternalBuildRoots,
  });
  context.unitRowIds ??= persistProjectUnits(
    db,
    branch,
    layer,
    generation,
    context.projectUnits.units,
  );

  let filesProcessed = 0;
  let filesSkippedScip = 0;

  const BATCH_SIZE = 200;
  const batch: Array<{
    absPath: string;
    language: string;
    source: string;
    sizeBytes: number;
    hash: string;
    unitId: number | null;
  }> = [];

  const processBatch = db.transaction((items: typeof batch) => {
    for (const { absPath, language, source, sizeBytes, hash, unitId } of items) {
      const existing = selectExistingFile.get(absPath, branch, layer, generation) as { id: number } | undefined;
      if (existing) deleteExistingFile(existing.id);
      insertFile.run(absPath, branch, language, sizeBytes, hash, source, unitId, layer, generation);
      context.files.push({ path: absPath, language });
      filesProcessed++;
    }
  });

  // Build a canonical lookup set for SCIP-sourced files so symlinked roots
  // (e.g. macOS /var/folders -> /private/var/folders) never produce duplicate rows.
  const scipKnownPaths = new Set<string>();
  if (context.scipSourcedFiles) {
    for (const p of context.scipSourcedFiles) {
      scipKnownPaths.add(p);
      try { scipKnownPaths.add(fs.realpathSync(p)); } catch { /* synthetic test path */ }
    }
  }

  for (const file of allFiles) {
    const absPath = path.resolve(rootDir, file.path);
    if (scipKnownPaths.has(absPath)) {
      filesSkippedScip++;
      continue;
    }
    try {
      if (scipKnownPaths.size > 0 && scipKnownPaths.has(fs.realpathSync(absPath))) {
        filesSkippedScip++;
        continue;
      }
    } catch {
      // Ignore realpath errors on synthetic/unreadable paths.
    }

    const language = file.language ?? detectLanguageForPath(absPath, context.walkerConfig);
    if (!language) continue;

    let source: string;
    try {
      source = fs.readFileSync(absPath, 'utf8');
    } catch {
      continue;
    }

    context.sourceCache.set(absPath, source);
    const sizeBytes = Buffer.byteLength(source, 'utf8');
    const hash = crypto.createHash('sha256').update(source).digest('hex');
    const unit = lookupUnitForPath(context.projectUnits, absPath);
    const unitId = unit ? (context.unitRowIds.get(unit.id) ?? null) : null;

    batch.push({ absPath, language, source, sizeBytes, hash, unitId });
    if (batch.length >= BATCH_SIZE) {
      throwIfPipelineCancelled(context);
      processBatch(batch);
      batch.length = 0;
    }
  }

  if (batch.length > 0) {
    processBatch(batch);
  }

  setPipelineLoreMeta(context, LORE_META_INDEX_CHECKPOINT, new Date().toISOString());
  log.indexing('file-discovery: build complete', {
    filesProcessed,
    filesSkippedScip,
  });
  return { discoveredFiles: filesProcessed, skippedScipFiles: filesSkippedScip };
}
