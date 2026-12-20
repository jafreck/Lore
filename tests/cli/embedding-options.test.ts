import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runIndexCommand } from '../../src/cli/commands/index-cmd.js';
import { runRefreshCommand } from '../../src/cli/commands/refresh-cmd.js';
import type { LoreLogger } from '../../src/logger.js';

const mocks = vi.hoisted(() => ({
  constructorArgs: [] as unknown[][],
  build: vi.fn().mockResolvedValue({
    runId: 'test-run', branch: 'main', status: 'succeeded', fallbackDegraded: false,
    kind: 'baseline', generation: 1,
  }),
  refresh: vi.fn().mockResolvedValue({ changedPaths: [], publication: null }),
}));

vi.mock('../../src/indexer/service.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/indexer/service.js')>(),
  createIndexService: vi.fn().mockImplementation((...args: unknown[]) => {
    mocks.constructorArgs.push(args);
    return { build: mocks.build, refresh: mocks.refresh };
  }),
}));

const logger = {} as LoreLogger;

describe('CLI embedding policy forwarding', () => {
  beforeEach(() => {
    mocks.constructorArgs.length = 0;
    vi.clearAllMocks();
  });

  it.each([
    ['default', []],
    ['explicit --no-embeddings', ['--no-embeddings']],
  ] as const)('makes index %s suppress persisted model reuse', async (_label, embeddingArgs) => {
    await runIndexCommand([
      'index', '--root', '/repo', '--db', '/tmp/lore.db', ...embeddingArgs,
    ], logger);

    expect(mocks.build).toHaveBeenCalledOnce();
    expect(mocks.constructorArgs[0]?.[2]).toBeUndefined();
    expect(mocks.constructorArgs[0]?.[3]).toMatchObject({ embeddings: false });
  });

  it('forwards --no-embeddings to one-shot refresh', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await runRefreshCommand([
        'refresh', '--root', '/repo', '--db', '/tmp/lore.db', '--no-embeddings',
      ], logger);
    } finally {
      stderr.mockRestore();
    }

    expect(mocks.refresh).toHaveBeenCalledOnce();
    expect(mocks.constructorArgs[0]?.[3]).toMatchObject({ embeddings: false });
  });

  it('leaves refresh embedding policy unset when no embedding flag is supplied', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await runRefreshCommand([
        'refresh', '--root', '/repo', '--db', '/tmp/lore.db',
      ], logger);
    } finally {
      stderr.mockRestore();
    }

    expect(mocks.constructorArgs[0]?.[3]).not.toHaveProperty('embeddings');
  });
});
