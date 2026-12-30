import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect } from 'vitest';
import { indexCodebase, type IndexOptions, type IndexResult, type LoreIndex } from '../../src/index.js';

export interface IndexInvariantOptions {
  /**
   * Maximum number of evenly spaced symbols verified via `lore.source({ symbolId })`
   * and `lore.inspectSymbol({ id })` / `lore.relations(...)`. Defaults to 25.
   */
  maxSourceSample?: number;
  /**
   * Maximum number of evenly spaced files verified via `lore.inspectFile(path)`.
   * Defaults to 10.
   */
  maxFileInspectSample?: number;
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

interface DbSampleSymbolRow {
  id: string;
  file_path: string;
  name: string;
  start_line: number;
  end_line: number;
  selection_line: number;
  selection_col: number;
}

const VALID_EDGE_KINDS_SQL = "'call', 'reference', 'type_ref', 'implements', 'extends', 'overrides', 'import'";
const BODY_SYMBOL_KINDS_SQL = "'function', 'method', 'constructor', 'class', 'interface', 'struct', 'enum'";
const REQUIRED_META_KEYS = ['schema_version', 'lore_version', 'root_dir'] as const;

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
  expect(filePath.length, 'files.path must be non-empty').toBeGreaterThan(0);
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
 *
 * All structural, referential, and 1-based coordinate checks run exhaustively
 * in SQL over 100% of rows; API/source checks use deterministic stride sampling.
 */
export function assertIndexInvariants(
  dbPath: string,
  lore: LoreIndex,
  options: IndexInvariantOptions = {},
): void {
  const maxSourceSample = options.maxSourceSample ?? 25;
  const maxFileInspectSample = options.maxFileInspectSample ?? 10;

  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    // 1. SQLite structural integrity, foreign keys, and required metadata
    const integrityRows = db.pragma('integrity_check') as Array<{ integrity_check: string }>;
    expect(integrityRows.map((r) => r.integrity_check), 'PRAGMA integrity_check').toEqual(['ok']);

    const fkViolations = db.pragma('foreign_key_check') as Array<Record<string, unknown>>;
    expect(fkViolations, 'PRAGMA foreign_key_check').toEqual([]);

    const metaRows = db.prepare('SELECT key, value FROM meta').all() as Array<{ key: string; value: string }>;
    const metaMap = new Map(metaRows.map((r) => [r.key, r.value]));
    for (const key of REQUIRED_META_KEYS) {
      expect(metaMap.get(key)?.length ?? 0, `meta["${key}"] must be non-empty`).toBeGreaterThan(0);
    }

    // 2. Canonical repo-relative POSIX paths in `files` and valid `unit_id` references
    const files = db.prepare('SELECT path, line_count, scip_indexed FROM files ORDER BY path ASC').all() as DbFileRow[];
    const filePaths = new Set<string>();
    let scipIndexedCount = 0;
    for (const file of files) {
      assertCanonicalRepoRelativePosixPath(file.path);
      expect(file.line_count, `files.line_count >= 0 for "${file.path}"`).toBeGreaterThanOrEqual(0);
      filePaths.add(file.path);
      if (file.scip_indexed === 1) scipIndexedCount++;
    }

    const danglingFileUnits = db.prepare(`
      SELECT f.path, f.unit_id
      FROM files f
      LEFT JOIN units u ON u.id = f.unit_id
      WHERE f.unit_id IS NOT NULL AND u.id IS NULL
      LIMIT 10
    `).all();
    expect(danglingFileUnits, 'files.unit_id must reference units.id').toEqual([]);

    // 3. Exhaustive symbol referential integrity, non-empty identifiers, and acyclic `parent_id` chains
    const symbolsCount = (db.prepare('SELECT COUNT(*) AS c FROM symbols').get() as { c: number }).c;

    const missingSymbolFiles = db.prepare(`
      SELECT s.id, s.file_path
      FROM symbols s
      LEFT JOIN files f ON f.path = s.file_path
      WHERE f.path IS NULL
      LIMIT 10
    `).all();
    expect(missingSymbolFiles, 'symbols.file_path must reference files.path').toEqual([]);

    const emptySymbolFields = db.prepare(`
      SELECT id, scip_id, name
      FROM symbols
      WHERE id = '' OR scip_id = '' OR name = ''
      LIMIT 10
    `).all();
    expect(emptySymbolFields, 'symbols id/scip_id/name must be non-empty').toEqual([]);

    const missingParents = db.prepare(`
      SELECT s.id, s.parent_id
      FROM symbols s
      LEFT JOIN symbols p ON p.id = s.parent_id
      WHERE s.parent_id IS NOT NULL AND p.id IS NULL
      LIMIT 10
    `).all();
    expect(missingParents, 'symbols.parent_id must reference symbols.id').toEqual([]);

    const parentRows = db.prepare(
      'SELECT id, parent_id FROM symbols WHERE parent_id IS NOT NULL',
    ).all() as Array<{ id: string; parent_id: string }>;
    const parentById = new Map(parentRows.map((r) => [r.id, r.parent_id]));
    const verifiedAcyclic = new Set<string>();
    for (const { id, parent_id } of parentRows) {
      if (verifiedAcyclic.has(id)) continue;
      const chain = new Set<string>([id]);
      let cur: string | undefined = parent_id;
      while (cur !== undefined && !verifiedAcyclic.has(cur)) {
        expect(chain.has(cur), `cycle detected in symbols.parent_id chain at "${cur}"`).toBe(false);
        chain.add(cur);
        cur = parentById.get(cur);
      }
      for (const nodeId of chain) {
        verifiedAcyclic.add(nodeId);
      }
    }

    // 4. Exhaustive 1-based coordinate bounds across 100% of symbols
    const invalidSymbolCoords = db.prepare(`
      SELECT s.id, s.name, s.file_path,
             s.start_line, s.start_col, s.end_line, s.end_col,
             s.selection_line, s.selection_col, f.line_count
      FROM symbols s
      JOIN files f ON f.path = s.file_path
      WHERE s.start_line < 1
         OR s.end_line < s.start_line
         OR s.selection_line < s.start_line
         OR s.selection_line > s.end_line
         OR s.end_line > f.line_count
         OR (s.start_line = s.end_line AND s.end_col < s.start_col)
         OR s.start_col < 1
         OR s.end_col < 1
         OR s.selection_col < 1
      LIMIT 10
    `).all();
    expect(invalidSymbolCoords, '1-based symbol coordinate bounds').toEqual([]);

    // 5. Exhaustive `edges` referential, kind, and coordinate invariants
    const edgesCount = (db.prepare('SELECT COUNT(*) AS c FROM edges').get() as { c: number }).c;

    const missingEdgeFiles = db.prepare(`
      SELECT e.id, e.source_file
      FROM edges e
      LEFT JOIN files f ON f.path = e.source_file
      WHERE f.path IS NULL
      LIMIT 10
    `).all();
    expect(missingEdgeFiles, 'edges.source_file must reference files.path').toEqual([]);

    const missingEdgeSources = db.prepare(`
      SELECT e.id, e.source_id
      FROM edges e
      LEFT JOIN symbols s ON s.id = e.source_id
      WHERE e.source_id IS NOT NULL AND s.id IS NULL
      LIMIT 10
    `).all();
    expect(missingEdgeSources, 'edges.source_id must reference symbols.id').toEqual([]);

    const missingInternalEdgeTargets = db.prepare(`
      SELECT e.id, e.target_id, e.target_name
      FROM edges e
      LEFT JOIN symbols s ON s.id = e.target_id
      WHERE e.target_scip_id IS NULL AND s.id IS NULL
      LIMIT 10
    `).all();
    expect(missingInternalEdgeTargets, 'internal edges (target_scip_id IS NULL) must reference symbols.id').toEqual([]);

    const invalidExternalEdgeTargets = db.prepare(`
      SELECT id, target_id, target_scip_id
      FROM edges
      WHERE target_scip_id IS NOT NULL AND length(trim(target_scip_id)) = 0
      LIMIT 10
    `).all();
    expect(invalidExternalEdgeTargets, 'external edges must have non-empty target_scip_id').toEqual([]);

    const invalidEdgeKinds = db.prepare(`
      SELECT DISTINCT kind
      FROM edges
      WHERE kind NOT IN (${VALID_EDGE_KINDS_SQL})
      LIMIT 10
    `).all();
    expect(invalidEdgeKinds, 'edges.kind must be a valid EdgeKind').toEqual([]);

    const invalidEdgeCoords = db.prepare(`
      SELECT e.id, e.source_file, e.line, e.col, f.line_count
      FROM edges e
      JOIN files f ON f.path = e.source_file
      WHERE (e.line IS NOT NULL AND (e.line < 1 OR e.line > f.line_count))
         OR (e.col IS NOT NULL AND e.col < 1)
      LIMIT 10
    `).all();
    expect(invalidEdgeCoords, 'edges line/col bounds').toEqual([]);

    // 6. Exhaustive `file_imports` referential integrity and no self-imports
    const importsCount = (db.prepare('SELECT COUNT(*) AS c FROM file_imports').get() as { c: number }).c;

    const invalidImports = db.prepare(`
      SELECT fi.source_file, fi.target_file
      FROM file_imports fi
      LEFT JOIN files sf ON sf.path = fi.source_file
      LEFT JOIN files tf ON tf.path = fi.target_file
      WHERE sf.path IS NULL
         OR (fi.target_file IS NOT NULL AND tf.path IS NULL)
         OR fi.target_file = fi.source_file
      LIMIT 10
    `).all();
    expect(invalidImports, 'file_imports referential integrity and no self-imports').toEqual([]);

    // 7. FTS5 index synchronization
    const ftsCount = (db.prepare('SELECT COUNT(*) AS c FROM symbols_fts').get() as { c: number }).c;
    expect(ftsCount, 'symbols_fts row count must equal symbols row count').toBe(symbolsCount);

    const hasDocsize = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'symbols_fts_docsize'",
    ).get();
    if (hasDocsize !== undefined) {
      const docsizeCount = (db.prepare('SELECT COUNT(*) AS c FROM symbols_fts_docsize').get() as { c: number }).c;
      expect(docsizeCount, 'symbols_fts_docsize row count must equal symbols row count').toBe(symbolsCount);
    }

