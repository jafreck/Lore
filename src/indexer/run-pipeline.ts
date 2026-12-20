/**
 * @module indexer/run-pipeline
 *
 * Coordinator for executing an `IndexPipeline` run: staging views, stage
 * assembly, degradation inspection, validation, atomic baseline promotion /
 * overlay commit, rollback + failed-generation cleanup, and run provenance.
 */

import * as fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { openDb, type Database } from '../db/schema.js';
import {
  clearPendingBaselineGeneration,
  reserveBaselineGeneration,
  setBranchOverlayRevision,
  setLoreMeta,
  LORE_META_LAST_HEAD_SHA,
} from '../db/meta.js';
import {
  beginIndexRun,
  finishIndexRun,
  recordIndexerRun,
} from '../db/index-runs.js';
import type { WalkerConfig } from '../discovery/walker.js';
import type { EmbeddingProvider } from '../embeddings/embedder.js';
import { resolveSymbolEdges } from '../resolution/call-graph.js';
import { ingestGitHistory } from '../git/history.js';
import { getLogger } from '../logger.js';
import { IndexPipeline, type PipelineContext, type PipelineStage } from './pipeline.js';
import { ByteBudgetLRU } from './byte-budget-lru.js';
import { createIndexRun } from './run-state.js';
import {
  IndexValidationError,
  validateIndex,
  type IndexHealthReport,
} from '../validation/index-health.js';
import {
  ScipIndexerStage,
  FileDiscoveryStage,
  LspExtractionStage,
  ImportResolutionStage,
  LspEnrichmentStage,
  EmbeddingStage,
  FtsRefreshStage,
  ReverseDepsStage,
  MetricsStage,
} from './stages/index.js';
import {
  applyBaselinePromotion,
  cleanupFailedBaselineGeneration,
  cleanupSupersededBaselineRows,
} from './baseline-promotion.js';
import type { DbWriterLease } from './writer-queue.js';
import {
  dropStagingEffectiveViews,
  installStagingEffectiveViews,
} from './staging-views.js';
import type { ResponseFileLimits } from '../scip/compdb.js';
import type { ResolvedScipScope } from '../scip/scope.js';
import type { IndexPublication, IndexPublicationBase, IndexRequest } from '../services/contracts.js';
import type { ResolvedIndexBuilderConfiguration } from './configuration.js';
import type { IndexPlan, IndexStage, ProviderOverrides } from '../services/contracts.js';
import { getPipelineFactStore } from './fact-store.js';
import { getPipelineSourceReader } from './source-reader.js';
import { createWorkspaceService } from '../services/workspace.js';
import { legacyStageContext } from './stages/lsp-helpers.js';

export interface RunIndexPipelineParams {
  dbPath: string;
  walkerConfig: WalkerConfig;
  branch: string;
  request: IndexRequest;
  configuration: ResolvedIndexBuilderConfiguration;
  scipScope: ResolvedScipScope | undefined;
  history: boolean | { depth?: number; all?: boolean };
  responseFileLimits: Partial<ResponseFileLimits> | undefined;
  pipelineTimeoutMs: number | undefined;
  runSignal: AbortSignal | undefined;
  writerLease: DbWriterLease | null;
  resolveRunEmbedder: (db: Database.Database) => {
    provider: EmbeddingProvider | null;
    owned: boolean;
  };
  plan?: IndexPlan;
  providers?: ProviderOverrides;
}

/**
 * Execute one build, overlay update, or baseline rebuild run with staging
 * views, validation, atomic promotion/commit, rollback, and provenance.
 */
