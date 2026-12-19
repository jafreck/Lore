/**
 * @module indexer/pipeline
 *
 * `IndexPipeline` decomposes the monolithic `IndexBuilder.build()` /
 * `IndexBuilder.update()` into ordered, testable stages.
 *
 * ## Stage ordering (data-dependency chain)
 *
 * ```
 * ScipIndexerStage → FileDiscoveryStage → LspExtractionStage
 *   → ImportResolutionStage
 *   → [LspEnrichmentStage + git-history]
 *   → symbol-resolution → ReverseDepsStage → MetricsStage
 *   → EmbeddingStage → FtsRefreshStage
 * ```
 *
 * `ScipIndexerStage` runs only for baseline layers and writes compiler-derived
 * symbols, references, relationships, imports, and metadata. File discovery
 * then stores every remaining recognized source snapshot. LSP extraction
 * supplements eligible baseline files and provides changed-file overlay
 * structure.
 *
 * LSP enrichment is optional and precedes resolution of every still-unresolved
 * effective edge. Baseline validation and atomic generation promotion are
 * performed by `IndexBuilder` only after all pipeline stages succeed.
 */

import type { Database } from '../db/schema.js';
import type { WalkerConfig } from '../discovery/walker.js';
import type { UnitsSettingsOverrides } from '../config/units-config.js';
import type { EmbeddingProvider } from '../embeddings/embedder.js';
import type { EffectiveLspSettings } from '../lsp/config.js';
import type { EffectiveScipSettings } from '../scip/config.js';
import type { CompdbDiscoveryResult } from '../scip/compdb.js';
import type { ResponseFileLimits } from '../scip/compdb.js';
import type { ResolvedScipScope } from '../scip/scope.js';
import type { LoreLogger } from '../logger.js';
import { getLogger } from '../logger.js';
import { deleteLoreMeta, setLoreMeta } from '../db/meta.js';
import type { IndexRun } from './run-state.js';
import type {
  IndexPlan, IndexStage, LspProvider, RunControl, ScipProvider, StageContext,
} from '../services/contracts.js';
import type { LspStructuralReader } from './providers/lsp-state.js';
import type { ResolvedIndexExecutionPolicy } from '../execution-policy.js';

export type { IndexPlan, IndexStage, RunControl, StageContext } from '../services/contracts.js';

export const DEFAULT_STAGE_ORDER = Object.freeze([
  'scip-indexer', 'file-discovery', 'lsp-extraction', 'import-resolution',
  ['lsp-enrichment', 'git-history'], 'symbol-resolution', 'reverse-deps', 'metrics', 'embedding', 'fts-refresh',
] as const);

// ─── Stage interface ──────────────────────────────────────────────────────────

/**
 * Shared context bag that flows through every stage.
 * Stages read from and write to this object.
 */
export interface PipelineContext {
  /** Sole run/scope/coverage contract for built-in and custom stages. */
  run: IndexRun;
  runMode?: 'build' | 'update' | 'rebuild';
  /** Read-write database handle. */
  db: Database.Database;
  /** Persistent index_runs identifier for provenance emitted by stages. */
  runId?: string;
  /** Path to the SQLite file (needed for stages that re-open connections). */
  dbPath: string;
  /** Walker configuration (root dir, globs, etc.). */
  walkerConfig: WalkerConfig;
  /** Effective LSP settings (null = disabled). */
  lsp: EffectiveLspSettings | null;
  /** Effective SCIP settings (null = disabled). */
  scip: EffectiveScipSettings | null;
  scipScope?: ResolvedScipScope;
  /** Host-approved out-of-tree compilation/build roots. */
  approvedExternalBuildRoots?: readonly string[];
  /** Per-compilation-entry response-file budgets. */
  responseFileLimits?: Partial<ResponseFileLimits>;
  /** Optional embedding provider. */
  embedder: EmbeddingProvider | null;
  /** Logger instance. */
  log: LoreLogger;

  /**
   * Run-scoped, parsed compilation-database snapshots keyed by unit key
   * (e.g. `'c-family:.'` or `'c-family:libs/core'`).
   */
  compilationDatabasesByUnit?: Map<string, CompdbDiscoveryResult>;

  /** Merged repository + programmatic unit discovery overrides. */
  unitsConfig?: UnitsSettingsOverrides;

  /** Optional cooperative cancellation signal for long-running stages. */
  signal?: AbortSignal;

  /** Optional absolute wall-clock deadline (milliseconds since epoch). */
  deadlineAt?: number;

  /** Immutable scheduler-supplied control for built-in stages. */
  control?: RunControl;

  /** Coordinator-owned synchronous transaction for bounded fact writes. */
  transaction?: <T>(work: () => T) => T;

  /** Host-injected structural providers; repository config cannot grant execution. */
  providers?: { scip?: ScipProvider; lsp?: LspProvider };

