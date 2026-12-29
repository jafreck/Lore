import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect } from 'vitest';
import { indexCodebase, type IndexOptions, type IndexResult, type LoreIndex } from '../../src/index.js';

export interface IndexInvariantOptions {
  /**
   * Maximum number of symbols checked for 1-based coordinate bounds.
   * When the index contains more symbols than this cap, a deterministic evenly
   * spaced stride sample is checked. Defaults to 5000.
   */
  maxCoordCheckSymbols?: number;
  /**
   * Maximum number of evenly spaced symbols verified via `lore.source({ symbolId })`.
   * Defaults to 25.
   */
  maxSourceSample?: number;
  /**
   * Optional minimum fraction in `[0, 1]` of body-bearing symbols (`function`, `method`,
   * `constructor`, `class`, `interface`, `struct`, `enum`) that must span multiple lines
   * (`end_line > start_line`) when at least one such symbol exists.
   */
  minMultilineSpanRatio?: number;
}

export interface DeterministicReindexResult {
  first: IndexResult;
  second: IndexResult;
}

interface DbFileRow {
  path: string;
  line_count: number;
  scip_indexed: number;
}

interface DbSymbolRow {
  id: string;
  file_path: string;
  name: string;
  kind: string;
  parent_id: string | null;
  start_line: number;
  start_col: number;
  end_line: number;
  end_col: number;
  selection_line: number;
  selection_col: number;
}

interface DbImportRow {
  source_file: string;
  target_file: string | null;
}

const BODY_SYMBOL_KINDS = new Set([
  'function',
  'method',
  'constructor',
  'class',
  'interface',
  'struct',
  'enum',
]);

function deterministicSample<T>(items: readonly T[], maxCount: number): T[] {
  if (maxCount <= 0 || items.length === 0) return [];
  if (items.length <= maxCount) return [...items];
  const sampled: T[] = [];
  for (let i = 0; i < maxCount; i++) {
    const idx = Math.floor((i * items.length) / maxCount);
    const item = items[idx];
    if (item !== undefined) sampled.push(item);
  }
  return sampled;
}

function assertCanonicalRepoRelativePosixPath(filePath: string): void {
  expect(filePath.length, `files.path must be non-empty`).toBeGreaterThan(0);
  expect(filePath.startsWith('/'), `files.path "${filePath}" must not start with "/"`).toBe(false);
  expect(filePath.includes('\\'), `files.path "${filePath}" must not contain "\\"`).toBe(false);
  const segments = filePath.split('/');
  expect(segments.includes(''), `files.path "${filePath}" must not have empty segments`).toBe(false);
  expect(segments.includes('..'), `files.path "${filePath}" must not contain ".." segment`).toBe(false);
  expect(segments.includes('.'), `files.path "${filePath}" must not contain "." segment`).toBe(false);
  expect(segments.includes('.git'), `files.path "${filePath}" must not be inside ".git/"`).toBe(false);
  expect(segments.includes('node_modules'), `files.path "${filePath}" must not be inside "node_modules/"`).toBe(false);
}

/**
 * Verify storage-level SQLite invariants and query-level `LoreIndex` invariants
 * against a built Lore database.
 */