    // 8. Optional span quality check (exact SQL count over 100% of body-bearing symbols)
    if (options.minMultilineSpanRatio !== undefined) {
      const spanStats = db.prepare(`
        SELECT COUNT(*) AS total,
               SUM(CASE WHEN end_line > start_line THEN 1 ELSE 0 END) AS multiline
        FROM symbols
        WHERE kind IN (${BODY_SYMBOL_KINDS_SQL})
      `).get() as { total: number; multiline: number | null };
      if (spanStats.total > 0) {
        const multiline = spanStats.multiline ?? 0;
        const ratio = multiline / spanStats.total;
        expect(
          ratio,
          `multiline span ratio ${ratio.toFixed(3)} (${multiline}/${spanStats.total}) below ${options.minMultilineSpanRatio}`,
        ).toBeGreaterThanOrEqual(options.minMultilineSpanRatio);
      }
    }

    // 9. Source-slice, selection-column, inspectSymbol, relations, and inspectFile sanity via LoreIndex
    if (symbolsCount > 0 && maxSourceSample > 0) {
      const stride = Math.max(1, Math.floor(symbolsCount / maxSourceSample));
      const sampledSymbols = db.prepare(`
        SELECT id, file_path, name, start_line, end_line, selection_line, selection_col
        FROM (
          SELECT id, file_path, name, start_line, end_line, selection_line, selection_col,
                 ROW_NUMBER() OVER (ORDER BY id ASC) - 1 AS rn
          FROM symbols
        )
        WHERE rn % ? = 0
        LIMIT ?
      `).all(stride, maxSourceSample) as DbSampleSymbolRow[];

      for (const sym of sampledSymbols) {
        const label = `${sym.id} (${sym.name} in ${sym.file_path})`;
        const slice = lore.source({ symbolId: sym.id });
        expect(typeof slice.content, `source.content is string for ${label}`).toBe('string');
        expect(slice.content.length, `non-empty source slice for ${label}`).toBeGreaterThan(0);
        expect(slice.startLine, `source.startLine >= 1 for ${label}`).toBeGreaterThanOrEqual(1);
        expect(slice.endLine, `source.endLine >= startLine for ${label}`).toBeGreaterThanOrEqual(slice.startLine);
        expect(slice.endLine, `source.endLine <= totalLines for ${label}`).toBeLessThanOrEqual(slice.totalLines);

        // Verify selection_col falls within the actual UTF-16 length of the selection line
        const sliceLines = slice.content.split(/\r?\n/u);
        const selOffset = sym.selection_line - slice.startLine;
        if (selOffset >= 0 && selOffset < sliceLines.length) {
          const lineLen = sliceLines[selOffset]!.length;
          expect(
            sym.selection_col,
            `selection_col (${sym.selection_col}) <= line.length + 1 (${lineLen + 1}) for ${label}`,
          ).toBeLessThanOrEqual(lineLen + 1);
        }

        const inspected = lore.inspectSymbol({ id: sym.id });
        expect(inspected.symbol.id, `inspectSymbol id match for ${label}`).toBe(sym.id);
        expect(inspected.symbol.filePath, `inspectSymbol filePath match for ${label}`).toBe(sym.file_path);

        const rels = lore.relations({ symbol: { id: sym.id }, limit: 10 });
        expect(rels.anchor.type, `relations anchor type for ${label}`).toBe('symbol');
        if (rels.anchor.type === 'symbol') {
          expect(rels.anchor.symbol.id, `relations symbol id match for ${label}`).toBe(sym.id);
        }
      }
    }