  execution?: ResolvedIndexExecutionPolicy;

  /** Optional typed ports supplied by a service coordinator. */
  stagePorts?: Partial<Pick<StageContext, 'workspace' | 'sources' | 'facts' | 'provenance'>> & {
    lspReader?: LspStructuralReader;
  };

  /** Assert that this process still owns the database-backed writer fence. */
  assertWriterLease?: () => void;

  /** Monotonic database-backed writer generation used by promotion helpers. */
  writerGeneration?: number;

  /**
   * Metadata changes produced by a hidden baseline generation. They are
   * applied only in the promotion transaction; failed generations discard
   * them without altering metadata for the previously promoted baseline.
   */
  stagedMetadata?: Map<string, string | null>;

  /** History ingestion policy. */
  history: boolean | { depth?: number; all?: boolean };

  /**
   * In-memory cache of source file contents (path → source text).
    * Populated while FileDiscoveryStage / ScipIndexerStage load snapshots.
   * Later stages (LSP enrichment) read from here to
   * avoid redundant `readFileSync` calls.
   */
  sourceCache: Map<string, string>;

}

/**
 * Internal built-in stage shape. The coordinator explicitly adapts these to
 * the public `IndexStage` shape; custom stages always receive `StageContext`.
 */
export interface PipelineStage {
  /** Human-readable stage name (used in logging). */
  readonly name: string;
  readonly reads?: readonly string[];
  readonly writes?: readonly string[];

  /**
   * Execute this stage.
   *
   * @param context  Shared pipeline context.
   * @param mode     `'build'` for full builds, `'update'` for incremental.
   */
  execute(context: PipelineContext, mode: 'build' | 'update'): Promise<void>;

  /**
   * Optional cleanup hook called after the pipeline finishes (success or
   * failure).  Stages can release resources here.
   */
  dispose?(): Promise<void>;
}

/** Throw between bounded units of work when a pipeline run was cancelled. */
export function throwIfPipelineCancelled(
  context: Pick<PipelineContext, 'signal' | 'deadlineAt' | 'assertWriterLease' | 'control'>,
): void {
  if (context.control) {
    context.control.checkpoint();
    return;
  }
  context.assertWriterLease?.();
  if (context.signal?.aborted) {
    const reason = context.signal.reason;
    throw reason instanceof Error ? reason : new Error('Indexing cancelled');
  }
  if (context.deadlineAt !== undefined && Date.now() >= context.deadlineAt) {
    throw new Error('Indexing deadline exceeded');
  }
}

/** Write metadata immediately for overlays, or defer it for a hidden baseline. */
export function setPipelineLoreMeta(
  context: PipelineContext,
  key: string,
  value: string,
): void {
  if (context.stagedMetadata) context.stagedMetadata.set(key, value);
  else setLoreMeta(context.db, key, value);
}

/** Delete metadata immediately for overlays, or defer it for a hidden baseline. */
export function deletePipelineLoreMeta(context: PipelineContext, key: string): void {
  if (context.stagedMetadata) context.stagedMetadata.set(key, null);
  else deleteLoreMeta(context.db, key);
}

// ─── Pipeline entry ───────────────────────────────────────────────────────────

/**
 * A pipeline entry is either a single stage or an array of stages to run
 * concurrently.  Parallel stages must be independent (write to disjoint
 * tables, read disjoint inputs).
 */
export type PipelineEntry = IndexStage | readonly IndexStage[];

function stageEntries(entry: PipelineEntry): readonly IndexStage[] {
  return Array.isArray(entry) ? entry as readonly IndexStage[] : [entry as IndexStage];
}

function validateEntries(entries: readonly PipelineEntry[]): void {
  const names = new Map<string, number>();
  const producers = new Map<string, number[]>();
  for (const [group, entry] of entries.entries()) {
    const members = stageEntries(entry);
    const writes = new Set<string>();
    for (const stage of members) {
      if (names.has(stage.name)) throw new Error(`Duplicate pipeline stage: ${stage.name}`);
      names.set(stage.name, group);
      for (const resource of stage.writes ?? []) {
        if (writes.has(resource)) throw new Error(`Parallel pipeline stages write ${resource}: ${stage.name}`);
        writes.add(resource);
        const groups = producers.get(resource) ?? [];
        groups.push(group);
        producers.set(resource, groups);
      }
    }
  }
  for (const [group, entry] of entries.entries()) {
    for (const stage of stageEntries(entry)) {
      for (const dependency of stage.reads ?? []) {
        const named = names.get(dependency);
        const producersForRead = producers.get(dependency) ?? [];
        if (named !== undefined && named >= group) {
          throw new Error(`Pipeline dependency ${dependency} must precede ${stage.name}`);
        }
        if (producersForRead.length > 0 && (
          (!producersForRead.some(producer => producer < group) && producersForRead.some(producer => producer > group))
          || (producersForRead.includes(group) && !stage.writes?.includes(dependency))
        )) {
          throw new Error(`Pipeline dependency ${dependency} must precede ${stage.name}`);
        }
      }
    }
  }
}

