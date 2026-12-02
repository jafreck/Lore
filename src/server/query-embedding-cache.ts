/**
 * @module server/query-embedding-cache
 *
 * Bounded LRU + TTL cache for query-time embeddings, scoped per
 * `EmbeddingProvider` instance via `WeakMap` and keyed by
 * `${provider.modelName}\0${query}`.
 *
 * Strictly for query-time MCP tool lookups — never used for bulk indexing.
 */

import type { EmbeddingProvider } from '../embeddings/embedder.js';

interface CacheEntry {
  vector: number[];
  ts: number;
}

const DEFAULT_MAX_SIZE = 256;
const DEFAULT_TTL_MS = 5 * 60 * 1000; // 5 minutes

let providerCaches = new WeakMap<EmbeddingProvider, Map<string, CacheEntry>>();

function getProviderCache(embedder: EmbeddingProvider): Map<string, CacheEntry> {
  let cache = providerCaches.get(embedder);
  if (!cache) {
    cache = new Map();
    providerCaches.set(embedder, cache);
  }
  return cache;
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
    providerCaches.delete(embedder);
  } else {
    providerCaches = new WeakMap();
  }
}
