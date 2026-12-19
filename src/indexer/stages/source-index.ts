/**
 * @module indexer/stages/file-discovery
 *
 * Walks the checkout through WorkspaceService, then persists unsourced
 * snapshots and overlay invalidation through FactStore.
 */

import { resolve } from 'node:path';
import { LORE_META_INDEX_CHECKPOINT } from '../../db/meta.js';
import { recordIndexerRun } from '../../db/index-runs.js';
import { detectLanguageForPath } from '../../discovery/walker.js';
import type { CompdbDiscoveryResult } from '../../scip/compdb.js';
import type { FileKey, SourceFact, WorkspaceFile, WorkspaceService } from '../../services/contracts.js';
import { fileKey } from '../../services/keys.js';
import {
  canonicalWorkspaceRoot,
  createWorkspaceService,
  discoverWorkspaceUnits,
  walkWorkspaceFiles,
} from '../../services/workspace.js';
import { applyFactBatch, getPipelineFactStore, type SqliteFactStore } from '../fact-store.js';
import {
  setPipelineLoreMeta,
  throwIfPipelineCancelled,
  type PipelineContext,
  type PipelineStage,
} from '../pipeline.js';
import { getIndexRun, getOverlayDelta, setIndexUnits } from '../run-state.js';
import { getPipelineSourceReader, type RunSourceReader } from '../source-reader.js';

export class FileDiscoveryStage implements PipelineStage {
  readonly name = 'file-discovery';

  async execute(context: PipelineContext, mode: 'build' | 'update'): Promise<void> {
    const workspace = createWorkspaceService({
      ...context.walkerConfig, branch: context.run.branch, units: context.unitsConfig,
    }, { allowedCwdRoots: context.approvedExternalBuildRoots }, context.responseFileLimits);
    const preloadedCompilation = context.compilationDatabasesByUnit !== undefined;
    if (context.compilationDatabasesByUnit === undefined) {
      const discovery = await workspace.compilationDatabase(undefined, { signal: context.signal });
      context.compilationDatabasesByUnit = new Map([['c-family:.', discovery]]);
    }
    const compilation = context.compilationDatabasesByUnit.get('c-family:.')
      ?? context.compilationDatabasesByUnit.values().next().value;
    const facts = getPipelineFactStore(context);
    const sources = getPipelineSourceReader(context);
    const stats = mode === 'update' && context.run.kind === 'overlay'
      ? await executeOverlayDiscovery(context, workspace, facts, sources, preloadedCompilation ? compilation : undefined)
      : await executeBaselineDiscovery(context, workspace, facts, sources, preloadedCompilation ? compilation : undefined);

    if (context.runId) {
      recordIndexerRun(context.db, {
        runId: context.runId,
        provider: 'discovery',
        indexer: 'source-walker',
        languages: [...new Set(context.run.scope.files.map((file) => file.language))],
        status: 'succeeded',
        attempted: true,
        fallback: stats.discoveredFiles > 0,
        files: stats.discoveredFiles,
        details: { skippedScipFiles: stats.skippedScipFiles },
      });
    }
  }

  async dispose(): Promise<void> {}
}

interface DiscoveryStats { discoveredFiles: number; skippedScipFiles: number }

async function scopedFiles(
  context: PipelineContext,
  workspace: WorkspaceService,
  compilation?: CompdbDiscoveryResult,
): Promise<WorkspaceFile[]> {
  const selected = context.run.scope.selectedFiles;
  if (selected) {
    return selected.map((file) => ({
      ...workspaceFile(workspace, context.run.branch, file.path, file.language),
      ...(file.unit && { unit: file.unit }),
    }));
  }
  if (compilation !== undefined) {
    const walked = await walkWorkspaceFiles(context.walkerConfig, compilation.database);
    return walked.map((file) => workspaceFile(workspace, context.run.branch, file.path, file.language));
  }
  return (await workspace.snapshot({ signal: context.signal })).files.map((file) => ({ ...file }));
}

function workspaceFile(workspace: WorkspaceService, branch: string, input: string, language: string): WorkspaceFile {
  const relative = workspace.repoPath(input);
  const absolutePath = resolve(canonicalWorkspaceRoot(workspace.rootDir), relative);
  return { path: absolutePath, absolutePath, language, key: fileKey(branch, relative) };
}

function changedKey(workspace: WorkspaceService, branch: string, input: string): FileKey | undefined {
  try { return fileKey(branch, workspace.repoPath(input)); } catch { return undefined; }
}

