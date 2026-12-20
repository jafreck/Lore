import { getLoreMeta } from '../db/meta.js';
import { DEFAULT_EMBEDDING_MODEL, LazyEmbeddingProvider, type EmbeddingProvider } from '../embeddings/embedder.js';
import { createIndexService } from '../indexer/service.js';
import { LoreRuntime } from '../runtime.js';
import type {
  Lore, LoreOptions, ReadIndexOptions,
  RuntimeService,
} from './contracts.js';
import { createGitIngestionService } from './git-ingestion.js';
import { openReadIndex } from './read-index.js';
import { createWorkspaceService } from './workspace.js';

/** Construct a lazy Lore composition. No index, watcher, MCP transport, or provider starts here. */
export function createLore(options: LoreOptions): Lore {
  const { dbPath, workspace, indexing, execution, providers, runtime, logger } = options;
  const ownedEmbedders = new Map<string, EmbeddingProvider>();
  const sharedEmbedder = (model: string): EmbeddingProvider => {
    const existing = ownedEmbedders.get(model);
    if (existing) return existing;
    const provider = new LazyEmbeddingProvider(model);
    let disposal: Promise<void> | undefined;
    const shared: EmbeddingProvider = {
      modelName: provider.modelName,
      get dims() { return provider.dims; },
      init: () => provider.init(),
      embed: texts => provider.embed(texts),
      dispose: () => disposal ??= provider.dispose().finally(() => {
        if (ownedEmbedders.get(model) === shared) ownedEmbedders.delete(model);
      }),
    };
    ownedEmbedders.set(model, shared);
    return shared;
  };
  const index = createIndexService(dbPath, workspace, providers?.embedding, {
    ...indexing,
    scipScope: indexing?.scipScope ?? workspace.scipScope,
    units: indexing?.units ?? workspace.units,
    execution,
    ...(providers && { providers }),
  }, db => {
    if (indexing?.embeddings === false) return { provider: null, owned: false };
    if (providers?.embedding) return { provider: providers.embedding, owned: false };
    const model = indexing?.embeddingModel ?? getLoreMeta(db, 'embedding_model')
      ?? (indexing?.embeddings === true ? DEFAULT_EMBEDDING_MODEL : undefined);
    return { provider: model ? sharedEmbedder(model) : null, owned: false };
  });
  const workspaceService = createWorkspaceService(
    workspace, execution, indexing?.responseFileLimits, () => index.resolveConfiguration(),
  );
  const git = createGitIngestionService(dbPath, workspace.rootDir);
  let runtimeService: LoreRuntime | undefined;

  const getRuntime = (): LoreRuntime => runtimeService ??= new LoreRuntime({
    dbPath,
    rootDir: workspace.rootDir,
    walkerConfig: workspace,
    history: indexing?.history ?? false,
    execution,
    responseFileLimits: indexing?.responseFileLimits,
    refreshMode: runtime?.refreshMode ?? 'none',
    indexService: index,
    ...(providers?.embedding && indexing?.embeddings !== false && { embedder: providers.embedding }),
    ...(!providers?.embedding && indexing?.embeddings !== false && { createEmbedder: sharedEmbedder, ownsCreatedEmbedder: false }),
    ...(runtime?.debounceMs !== undefined && { debounceMs: runtime.debounceMs }),
    ...(runtime?.intervalMs !== undefined && { intervalMs: runtime.intervalMs }),
    ...(runtime?.retryDelayMs !== undefined && { retryDelayMs: runtime.retryDelayMs }),
    ...(runtime?.scipQuietPeriodMs !== undefined && { scipQuietPeriodMs: runtime.scipQuietPeriodMs }),
    ...(runtime?.changeSource && { changeSource: runtime.changeSource }),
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
      ...(overrides?.searchCache && { searchCache: overrides.searchCache }),
    };
  };

  return {
    index,
    workspace: workspaceService,
    git,
    get runtime(): RuntimeService { return getRuntime(); },
    openRead(overrides) { return openReadIndex(dbPath, readOptions(overrides)); },
    async close() {
      if (runtimeService) await runtimeService.shutdown();
      await Promise.all([...ownedEmbedders.values()].map(provider => provider.dispose()));
    },
  };
}