    const fileSample = deterministicSample(files, maxFileInspectSample);
    for (const file of fileSample) {
      const inspected = lore.inspectFile(file.path);
      expect(inspected.file.path).toBe(file.path);
      expect(inspected.file.lineCount).toBe(file.line_count);
    }

    // 10. Query API smoke & storage parity
    const externalEdgeCount = (db.prepare(`
      SELECT COUNT(*) AS c
      FROM edges e
      LEFT JOIN symbols tgt ON tgt.id = e.target_id
      WHERE tgt.id IS NULL
    `).get() as { c: number }).c;

    const overview = lore.overview();
    const status = lore.status();
    const listedFiles = lore.listFiles();
    const graph = lore.fileGraph();
    const listedImports = lore.listFileImports();

    expect(overview.files).toBe(files.length);
    expect(overview.scipIndexedFiles).toBe(scipIndexedCount);
    expect(overview.symbols).toBe(symbolsCount);
    expect(overview.edges).toBe(edgesCount);

    expect(status.files).toBe(files.length);
    expect(status.scipIndexedFiles).toBe(scipIndexedCount);
    expect(status.symbols).toBe(symbolsCount);
    expect(status.edges).toBe(edgesCount);
    expect(status.imports).toBe(importsCount);

    expect(listedFiles.length).toBe(files.length);
    expect(listedImports.length).toBe(importsCount);
    expect(graph.externalEdgeCount).toBe(externalEdgeCount);
    for (const edge of graph.edges) {
      expect(filePaths.has(edge.sourceFile), `fileGraph sourceFile "${edge.sourceFile}" in files`).toBe(true);
      expect(filePaths.has(edge.targetFile), `fileGraph targetFile "${edge.targetFile}" in files`).toBe(true);
      expect(edge.sourceFile, `fileGraph cross-file edge in "${edge.sourceFile}"`).not.toBe(edge.targetFile);
      expect(edge.weight).toBeGreaterThan(0);
    }