async function executeOverlayDiscovery(
  context: PipelineContext,
  workspace: WorkspaceService,
  facts: SqliteFactStore,
  sources: RunSourceReader,
  compilation?: CompdbDiscoveryResult,
): Promise<DiscoveryStats> {
  const { log } = context;
  const { branch } = context.run;
  const canonicalRootDir = canonicalWorkspaceRoot(workspace.rootDir);
  const scoped = new Map((await scopedFiles(context, workspace, compilation)).map((file) => [file.absolutePath, file]));
  const units = facts.effectiveUnits(branch, canonicalRootDir, [...scoped.values()]);
  const delta = getOverlayDelta(context);
  const scipKnownPaths = sourcedPaths(context, workspace);
  const writtenFiles: Array<{ path: string; language: string }> = [];
  let discoveredFiles = 0;

  for (const changedPath of delta.requestedPaths) {
    throwIfPipelineCancelled(context);
    const key = changedKey(workspace, branch, changedPath);
    if (!key) continue;
    const absPath = resolve(canonicalRootDir, key.path);
    const language = scoped.get(absPath)?.language ?? detectLanguageForPath(absPath, context.walkerConfig);
    const isInCurrentScope = scoped.has(absPath);
    const persisted = facts.effectiveFile(key);
    if (scipKnownPaths.has(absPath)) continue;

    if (!isInCurrentScope || !language) {
      if (!persisted) continue;
      facts.removeFile(key);
      delta.affected(absPath);
      continue;
    }

    const source = sources.get(key);
    if (!source) {
      facts.removeFile(key);
      delta.affected(absPath);
      continue;
    }
    if (persisted?.hash === source.hash) continue;

    const unit = units.units.fileToUnit.get(absPath);
    facts.apply({ files: [{ file: key, language, source: source.source, hash: source.hash,
      sizeBytes: source.sizeBytes, ...(unit && { unit: unit.id }) }] });
    delta.affected(absPath);
    delta.changed(absPath);
    context.run.scope.files.push({ ...scoped.get(absPath)!, ...(unit && { unit: unit.id }) });
    writtenFiles.push({ path: absPath, language });
    discoveredFiles++;
  }

  if (!context.run.scope.units && writtenFiles.length > 0) {
    const subset = facts.effectiveUnits(branch, canonicalRootDir, writtenFiles);
    if (subset.units.units.length > 0) setIndexUnits(context, subset.units);
  }

  const reconciliation = facts.reconcileTargets();
  log.indexing('file-discovery: overlay files processed', {
    files: context.run.scope.files.length,
    affectedPaths: delta.affectedPaths.size,
    ...reconciliation,
  });
  return { discoveredFiles, skippedScipFiles: 0 };
}

async function executeBaselineDiscovery(
  context: PipelineContext,
  workspace: WorkspaceService,
  facts: SqliteFactStore,
  sources: RunSourceReader,
  compilation?: CompdbDiscoveryResult,
): Promise<DiscoveryStats> {
  const { log } = context;
  const { branch } = context.run;
  const allFiles = await scopedFiles(context, workspace, compilation);
  const scope = getIndexRun(context).scope;
  if (!scope.units) {
    const units = discoverWorkspaceUnits(canonicalWorkspaceRoot(workspace.rootDir), allFiles, { config: context.unitsConfig });
    setIndexUnits(context, units);
  }
  if (!scope.unitRowIds) setIndexUnits(context, scope.units!, facts.persistUnits(branch, scope.units!.units));

  const scipKnownPaths = sourcedPaths(context, workspace);

  let filesProcessed = 0;
  let filesSkippedScip = 0;
  const batchSize = 200;
  const batch: Array<{ fact: SourceFact; file: WorkspaceFile }> = [];
  const processBatch = (items: typeof batch): void => {
    applyFactBatch(facts, { files: items.map((item) => item.fact) }, context.transaction);
    for (const item of items) {
      context.run.scope.files.push(item.file);
      filesProcessed++;
    }
  };

  for (const file of allFiles) {
    if (scipKnownPaths.has(file.absolutePath)) {
      filesSkippedScip++;
      continue;
    }
    const source = sources.get(file.key);
    if (!source) continue;
    const unit = scope.units!.fileToUnit.get(file.absolutePath);
    batch.push({
      fact: { file: file.key, language: file.language, source: source.source, hash: source.hash,
        sizeBytes: source.sizeBytes, ...(unit && { unit: unit.id }) },
      file: { ...file, ...(unit && { unit: unit.id }) },
    });
    if (batch.length >= batchSize) {
      throwIfPipelineCancelled(context);
      processBatch(batch);
      batch.length = 0;
    }
  }
  if (batch.length > 0) processBatch(batch);

  setPipelineLoreMeta(context, LORE_META_INDEX_CHECKPOINT, new Date().toISOString());
  log.indexing('file-discovery: build complete', { filesProcessed, filesSkippedScip });
  return { discoveredFiles: filesProcessed, skippedScipFiles: filesSkippedScip };
}

function sourcedPaths(context: PipelineContext, workspace: WorkspaceService): Set<string> {
  const paths = new Set<string>();
  const coverage = getIndexRun(context).coverage;
  if (coverage.sourcedFilesKnown) {
    for (const input of coverage.sourcedFiles) {
      paths.add(input);
      try { paths.add(resolve(canonicalWorkspaceRoot(workspace.rootDir), workspace.repoPath(input))); } catch { /* synthetic test path */ }
    }
  }
  return paths;
}
