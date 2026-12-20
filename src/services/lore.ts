import type { EmbeddingProvider } from '../embeddings/embedder.js';
import { IndexBuilder } from '../indexer/index.js';
import type { ResolvedIndexBuilderConfiguration } from '../indexer/configuration.js';
import { openReadOnly } from '../db/read-only.js';
import { readIndexRunPublication } from '../db/index-runs.js';
import { resolveIndexBranch } from '../indexer/refresh.js';
import { LoreRuntime } from '../runtime.js';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  IndexPublication, IndexService, IndexServiceOptions, Lore, LoreOptions, ReadIndexOptions,
  RuntimeService, WorkspaceOptions, WorkspaceService,
} from './contracts.js';
import { createGitIngestionService } from './git-ingestion.js';
import { openReadIndex } from './read-index.js';
import { repoPath } from './keys.js';
import { discoverCompilationDatabase, ensureCompilationDatabase, isCompilationDatabaseUsableForScip } from '../scip/compdb.js';
import { discoverProjectUnits } from '../discovery/units.js';
import { walkFiles } from '../discovery/walker.js';
import { resolveScipScope } from '../scip/scope.js';
import { resolveIndexExecutionPolicy } from '../execution-policy.js';
import type { ResponseFileLimits } from '../scip/compdb.js';

function publication(dbPath: string, runId: string): IndexPublication {
  const db = openReadOnly(dbPath);
  try {
    const row = readIndexRunPublication(db, runId);
    if (!row || (row.status !== 'succeeded' && row.status !== 'degraded')) {
      throw new Error(`Index run ${runId} did not publish successfully`);
    }
    const common: Pick<IndexPublication, 'runId' | 'branch' | 'status' | 'fallbackDegraded'> = {
      runId: row.id, branch: row.branch, status: row.status,
      fallbackDegraded: row.fallback_degraded === 1 };
    return row.layer === 'overlay'
      ? { ...common, kind: 'overlay', generation: 0 }
      : { ...common, kind: 'baseline', generation: row.generation };
  } finally { db.close(); }
}

function createIndexAdapter(
  dbPath: string,
  workspace: WorkspaceOptions,
  embedder: EmbeddingProvider | undefined,
  options: IndexServiceOptions & { execution?: LoreOptions['execution'] },
): IndexService {
  const builder = new IndexBuilder(dbPath, workspace, embedder, options);
  const published = (runId: string | undefined): IndexPublication => {
    if (!runId) throw new Error('Index operation did not start a run');
    const result = publication(dbPath, runId);
    const report = builder.lastValidationReport;
    return report ? { ...result, validation: report } : result;
  };
  return {
    resolveConfiguration: () => builder.resolveConfiguration(),
    async build(opts) {
      let runId: string | undefined;
      await builder.build({ ...opts, onRunStarted: id => { runId = id; } });
      return published(runId);
    },
    async update(paths, opts) {
      let runId: string | undefined;
      const absolute = paths.map(path => {
        const key = repoPath(workspace.rootDir, path);
        if (key === '.') throw new Error('Update paths must identify files inside the repository');
        return resolve(realpathSync(workspace.rootDir), key);
      });
      await builder.update(absolute, { ...opts, onRunStarted: id => { runId = id; } });
      return published(runId);
    },
    async rebuild(opts) {
      let runId: string | undefined;
      await builder.baselineRebuild({ ...opts, onRunStarted: id => { runId = id; } });
      return published(runId);
    },
    async refresh(opts) {
      let runId: string | undefined;
      const changedPaths = await builder.refresh({ ...opts, onRunStarted: id => { runId = id; } });
      return {
        changedPaths,
        publication: runId ? published(runId) : null,
      };
    },
  };
}

