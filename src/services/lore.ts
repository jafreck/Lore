import type { EmbeddingProvider } from '../embeddings/embedder.js';
import { IndexBuilder } from '../indexer/index.js';
import { openReadOnly } from '../db/read-only.js';
import { resolveIndexBranch } from '../indexer/refresh.js';
import { LoreRuntime } from '../runtime.js';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  IndexPublication, IndexService, IndexServiceOptions, Lore, LoreOptions, ReadIndexOptions,
  RuntimeService, WorkspaceOptions, WorkspaceService,
} from './contracts.js';
import { createGitIngestionService } from './git-ingestion.js';
import { openReadIndex } from './read-index.js';
import { repoPath } from './keys.js';
import { discoverCompilationDatabase, ensureCompilationDatabase } from '../scip/compdb.js';
import { discoverProjectUnits } from '../discovery/units.js';
import { walkFiles } from '../discovery/walker.js';
import { resolveScipScope } from '../scip/scope.js';
import { resolveIndexExecutionPolicy } from '../execution-policy.js';
import type { ResponseFileLimits } from '../scip/compdb.js';

function latestRun(dbPath: string, branch: string): { id: string; mode: string } | undefined {
  if (!existsSync(dbPath) || statSync(dbPath).size === 0) return undefined;
  const db = openReadOnly(dbPath);
  try {
    return db.prepare('SELECT id, mode FROM index_runs WHERE branch = ? ORDER BY rowid DESC LIMIT 1')
      .get(branch) as { id: string; mode: string } | undefined;
  } finally { db.close(); }
}

function publication(dbPath: string, branch: string, mode: 'build' | 'update' | 'rebuild'): IndexPublication {
  const db = openReadOnly(dbPath);
  try {
    const row = db.prepare(
      `SELECT id, mode, branch, layer, generation, status, fallback_degraded
         FROM index_runs WHERE branch = ? AND mode = ? ORDER BY rowid DESC LIMIT 1`,
    ).get(branch, mode) as { id: string; mode: string; branch: string; layer: string; generation: number;
      status: string; fallback_degraded: number } | undefined;
    if (!row || (row.status !== 'succeeded' && row.status !== 'degraded')) {
      throw new Error(`Index run did not publish a successful ${mode} result for ${branch}`);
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
  const branch = () => resolveIndexBranch(workspace);
  const published = (mode: 'build' | 'update' | 'rebuild'): IndexPublication => {
    const result = publication(dbPath, branch(), mode);
    const report = builder.lastValidationReport;
    return report ? { ...result, validation: report } : result;
  };
  return {
    resolveConfiguration: () => builder.resolveConfiguration(),
    async build(opts) { await builder.build(opts); return published('build'); },
    async update(paths, opts) {
      const absolute = paths.map(path => {
        const key = repoPath(workspace.rootDir, path);
        if (key === '.') throw new Error('Update paths must identify files inside the repository');
        return resolve(realpathSync(workspace.rootDir), key);
      });
      await builder.update(absolute, opts);
      return published('update');
    },
    async rebuild(opts) { await builder.baselineRebuild(opts); return published('rebuild'); },
    async refresh(opts) {
      const before = latestRun(dbPath, branch());
      const changedPaths = await builder.refresh(opts);
      const after = latestRun(dbPath, branch());
      const mode = after?.mode;
      return {
        changedPaths,
        publication: after && after.id !== before?.id && (mode === 'build' || mode === 'update')
          ? published(mode) : null,
      };
    },
  };
}

function createWorkspaceAdapter(
  options: WorkspaceOptions,
  execution?: LoreOptions['execution'],
  responseFileLimits?: Partial<ResponseFileLimits>,
): WorkspaceService {
  const policy = resolveIndexExecutionPolicy(execution);
  return {
    rootDir: options.rootDir,
    repoPath: (input) => repoPath(options.rootDir, input),
    async snapshot() {
      const compdb = discoverCompilationDatabase(options.rootDir, undefined, {
        approvedExternalRoots: policy.allowedCwdRoots, responseFileLimits,
      });
      const files = await walkFiles(options, { compilationDatabase: compdb.database });
      const units = discoverProjectUnits(options.rootDir, files, { config: options.units });
      const branch = resolveIndexBranch(options);
      const rootDir = realpathSync(options.rootDir);
      return {
        rootDir, branch,
        files: files.map(file => ({
          ...file, key: { branch, path: repoPath(options.rootDir, file.path) },
          absolutePath: file.path, unit: units.fileToUnit.get(file.path)?.id,
        })),
        units,
        ...(options.scipScope && { scipScope: resolveScipScope(options, options.scipScope, files) }),
      };
    },
    async compilationDatabase(unit, opts) {
      let root = options.rootDir;
      if (unit) {
        const files = await walkFiles(options);
        const matched = discoverProjectUnits(options.rootDir, files, { config: options.units }).unitById.get(unit);
        if (!matched) throw new Error(`Unknown project unit: ${unit}`);
        root = matched.absRootPath;
      }
      if (opts?.ensure) {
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
    execution,
  });
  const workspaceService = createWorkspaceAdapter(workspace, execution, indexing?.responseFileLimits);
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