    if (symbolsCount > 0) {
      const firstNamed = (db.prepare(
        "SELECT name FROM symbols WHERE length(trim(name)) > 0 ORDER BY id ASC LIMIT 1",
      ).get() as { name: string } | undefined)?.name;
      const topSymbolName = overview.hubs[0]?.name || firstNamed;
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
 * identical units, files, full symbol records, edge tuples, and import tuples.
 */
export function assertDeterministicIndexSnapshot(dbPathA: string, dbPathB: string): void {
  const dbA = new Database(dbPathA, { readonly: true, fileMustExist: true });
  const dbB = new Database(dbPathB, { readonly: true, fileMustExist: true });
  try {
    const readUnits = (db: Database.Database): Array<Record<string, unknown>> =>
      db.prepare(`
        SELECT id, root_path, ecosystem, manifest_path, manifest_hash, indexer, status, error
        FROM units
        ORDER BY id ASC
      `).all() as Array<Record<string, unknown>>;

    const readFiles = (db: Database.Database): Array<Record<string, unknown>> =>
      db.prepare(`
        SELECT path, language, unit_id, hash, size_bytes, line_count, scip_indexed
        FROM files
        ORDER BY path ASC
      `).all() as Array<Record<string, unknown>>;

    const readSymbols = (db: Database.Database): Array<Record<string, unknown>> =>
      db.prepare(`
        SELECT id, scip_id, file_path, name, qualified_name, tokens, kind, parent_id,
               start_line, start_col, end_line, end_col, selection_line, selection_col,
               signature, documentation, is_exported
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

    const readCommunities = (db: Database.Database): Array<Record<string, unknown>> =>
      db.prepare(`
        SELECT id, parent_id, level, label, kind, hub_symbols_json, sample_files_json,
               symbol_count, file_count, total_lines, has_children
        FROM communities
        ORDER BY id ASC
      `).all() as Array<Record<string, unknown>>;

    const readCommunityMembers = (db: Database.Database): Array<Record<string, unknown>> =>
      db.prepare(`
        SELECT community_id, symbol_id, file_path
        FROM community_members
        ORDER BY community_id ASC, file_path ASC, symbol_id ASC
      `).all() as Array<Record<string, unknown>>;

    const readCommunityEdges = (db: Database.Database): Array<Record<string, unknown>> =>
      db.prepare(`
        SELECT parent_id, from_id, to_id, weight
        FROM community_edges
        ORDER BY parent_id ASC, from_id ASC, to_id ASC
      `).all() as Array<Record<string, unknown>>;

    expect(readUnits(dbB)).toEqual(readUnits(dbA));
    expect(readFiles(dbB)).toEqual(readFiles(dbA));
    expect(readSymbols(dbB)).toEqual(readSymbols(dbA));
    expect(readEdges(dbB)).toEqual(readEdges(dbA));
    expect(readImports(dbB)).toEqual(readImports(dbA));
    expect(readCommunities(dbB)).toEqual(readCommunities(dbA));
    expect(readCommunityMembers(dbB)).toEqual(readCommunityMembers(dbA));
    expect(readCommunityEdges(dbB)).toEqual(readCommunityEdges(dbA));
  } finally {
    dbA.close();
    dbB.close();
  }
}

/**
 * Run `indexCodebase` twice with identical options into separate databases under `workDir`
 * and verify identical summaries, units, files, symbol records, edges, and imports.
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