export function assertIndexInvariants(
  dbPath: string,
  lore: LoreIndex,
  options: IndexInvariantOptions = {},
): void {
  const maxCoordCheckSymbols = options.maxCoordCheckSymbols ?? 5000;
  const maxSourceSample = options.maxSourceSample ?? 25;

  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    // 1. SQLite structural and foreign-key integrity
    const integrityRows = db.pragma('integrity_check') as Array<{ integrity_check: string }>;
    expect(integrityRows.map((r) => r.integrity_check), 'PRAGMA integrity_check').toEqual(['ok']);

    const fkViolations = db.pragma('foreign_key_check') as Array<Record<string, unknown>>;
    expect(fkViolations, 'PRAGMA foreign_key_check').toEqual([]);

    // 2. Canonical repo-relative POSIX paths in `files`
    const files = db.prepare('SELECT path, line_count, scip_indexed FROM files ORDER BY path ASC').all() as DbFileRow[];
    const fileLineCount = new Map<string, number>();
    let scipIndexedCount = 0;
    for (const file of files) {
      assertCanonicalRepoRelativePosixPath(file.path);
      fileLineCount.set(file.path, file.line_count);
      if (file.scip_indexed === 1) scipIndexedCount++;
    }

    // 3. Symbol referential integrity and acyclic `parent_id` chains
    const symbols = db.prepare(`
      SELECT id, file_path, name, kind, parent_id,
             start_line, start_col, end_line, end_col,
             selection_line, selection_col
      FROM symbols
      ORDER BY id ASC
    `).all() as DbSymbolRow[];

    const parentById = new Map<string, string | null>();
    for (const sym of symbols) {
      expect(
        fileLineCount.has(sym.file_path),
        `symbols.file_path "${sym.file_path}" missing from files (symbol ${sym.id})`,
      ).toBe(true);
      parentById.set(sym.id, sym.parent_id);
    }

    const verifiedAcyclic = new Set<string>();
    for (const sym of symbols) {
      if (sym.parent_id !== null) {
        expect(
          parentById.has(sym.parent_id),
          `symbols.parent_id "${sym.parent_id}" missing from symbols (symbol ${sym.id})`,
        ).toBe(true);
      }
      if (verifiedAcyclic.has(sym.id)) continue;

      const chain = new Set<string>([sym.id]);
      let cur = sym.parent_id;
      while (cur !== null && !verifiedAcyclic.has(cur)) {
        expect(chain.has(cur), `cycle detected in symbols.parent_id chain at "${cur}"`).toBe(false);
        chain.add(cur);
        cur = parentById.get(cur) ?? null;
      }
      for (const nodeId of chain) {
        verifiedAcyclic.add(nodeId);
      }
    }

    // 4. `file_imports` referential integrity and no self-imports
    const imports = db.prepare('SELECT source_file, target_file FROM file_imports').all() as DbImportRow[];
    for (const imp of imports) {
      expect(
        fileLineCount.has(imp.source_file),
        `file_imports.source_file "${imp.source_file}" missing from files`,
      ).toBe(true);
      if (imp.target_file !== null) {
        expect(
          fileLineCount.has(imp.target_file),
          `file_imports.target_file "${imp.target_file}" missing from files`,
        ).toBe(true);
        expect(imp.target_file, `self-import in "${imp.source_file}"`).not.toBe(imp.source_file);
      }
    }

    // 5. FTS5 index synchronization
    const ftsCount = (db.prepare('SELECT COUNT(*) AS c FROM symbols_fts').get() as { c: number }).c;
    expect(ftsCount, 'symbols_fts row count must equal symbols row count').toBe(symbols.length);

    const hasDocsize = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'symbols_fts_docsize'",
    ).get();
    if (hasDocsize !== undefined) {
      const docsizeCount = (db.prepare('SELECT COUNT(*) AS c FROM symbols_fts_docsize').get() as { c: number }).c;
      expect(docsizeCount, 'symbols_fts_docsize row count must equal symbols row count').toBe(symbols.length);
    }

    // 6. 1-based coordinate bounds across all (or deterministically stride-sampled) symbols
    const coordSample = deterministicSample(symbols, maxCoordCheckSymbols);
    for (const sym of coordSample) {
      const lineCount = fileLineCount.get(sym.file_path) ?? 0;
      const label = `${sym.id} (${sym.name} in ${sym.file_path})`;
      expect(sym.start_line, `start_line >= 1 for ${label}`).toBeGreaterThanOrEqual(1);
      expect(sym.end_line, `end_line >= start_line for ${label}`).toBeGreaterThanOrEqual(sym.start_line);
      expect(sym.selection_line, `selection_line >= start_line for ${label}`).toBeGreaterThanOrEqual(sym.start_line);
      expect(sym.selection_line, `selection_line <= end_line for ${label}`).toBeLessThanOrEqual(sym.end_line);
      expect(sym.end_line, `end_line <= file.line_count (${lineCount}) for ${label}`).toBeLessThanOrEqual(lineCount);
      expect(sym.start_col, `start_col >= 1 for ${label}`).toBeGreaterThanOrEqual(1);
      expect(sym.end_col, `end_col >= 1 for ${label}`).toBeGreaterThanOrEqual(1);
      expect(sym.selection_col, `selection_col >= 1 for ${label}`).toBeGreaterThanOrEqual(1);
    }

    // 7. Optional span quality check
    if (options.minMultilineSpanRatio !== undefined) {
      const bodySymbols = symbols.filter((s) => BODY_SYMBOL_KINDS.has(s.kind));
      if (bodySymbols.length > 0) {
        const multilineCount = bodySymbols.filter((s) => s.end_line > s.start_line).length;
        const ratio = multilineCount / bodySymbols.length;
        expect(
          ratio,
          `multiline span ratio ${ratio.toFixed(3)} (${multilineCount}/${bodySymbols.length}) below ${options.minMultilineSpanRatio}`,
        ).toBeGreaterThanOrEqual(options.minMultilineSpanRatio);
      }
    }

    // 8. Source-slice sanity via LoreIndex
    const sourceSample = deterministicSample(symbols, maxSourceSample);
    for (const sym of sourceSample) {
      const slice = lore.source({ symbolId: sym.id });
      const label = `${sym.id} (${sym.name} in ${sym.file_path})`;
      expect(typeof slice.content, `source.content is string for ${label}`).toBe('string');
      expect(slice.content.length, `non-empty source slice for ${label}`).toBeGreaterThan(0);
      expect(slice.startLine, `source.startLine >= 1 for ${label}`).toBeGreaterThanOrEqual(1);
      expect(slice.endLine, `source.endLine >= startLine for ${label}`).toBeGreaterThanOrEqual(slice.startLine);
      expect(slice.endLine, `source.endLine <= totalLines for ${label}`).toBeLessThanOrEqual(slice.totalLines);
    }

    // 9. Query API smoke & storage parity
    const edgesCount = (db.prepare('SELECT COUNT(*) AS c FROM edges').get() as { c: number }).c;
    const overview = lore.overview();
    const status = lore.status();
    const listedFiles = lore.listFiles();
    const graph = lore.fileGraph();
    const listedImports = lore.listFileImports();

    expect(overview.files).toBe(files.length);
    expect(overview.scipIndexedFiles).toBe(scipIndexedCount);
    expect(overview.symbols).toBe(symbols.length);
    expect(overview.edges).toBe(edgesCount);

    expect(status.files).toBe(files.length);
    expect(status.scipIndexedFiles).toBe(scipIndexedCount);
    expect(status.symbols).toBe(symbols.length);
    expect(status.edges).toBe(edgesCount);
    expect(status.imports).toBe(imports.length);

    expect(listedFiles.length).toBe(files.length);
    expect(listedImports.length).toBe(imports.length);
    expect(Array.isArray(graph.edges)).toBe(true);
    expect(graph.externalEdgeCount).toBeGreaterThanOrEqual(0);

    if (symbols.length > 0) {
      const topSymbolName = overview.hubs[0]?.name || symbols.find((s) => s.name.trim().length > 0)?.name;
      if (topSymbolName) {
        const hits = lore.search({ query: topSymbolName });
        expect(hits.symbols.length, `search hit for top symbol "${topSymbolName}"`).toBeGreaterThan(0);
      }
    }
  } finally {
    db.close();
  }
}