function createWorkspaceAdapter(
  options: WorkspaceOptions,
  resolveConfiguration: () => Promise<ResolvedIndexBuilderConfiguration>,
  execution?: LoreOptions['execution'],
  responseFileLimits?: Partial<ResponseFileLimits>,
): WorkspaceService {
  const policy = resolveIndexExecutionPolicy(execution);
  return {
    rootDir: options.rootDir,
    repoPath: (input) => repoPath(options.rootDir, input),
    async snapshot(runOptions) {
      runOptions?.signal?.throwIfAborted();
      const configuration = await resolveConfiguration();
      runOptions?.signal?.throwIfAborted();
      const compdb = discoverCompilationDatabase(options.rootDir, undefined, {
        approvedExternalRoots: policy.allowedCwdRoots, responseFileLimits,
      });
      runOptions?.signal?.throwIfAborted();
      const files = await walkFiles(options, { compilationDatabase: compdb.database });
      runOptions?.signal?.throwIfAborted();
      const units = discoverProjectUnits(options.rootDir, files, { config: configuration.units ?? undefined });
      runOptions?.signal?.throwIfAborted();
      const branch = resolveIndexBranch(options);
      const rootDir = realpathSync(options.rootDir);
      const scipScope = configuration.scipScope
        ? resolveScipScope(options, configuration.scipScope, files)
        : undefined;
      runOptions?.signal?.throwIfAborted();
      return {
        rootDir, branch,
        files: files.map(file => ({
          ...file, key: { branch, path: repoPath(options.rootDir, file.path) },
          absolutePath: file.path, unit: units.fileToUnit.get(file.path)?.id,
        })),
        units,
        ...(scipScope && { scipScope }),
      };
    },
    async compilationDatabase(unit, opts) {
      opts?.signal?.throwIfAborted();
      const configuration = await resolveConfiguration();
      opts?.signal?.throwIfAborted();
      let root = options.rootDir;
      if (unit) {
        const files = await walkFiles(options);
        const matched = discoverProjectUnits(options.rootDir, files, {
          config: configuration.units ?? undefined,
        }).unitById.get(unit);
        if (!matched) throw new Error(`Unknown project unit: ${unit}`);
        root = matched.absRootPath;
      }
      opts?.signal?.throwIfAborted();
      if (opts?.ensure) {
        const existing = discoverCompilationDatabase(root, undefined, {
          approvedExternalRoots: policy.allowedCwdRoots, responseFileLimits,
        });
        if (isCompilationDatabaseUsableForScip(existing.database)) return existing;
        if (!policy.allowBuildExecution) throw new Error('Compilation database generation requires an explicit host build grant');
        const result = await ensureCompilationDatabase(root, undefined, undefined, {
          allowBuildExecution: true, approvedExternalRoots: policy.allowedCwdRoots,
          responseFileLimits, signal: opts.signal,
        });
        return { database: result.database, candidates: result.candidateDiagnostics };
      }
      return discoverCompilationDatabase(root, undefined, { approvedExternalRoots: policy.allowedCwdRoots, responseFileLimits });
    },
  };
}

/** Construct a lazy Lore composition. No index, watcher, MCP transport, or provider starts here. */
export function createLore(options: LoreOptions): Lore {
  const { dbPath, workspace, indexing, execution, providers, runtime, logger } = options;
  const index = createIndexAdapter(dbPath, workspace, providers?.embedding, {
    ...indexing,
    scipScope: indexing?.scipScope ?? workspace.scipScope,
    units: indexing?.units ?? workspace.units,
    execution,
  });
  const workspaceService = createWorkspaceAdapter(
    workspace, () => index.resolveConfiguration(), execution, indexing?.responseFileLimits,
  );
  const git = createGitIngestionService(dbPath, workspace.rootDir);
  let runtimeService: LoreRuntime | undefined;

  const getRuntime = (): LoreRuntime => runtimeService ??= new LoreRuntime({
    dbPath,
    rootDir: workspace.rootDir,
    walkerConfig: workspace,
    lsp: null,
    scip: null,
    history: indexing?.history ?? false,
    execution,
    responseFileLimits: indexing?.responseFileLimits,
    refreshMode: runtime?.refreshMode ?? 'none',
    ...(indexing?.embeddings !== undefined && { embeddings: indexing.embeddings }),
    ...(indexing?.embeddingModel !== undefined && { embeddingModel: indexing.embeddingModel }),
  }, logger);

  const readOptions = (overrides?: ReadIndexOptions): ReadIndexOptions => {
    const embedder: EmbeddingProvider | undefined = overrides?.embedder
      ?? (indexing?.embeddings === false ? undefined : providers?.embedding);
    return {
      ...(embedder && { embedder }),
      ...(overrides?.searchObserver && { searchObserver: overrides.searchObserver }),
      ...((overrides?.logger ?? logger) && { logger: overrides?.logger ?? logger }),
      ...(overrides?.checkoutRoot && { checkoutRoot: overrides.checkoutRoot }),
    };
  };

  return {
    index,
    workspace: workspaceService,
    git,
    get runtime(): RuntimeService { return getRuntime(); },
    openRead(overrides) { return openReadIndex(dbPath, readOptions(overrides)); },
    async close() { if (runtimeService) await runtimeService.shutdown(); },
  };
}
