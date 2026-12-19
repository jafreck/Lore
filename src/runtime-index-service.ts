import * as fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { WalkerConfig } from './discovery/walker.js';
import type { EmbeddingProvider } from './embeddings/embedder.js';
import type { IndexExecutionOptions } from './execution-policy.js';
import type { IndexPublication, IndexService, IndexServiceOptions } from './services/contracts.js';
import type { IndexHealthReport } from './validation/types.js';

export type { IndexService } from './services/contracts.js';
export type RuntimeIndexOptions = IndexServiceOptions & { execution?: IndexExecutionOptions };
export type RuntimeIndexServiceFactory = (
  dbPath: string,
  walkerConfig: WalkerConfig,
  embedder?: EmbeddingProvider,
  options?: RuntimeIndexOptions,
) => IndexService | Promise<IndexService>;

/** Resolve the canonical factory when composed, otherwise adapt the legacy builder once. */
export async function createRuntimeIndexService(
  dbPath: string,
  walkerConfig: WalkerConfig,
  embedder?: EmbeddingProvider,
  options: RuntimeIndexOptions = {},
): Promise<IndexService> {
  const serviceUrl = new URL('./indexer/service.js', import.meta.url);
  const sourceUrl = new URL('./indexer/service.ts', import.meta.url);
  const hasSource = fs.existsSync(fileURLToPath(sourceUrl));
  if (fs.existsSync(fileURLToPath(serviceUrl)) || hasSource) {
    const modulePath = './indexer/service.js';
    let module: { createIndexService: RuntimeIndexServiceFactory };
    try {
      module = await import(modulePath) as typeof module;
    } catch (error) {
      if (!hasSource) throw error;
      module = await import(sourceUrl.href) as typeof module;
    }
    return module.createIndexService(dbPath, walkerConfig, embedder, options);
  }

  const { IndexBuilder } = await import('./indexer/index.js');
  const builder = new IndexBuilder(dbPath, walkerConfig, embedder, options);
  let branch: string | undefined = walkerConfig.branch;
  let overlayBuilder: InstanceType<typeof IndexBuilder> | undefined;
  const getOverlayBuilder = () => {
    if (options.scip === undefined || options.scip === false) return builder;
    return overlayBuilder ??= new IndexBuilder(dbPath, walkerConfig, embedder, { ...options, scip: false });
  };
  const latest = async (source = builder): Promise<IndexPublication | undefined> => {
    if (dbPath === ':memory:' || !fs.existsSync(dbPath)) return undefined;
    const report = source.lastValidationReport;
    const { openReadOnly } = await import('./db/read-only.js');
    const { inspectLoreSchema } = await import('./db/schema-info.js');
    const db = openReadOnly(dbPath, { allowIncompatibleSchema: true });
    try {
      if (inspectLoreSchema(db).status !== 'current') return undefined;
      if (branch === undefined) {
        const { resolveIndexBranch } = await import('./indexer/refresh.js');
        branch = resolveIndexBranch(walkerConfig);
      }
      const row = db.prepare(
        `SELECT id, branch, mode, layer, generation, status, fallback_degraded
           FROM index_runs
          WHERE status IN ('succeeded', 'degraded')
            AND branch = ?
          ORDER BY rowid DESC LIMIT 1`,
      ).get(branch) as {
        id: string; branch: string; layer: string; generation: number;
        status: 'succeeded' | 'degraded'; fallback_degraded: number;
      } | undefined;
      if (!row) return undefined;
      return publicationFromRow(row, report?.provenance.latestRun?.id === row.id ? report : undefined);
    } finally {
      db.close();
    }
  };
  const fallback = (kind: 'baseline' | 'overlay', source = builder): IndexPublication => {
    const report = source.lastValidationReport;
    const run = report?.provenance.latestRun;
    return {
      kind,
      runId: run?.id ?? randomUUID(),
      branch: branch ?? run?.branch ?? 'HEAD',
      generation: kind === 'baseline' ? run?.generation ?? 0 : 0,
      status: run?.status === 'degraded' ? 'degraded' : 'succeeded',
      fallbackDegraded: run?.fallbackDegraded ?? false,
      ...(report && { validation: report }),
    } as IndexPublication;
  };
  return {
    resolveConfiguration: () => builder.resolveConfiguration(),
    async build(runOptions) {
      await builder.build(runOptions);
      return await latest() ?? fallback('baseline');
    },
    async update(paths, runOptions) {
      const overlay = getOverlayBuilder();
      await overlay.update([...paths], runOptions);
      return await latest(overlay) ?? fallback('overlay', overlay);
    },
    async rebuild(runOptions) {
      await builder.baselineRebuild(runOptions);
      return await latest() ?? fallback('baseline');
    },
    async refresh(runOptions) {
      const before = await latest();
      const changedPaths = await builder.refresh(runOptions);
      const after = await latest();
      const publication = after && after.runId !== before?.runId
        ? after
        : changedPaths.length > 0 && !after ? fallback(before ? 'overlay' : 'baseline') : null;
      return { changedPaths, publication };
    },
  };
}

function publicationFromRow(
  row: {
    id: string; branch: string; layer: string; generation: number;
    status: 'succeeded' | 'degraded'; fallback_degraded: number;
  },
  validation?: IndexHealthReport,
): IndexPublication {
  const base = {
    runId: row.id,
    branch: row.branch,
    status: row.status,
    fallbackDegraded: row.fallback_degraded === 1,
    ...(validation && { validation }),
  };
  return row.layer === 'overlay'
    ? { ...base, kind: 'overlay', generation: 0 }
    : { ...base, kind: 'baseline', generation: row.generation };
}