export function groupControl(base: RunControl, signal?: AbortSignal): RunControl {
  const combined = signal && base.signal ? AbortSignal.any([base.signal, signal]) : signal ?? base.signal;
  return Object.freeze({
    signal: combined,
    deadlineAt: base.deadlineAt,
    checkpoint() {
      base.checkpoint();
      if (combined?.aborted) {
        const reason = combined.reason;
        throw reason instanceof Error ? reason : new Error('Indexing cancelled');
      }
      if (base.deadlineAt !== undefined && Date.now() >= base.deadlineAt) throw new Error('Indexing deadline exceeded');
    },
  });
}

// ─── IndexPipeline ────────────────────────────────────────────────────────────

/**
 * Orchestrates typed stages through the narrow `StageContext`.
 * Parallel groups receive immutable control.
 *
 * Each entry is either a single stage or an array of stages that run
 * concurrently.  Entries are executed in order; within a parallel group
 * all stages start simultaneously and the group completes when all finish.
 *
 * @example
 * ```ts
 * const pipeline = new IndexPipeline({ entries: [stageA, [stageB, stageC]] });
 * await pipeline.run(context);
 * ```
 */
export class IndexPipeline {
  private readonly entries: readonly PipelineEntry[];
  readonly cleanupErrors: Array<{ stage: string; error: unknown }> = [];
  failedStage?: string;

  constructor(entries: readonly PipelineEntry[] | IndexPlan) {
    this.entries = Array.isArray(entries) ? entries : (entries as IndexPlan).entries;
    validateEntries(this.entries);
  }

  /**
   * Execute all entries in order.  If any stage throws, the remaining entries
   * are skipped but every stage's `dispose()` hook is still called.
   */
  async run(context: StageContext): Promise<void> {
    const log = context.log ?? getLogger();
    const startMs = performance.now();
    this.cleanupErrors.length = 0;
    this.failedStage = undefined;
    const mode = context.run.layer === 'baseline' ? 'build' : 'update';
    const base = groupControl(context.control);
    let primary: unknown;
    let failed = false;

    try {
      for (const entry of this.entries) {
        base.checkpoint();
        const stages = stageEntries(entry);
        if (stages.length === 0) continue;
        const group = stages.length > 1;
        const names = stages.map(stage => stage.name).join(', ');
        const groupStart = performance.now();
        if (group) log.indexing(`stage-group started: [${names}]`);
        const controller = group ? new AbortController() : undefined;
        const control = controller ? groupControl(base, controller.signal) : base;
        const stageContext = Object.freeze({ ...context, control });
        let firstError: unknown;
        let hasError = false;
        // Wait for peers before disposal or closing any shared SQLite handle.
        await Promise.allSettled(stages.map(async stage => {
          const start = performance.now();
          log.indexing(`stage:${stage.name} started`);
          try {
            await stage.execute(stageContext);
            control.checkpoint();
            log.indexing(`stage:${stage.name} complete`, { durationMs: Math.round(performance.now() - start) });
          } catch (error) {
            if (!hasError) { firstError = error; hasError = true; this.failedStage ??= stage.name; }
            if (controller && !controller.signal.aborted) controller.abort(error);
            throw error;
          }
        }));
        if (hasError) throw firstError;
        if (group) log.indexing(`stage-group complete: [${names}]`, {
          durationMs: Math.round(performance.now() - groupStart),
        });
      }
    } catch (error) {
      primary = error;
      failed = true;
      throw error;
    } finally {
      // Always clean up, even on failure.
      const allStages = this.entries.flatMap(stageEntries);
      for (const stage of allStages) {
        if (stage.dispose) {
          try {
            await stage.dispose();
          } catch (error) {
            const failure = { stage: stage.name, error };
            this.cleanupErrors.push(failure);
            log.warn?.('indexing', `stage:${stage.name} dispose failed`, { error: error instanceof Error ? error.message : String(error) });
          }
        }
      }

      const totalMs = Math.round(performance.now() - startMs);
      const stageCount = allStages.length;
      log.indexing('pipeline complete', { mode, totalStages: stageCount, durationMs: totalMs });
      if (this.cleanupErrors.length > 0) {
        const message = failed && primary instanceof Error ? primary.message : 'Pipeline cleanup failed';
        throw new AggregateError(failed ? [primary, ...this.cleanupErrors.map(failure => failure.error)] : this.cleanupErrors.map(failure => failure.error),
          message, { cause: failed ? primary : undefined });
      }
    }
  }

  /** Returns the ordered list of stage names (useful for introspection / tests). */
  get stageNames(): string[] {
    return this.entries.flatMap(stageEntries).map(stage => stage.name);
  }
}
