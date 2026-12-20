/**
 * @module embeddings/query-cache
 *
 * Bounded LRU + TTL cache for query-time embeddings, scoped per
 * `EmbeddingProvider` instance via `WeakMap` and keyed by
 * `${provider.modelName}\0${query}`.
 *
 * Strictly for query-time lookups — never used for bulk indexing.
 */

import type { EmbeddingProvider } from './embedder.js';

interface CacheEntry {
  vector: number[];
  ts: number;
}

const DEFAULT_MAX_SIZE = 256;
const DEFAULT_TTL_MS = 5 * 60 * 1000; // 5 minutes

let providerCaches = new WeakMap<EmbeddingProvider, Map<string, CacheEntry>>();
let scopedCaches = new WeakMap<EmbeddingProvider, Map<string, CacheEntry>>();
const scopedProviders = new WeakSet<EmbeddingProvider>();

function getProviderCache(embedder: EmbeddingProvider): Map<string, CacheEntry> {
  const caches = scopedProviders.has(embedder) ? scopedCaches : providerCaches;
  let cache = caches.get(embedder);
  if (!cache) {
    cache = new Map();
    caches.set(embedder, cache);
  }
  return cache;
}

/** Borrow a provider while giving one read handle an isolated query cache. */
export function scopeQueryEmbeddingProvider(provider: EmbeddingProvider): EmbeddingProvider {
  const scoped: EmbeddingProvider = {
    get modelName() { return provider.modelName; },
    get dims() { return provider.dims; },
    init: () => provider.init(),
    embed: texts => provider.embed(texts),
    dispose: async () => {},
  };
  scopedProviders.add(scoped);
  return scoped;
}

/** An explicitly owned, optionally shared cache that is unaffected by legacy global resets. */
export class QueryEmbeddingCache {
  private providers = new WeakMap<EmbeddingProvider, EmbeddingProvider>();
  private readonly scopedProviders = new Set<WeakRef<EmbeddingProvider>>();

  scope(embedder: EmbeddingProvider): EmbeddingProvider {
    let scoped = this.providers.get(embedder);
    if (!scoped) {
      scoped = scopeQueryEmbeddingProvider(embedder);
      this.providers.set(embedder, scoped);
      this.scopedProviders.add(new WeakRef(scoped));
    }
    return scoped;
  }

  clear(embedder?: EmbeddingProvider): void {
    if (embedder) {
      const scoped = this.providers.get(embedder);
      if (scoped) clearQueryEmbeddingCache(scoped);
    } else {
      for (const ref of this.scopedProviders) {
        const scoped = ref.deref();
        if (scoped) clearQueryEmbeddingCache(scoped);
        else this.scopedProviders.delete(ref);
      }
    }
  }
}

/**
 * Embed a single query string through `embedder`, caching the resulting vector
 * per provider instance and model name.
 *
 * Returns `null` when the provider produces an empty vector.
 */
export async function embedQuery(
  embedder: EmbeddingProvider,
  query: string,
  options?: { maxSize?: number; ttlMs?: number; now?: number },
): Promise<number[] | null> {
  const maxSize = options?.maxSize ?? DEFAULT_MAX_SIZE;
  const ttlMs = options?.ttlMs ?? DEFAULT_TTL_MS;
  const now = options?.now ?? Date.now();
  const cache = getProviderCache(embedder);
  const key = `${embedder.modelName}\0${query}`;

  const cached = cache.get(key);
  if (cached) {
    if (now - cached.ts < ttlMs) {
      // Refresh LRU recency.
      cache.delete(key);
      cache.set(key, cached);
      return cached.vector;
    }
    cache.delete(key);
  }

  const [vector] = await embedder.embed([query]);
  if (!vector || vector.length === 0) return null;

  if (cache.size >= maxSize) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, { vector, ts: now });
  return vector;
}

/**
 * Clear cached query embeddings for a specific provider, or reset all provider
 * caches when called with no arguments.
 */
export function clearQueryEmbeddingCache(embedder?: EmbeddingProvider): void {
  if (embedder) {
    if (scopedProviders.has(embedder)) scopedCaches.delete(embedder);
    else providerCaches.delete(embedder);
  } else {
    providerCaches = new WeakMap();
    scopedCaches = new WeakMap();
  }
}
