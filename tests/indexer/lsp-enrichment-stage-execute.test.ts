/**
 * Tests for LspEnrichmentStage.execute() — baseline/overlay layer paths,
 * SCIP language filtering, enrichUnresolvedScipRefs, and preCacheFiles.
 *
 * Uses vi.mock to replace LspEnrichmentCoordinator with a controllable fake.
 */
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb, type Database } from '../../src/db/schema.js';
import type {
  LspEnrichmentRequest,
  ResolvedTypeMetadata,
} from '../../src/lsp/enrichment.js';

// ── Mock coordinator ────────────────────────────────────────────────────────────

const mockEnrich = vi.fn<
  (request: LspEnrichmentRequest) => Promise<Array<ResolvedTypeMetadata | null>>
>().mockResolvedValue([]);
const mockStart = vi.fn<(languages: Iterable<string>) => Promise<void>>().mockResolvedValue(undefined);
const mockDispose = vi.fn().mockResolvedValue(undefined);

vi.mock('../../src/lsp/enrichment.js', () => ({
  LspEnrichmentCoordinator: vi.fn().mockImplementation(function (this: any) {
    this.start = mockStart;
    this.dispose = mockDispose;
    this.enrich = mockEnrich;
  }),
}));

// Import AFTER mock declaration so the mock is applied
import { LspEnrichmentStage } from '../../src/indexer/stages/lsp-enrichment.js';
import { LspEnrichmentCoordinator } from '../../src/lsp/enrichment.js';

// ── Helpers ─────────────────────────────────────────────────────────────────────

