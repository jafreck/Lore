import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { EmbeddingProvider } from '../../src/embeddings/embedder.js';
import {
  clearQueryEmbeddingCache,
  embedQuery,
} from '../../src/server/query-embedding-cache.js';

function makeProvider(modelName: string, vector: number[]): EmbeddingProvider & { embed: ReturnType<typeof vi.fn> } {
  return {
    modelName,
    dims: vector.length,
    init: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
    embed: vi.fn(async () => [vector]),
  };
}

describe('query-embedding-cache', () => {
  beforeEach(() => {
    clearQueryEmbeddingCache();
  });

  it('caches per provider instance without leaking vectors across providers', async () => {
    const providerA = makeProvider('model-a', [1, 0, 0]);
    const providerB = makeProvider('model-b', [0, 1, 0]);

    expect(await embedQuery(providerA, 'auth')).toEqual([1, 0, 0]);
    expect(await embedQuery(providerA, 'auth')).toEqual([1, 0, 0]);
    expect(providerA.embed).toHaveBeenCalledTimes(1);

    expect(await embedQuery(providerB, 'auth')).toEqual([0, 1, 0]);
    expect(providerB.embed).toHaveBeenCalledTimes(1);
  });

  it('separates entries when a provider instance changes modelName', async () => {
    const provider = makeProvider('model-v1', [1, 2]);
    expect(await embedQuery(provider, 'query')).toEqual([1, 2]);

    (provider as { modelName: string }).modelName = 'model-v2';
    provider.embed.mockResolvedValueOnce([[3, 4]]);
    expect(await embedQuery(provider, 'query')).toEqual([3, 4]);
    expect(provider.embed).toHaveBeenCalledTimes(2);
  });

  it('evicts least-recently-used entries when maxSize is reached', async () => {
    const provider = makeProvider('lru', [0.5]);
    await embedQuery(provider, 'q1', { maxSize: 2, now: 100 });
    await embedQuery(provider, 'q2', { maxSize: 2, now: 100 });
    // Touch q1 so q2 becomes the oldest entry
    await embedQuery(provider, 'q1', { maxSize: 2, now: 100 });
    // Adding q3 should evict q2, keeping q1 cached
    await embedQuery(provider, 'q3', { maxSize: 2, now: 100 });
    expect(provider.embed).toHaveBeenCalledTimes(3);

    await embedQuery(provider, 'q1', { maxSize: 2, now: 100 });
    expect(provider.embed).toHaveBeenCalledTimes(3);

    await embedQuery(provider, 'q2', { maxSize: 2, now: 100 });
    expect(provider.embed).toHaveBeenCalledTimes(4);
  });

  it('expires entries after ttlMs', async () => {
    const provider = makeProvider('ttl', [0.1]);
    await embedQuery(provider, 'hello', { ttlMs: 1_000, now: 10_000 });
    await embedQuery(provider, 'hello', { ttlMs: 1_000, now: 10_500 });
    expect(provider.embed).toHaveBeenCalledTimes(1);

    await embedQuery(provider, 'hello', { ttlMs: 1_000, now: 11_000 });
    expect(provider.embed).toHaveBeenCalledTimes(2);
  });
});