/**
 * Compare two Lore SQLite databases for deterministic indexing output:
 * identical file paths, symbol IDs/records, edge count & tuples, and import count & tuples.
 */
export function assertDeterministicIndexSnapshot(dbPathA: string, dbPathB: string): void {
  const dbA = new Database(dbPathA, { readonly: true, fileMustExist: true });
  const dbB = new Database(dbPathB, { readonly: true, fileMustExist: true });
  try {
    const readFiles = (db: Database.Database): string[] =>
      (db.prepare('SELECT path FROM files ORDER BY path ASC').all() as Array<{ path: string }>).map((r) => r.path);

    const readSymbols = (db: Database.Database): Array<Record<string, unknown>> =>
      db.prepare(`
        SELECT id, scip_id, file_path, name, qualified_name, kind, parent_id,
               start_line, start_col, end_line, end_col, selection_line, selection_col, is_exported
        FROM symbols
        ORDER BY id ASC
      `).all() as Array<Record<string, unknown>>;

    const readEdges = (db: Database.Database): Array<Record<string, unknown>> =>
      db.prepare(`
        SELECT kind, source_id, source_file, target_id, target_name, target_scip_id, line, col, roles
        FROM edges
        ORDER BY source_file ASC, kind ASC, source_id ASC, target_id ASC, line ASC, col ASC, roles ASC
      `).all() as Array<Record<string, unknown>>;

    const readImports = (db: Database.Database): Array<Record<string, unknown>> =>
      db.prepare(`
        SELECT source_file, target_file, raw_specifier, external_package, line
        FROM file_imports
        ORDER BY source_file ASC, target_file ASC, raw_specifier ASC, external_package ASC, line ASC
      `).all() as Array<Record<string, unknown>>;

    expect(readFiles(dbB)).toEqual(readFiles(dbA));
    expect(readSymbols(dbB)).toEqual(readSymbols(dbA));
    expect(readEdges(dbB)).toEqual(readEdges(dbA));
    expect(readImports(dbB)).toEqual(readImports(dbA));
  } finally {
    dbA.close();
    dbB.close();
  }
}

/**
 * Run `indexCodebase` twice with identical options into separate databases under `workDir`
 * and verify identical summaries, symbol ID sets, edges, and imports.
 */
export async function assertDeterministicReindex(
  options: Omit<IndexOptions, 'dbPath'>,
  workDir: string,
): Promise<DeterministicReindexResult> {
  const dbPathA = join(workDir, 'determinism-run-1.db');
  const dbPathB = join(workDir, 'determinism-run-2.db');

  const first = await indexCodebase({ ...options, dbPath: dbPathA });
  const second = await indexCodebase({ ...options, dbPath: dbPathB });

  expect(second.files).toBe(first.files);
  expect(second.scipIndexedFiles).toBe(first.scipIndexedFiles);
  expect(second.symbols).toBe(first.symbols);
  expect(second.edges).toBe(first.edges);
  expect(second.imports).toBe(first.imports);

  assertDeterministicIndexSnapshot(dbPathA, dbPathB);
  return { first, second };
}