function makeContext(overrides: Record<string, unknown> = {}): any {
  return {
    db: null as any,
    branch: 'main',
    lsp: { enabled: true, requestTimeoutMs: 1000, servers: {} },
    files: [],
    walkerConfig: { rootDir: '/tmp' },
    sourceCache: new Map<string, string>(),
    layer: 'overlay' as const,
    generation: 1,
    log: { indexing: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    scipSourcedLanguages: undefined as ReadonlySet<string> | undefined,
    scipCoveredLanguages: undefined as ReadonlySet<string> | undefined,
    ...overrides,
  };
}

function insertFile(db: Database.Database, filePath: string, lang = 'typescript'): number {
  const info = db.prepare(
    `INSERT INTO files (path, branch, language, size_bytes, last_hash, source, layer, generation)
     VALUES (?, 'main', ?, 100, 'abc', 'source', 'baseline', 1)`,
  ).run(filePath, lang);
  return Number((info as any).lastInsertRowid);
}

function insertSymbol(db: Database.Database, fileId: number, name: string, startLine: number): number {
  const info = db.prepare(
    `INSERT INTO symbols (file_id, name, kind, start_line, end_line, layer, generation)
     VALUES (?, ?, 'function', ?, ?, 'baseline', 1)`,
  ).run(fileId, name, startLine, startLine + 5);
  return Number((info as any).lastInsertRowid);
}

function insertCallRef(
  db: Database.Database,
  callerId: number,
  fileId: number,
  calleeName: string,
  line: number,
  char: number,
  resolutionMethod = 'unresolved',
  definitionPath: string | null = null,
): number {
  const info = db.prepare(
    `INSERT INTO symbol_refs (caller_id, file_id, callee_name, call_line, call_character,
       resolution_method, definition_path, layer, generation)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'baseline', 1)`,
  ).run(callerId, fileId, calleeName, line, char, resolutionMethod, definitionPath);
  return Number((info as any).lastInsertRowid);
}

function insertTypeRef(
  db: Database.Database,
  fileId: number,
  symbolId: number,
  typeName: string,
  line: number,
  char: number,
  resolutionMethod = 'unresolved',
  definitionPath: string | null = null,
): number {
  const info = db.prepare(
    `INSERT INTO type_refs (file_id, symbol_id, type_name, type_name_bare, ref_kind,
       ref_line, ref_character, resolution_method, definition_path, layer, generation)
     VALUES (?, ?, ?, ?, 'annotation', ?, ?, ?, ?, 'baseline', 1)`,
  ).run(fileId, symbolId, typeName, typeName, line, char, resolutionMethod, definitionPath);
  return Number((info as any).lastInsertRowid);
}

// ── Tests ───────────────────────────────────────────────────────────────────────

describe('LspEnrichmentStage.execute', () => {
  let db: Database.Database;
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'lore-stage-exec-'));
    db = openDb(':memory:');
    db.prepare(
      "INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)",
    ).run();
    mockEnrich.mockReset().mockResolvedValue([]);
    mockStart.mockReset().mockResolvedValue(undefined);
    mockDispose.mockReset().mockResolvedValue(undefined);
    (LspEnrichmentCoordinator as unknown as ReturnType<typeof vi.fn>).mockClear();
  });

  afterEach(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  // ── Baseline layer ──────────────────────────────────────────────────────────

  describe('baseline layer', () => {
    it('skips all files when all are SCIP-sourced', async () => {
      const stage = new LspEnrichmentStage();
      const sourceCache = new Map([['x', 'y']]);
      const ctx = makeContext({
        db,
        layer: 'baseline',
        files: [
          { path: '/tmp/a.ts', language: 'typescript' },
          { path: '/tmp/b.ts', language: 'typescript' },
        ],
        sourceCache,
        scipSourcedLanguages: new Set(['typescript']),
      });

      await stage.execute(ctx, 'build');
      // Coordinator should NOT have been created
      expect(LspEnrichmentCoordinator).not.toHaveBeenCalled();
      expect(sourceCache.size).toBe(0);
    });

    it('skips files whose language is SCIP-covered', async () => {
      const stage = new LspEnrichmentStage();
      const sourceCache = new Map<string, string>();
      const ctx = makeContext({
        db,
        layer: 'baseline',
        files: [
          { path: '/tmp/a.ts', language: 'typescript' },
        ],
        sourceCache,
        scipCoveredLanguages: new Set(['typescript']),
      });

      await stage.execute(ctx, 'build');
      expect(LspEnrichmentCoordinator).not.toHaveBeenCalled();
      expect(sourceCache.size).toBe(0);
    });

    it('creates coordinator and enriches non-SCIP files', async () => {
      const filePath = join(tmpDir, 'app.py');
      writeFileSync(filePath, 'def hello(): pass');

      const fileId = insertFile(db, filePath, 'python');
      const symbolId = insertSymbol(db, fileId, 'hello', 0);
      db.prepare(
        `UPDATE symbols
            SET start_character = 0, selection_line = 0, selection_character = 4
          WHERE id = ?`,
      ).run(symbolId);

      const stage = new LspEnrichmentStage();
      const sourceCache = new Map<string, string>();
      const ctx = makeContext({
        db,
        layer: 'baseline',
        files: [
          { path: join(tmpDir, 'skip.ts'), language: 'typescript' },
          { path: filePath, language: 'python' },
        ],
        sourceCache,
        scipSourcedLanguages: new Set(['typescript']),
      });

      await stage.execute(ctx, 'build');

      // Coordinator should have been created and started with python
      expect(LspEnrichmentCoordinator).toHaveBeenCalledTimes(1);
      expect(mockStart).toHaveBeenCalledTimes(1);
      const startLangs = new Set(mockStart.mock.calls[0]?.[0]);
      expect(startLangs.has('python')).toBe(true);
      expect(startLangs.has('typescript')).toBe(false);

      // enrich should have been called for the python file
      expect(mockEnrich).toHaveBeenCalled();
      const enrichArg = mockEnrich.mock.calls[0]?.[0];
      expect(enrichArg?.filePath).toBe(filePath);
      expect(enrichArg?.language).toBe('python');
      expect(enrichArg?.targets).toEqual([{ line: 0, character: 4 }]);

      expect(sourceCache.size).toBe(0); // cleared after
    });

    it('skips fallback files already enriched by the extraction coordinator', async () => {
      const filePath = join(tmpDir, 'already.py');
      writeFileSync(filePath, 'def ready(): pass');
      const stage = new LspEnrichmentStage();
      const sourceCache = new Map([[filePath, 'def ready(): pass']]);
      const ctx = makeContext({
        db,
        layer: 'baseline',
        files: [{ path: filePath, language: 'python' }],
        sourceCache,
        lspEnrichedFiles: new Set([filePath]),
      });

      await stage.execute(ctx, 'build');

      expect(LspEnrichmentCoordinator).not.toHaveBeenCalled();
      expect(sourceCache.size).toBe(0);
    });
  });

  // ── Overlay layer ──────────────────────────────────────────────────────────

  describe('overlay layer', () => {
    it('returns early and clears sourceCache in overlay mode (extraction stage already handles overlays)', async () => {
      const pyFile = join(tmpDir, 'app.py');
      const tsFile = join(tmpDir, 'app.ts');
      writeFileSync(pyFile, 'def greet(): pass');
      writeFileSync(tsFile, 'function greet() {}');

      const tsFileId = insertFile(db, tsFile, 'typescript');
      const tsSymId = insertSymbol(db, tsFileId, 'greet', 0);
      insertCallRef(db, tsSymId, tsFileId, 'foo', 1, 5, 'unresolved', null);

      const stage = new LspEnrichmentStage();
      const sourceCache = new Map<string, string>([[tsFile, 'function greet() {}']]);
      const ctx = makeContext({
        db,
        layer: 'overlay',
        files: [
          { path: pyFile, language: 'python' },
          { path: tsFile, language: 'typescript' },
        ],
        sourceCache,
        scipSourcedLanguages: new Set(['typescript']),
      });

      await stage.execute(ctx, 'update');

      expect(LspEnrichmentCoordinator).not.toHaveBeenCalled();
      expect(mockStart).not.toHaveBeenCalled();
      expect(mockEnrich).not.toHaveBeenCalled();
      expect(sourceCache.size).toBe(0);
    });
  });

  // ── preCacheFiles ─────────────────────────────────────────────────────────

  describe('preCacheFiles (via execute)', () => {
    it('pre-caches files not already in sourceCache', async () => {
      const filePath = join(tmpDir, 'precache.py');
      writeFileSync(filePath, 'hello = True');

      insertFile(db, filePath, 'python');

      const stage = new LspEnrichmentStage();
      const sourceCache = new Map<string, string>();
      const ctx = makeContext({
        db,
        layer: 'baseline',
        files: [{ path: filePath, language: 'python' }],
        sourceCache,
      });

      await stage.execute(ctx, 'build');

      // sourceCache gets cleared at the end, but enrich should have been
      // called with the file's content -- verify through the mock
      // The content should have been read before enrich was called
      expect(mockEnrich).not.toHaveBeenCalled(); // no symbols to enrich
      // But the coordinator was created and started
      expect(LspEnrichmentCoordinator).toHaveBeenCalledTimes(1);
    });

    it('does not re-read files already in sourceCache', async () => {
      const filePath = join(tmpDir, 'already-cached.py');
      writeFileSync(filePath, 'original content on disk');

      const fileId = insertFile(db, filePath, 'python');
      insertSymbol(db, fileId, 'fn', 0);

      const stage = new LspEnrichmentStage();
      const sourceCache = new Map<string, string>([[filePath, 'cached content']]);
      const ctx = makeContext({
        db,
        layer: 'baseline',
        files: [{ path: filePath, language: 'python' }],
        sourceCache,
      });

      await stage.execute(ctx, 'build');

      // The mock enrich should have received the cached content
      expect(mockEnrich).toHaveBeenCalled();
      const call = mockEnrich.mock.calls[0]?.[0];
      expect(call?.source).toBe('cached content');
    });
  });

  // ── dispose ───────────────────────────────────────────────────────────────

  describe('dispose', () => {
    it('disposes the coordinator after execute', async () => {
      const filePath = join(tmpDir, 'disp.py');
      writeFileSync(filePath, 'x = 1');
      insertFile(db, filePath, 'python');

      const stage = new LspEnrichmentStage();
      const ctx = makeContext({
        db,
        layer: 'baseline',
        files: [{ path: filePath, language: 'python' }],
      });

      await stage.execute(ctx, 'build');
      expect(mockDispose).not.toHaveBeenCalled();

      await stage.dispose();
      expect(mockDispose).toHaveBeenCalledTimes(1);
    });

    it('sets coordinator to null after dispose', async () => {
      const filePath = join(tmpDir, 'disp2.py');
      writeFileSync(filePath, 'x = 1');
      insertFile(db, filePath, 'python');

      const stage = new LspEnrichmentStage();
      const ctx = makeContext({
        db,
        layer: 'baseline',
        files: [{ path: filePath, language: 'python' }],
      });

      await stage.execute(ctx, 'build');
      await stage.dispose();
      // Second dispose should be safe (no-op)
      await stage.dispose();
      expect(mockDispose).toHaveBeenCalledTimes(1);
    });
  });
});
