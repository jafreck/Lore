import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { runServeCommand } from '../../src/cli/commands/serve-cmd.js';
import { openDb } from '../../src/db/schema.js';
import type { LoreLogger } from '../../src/logger.js';
import type { ReadIndex } from '../../src/services/contracts.js';

const mocks = vi.hoisted(() => ({
  connect: vi.fn().mockResolvedValue(undefined),
  factory: vi.fn(),
  signals: vi.fn(),
}));

vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({ StdioServerTransport: class {} }));
vi.mock('../../src/server/server.js', () => ({ createLoreMcpServer: mocks.factory }));
vi.mock('../../src/cli/signals.js', () => ({ installRuntimeSignalHandlers: mocks.signals }));

afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

it('uses a service handle for stdio while preserving exact global startup counts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lore-serve-cli-'));
  const dbPath = join(root, 'index.db');
  const db = openDb(dbPath);
  db.prepare("INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)").run();
  db.prepare("INSERT INTO files (id, path, branch, language, layer, generation) VALUES (1, 'a.ts', 'main', 'typescript', 'baseline', 1)").run();
  db.prepare("INSERT INTO symbols (id, file_id, name, kind, start_line, end_line, layer, generation) VALUES (1, 1, 'a', 'function', 0, 0, 'baseline', 1)").run();
  db.prepare("INSERT INTO symbol_refs (caller_id, file_id, callee_name, call_line, resolution_method, layer, generation) VALUES (1, 1, 'missing', 0, 'unresolved', 'baseline', 1)").run();
  db.prepare("INSERT INTO commits (sha, author, author_email, timestamp, message, parents) VALUES ('sha', 'a', 'a@example.com', 1, 'initial', '[]')").run();
  db.close();

  mocks.factory.mockResolvedValue({ connect: mocks.connect });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const startup = vi.fn();
  const logger = { startup } as unknown as LoreLogger;
  let read: ReadIndex | undefined;
  try {
    await runServeCommand(['mcp', '--db', dbPath], logger);
    read = mocks.factory.mock.calls[0]?.[0] as ReadIndex | undefined;
    expect(read).toMatchObject({ health: expect.any(Object), catalog: expect.any(Object) });
    expect(read).not.toHaveProperty('prepare');
    expect(read?.health.schema().status).toBe('current');
    expect(mocks.factory).toHaveBeenCalledWith(read, { logger });
    expect(mocks.connect).toHaveBeenCalledOnce();
    expect(mocks.signals).toHaveBeenCalledOnce();
    expect(startup).toHaveBeenCalledWith('db stats', expect.objectContaining({
      totalFiles: 1, totalSymbols: 1, totalEdges: 1, commitCount: 1, embeddingModel: null,
    }));
    expect(stderr).toHaveBeenCalledWith('READY\n');
  } finally {
    read?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
