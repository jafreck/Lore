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
import type { ResolvedIndexBuilderConfiguration } from './index.js';

export type IndexRunMode =
  | { kind: 'build' }
  | { kind: 'update'; changedFiles: string[] }
  | { kind: 'rebuild' };

export interface RunIndexPipelineParams {
  dbPath: string;
  walkerConfig: WalkerConfig;
  branch: string;
  mode: IndexRunMode;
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
  onValidationReport: (report: IndexHealthReport) => void;
}

/**
 * Execute one build, overlay update, or baseline rebuild run with staging
 * views, validation, atomic promotion/commit, rollback, and provenance.
 */
export async function runIndexPipeline(params: RunIndexPipelineParams): Promise<void> {
  const {
    dbPath,
    walkerConfig,
    branch,
    mode,
    configuration,
    scipScope,
    history,
    responseFileLimits,
    pipelineTimeoutMs,
    runSignal,
    writerLease,
    resolveRunEmbedder,
    onValidationReport,
  } = params;

  const { lsp: lspSettings, scip: scipSettings, validation: validationPolicy } = configuration;
  const log = getLogger();
  const startTime = performance.now();
  const canonicalRootDir = fs.realpathSync(walkerConfig.rootDir);

  const baselineRun = mode.kind !== 'update';
  const layer: 'baseline' | 'overlay' = baselineRun ? 'baseline' : 'overlay';
  const db = openDb(dbPath);

  let runEmbedder: { provider: EmbeddingProvider | null; owned: boolean } | undefined;
  let generation: number | undefined = baselineRun ? undefined : 0;
  let runId: string | undefined;
  let context: PipelineContext | undefined;
  let stagingViewsInstalled = false;
  let committed = false;
  let runDegradation: { degraded: boolean; fallbackDegraded: boolean } | undefined;

  try {
    writerLease?.assertCurrent(db);
    runEmbedder = resolveRunEmbedder(db);

    // ── Mode-specific setup ────────────────────────────────────────────────
    const rebuildStartedAt = Math.floor(Date.now() / 1000);
    const baselineHeadSha = baselineRun
      ? readGitValue(walkerConfig.rootDir, ['rev-parse', 'HEAD'])
      : undefined;

    if (baselineRun) {
      generation = reserveBaselineGeneration(db, branch, writerLease?.generation);
    }

    if (mode.kind === 'rebuild') {
      log.indexing('baseline rebuild started', { generation });
    } else if (mode.kind === 'build') {
      log.indexing('build started', {
        dbPath,
        branch,
        generation,
        rootDir: walkerConfig.rootDir,
      });
    }

    runId = beginIndexRun(db, {
      mode: mode.kind,
      rootDir: canonicalRootDir,
      branch,
      layer,
      generation: generation!,
      config: {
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
          allowServerExecution: lspSettings.allowServerExecution,
          supplementation: lspSettings.supplementation ?? null,
        } : null,
        validation: validationPolicy,
        execution: configuration.execution,
        responseFileLimits: responseFileLimits ?? null,
        pipelineTimeoutMs: pipelineTimeoutMs ?? null,
      },
    });

    // ── Pipeline stages ────────────────────────────────────────────────────
    // Baseline rows stay hidden for the complete pipeline. Connection-local
    // effective views make downstream stages see the candidate generation while
    // concurrent readers continue to use the previously promoted generation.
    const stages: (PipelineStage | PipelineStage[])[] = [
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

    const pipeline = new IndexPipeline(stages);

    // ── Pipeline context ───────────────────────────────────────────────────
    context = {
      db,
      runId,
      dbPath,
      walkerConfig: { ...walkerConfig, rootDir: canonicalRootDir },
      branch,
      lsp: lspSettings,
      scip: scipSettings,
      scipScope,
      walkedFiles: scipScope?.effectiveFiles.map((file) => ({
        path: resolve(scipScope.rootDir, file.path), language: file.language,
      })),
      approvedExternalBuildRoots: configuration.execution.allowedCwdRoots,
      responseFileLimits,
      embedder: runEmbedder.provider,
      log,
      files: [],
      history,
      staleSymbolIds: [],
      changedSourcePaths: [],
      sourceCache: new ByteBudgetLRU(),
      layer,
      generation: generation!,
      ...(baselineRun && { stagedMetadata: new Map<string, string | null>() }),
      ...(runSignal && { signal: runSignal }),
      ...(writerLease && {
        assertWriterLease: () => writerLease.assertCurrent(db),
        writerGeneration: writerLease.generation,
      }),
      ...(pipelineTimeoutMs !== undefined && {
        deadlineAt: Date.now() + pipelineTimeoutMs,
      }),
      ...(mode.kind === 'update' && { changedFiles: mode.changedFiles }),
    };

    const pipelineLabel = mode.kind === 'update' ? 'update' : 'build';

    if (baselineRun) {
      installStagingEffectiveViews(db, branch, generation!);
      stagingViewsInstalled = true;
    }
    // Overlay updates retain their all-or-nothing transaction. Baseline
    // stages instead commit bounded batches into a hidden generation; this
    // prevents subprocess and LSP waits from holding a SQLite writer lock.
    if (!baselineRun) db.exec('BEGIN IMMEDIATE');

    await pipeline.run(context, pipelineLabel);
    const degradation = readRunDegradation(db, runId);
    runDegradation = degradation;
    const finalStatus = degradation.degraded ? 'degraded' : 'succeeded';

    if (validationPolicy) {
      const report = validateIndex(db, {
        rootDir: walkerConfig.rootDir,
        scipScope: configuration.scipScope ?? undefined,
        walkerConfig,
        branch,
        policy: validationPolicy,
        ...(baselineRun && {
          candidateGeneration: generation!,
          candidateRunId: runId,
          candidateRunStatus: finalStatus,
          candidateRunCompletedAt: Math.floor(Date.now() / 1000),
          candidateFallbackDegraded: degradation.fallbackDegraded,
        }),
      });
      onValidationReport(report);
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
    }

    if (baselineRun) {
      writerLease?.assertCurrent(db);
      dropStagingEffectiveViews(db);
      stagingViewsInstalled = false;
      db.transaction(() => {
        applyBaselinePromotion(db, branch, {
          newGeneration: generation!,
          rebuildStartedAt,
          headSha: baselineHeadSha,
          stagedMetadata: context!.stagedMetadata,
        }, writerLease?.generation);
        if (baselineHeadSha) {
          setLoreMeta(db, LORE_META_LAST_HEAD_SHA, baselineHeadSha);
        }
        finishIndexRun(db, runId!, {
          status: finalStatus,
          fallbackDegraded: degradation.fallbackDegraded,
        });
      }).immediate();
    } else {
      const headSha = readGitValue(walkerConfig.rootDir, ['rev-parse', 'HEAD']);
      if (headSha) setLoreMeta(db, LORE_META_LAST_HEAD_SHA, headSha);
      finishIndexRun(db, runId, {
        status: finalStatus,
        fallbackDegraded: degradation.fallbackDegraded,
      });
      db.exec('COMMIT');
    }
    committed = true;

    if (baselineRun) {
      try {
        cleanupSupersededBaselineRows(
          db,
          branch,
          generation!,
          writerLease?.generation,
        );
      } catch (error) {
        // Superseded rows are already invisible. Garbage collection is
        // retryable and must not turn a successful promotion into failure.
        log.warn('indexing', 'post-promotion cleanup failed', {
          generation,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // ── Mode-specific post-run logging ───────────────────────────────────
    if (mode.kind === 'build') {
      const stats = gatherDbStats(db);
      const indexDurationMs = Math.round(performance.now() - startTime);
      log.startup('indexing complete', {
        dbPath,
        dbSizeBytes: fs.existsSync(dbPath) ? fs.statSync(dbPath).size : undefined,
        embeddingModel: runEmbedder.provider?.modelName ?? null,
        embeddingReady: !!runEmbedder.provider,
        totalFiles: context.files.length,
        ...stats,
        indexDurationMs,
      });
    } else if (mode.kind === 'rebuild') {
      const indexDurationMs = Math.round(performance.now() - startTime);
      log.indexing('baseline rebuild complete', { generation, durationMs: indexDurationMs });
    }
  } catch (error) {
    if (committed) {
      try {
        log.warn('indexing', 'post-commit reporting failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      } catch {
        // The index is already committed; observability must not change the result.
      }
      return;
    }
    if (db.inTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Preserve the original pipeline/validation failure.
      }
    }
    if (baselineRun && generation !== undefined) {
      if (runId === undefined) {
        try {
          clearPendingBaselineGeneration(db, generation);
        } catch {
          // Preserve the original pre-pipeline failure.
        }
      } else {
        try {
          if (stagingViewsInstalled) {
            dropStagingEffectiveViews(db);
            stagingViewsInstalled = false;
          }
          cleanupFailedBaselineGeneration(db, branch, generation);
        } catch {
          try {
            clearPendingBaselineGeneration(db, generation);
          } catch {
            // Preserve the original pipeline/validation failure.
          }
        }
      }
    }
    if (context?.failedStage && runId !== undefined) {
      try {
        recordIndexerRun(db, {
          runId,
          provider: providerForStage(context.failedStage),
          indexer: context.failedStage,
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
      resolveSymbolEdges(ctx.db, { overlayOnly: ctx.layer === 'overlay', branch: ctx.branch });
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
