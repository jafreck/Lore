import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import type {
  IndexStage, OverlayDeltaRead, ProviderBatch, ProviderInput, RunControl, SourceReader, StageContext,
  SymbolKey, WorkspaceSnapshot,
} from '../../services/contracts.js';
import { stableKey } from '../providers/facts.js';
import { getOverlayDelta } from '../run-state.js';
import { discoverCompilationDatabase } from '../../scip/compdb.js';
import { discoverProjectUnits } from '../../discovery/units.js';
import { resolveIndexExecutionPolicy } from '../../execution-policy.js';
import { recordIndexerRun } from '../../db/index-runs.js';
import { deleteLoreMeta, setLoreMeta } from '../../db/meta.js';
import { legacyFactStore } from '../legacy-fact-adapter.js';
import { applyFactBatch } from '../fact-store.js';
import {
  legacyAbsolutePath, legacyRepoPath, legacyWorkspaceFile, type PipelineContext,
} from '../legacy-paths.js';

export { groupFilesByLspServer, lookupFileUnit, mapWithConcurrency, type LspServerFileGroup } from '../providers/lsp-pooling.js';
export { legacyAbsolutePath, legacyFileKey, legacyRepoPath, legacyWorkspaceFile } from '../legacy-paths.js';
export { legacyFactStore, legacyStructuralReader } from '../legacy-fact-adapter.js';

export type { IndexStage };

export function legacyWorkspaceSnapshot(context: PipelineContext, files = context.run.scope.files): WorkspaceSnapshot {
  const rootDir = context.walkerConfig.rootDir;
  return {
    rootDir, branch: context.run.branch, files: files.map(file => legacyWorkspaceFile(context, file)),
    units: context.run.scope.units ?? discoverProjectUnits(rootDir, files, { config: context.unitsConfig }),
    ...(context.scipScope && { scipScope: context.scipScope }),
  };
}

export function legacySourceReader(context: PipelineContext, cache = context.sourceCache): SourceReader {
  return {
    get(key) {
      const absolute = legacyAbsolutePath(context.walkerConfig.rootDir, key);
      let source = cache?.get(absolute);
      if (source === undefined) {
        try { source = fs.readFileSync(absolute, 'utf8'); } catch { return undefined; }
        cache?.set(absolute, source);
      }
      return { key, source, hash: createHash('sha256').update(source).digest('hex'), sizeBytes: Buffer.byteLength(source, 'utf8') };
    },
  };
}

export function legacyControl(context: PipelineContext): RunControl {
  if (context.control) return context.control;
  return Object.freeze({
    signal: context.signal, deadlineAt: context.deadlineAt,
    checkpoint() {
      context.assertWriterLease?.();
      if (context.signal?.aborted) {
        const reason = context.signal.reason;
        throw reason instanceof Error ? reason : new Error('Indexing cancelled');
      }
      if (context.deadlineAt !== undefined && Date.now() >= context.deadlineAt) throw new Error('Indexing deadline exceeded');
    },
  });
}

export function legacyStageContext(context: PipelineContext, control = legacyControl(context)): StageContext {
  const run = context.run;
  const workspace = legacyWorkspaceSnapshot(context);
  const facts = legacyFactStore(context);
  return {
    run: run.kind === 'baseline'
      ? { id: context.runId ?? 'legacy', mode: context.runMode === 'rebuild' ? 'rebuild' : 'build',
          layer: 'baseline', branch: run.branch, generation: run.generation }
      : { id: context.runId ?? 'legacy', mode: 'update', layer: 'overlay', branch: run.branch, generation: 0 },
    scope: { files: workspace.files, ...(run.scope.selectedFiles && {
      selectedFiles: run.scope.selectedFiles.map(file => legacyWorkspaceFile(context, file)),
    }), ...(run.scope.units && { units: run.scope.units }) },
    coverage: run.coverage,
    ...(run.kind === 'overlay' && { delta: legacyDelta(context) }),
    control, workspace: context.stagePorts?.workspace ?? {
      rootDir: context.walkerConfig.rootDir,
      snapshot: async () => legacyWorkspaceSnapshot(context),
      repoPath: input => legacyRepoPath(context.walkerConfig.rootDir, input),
      compilationDatabase: async (unit) => {
        const known = context.compilationDatabasesByUnit?.get(unit ?? 'c-family:.');
        return known ?? discoverCompilationDatabase(context.walkerConfig.rootDir, undefined, {
          approvedExternalRoots: context.approvedExternalBuildRoots, responseFileLimits: context.responseFileLimits,
        });
      },
    },
    sources: context.stagePorts?.sources ?? legacySourceReader(context), facts: context.stagePorts?.facts ?? facts,
    provenance: context.stagePorts?.provenance ?? {
      record(diagnostic) {
        if (context.runId) recordIndexerRun(context.db, { runId: context.runId, ...diagnostic });
      },
      metadata(key, value) {
        if (context.stagedMetadata) context.stagedMetadata.set(key, value);
        else if (value === null) deleteLoreMeta(context.db, key);
        else setLoreMeta(context.db, key, value);
      },
    },
    log: context.log,
  };
}