export async function runIndexPipeline(params: RunIndexPipelineParams): Promise<IndexPublication> {
  const {
    dbPath,
    walkerConfig,
    branch,
    request,
    configuration,
    writerLease,
    resolveRunEmbedder,
  } = params;

  const { validation: validationPolicy } = configuration;
  const log = getLogger();
  const startTime = performance.now();
  const canonicalRootDir = fs.realpathSync(walkerConfig.rootDir);

  const baselineRun = request.mode !== 'update';
  const layer: 'baseline' | 'overlay' = baselineRun ? 'baseline' : 'overlay';
  const db = openDb(dbPath);

  let runEmbedder: { provider: EmbeddingProvider | null; owned: boolean } | undefined;
  let generation: number | undefined = baselineRun ? undefined : 0;
  let runId: string | undefined;
  let context: PipelineContext | undefined;
  let pipeline: IndexPipeline | undefined;
  let stagingViewsInstalled = false;
  let committed = false;
  let runDegradation: { degraded: boolean; fallbackDegraded: boolean } | undefined;
  let publication: IndexPublication | undefined;

  try {
    writerLease?.assertCurrent(db);
    runEmbedder = resolveRunEmbedder(db);

    // ── Mode-specific setup ────────────────────────────────────────────────
    const rebuildStartedAt = Math.floor(Date.now() / 1000);
    const headSha = readGitValue(walkerConfig.rootDir, ['rev-parse', 'HEAD']);

    if (baselineRun) {
      generation = reserveBaselineGeneration(db, branch, writerLease?.generation);
    }

    if (request.mode === 'rebuild') {
      log.indexing('baseline rebuild started', { generation });
    } else if (request.mode === 'build') {
      log.indexing('build started', {
        dbPath,
        branch,
        generation,
        rootDir: walkerConfig.rootDir,
      });
    }

    runId = beginIndexRun(db, {
      mode: request.mode,
      rootDir: canonicalRootDir,
      branch,
      layer,
      generation: generation!,
      headSha,
      config: buildRunConfigSnapshot(params),
    });
    context = createPipelineContext({
      db,
      runId,
      canonicalRootDir,
      layer,
      generation: generation!,
      baselineRun,
      embedder: runEmbedder.provider,
      log,
      params,
    });
    pipeline = createIndexPipeline(context, params.plan);

    if (baselineRun) {
      installStagingEffectiveViews(db, branch, generation!);
      stagingViewsInstalled = true;
    }
    // Overlay updates retain their all-or-nothing transaction. Baseline
    // stages instead commit bounded batches into a hidden generation; this
    // prevents subprocess and LSP waits from holding a SQLite writer lock.
    if (!baselineRun) db.exec('BEGIN IMMEDIATE');

    await pipeline.run(legacyStageContext(context));
    const degradation = readRunDegradation(db, runId);
    runDegradation = degradation;
    const finalStatus = degradation.degraded ? 'degraded' : 'succeeded';
    let validation: IndexHealthReport | undefined;

    if (validationPolicy) {
      validation = validateCandidateRun({
        db,
        params,
        baselineRun,
        generation: generation!,
        runId,
        finalStatus,
        degradation,
      });
    }

    stagingViewsInstalled = commitRunTransaction({
      db,
      branch,
      baselineRun,
      generation: generation!,
      rebuildStartedAt,
      headSha,
      stagedMetadata: context.stagedMetadata,
      writerLease,
      runId,
      finalStatus,
      fallbackDegraded: degradation.fallbackDegraded,
      stagingViewsInstalled,
    });
    committed = true;
    const publicationFields: IndexPublicationBase = {
      runId,
      branch,
      status: finalStatus,
      fallbackDegraded: degradation.fallbackDegraded,
      ...(validation && { validation }),
    };
    publication = baselineRun
      ? { ...publicationFields, kind: 'baseline', generation: generation! }
      : { ...publicationFields, kind: 'overlay', generation: 0 };

    if (baselineRun) {
      try {
        cleanupSupersededBaselineRows(db, branch, generation!, writerLease?.generation);
      } catch (error) {
        log.warn('indexing', 'post-promotion cleanup failed', {
          generation,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    logPostCommitSummary(db, request.mode, dbPath, generation, runEmbedder.provider, context.run.scope.files.length, startTime, log);
    return publication;
  } catch (error) {
    if (committed && publication) {
      try {
        log.warn('indexing', 'post-commit reporting failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      } catch {
        // The index is already committed; observability must not change the result.
      }
      return publication;
    }
    stagingViewsInstalled = rollbackFailedRun({
      db,
      branch,
      baselineRun,
      generation,
      writerGeneration: writerLease?.generation,
      runId,
      stagingViewsInstalled,
      failedStage: pipeline?.failedStage,
      runDegradation,
      error,
    });
    throw error;
  } finally {
    if (baselineRun && stagingViewsInstalled) {
      try { dropStagingEffectiveViews(db); } catch { /* connection is closing */ }
    }
    if (runEmbedder?.owned) {
      try { await runEmbedder.provider?.dispose(); } catch { /* best effort */ }
    }
    db.close();
  }
}

// ─── Pipeline lifecycle helpers ──────────────────────────────────────────────

function commitRunTransaction(params: {
  db: Database.Database;
  branch: string;
  baselineRun: boolean;
  generation: number;
  rebuildStartedAt: number;
  headSha: string | undefined;
  stagedMetadata: PipelineContext['stagedMetadata'];
  writerLease: DbWriterLease | null;
  runId: string;
  finalStatus: 'succeeded' | 'degraded';
  fallbackDegraded: boolean;
  stagingViewsInstalled: boolean;
}): boolean {
  const {
    db,
    branch,
    baselineRun,
    generation,
    rebuildStartedAt,
    headSha,
    stagedMetadata,
    writerLease,
    runId,
    finalStatus,
    fallbackDegraded,
  } = params;

  if (baselineRun) {
    writerLease?.assertCurrent(db);
    dropStagingEffectiveViews(db);
    db.transaction(() => {
      applyBaselinePromotion(db, branch, {
        newGeneration: generation,
        rebuildStartedAt,
        headSha,
        stagedMetadata,
      }, writerLease?.generation);
      if (headSha) setLoreMeta(db, LORE_META_LAST_HEAD_SHA, headSha);
      finishIndexRun(db, runId, { status: finalStatus, fallbackDegraded });
    }).immediate();
    return false;
  }

  writerLease?.assertCurrent(db);
  setBranchOverlayRevision(db, branch, headSha ?? null);
  if (headSha) setLoreMeta(db, LORE_META_LAST_HEAD_SHA, headSha);
  finishIndexRun(db, runId, { status: finalStatus, fallbackDegraded });
  db.exec('COMMIT');
  return params.stagingViewsInstalled;
}

function buildRunConfigSnapshot(params: RunIndexPipelineParams): Record<string, unknown> {
  const { walkerConfig, scipScope, configuration, responseFileLimits, pipelineTimeoutMs } = params;
  const { lsp: lspSettings, scip: scipSettings, validation: validationPolicy } = configuration;
  return {
    includeGlobs: walkerConfig.includeGlobs ?? ['**/*'],
    excludeGlobs: walkerConfig.excludeGlobs ?? [],
    extensions: walkerConfig.extensions ?? null,
    scipScope: scipScope ?? null,
    scip: scipSettings ? {
      enabled: scipSettings.enabled,
      timeoutMs: scipSettings.timeoutMs,
      allowIndexerExecution: scipSettings.allowIndexerExecution,
      allowBuildExecution: scipSettings.allowBuildExecution,
      allowAutoInstall: scipSettings.allowAutoInstall,
      indexDir: scipSettings.indexDir,
    } : null,
    lsp: lspSettings ? {
      enabled: lspSettings.enabled,
      requestTimeoutMs: lspSettings.requestTimeoutMs,
      maxConcurrentServers: lspSettings.maxConcurrentServers,
      allowServerExecution: lspSettings.allowServerExecution,
      supplementation: lspSettings.supplementation,
    } : null,
    units: configuration.units,
    validation: validationPolicy,
    execution: configuration.execution,
    responseFileLimits: responseFileLimits ?? null,
    pipelineTimeoutMs: pipelineTimeoutMs ?? null,
  };
}

function createIndexPipeline(context: PipelineContext, plan?: IndexPlan): IndexPipeline {
  const builtins: (PipelineStage | PipelineStage[])[] = [
    new ScipIndexerStage(),
    new FileDiscoveryStage(),
    new LspExtractionStage(),
    new ImportResolutionStage(),
    [new LspEnrichmentStage(), historyStage()],
    resolutionStage(),
    new ReverseDepsStage(),
    new MetricsStage(),
    new EmbeddingStage(),
    new FtsRefreshStage(),
  ];
  const stages = builtins.map(entry => Array.isArray(entry)
    ? entry.map(stage => builtinStage(stage, context))
    : builtinStage(entry, context));
  if (!plan) return new IndexPipeline(stages);
  const core = new Set(stages.flatMap(stage => Array.isArray(stage) ? stage.map(item => item.name) : [stage.name]));
  const supplied = plan.entries.flatMap(entry => Array.isArray(entry) ? entry : [entry]);
  const names = new Set<string>();
  for (const stage of supplied) {
    if (names.has(stage.name)) throw new Error(`Duplicate pipeline stage: ${stage.name}`);
    names.add(stage.name);
  }
  const replacements = new Map(supplied.filter(stage => core.has(stage.name)).map(stage => [stage.name, stage]));
  const single = (entry: IndexStage | readonly IndexStage[]): entry is IndexStage => 'name' in entry;
  if (replacements.size === core.size) {
    const groups = new Map<string, number>();
    for (const [index, entry] of plan.entries.entries()) {
      for (const stage of single(entry) ? [entry] : entry) groups.set(stage.name, index);
    }
    let previous = -1;
    for (const entry of stages) {
      const members = Array.isArray(entry) ? entry : [entry];
      const positions = members.map(stage => groups.get(stage.name)!);
      if (positions.some(position => position <= previous)) {
        throw new Error(`Pipeline core stage ${members[0]!.name} must preserve the default order`);
      }
      if (positions.some(position => position !== positions[0])) {
        throw new Error(`Pipeline core stages ${members.map(stage => stage.name).join(' and ')} must share a parallel group`);
      }
      previous = positions[0]!;
    }
    return new IndexPipeline(plan);
  }
  for (const entry of plan.entries) {
    if (!Array.isArray(entry)) continue;
    const hasCore = entry.some(stage => core.has(stage.name));
    const hasAdditional = entry.some(stage => !core.has(stage.name));
    if (hasCore && hasAdditional) {
      throw new Error('Partial pipeline plans cannot group core replacements with additional stages');
    }
  }
  const composed = stages.map(entry => Array.isArray(entry)
    ? entry.map(stage => replacements.get(stage.name) ?? stage)
    : replacements.get(entry.name) ?? entry);
  const additions = plan.entries.flatMap(entry => Array.isArray(entry)
    ? [entry.filter(stage => !core.has(stage.name))]
    : single(entry) && !core.has(entry.name) ? [entry] : []).filter(entry => !Array.isArray(entry) || entry.length > 0);
  return new IndexPipeline([...composed, ...additions]);
}

/** Adapt only the known built-ins; custom stages always receive the typed context directly. */
function builtinStage(stage: PipelineStage, context: PipelineContext): IndexStage {
  return {
    name: stage.name, reads: stage.reads, writes: stage.writes,
    execute: async typed => {
      const group = new Proxy(context, {
        get(target, property, receiver) {
          if (property === 'signal') return typed.control.signal;
          if (property === 'control') return typed.control;
          return Reflect.get(target, property, receiver);
        },
        set(target, property, value) {
          if (property === 'signal' || property === 'control') return true;
          return Reflect.set(target, property, value);
        },
      });
      await stage.execute(group, typed.run.layer === 'baseline' ? 'build' : 'update');
    },
    ...(stage.dispose && { dispose: () => stage.dispose!() }),
  };
}

function createPipelineContext(input: {
  db: Database.Database;
  runId: string;
  canonicalRootDir: string;
  layer: 'baseline' | 'overlay';
  generation: number;
  baselineRun: boolean;
  embedder: EmbeddingProvider | null;
  log: ReturnType<typeof getLogger>;
  params: RunIndexPipelineParams;
}): PipelineContext {
  const { db, runId, canonicalRootDir, generation, baselineRun, embedder, log, params } = input;
  const {
    dbPath,
    walkerConfig,
    branch,
    request,
    configuration,
    scipScope,
    history,
    responseFileLimits,
    pipelineTimeoutMs,
    runSignal,
    writerLease,
  } = params;
  const walkedFiles = scipScope?.effectiveFiles.map((file) => ({
    path: resolve(scipScope.rootDir, file.path), language: file.language,
  }));
  const run = createIndexRun(branch, baselineRun
    ? { kind: 'baseline', generation }
    : { kind: 'overlay', changedFiles: request.mode === 'update' ? request.paths : [] },
  { files: [], selectedFiles: walkedFiles });
  const context: PipelineContext = {
    db,
    run,
    runMode: request.mode,
    runId,
    transaction: work => db.inTransaction ? work() : db.transaction(work)(),
    dbPath,
    walkerConfig: { ...walkerConfig, rootDir: canonicalRootDir },
    lsp: configuration.lsp,
    scip: configuration.scip,
    scipScope,
    ...(configuration.units && { unitsConfig: configuration.units }),
    approvedExternalBuildRoots: configuration.execution.allowedCwdRoots,
    responseFileLimits,
    embedder,
    log,
    history,
    sourceCache: new ByteBudgetLRU(),
    execution: configuration.execution,
    ...(params.providers && { providers: params.providers }),
    ...(baselineRun && { stagedMetadata: new Map<string, string | null>() }),
    ...(runSignal && { signal: runSignal }),
    ...(writerLease && {
      assertWriterLease: () => writerLease.assertCurrent(db),
      writerGeneration: writerLease.generation,
    }),
    ...(pipelineTimeoutMs !== undefined && {
      deadlineAt: Date.now() + pipelineTimeoutMs,
    }),
  };
  context.stagePorts = {
    workspace: createWorkspaceService({ ...walkerConfig, rootDir: canonicalRootDir, branch, units: configuration.units ?? undefined },
      configuration.execution, responseFileLimits),
    sources: getPipelineSourceReader(context),
    facts: getPipelineFactStore(context),
  };
  return context;
}

function validateCandidateRun(input: {
  db: Database.Database;
  params: RunIndexPipelineParams;
  baselineRun: boolean;
  generation: number;
  runId: string;
  finalStatus: 'succeeded' | 'degraded';
  degradation: { degraded: boolean; fallbackDegraded: boolean };
}): IndexHealthReport {
  const { db, params, baselineRun, generation, runId, finalStatus, degradation } = input;
  const report = validateIndex(db, {
    rootDir: params.walkerConfig.rootDir,
    scipScope: params.configuration.scipScope ?? undefined,
    walkerConfig: params.walkerConfig,
    branch: params.branch,
    policy: params.configuration.validation!,
    ...(baselineRun && {
      candidateGeneration: generation,
      candidateRunId: runId,
      candidateRunStatus: finalStatus,
      candidateRunCompletedAt: Math.floor(Date.now() / 1000),
      candidateFallbackDegraded: degradation.fallbackDegraded,
    }),
  });
  if (!report.ok) {
    const validationError = report.errors
      .map((issue) => `${issue.code}: ${issue.message}`)
      .join('; ');
    if (report.provenance.latestRun?.id === runId) {
      report.provenance.latestRun.status = 'failed';
      report.provenance.latestRun.error = validationError;
    }
    throw new IndexValidationError(report);
  }
  return report;
}

function logPostCommitSummary(
  db: Database.Database,
  modeKind: IndexRequest['mode'],
  dbPath: string,
  generation: number | undefined,
  embedder: EmbeddingProvider | null,
  totalFiles: number,
  startTime: number,
  log: ReturnType<typeof getLogger>,
): void {
  if (modeKind === 'build') {
    const stats = gatherDbStats(db);
    const indexDurationMs = Math.round(performance.now() - startTime);
    log.startup('indexing complete', {
      dbPath,
      dbSizeBytes: fs.existsSync(dbPath) ? fs.statSync(dbPath).size : undefined,
      embeddingModel: embedder?.modelName ?? null,
      embeddingReady: !!embedder,
      totalFiles,
      ...stats,
      indexDurationMs,
    });
  } else if (modeKind === 'rebuild') {
    const indexDurationMs = Math.round(performance.now() - startTime);
    log.indexing('baseline rebuild complete', { generation, durationMs: indexDurationMs });
  }
}

function rollbackFailedRun(input: {
  db: Database.Database;
  branch: string;
  baselineRun: boolean;
  generation: number | undefined;
  writerGeneration: number | undefined;
  runId: string | undefined;
  stagingViewsInstalled: boolean;
  failedStage: string | undefined;
  runDegradation: { degraded: boolean; fallbackDegraded: boolean } | undefined;
  error: unknown;
}): boolean {
  const { db, branch, baselineRun, generation, writerGeneration, runId, failedStage, runDegradation, error } = input;
  let stagingViewsInstalled = input.stagingViewsInstalled;
  if (db.inTransaction) {
    try { db.exec('ROLLBACK'); } catch { /* preserve original failure */ }
  }
  if (baselineRun && generation !== undefined) {
    if (runId === undefined) {
      try { clearPendingBaselineGeneration(db, branch, generation); } catch { /* preserve original failure */ }
    } else {
      try {
        if (stagingViewsInstalled) {
          dropStagingEffectiveViews(db);
          stagingViewsInstalled = false;
        }
        cleanupFailedBaselineGeneration(db, branch, generation, writerGeneration);
      } catch {
        try { clearPendingBaselineGeneration(db, branch, generation); } catch { /* preserve original failure */ }
      }
    }
  }
  if (failedStage && runId !== undefined) {
    try {
      recordIndexerRun(db, {
        runId,
        provider: providerForStage(failedStage),
        indexer: failedStage,
        status: 'failed',
        attempted: true,
        message: error instanceof Error ? error.message : String(error),
      });
    } catch {
      // Preserve the original failure if diagnostic persistence fails.
    }
  }
  if (runId !== undefined) {
    try {
      finishIndexRun(db, runId, {
        status: 'failed',
        fallbackDegraded: runDegradation?.fallbackDegraded,
        error: error instanceof Error ? error.message : String(error),
      });
    } catch {
      // Preserve the original failure if provenance finalization also fails.
    }
  }
  return stagingViewsInstalled;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function readGitValue(rootDir: string, args: string[]): string | undefined {
  try {
    return execFileSync(
      'git',
      ['-C', rootDir, ...args],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim() || undefined;
  } catch {
    return undefined;
  }
}

function gatherDbStats(db: Database.Database): Record<string, unknown> {
  let totalSymbols = 0;
  try { totalSymbols = (db.prepare('SELECT COUNT(*) AS cnt FROM effective_symbols').get() as { cnt: number }).cnt; } catch { /* */ }
  let totalEdges = 0;
  try { totalEdges = (db.prepare('SELECT COUNT(*) AS cnt FROM effective_symbol_refs').get() as { cnt: number }).cnt; } catch { /* */ }
  let commitCount: number | undefined;
  try { commitCount = (db.prepare('SELECT COUNT(*) AS cnt FROM commits').get() as { cnt: number }).cnt; } catch { /* */ }
  return { totalSymbols, totalEdges, commitCount };
}

function readRunDegradation(
  db: Database.Database,
  runId: string,
): { degraded: boolean; fallbackDegraded: boolean } {
  const row = db.prepare(
    `SELECT
       SUM(CASE WHEN status IN ('failed', 'unavailable', 'degraded') THEN 1 ELSE 0 END) AS degraded,
       SUM(CASE WHEN fallback = 1 AND status IN ('failed', 'unavailable', 'degraded') THEN 1 ELSE 0 END) AS fallback_degraded,
       SUM(CASE WHEN fallback = 1 THEN 1 ELSE 0 END) AS fallback_used
     FROM indexer_runs WHERE run_id = ?`,
  ).get(runId) as {
    degraded: number | null;
    fallback_degraded: number | null;
    fallback_used: number | null;
  };
  const run = db.prepare('SELECT branch FROM index_runs WHERE id = ?').get(runId) as
    | { branch: string }
    | undefined;
  const symbolLess = run
    ? (db.prepare(
        `SELECT COUNT(*) AS count
         FROM effective_files f
         WHERE f.branch = ?
           AND NOT EXISTS (SELECT 1 FROM effective_symbols s WHERE s.file_id = f.id)`,
      ).get(run.branch) as { count: number }).count
    : 0;
  const sourceFallbackDegraded = (row.fallback_used ?? 0) > 0 && symbolLess > 0;
  return {
    degraded: (row.degraded ?? 0) > 0 || sourceFallbackDegraded,
    fallbackDegraded: (row.fallback_degraded ?? 0) > 0 || sourceFallbackDegraded,
  };
}

function resolutionStage(): PipelineStage {
  return {
    name: 'symbol-resolution',
    execute: async (ctx) => {
      resolveSymbolEdges(ctx.db, { overlayOnly: ctx.run.kind === 'overlay', branch: ctx.run.branch });
    },
  };
}

function historyStage(): PipelineStage {
  return {
    name: 'git-history',
    execute: async (ctx) => {
      if (!ctx.history) return;
      ctx.log.indexing('git history ingestion started');
      const opts = typeof ctx.history === 'object' ? ctx.history : undefined;
      await ingestGitHistory(ctx.db, ctx.walkerConfig.rootDir, opts);
      ctx.log.indexing('git history ingestion complete');
    },
  };
}

function providerForStage(stage: string): string {
  if (stage.startsWith('scip')) return 'scip';
  if (stage.startsWith('lsp')) return 'lsp';
  if (stage === 'file-discovery') return 'discovery';
  if (stage === 'embedding') return 'embedding';
  if (stage === 'git-history') return 'git';
  return 'pipeline';
}