export function legacyProviderInput(
  context: PipelineContext,
  files = context.run.scope.files,
): ProviderInput {
  const stage = legacyStageContext(context);
  const scipExecution = context.scip?.allowIndexerExecution === true;
  const lspExecution = context.lsp?.allowServerExecution === true;
  const sharedExecution = scipExecution && lspExecution;
  return {
    run: stage.run, workspace: legacyWorkspaceSnapshot(context, files), files: files.map(file => legacyWorkspaceFile(context, file)),
    sources: stage.sources, control: stage.control, execution: context.execution ?? resolveIndexExecutionPolicy({
      allowSubprocessExecution: sharedExecution,
      allowBuildExecution: context.scip?.allowBuildExecution,
      allowAutoInstall: context.scip?.allowAutoInstall,
      allowCustomIndexerCommands: scipExecution && !sharedExecution && !context.scip?.allowBuildExecution && !context.scip?.allowAutoInstall,
      allowCustomLspCommands: lspExecution && !sharedExecution,
      allowedCwdRoots: context.approvedExternalBuildRoots,
    }),
    repoPath: input => legacyRepoPath(context.walkerConfig.rootDir, input),
  };
}

export function applyLegacyProviderBatch(context: PipelineContext, batch: ProviderBatch): void {
  const stage = legacyStageContext(context);
  const structural = Boolean(batch.facts.files?.length || batch.facts.symbols?.length || batch.facts.edges?.length
    || batch.facts.imports?.length);
  if (structural || batch.facts.enrichments?.length) {
    if (typeof context.db?.transaction === 'function') applyFactBatch(context.db, stage.facts, batch.facts);
    else stage.facts.apply(batch.facts);
  }
  if (structural && context.run.kind === 'overlay') stage.facts.reconcileTargets?.();
  for (const diagnostic of batch.diagnostics) stage.provenance.record(diagnostic);
  if (batch.sourcedFiles) {
    const paths = batch.sourcedFiles.map(key => legacyAbsolutePath(context.walkerConfig.rootDir, key));
    context.run.coverage.sourceFiles(paths);
  }
  if (batch.coveredLanguages) context.run.coverage.coverLanguages(batch.coveredLanguages);
  if (batch.enrichedFiles) {
    context.run.coverage.enrichFiles(batch.enrichedFiles.map(key => legacyAbsolutePath(context.walkerConfig.rootDir, key)));
  }
}

function legacyDelta(context: PipelineContext): OverlayDeltaRead {
  const delta = getOverlayDelta(context);
  const staleSymbols: SymbolKey[] = [...delta.staleSymbols];
  const known = new Set(staleSymbols.map(stableKey));
  const store = legacyFactStore(context);
  for (const id of delta.staleSymbolIds) {
    const key = store.staleKey(id);
    if (key && !known.has(stableKey(key))) {
      known.add(stableKey(key));
      staleSymbols.push(key);
    }
  }
  return { requestedPaths: delta.requestedPaths, changedPaths: delta.changedPaths, affectedPaths: delta.affectedPaths, staleSymbols };
}

