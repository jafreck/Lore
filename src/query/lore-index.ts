/**
 * @module query/lore-index
 *
 * Synchronous, read-only query interface over a Lore SQLite database.
 * Exposes crisp operations: overview, listFiles, listFileImports, fileGraph,
 * communityGraph, resolveCommunity, search, inspectSymbol, inspectFile,
 * relations, trace, source, plus status() and close().
 */

import * as fs from 'node:fs';
import { resolve } from 'node:path';
import { getMeta, LORE_SCHEMA_VERSION, openReadOnlyDb, type Database } from '../db/schema.js';
import { buildFtsMatchQuery, buildSplitFtsMatchQuery } from '../db/tokenize.js';
import {
  FileNotFoundError,
  SymbolNotFoundError,
  type CommunityGraphOptions,
  type CommunityGraphResult,
  type CommunityResolution,
  type ResolveCommunityOptions,
  type EdgeKind,
  type EdgeRecord,
  type FileGraphEdge,
  type FileGraphOptions,
  type FileGraphResult,
  type FileImportRecord,
  type FileInspection,
  type FileRecord,
  type InspectSymbolOptions,
  type ListFileImportsOptions,
  type ListFilesOptions,
  type OverviewOptions,
  type OverviewResult,
  type RelationsOptions,
  type RelationsResult,
  type SearchOptions,
  type SearchResult,
  type SourceOptions,
  type SourceResult,
  type StatusResult,
  type SymbolCandidate,
  type SymbolInspection,
  type SymbolRecord,
  type SymbolRef,
  type TraceOptions,
  type TraceResult,
  type TraceStep,
} from '../types.js';
import { queryCommunityGraph, queryResolveCommunity } from './communities.js';
import {
  escapeLikePattern,
  mapEdge,
  mapFile,
  mapImport,
  mapSymbol,
  mapUnit,
  normalizePathPrefix,
  resolveFileMetadata,
  resolveFilePath,
  resolveFileRow,
  resolveSymbol,
  toCandidate,
  type DbEdgeJoinRow,
  type DbFileRow,
  type DbImportRow,
  type DbSymbolRow,
  type DbUnitRow,
} from './selector.js';
import { edgeDedupeKey, expandCallTree, findShortestPath, walkFrontiers, type CallStepEdge } from './traversal.js';

const EDGE_SELECT = `
  SELECT e.kind, e.source_id, src.qualified_name AS source_name, e.source_file,
         e.target_id, COALESCE(tgt.qualified_name, e.target_name) AS target_name,
         tgt.file_path AS target_file, e.target_scip_id,
         CASE WHEN tgt.id IS NULL THEN 1 ELSE 0 END AS target_is_external,
         e.line, e.col, e.roles
  FROM edges e
  LEFT JOIN symbols src ON src.id = e.source_id
  LEFT JOIN symbols tgt ON tgt.id = e.target_id
`;

/** @internal */
export interface DbFileIdentity {
  readonly dev: number;
  readonly ino: number;
  readonly mtimeMs: number;
  readonly size: number;
}

function readDbFileIdentity(dbPath: string): DbFileIdentity | null {
  try {
    const stat = fs.statSync(dbPath);
    return {
      dev: stat.dev,
      ino: stat.ino,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
    };
  } catch {
    return null;
  }
}

function sameDbFileIdentity(a: DbFileIdentity | null, b: DbFileIdentity): boolean {
  return (
    a !== null
    && a.dev === b.dev
    && a.ino === b.ino
    && a.mtimeMs === b.mtimeMs
    && a.size === b.size
  );
}

/**
 * Open an existing Lore database in strict read-only mode.
 *
 * On POSIX systems, queries automatically detect and reopen the database when
 * an atomic rename replaces the file on disk while the handle is open (Windows
 * prevents renaming over open file handles).
 */
export function openLore(dbPath: string): LoreIndex {
  const resolvedPath = resolve(dbPath);
  const identity = readDbFileIdentity(resolvedPath);
  const db = openReadOnlyDb(resolvedPath);
  try {
    return new LoreIndex(db, resolvedPath, identity);
  } catch (error) {
    db.close();
    throw error;
  }
}

export class LoreIndex {
  private db: Database.Database;
  private rootDir: string | null;
  private readonly dbPath: string | null;
  private dbIdentity: DbFileIdentity | null;
  private closed = false;

  constructor(db: Database.Database, dbPath?: string, /** @internal */ initialIdentity?: DbFileIdentity | null) {
    this.db = db;
    this.dbPath = dbPath !== undefined ? resolve(dbPath) : null;
    this.dbIdentity = initialIdentity !== undefined
      ? initialIdentity
      : (this.dbPath !== null ? readDbFileIdentity(this.dbPath) : null);
    this.rootDir = getMeta(db, 'root_dir');
  }

  /** High-level map of the indexed codebase: languages, units, directories, and top hub symbols. */
  overview(options: OverviewOptions = {}): OverviewResult {
    this.ensureFreshDb();
    const maxHubs = clampMin(options.maxHubs, 15, 1);
    const maxDirs = clampMin(options.maxDirectories, 20, 1);
    const fileFilters: string[] = [];
    const fileParams: unknown[] = [];

    if (options.language) {
      fileFilters.push('f.language = ?');
      fileParams.push(options.language);
    }
    if (options.unit) {
      fileFilters.push('f.unit_id = ?');
      fileParams.push(options.unit);
    }
    const fileWhere = fileFilters.length > 0 ? `WHERE ${fileFilters.join(' AND ')}` : '';

    const edgeCount = (this.db.prepare(`
      SELECT COUNT(*) AS c FROM edges e
      JOIN files f ON f.path = e.source_file ${fileWhere}
    `).get(...fileParams) as { c: number }).c;

    const langRows = this.db.prepare(`
      SELECT f.language,
             COUNT(*) AS files,
             COALESCE(SUM(CASE WHEN f.scip_indexed = 1 THEN 1 ELSE 0 END), 0) AS scip_files,
             COALESCE(SUM(sc.sym_count), 0) AS symbols
      FROM files f
      LEFT JOIN (SELECT file_path, COUNT(*) AS sym_count FROM symbols GROUP BY file_path) sc
        ON sc.file_path = f.path
      ${fileWhere}
      GROUP BY f.language
      ORDER BY files DESC, f.language ASC
    `).all(...fileParams) as Array<{
      language: string;
      files: number;
      scip_files: number;
      symbols: number;
    }>;

    let totalFiles = 0;
    let scipIndexedFiles = 0;
    let symbolCount = 0;
    const languages = langRows.map((row) => {
      totalFiles += row.files;
      scipIndexedFiles += row.scip_files;
      symbolCount += row.symbols;
      return {
        language: row.language,
        files: row.files,
        scipIndexedFiles: row.scip_files,
        symbols: row.symbols,
      };
    });

    const unitClauses: string[] = [];
    const unitParams: unknown[] = [];
    if (options.unit) {
      unitClauses.push('u.id = ?');
      unitParams.push(options.unit);
    }
    if (options.language) {
      unitClauses.push('EXISTS (SELECT 1 FROM files f WHERE f.unit_id = u.id AND f.language = ?)');
      unitParams.push(options.language);
    }
    const unitWhere = unitClauses.length > 0 ? `WHERE ${unitClauses.join(' AND ')}` : '';
    const unitRows = this.db.prepare(
      `SELECT u.* FROM units u ${unitWhere} ORDER BY u.id`,
    ).all(...unitParams) as DbUnitRow[];

    // Group files by directory at explicit or auto-selected nesting depth
    const dirRows = this.db.prepare(`
      SELECT f.path, COALESCE(sc.sym_count, 0) AS sym_count
      FROM files f
      LEFT JOIN (SELECT file_path, COUNT(*) AS sym_count FROM symbols GROUP BY file_path) sc
        ON sc.file_path = f.path
      ${fileWhere}
    `).all(...fileParams) as Array<{ path: string; sym_count: number }>;

    const depth = resolveDirectoryDepth(dirRows, options.directoryDepth);
    const dirMap = new Map<string, { files: number; symbols: number }>();
    for (const row of dirRows) {
      const dir = bucketDirectory(row.path, depth);
      const entry = dirMap.get(dir) ?? { files: 0, symbols: 0 };
      entry.files++;
      entry.symbols += row.sym_count;
      dirMap.set(dir, entry);
    }
    const directories = [...dirMap.entries()]
      .map(([directory, stats]) => ({ directory, ...stats }))
      .sort((a, b) => b.symbols - a.symbols || b.files - a.files || a.directory.localeCompare(b.directory))
      .slice(0, maxDirs);

    const hubs = (this.db.prepare(`
      SELECT s.id, s.name, s.qualified_name, s.kind, s.file_path, s.selection_line,
             COUNT(e.id) AS incoming_count
      FROM symbols s
      JOIN files f ON f.path = s.file_path
      JOIN edges e ON e.target_id = s.id
      ${fileWhere}
      GROUP BY s.id
      ORDER BY incoming_count DESC, s.qualified_name ASC
      LIMIT ?
    `).all(...fileParams, maxHubs) as Array<{
      id: string;
      name: string;
      qualified_name: string;
      kind: string;
      file_path: string;
      selection_line: number;
      incoming_count: number;
    }>).map((row) => ({
      id: row.id,
      name: row.name,
      qualifiedName: row.qualified_name,
      kind: row.kind,
      filePath: row.file_path,
      line: row.selection_line,
      incomingCount: row.incoming_count,
    }));

    const coveragePercent = totalFiles > 0 ? Math.round((scipIndexedFiles / totalFiles) * 1000) / 10 : 0;

    return {
      rootDir: this.rootDir ?? '',
      indexedAt: getMeta(this.db, 'indexed_at') ?? '',
      files: totalFiles,
      scipIndexedFiles,
      coveragePercent,
      symbols: symbolCount,
      edges: edgeCount,
      languages,
      units: unitRows.map(mapUnit),
      directories,
      hubs,
    };
  }

  /** List all indexed files matching optional filters in deterministic `path ASC` order. */
  listFiles(options: ListFilesOptions = {}): FileRecord[] {
    this.ensureFreshDb();
    const pathFilter = options.pathPrefix ? normalizePathPrefix(options.pathPrefix, this.rootDir) : undefined;
    const activePathFilter = pathFilter && pathFilter.prefix ? pathFilter : undefined;
    return this.queryFiles({
      language: options.language,
      unit: options.unit,
      pathFilter: activePathFilter,
      limit: Number.POSITIVE_INFINITY,
    });
  }

  /**
   * List deduplicated file-level import records from `file_imports` in deterministic
   * `(sourceFile, targetFile, rawSpecifier, line)` order without scanning `edges` or `files.source`.
   */
  listFileImports(options: ListFileImportsOptions = {}): FileImportRecord[] {
    this.ensureFreshDb();
    const includeExternal = options.includeExternal ?? true;
    const pathFilter = options.pathPrefix ? normalizePathPrefix(options.pathPrefix, this.rootDir) : undefined;
    const activePathFilter = pathFilter && pathFilter.prefix ? pathFilter : undefined;

    const needsFileJoin = Boolean(options.language || options.unit);
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (!includeExternal) {
      clauses.push('fi.target_file IS NOT NULL');
    }
    if (options.language) {
      clauses.push('f.language = ?');
      params.push(options.language);
    }
    if (options.unit) {
      clauses.push('f.unit_id = ?');
      params.push(options.unit);
    }
    if (activePathFilter) {
      addPathPrefixFilter(needsFileJoin ? 'f.path' : 'fi.source_file', activePathFilter, clauses, params);
    }

    const joinSql = needsFileJoin ? 'JOIN files f ON f.path = fi.source_file' : '';
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`
      SELECT fi.source_file, fi.target_file, fi.raw_specifier, fi.external_package, fi.line
      FROM file_imports fi
      ${joinSql}
      ${whereSql}
      ORDER BY fi.source_file ASC, fi.target_file ASC, fi.raw_specifier ASC, fi.line ASC, fi.external_package ASC
    `).all(...params) as DbImportRow[];
    return rows.map(mapImport);
  }

  /**
   * Bulk-aggregate the repository file-to-file dependency graph directly in SQLite.
   *
   * Returns deduplicated `(sourceFile, targetFile)` edges with total `weight` and
   * per-`EdgeKind` counts in deterministic `(sourceFile ASC, targetFile ASC)` order,
   * plus `externalEdgeCount` for excluded edges targeting symbols outside the index.
   * Never loads `files.source`.
   */
  fileGraph(options: FileGraphOptions = {}): FileGraphResult {
    this.ensureFreshDb();
    const scope = options.scope ?? 'outgoing';
    const includeSameFile = options.includeSameFile ?? false;
    const kinds = options.kinds && options.kinds.length > 0
      ? [...new Set(options.kinds)]
      : undefined;
    const pathFilter = options.pathPrefix ? normalizePathPrefix(options.pathPrefix, this.rootDir) : undefined;
    const activePathFilter = pathFilter && pathFilter.prefix ? pathFilter : undefined;

    const needsFileJoin = Boolean(options.language || options.unit);
    const hasFileFilter = needsFileJoin || activePathFilter !== undefined;

    const buildEndpointFilter = (
      pathCol: string,
      fileAlias: string,
    ): { sql: string; params: unknown[] } => {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (options.language) {
        clauses.push(`${fileAlias}.language = ?`);
        params.push(options.language);
      }
      if (options.unit) {
        clauses.push(`${fileAlias}.unit_id = ?`);
        params.push(options.unit);
      }
      if (activePathFilter) {
        addPathPrefixFilter(pathCol, activePathFilter, clauses, params);
      }
      return { sql: clauses.join(' AND '), params };
    };

    const srcPathCol = needsFileJoin ? 'sf.path' : 'e.source_file';
    const tgtPathCol = needsFileJoin ? 'tf.path' : 'tgt.file_path';
    const kindClause = kinds ? `e.kind IN (${kinds.map(() => '?').join(', ')})` : null;

    let sql: string;
    const params: unknown[] = [];

    if (hasFileFilter && scope === 'touching') {
      // Split into two strictly disjoint indexed branches (matching-source edges vs.
      // strictly incoming boundary edges from non-matching sources) so SQLite uses
      // B-tree index lookups on both sides instead of full-scanning `files` or `edges`.
      const srcFilter = buildEndpointFilter(srcPathCol, 'sf');
      const tgtFilter = buildEndpointFilter(tgtPathCol, 'tf');

      const outClauses: string[] = [];
      if (kindClause) {
        outClauses.push(kindClause);
        params.push(...kinds!);
      }
      outClauses.push(`(${srcFilter.sql})`);
      params.push(...srcFilter.params);
      if (!includeSameFile) {
        outClauses.push('(tgt.id IS NULL OR e.source_file != tgt.file_path)');
      }

      const inClauses: string[] = [];
      if (kindClause) {
        inClauses.push(kindClause);
        params.push(...kinds!);
      }
      inClauses.push(`(${tgtFilter.sql})`);
      params.push(...tgtFilter.params);
      // COALESCE(..., 0) = 0 handles SQL three-valued NULLs (e.g. sf.unit_id IS NULL)
      // so every non-matching source file enters the incoming branch exactly once.
      inClauses.push(`COALESCE((${srcFilter.sql}), 0) = 0`);
      params.push(...srcFilter.params);

      const outFrom = needsFileJoin
        ? `FROM files sf
      JOIN edges e ON e.source_file = sf.path
      LEFT JOIN symbols tgt ON tgt.id = e.target_id`
        : `FROM edges e
      LEFT JOIN symbols tgt ON tgt.id = e.target_id`;

      const inFrom = needsFileJoin
        ? `FROM files tf
      JOIN symbols tgt ON tgt.file_path = tf.path
      JOIN edges e ON e.target_id = tgt.id
      JOIN files sf ON sf.path = e.source_file`
        : `FROM symbols tgt
      JOIN edges e ON e.target_id = tgt.id`;

      sql = `
      SELECT e.source_file AS source_file,
             tgt.file_path AS target_file,
             e.kind AS kind,
             COUNT(*) AS cnt
      ${outFrom}
      WHERE ${outClauses.join(' AND ')}
      GROUP BY e.source_file, tgt.file_path, e.kind
      UNION ALL
      SELECT e.source_file AS source_file,
             tgt.file_path AS target_file,
             e.kind AS kind,
             COUNT(*) AS cnt
      ${inFrom}
      WHERE ${inClauses.join(' AND ')}
      GROUP BY e.source_file, tgt.file_path, e.kind
      ORDER BY source_file ASC, target_file ASC, kind ASC
    `;
    } else {
      const joins: string[] = [];
      if (needsFileJoin) {
        joins.push('JOIN files sf ON sf.path = e.source_file');
      }
      joins.push('LEFT JOIN symbols tgt ON tgt.id = e.target_id');
      if (needsFileJoin && scope === 'internal') {
        joins.push('LEFT JOIN files tf ON tf.path = tgt.file_path');
      }

      const whereClauses: string[] = [];
      if (kindClause) {
        whereClauses.push(kindClause);
        params.push(...kinds!);
      }

      if (hasFileFilter) {
        const srcFilter = buildEndpointFilter(srcPathCol, 'sf');
        whereClauses.push(`(${srcFilter.sql})`);
        params.push(...srcFilter.params);
        if (scope === 'internal') {
          const tgtFilter = buildEndpointFilter(tgtPathCol, 'tf');
          whereClauses.push(`(tgt.id IS NULL OR (${tgtFilter.sql}))`);
          params.push(...tgtFilter.params);
        }
      }

      if (!includeSameFile) {
        whereClauses.push('(tgt.id IS NULL OR e.source_file != tgt.file_path)');
      }

      const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
      sql = `
      SELECT e.source_file AS source_file,
             tgt.file_path AS target_file,
             e.kind AS kind,
             COUNT(*) AS cnt
      FROM edges e
      ${joins.join('\n      ')}
      ${whereSql}
      GROUP BY e.source_file, tgt.file_path, e.kind
      ORDER BY e.source_file ASC, tgt.file_path ASC, e.kind ASC
    `;
    }

    const stmt = this.db.prepare(sql);

    const edges: FileGraphEdge[] = [];
    let current: FileGraphEdge | null = null;
    let externalEdgeCount = 0;

    for (const row of stmt.iterate(...params) as IterableIterator<{
      source_file: string;
      target_file: string | null;
      kind: EdgeKind;
      cnt: number;
    }>) {
      if (row.target_file === null) {
        externalEdgeCount += row.cnt;
        continue;
      }
      if (current && current.sourceFile === row.source_file && current.targetFile === row.target_file) {
        current.weight += row.cnt;
        current.kinds[row.kind] = row.cnt;
      } else {
        current = {
          sourceFile: row.source_file,
          targetFile: row.target_file,
          weight: row.cnt,
          kinds: { [row.kind]: row.cnt },
        };
        edges.push(current);
      }
    }

    return { edges, externalEdgeCount };
  }

  communityGraph(options: CommunityGraphOptions = {}): CommunityGraphResult {
    this.ensureFreshDb();
    return queryCommunityGraph(this.db, options);
  }

  resolveCommunity(communityId: string, options: ResolveCommunityOptions = {}): CommunityResolution {
    this.ensureFreshDb();
    return queryResolveCommunity(this.db, communityId, options);
  }

  /** Deterministic search across symbols (exact + FTS5 BM25 with identifier splitting) and/or files. */
  search(options: SearchOptions): SearchResult {
    this.ensureFreshDb();
    const query = options.query.trim();
    const target = options.target ?? 'symbols';
    const limit = resolveLimit(options.limit, 20);
    const pathFilter = options.pathPrefix ? normalizePathPrefix(options.pathPrefix, this.rootDir) : undefined;
    const activePathFilter = pathFilter && pathFilter.prefix ? pathFilter : undefined;

    const symbols = target === 'files' ? [] : this.searchSymbols(query, {
      kind: options.kind,
      language: options.language,
      unit: options.unit,
      pathFilter: activePathFilter,
      exportedOnly: options.exportedOnly,
      limit,
    });

    const files = target === 'symbols' ? [] : this.queryFiles({
      query,
      language: options.language,
      unit: options.unit,
      pathFilter: activePathFilter,
      limit,
    });

    return { symbols, files };
  }

  /** Deep dive into a single symbol: definition, signature, docs, parent/children, direct edge summary, and optional source. */
  inspectSymbol(ref: SymbolRef, options: InspectSymbolOptions = {}): SymbolInspection {
    this.ensureFreshDb();
    const symbol = resolveSymbol(this.db, ref, this.rootDir);
    const maxPreview = clampMin(options.maxPreview, 10, 0);

    let parent: SymbolCandidate | null = null;
    if (symbol.parentId) {
      const parentRow = this.db.prepare('SELECT * FROM symbols WHERE id = ?').get(symbol.parentId) as DbSymbolRow | undefined;
      if (parentRow) parent = toCandidate(mapSymbol(parentRow));
    }

    const children = (this.db.prepare(
      'SELECT * FROM symbols WHERE parent_id = ? ORDER BY selection_line ASC, name ASC',
    ).all(symbol.id) as DbSymbolRow[]).map((r) => toCandidate(mapSymbol(r)));

    const loadEdgeKindCounts = (col: 'target_id' | 'source_id'): Map<string, number> => {
      const rows = this.db.prepare(
        `SELECT kind, COUNT(*) AS c FROM edges WHERE ${col} = ? GROUP BY kind`,
      ).all(symbol.id) as Array<{ kind: string; c: number }>;
      const map = new Map<string, number>();
      for (const row of rows) map.set(row.kind, row.c);
      return map;
    };

    const previewBy = (dir: 'in' | 'out', kinds: readonly EdgeKind[]): EdgeRecord[] => {
      if (maxPreview === 0) return [];
      const placeholders = kinds.map(() => '?').join(', ');
      const col = dir === 'in' ? 'e.target_id' : 'e.source_id';
      const rows = this.db.prepare(`
        ${EDGE_SELECT}
        WHERE ${col} = ? AND e.kind IN (${placeholders})
        ORDER BY e.source_file ASC, e.line ASC, e.col ASC
        LIMIT ?
      `).all(symbol.id, ...kinds, maxPreview) as DbEdgeJoinRow[];
      return rows.map((r) => mapEdge(r));
    };

    const inCounts = loadEdgeKindCounts('target_id');
    const outCounts = loadEdgeKindCounts('source_id');
    const counts = {
      callers: inCounts.get('call') ?? 0,
      callees: outCounts.get('call') ?? 0,
      references: inCounts.get('reference') ?? 0,
      implementations: (inCounts.get('implements') ?? 0) + (inCounts.get('extends') ?? 0) + (inCounts.get('overrides') ?? 0),
      supertypes: (outCounts.get('implements') ?? 0) + (outCounts.get('extends') ?? 0) + (outCounts.get('overrides') ?? 0),
      typeUsers: inCounts.get('type_ref') ?? 0,
      typeDeps: outCounts.get('type_ref') ?? 0,
    };

    const preview = {
      callers: previewBy('in', ['call']),
      callees: previewBy('out', ['call']),
      implementations: previewBy('in', ['implements', 'extends', 'overrides']),
      supertypes: previewBy('out', ['implements', 'extends', 'overrides']),
    };

    const result: SymbolInspection = { symbol, parent, children, counts, preview };
    if (options.includeSource) {
      result.source = this.sourceForSymbol(symbol);
    }
    return result;
  }

  /** Inspect a single file: metadata, imports, importers, and symbol outline. */
  inspectFile(inputPath: string): FileInspection {
    this.ensureFreshDb();
    const fileRow = resolveFileMetadata(this.db, inputPath, this.rootDir);
    const imports = (this.db.prepare(
      'SELECT source_file, target_file, raw_specifier, external_package, line FROM file_imports WHERE source_file = ? ORDER BY line ASC, raw_specifier ASC',
    ).all(fileRow.path) as DbImportRow[]).map(mapImport);

    const importers = (this.db.prepare(
      'SELECT source_file, target_file, raw_specifier, external_package, line FROM file_imports WHERE target_file = ? ORDER BY source_file ASC, line ASC',
    ).all(fileRow.path) as DbImportRow[]).map(mapImport);

    const symbols = (this.db.prepare(
      'SELECT * FROM symbols WHERE file_path = ? ORDER BY selection_line ASC, selection_col ASC',
    ).all(fileRow.path) as DbSymbolRow[]).map(mapSymbol);

    return {
      file: mapFile(fileRow),
      imports,
      importers,
      symbols,
    };
  }

  /** Query and multi-hop traverse relationships for a symbol or file. */
  relations(options: RelationsOptions): RelationsResult {
    this.ensureFreshDb();
    const direction = options.direction ?? 'incoming';
    const depth = clampMin(options.depth, 1, 1);
    const limit = resolveLimit(options.limit, 200);
    const includeExternal = options.includeExternal ?? false;
    const kinds = options.kinds && options.kinds.length > 0 ? options.kinds : undefined;

    if (options.file && !options.symbol) {
      return this.fileRelations(options.file, direction, kinds, depth, includeExternal, limit);
    }
    if (!options.symbol) {
      throw new SymbolNotFoundError('Either `symbol` or `file` must be provided to relations()');
    }

    const sym = resolveSymbol(this.db, options.symbol, this.rootDir);
    const anchor = { type: 'symbol' as const, symbol: toCandidate(sym) };

    const fetchDir = (nodeId: string, dir: 'incoming' | 'outgoing', remaining: number): EdgeRecord[] => {
      const clauses = [dir === 'incoming' ? 'e.target_id = ?' : 'e.source_id = ?'];
      const params: unknown[] = [nodeId];
      if (!includeExternal) clauses.push('tgt.id IS NOT NULL');
      if (kinds) {
        clauses.push(`e.kind IN (${kinds.map(() => '?').join(', ')})`);
        params.push(...kinds);
      }
      const { clause: limitClause, params: limitParams } = limitSql(remaining);
      const rows = this.db.prepare(`
        ${EDGE_SELECT}
        WHERE ${clauses.join(' AND ')}
        ORDER BY e.source_file ASC, e.line ASC, e.col ASC
        ${limitClause}
      `).all(...params, ...limitParams) as DbEdgeJoinRow[];
      return rows.map((r) => mapEdge(r));
    };

    if (direction === 'both') {
      const half = Number.isFinite(limit) ? Math.ceil(limit / 2) : Number.POSITIVE_INFINITY;
      let inc = walkFrontiers(sym.id, depth, half, (id, rem) => fetchDir(id, 'incoming', rem), (e) => e.sourceId);
      const outLimit = Number.isFinite(limit) ? limit - inc.edges.length : Number.POSITIVE_INFINITY;
      const out = walkFrontiers(sym.id, depth, outLimit, (id, rem) => fetchDir(id, 'outgoing', rem), (e) => e.targetIsExternal ? null : e.targetId);
      if (inc.truncated && inc.edges.length + out.edges.length < limit) {
        inc = walkFrontiers(sym.id, depth, limit - out.edges.length, (id, rem) => fetchDir(id, 'incoming', rem), (e) => e.sourceId);
      }
      return {
        anchor,
        direction,
        depthUsed: Math.max(inc.depthUsed, out.depthUsed),
        edges: dedupeEdges([...inc.edges, ...out.edges]),
        truncated: inc.truncated || out.truncated,
      };
    }

    const res = walkFrontiers(
      sym.id,
      depth,
      limit,
      (id, rem) => fetchDir(id, direction, rem),
      (e) => (direction === 'incoming' ? e.sourceId : (e.targetIsExternal ? null : e.targetId)),
    );
    return {
      anchor,
      direction,
      depthUsed: res.depthUsed,
      edges: res.edges,
      truncated: res.truncated,
    };
  }

  /** Find shortest call path between `from` and `to`, or expand a bounded call tree from `from`. */
  trace(options: TraceOptions): TraceResult {
    this.ensureFreshDb();
    const fromSym = resolveSymbol(this.db, options.from, this.rootDir);
    const maxDepth = clampMin(options.maxDepth, 5, 1);
    const maxNodes = clampMin(options.maxNodes, 50, 1);
    const includeSource = options.includeSource ?? false;
    const maxSourceLines = clampMin(options.maxSourceLines, 40, 1);

    const calleeStmt = this.db.prepare(`
      SELECT e.target_id, MIN(e.line) AS call_line, e.source_file AS call_file
      FROM edges e
      JOIN symbols tgt ON tgt.id = e.target_id
      WHERE e.source_id = ? AND e.kind = 'call'
      GROUP BY e.target_id
      ORDER BY call_line ASC, e.target_id ASC
    `);
    const getCallees = (symbolId: string): CallStepEdge[] =>
      (calleeStmt.all(symbolId) as Array<{ target_id: string; call_line: number | null; call_file: string | null }>)
        .map((r) => ({ targetId: r.target_id, callLine: r.call_line, callFile: r.call_file }));

    const buildSteps = (nodes: ReadonlyArray<{ symbolId: string; depth: number; callLine: number | null; callFile: string | null }>): TraceStep[] => {
      const symStmt = this.db.prepare('SELECT * FROM symbols WHERE id = ?');
      const sourceLineCache = new Map<string, { lines: string[]; totalLines: number }>();
      const readCachedStepSource = (filePath: string, startLine: number, endLine: number): string => {
        let cached = sourceLineCache.get(filePath);
        if (!cached) {
          const fileRow = resolveFileRow(this.db, filePath, this.rootDir);
          cached = splitFileLines(fileRow.source ?? '', fileRow.line_count);
          sourceLineCache.set(filePath, cached);
        }
        if (cached.totalLines === 0) return '';
        const clampedStart = Math.max(1, Math.min(cached.totalLines, Math.trunc(startLine)));
        const clampedEnd = Math.max(clampedStart, Math.min(cached.totalLines, Math.trunc(endLine)));
        return cached.lines.slice(clampedStart - 1, clampedEnd).join('\n');
      };

      return nodes.map((n) => {
        const row = symStmt.get(n.symbolId) as DbSymbolRow | undefined;
        const sym = row ? mapSymbol(row) : fromSym;
        const step: TraceStep = {
          depth: n.depth,
          symbol: toCandidate(sym),
          callLine: n.callLine,
          callFile: n.callFile,
        };
        if (includeSource) {
          const endLine = Math.min(sym.endLine, sym.startLine + maxSourceLines - 1);
          step.source = readCachedStepSource(sym.filePath, sym.startLine, endLine);
        }
        return step;
      });
    };

    if (options.to) {
      const toSym = resolveSymbol(this.db, options.to, this.rootDir);
      const pathNodes = findShortestPath(fromSym.id, toSym.id, maxDepth, getCallees);
      return {
        mode: 'shortest_path',
        found: pathNodes !== null,
        from: toCandidate(fromSym),
        to: toCandidate(toSym),
        steps: pathNodes ? buildSteps(pathNodes) : [],
        truncated: false,
      };
    }

    const tree = expandCallTree(fromSym.id, maxDepth, maxNodes, getCallees);
    return {
      mode: 'call_tree',
      found: tree.nodes.length > 0,
      from: toCandidate(fromSym),
      steps: buildSteps(tree.nodes),
      truncated: tree.truncated,
    };
  }

  /** Read exact persisted source lines (1-based inclusive) by `symbol`, `symbolId`, or `path`. */
  source(options: SourceOptions): SourceResult {
    this.ensureFreshDb();
    const context = clampMin(options.contextLines, 0, 0);
    const symRef = options.symbol ?? (options.symbolId ? { id: options.symbolId } : undefined);
    if (symRef) {
      const sym = resolveSymbol(this.db, symRef, this.rootDir);
      return this.sourceForSymbol(sym, options.startLine, options.endLine, context);
    }
    if (!options.path) {
      throw new FileNotFoundError('Either `symbol`, `symbolId`, or `path` must be provided to source()');
    }
    return this.readSourceRange(options.path, options.startLine, options.endLine, context);
  }

  /** Return index metadata, unit status, and SCIP coverage metrics. */
  status(): StatusResult {
    this.ensureFreshDb();
    const files = (this.db.prepare('SELECT COUNT(*) AS c FROM files').get() as { c: number }).c;
    const scipIndexedFiles = (this.db.prepare('SELECT COUNT(*) AS c FROM files WHERE scip_indexed = 1').get() as { c: number }).c;
    const symbols = (this.db.prepare('SELECT COUNT(*) AS c FROM symbols').get() as { c: number }).c;
    const edges = (this.db.prepare('SELECT COUNT(*) AS c FROM edges').get() as { c: number }).c;
    const imports = (this.db.prepare('SELECT COUNT(*) AS c FROM file_imports').get() as { c: number }).c;
    const communities = (this.db.prepare('SELECT COUNT(*) AS c FROM communities').get() as { c: number }).c;
    const units = (this.db.prepare('SELECT * FROM units ORDER BY id').all() as DbUnitRow[]).map(mapUnit);
    const coveragePercent = files > 0 ? Math.round((scipIndexedFiles / files) * 1000) / 10 : 0;

    return {
      schemaVersion: Number(getMeta(this.db, 'schema_version') ?? LORE_SCHEMA_VERSION),
      loreVersion: getMeta(this.db, 'lore_version') ?? 'unknown',
      rootDir: this.rootDir ?? '',
      indexedAt: getMeta(this.db, 'indexed_at') ?? '',
      gitHead: getMeta(this.db, 'git_head'),
      files,
      scipIndexedFiles,
      coveragePercent,
      symbols,
      edges,
      imports,
      communities,
      units,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  // ─── Internal query helpers ────────────────────────────────────────────────

  /**
   * Reopen the SQLite file transparently if an atomic swap replaced it on disk.
   *
   * Live atomic rename over an open reader handle is supported on POSIX;
   * Windows prevents renaming over files with open handles.
   */
  private ensureFreshDb(): void {
    if (this.closed || this.dbPath === null) return;
    const current = readDbFileIdentity(this.dbPath);
    if (current === null || sameDbFileIdentity(this.dbIdentity, current)) return;

    const nextDb = openReadOnlyDb(this.dbPath);
    let nextRootDir: string | null;
    try {
      nextRootDir = getMeta(nextDb, 'root_dir');
    } catch (error) {
      nextDb.close();
      throw error;
    }

    const prevDb = this.db;
    this.db = nextDb;
    this.rootDir = nextRootDir;
    this.dbIdentity = current;
    prevDb.close();
  }

  private sourceForSymbol(
    sym: SymbolRecord,
    startLine?: number,
    endLine?: number,
    contextLines = 0,
  ): SourceResult {
    return this.readSourceRange(
      sym.filePath,
      startLine ?? sym.startLine,
      endLine ?? sym.endLine,
      contextLines,
      toCandidate(sym),
    );
  }

  private readSourceRange(
    filePath: string,
    startLine: number | undefined,
    endLine: number | undefined,
    contextLines: number,
    symbolCandidate?: SymbolCandidate,
  ): SourceResult {
    const row = resolveFileRow(this.db, filePath, this.rootDir);
    const { lines, totalLines } = splitFileLines(row.source ?? '', row.line_count);
    if (totalLines === 0) {
      return {
        path: row.path,
        language: row.language,
        startLine: 1,
        endLine: 0,
        totalLines: 0,
        content: '',
        ...(symbolCandidate ? { symbol: symbolCandidate } : {}),
      };
    }

    const requestedStart = Math.max(1, Math.min(totalLines, Math.trunc(startLine ?? 1)));
    const defaultEnd = Math.min(totalLines, requestedStart + 99);
    const requestedEnd = Math.max(requestedStart, Math.min(totalLines, Math.trunc(endLine ?? defaultEnd)));
    const clampedStart = Math.max(1, requestedStart - contextLines);
    const clampedEnd = Math.min(totalLines, requestedEnd + contextLines);
    const content = lines.slice(clampedStart - 1, clampedEnd).join('\n');

    return {
      path: row.path,
      language: row.language,
      startLine: clampedStart,
      endLine: clampedEnd,
      totalLines,
      content,
      ...(symbolCandidate ? { symbol: symbolCandidate } : {}),
    };
  }

  private searchSymbols(
    query: string,
    opts: {
      kind?: string;
      language?: string;
      unit?: string;
      pathFilter?: { prefix: string; dirOnly: boolean };
      exportedOnly?: boolean;
      limit: number;
    },
  ): Array<SymbolRecord & { score: number }> {
    const filters: string[] = [];
    const filterParams: unknown[] = [];

    if (opts.kind) { filters.push('s.kind = ?'); filterParams.push(opts.kind); }
    if (opts.language) { filters.push('f.language = ?'); filterParams.push(opts.language); }
    if (opts.unit) { filters.push('f.unit_id = ?'); filterParams.push(opts.unit); }
    if (opts.pathFilter) {
      addPathPrefixFilter('s.file_path', opts.pathFilter, filters, filterParams);
    }
    if (opts.exportedOnly) { filters.push('s.is_exported = 1'); }
    const whereExtra = filters.length > 0 ? ` AND ${filters.join(' AND ')}` : '';
    const { clause: limitClause, params: limitParams } = limitSql(opts.limit);

    if (!query) {
      const whereClause = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';
      const rows = this.db.prepare(`
        SELECT s.* FROM symbols s
        JOIN files f ON f.path = s.file_path
        ${whereClause}
        ORDER BY s.is_exported DESC, s.qualified_name ASC
        ${limitClause}
      `).all(...filterParams, ...limitParams) as DbSymbolRow[];
      return rows.map((r) => ({ ...mapSymbol(r), score: 1 }));
    }

    // 1. Exact matches on name / qualified_name first (highest deterministic rank)
    const seen = new Set<string>();
    const results: Array<SymbolRecord & { score: number }> = [];
    const normalizedQuery = query.includes('::') ? query.replaceAll('::', '.') : query;

    const exactRows = this.db.prepare(`
      SELECT s.* FROM symbols s
      JOIN files f ON f.path = s.file_path
      WHERE (s.qualified_name = ? OR s.qualified_name = ? OR s.name = ?)${whereExtra}
      ORDER BY (s.qualified_name = ? OR s.qualified_name = ?) DESC, s.is_exported DESC, s.file_path ASC
      ${limitClause}
    `).all(query, normalizedQuery, query, ...filterParams, query, normalizedQuery, ...limitParams) as DbSymbolRow[];

    for (const row of exactRows) {
      seen.add(row.id);
      results.push({ ...mapSymbol(row), score: 100 });
    }
    if (results.length >= opts.limit) return results.slice(0, opts.limit);

    // 2. FTS5 BM25: try raw AND -> split AND -> split OR
    //    symbols_fts columns: (name, qualified_name, tokens, signature, documentation)
    const ftsQueries = [
      buildFtsMatchQuery(query, 'AND'),
      buildSplitFtsMatchQuery(query, 'AND'),
      buildSplitFtsMatchQuery(query, 'OR'),
    ].filter((q, idx, arr): q is string => q !== null && arr.indexOf(q) === idx);

    for (const matchExpr of ftsQueries) {
      if (results.length >= opts.limit) break;
      try {
        const rows = this.db.prepare(`
          SELECT s.*, bm25(symbols_fts, 10.0, 8.0, 5.0, 2.0, 1.0) AS rank
          FROM symbols_fts
          JOIN symbols s ON s.rowid = symbols_fts.rowid
          JOIN files f ON f.path = s.file_path
          WHERE symbols_fts MATCH ?${whereExtra}
          ORDER BY rank ASC, s.is_exported DESC, s.qualified_name ASC
          ${limitClause}
        `).all(matchExpr, ...filterParams, ...limitParams) as Array<DbSymbolRow & { rank: number }>;

        for (const row of rows) {
          if (seen.has(row.id)) continue;
          seen.add(row.id);
          // Convert negative BM25 rank (more negative = better) to positive relevance score in [0, 99]
          const strength = Math.max(0, -row.rank);
          const score = Math.round((strength / (1 + strength)) * 990) / 10;
          results.push({ ...mapSymbol(row), score });
          if (results.length >= opts.limit) break;
        }
      } catch {
        // Ignore malformed FTS syntax and fall through to next query variant
      }
    }

    return results.slice(0, opts.limit);
  }

  private queryFiles(opts: {
    query?: string;
    language?: string;
    unit?: string;
    pathFilter?: { prefix: string; dirOnly: boolean };
    limit: number;
  }): FileRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (opts.query) {
      clauses.push("path LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLikePattern(opts.query.replace(/\\/gu, '/'))}%`);
    }
    if (opts.language) { clauses.push('language = ?'); params.push(opts.language); }
    if (opts.unit) { clauses.push('unit_id = ?'); params.push(opts.unit); }
    if (opts.pathFilter) {
      addPathPrefixFilter('path', opts.pathFilter, clauses, params);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const { clause: limitClause, params: limitParams } = limitSql(opts.limit);

    const rows = this.db.prepare(`
      SELECT path, language, unit_id, hash, size_bytes, line_count, scip_indexed
      FROM files ${where}
      ORDER BY path ASC
      ${limitClause}
    `).all(...params, ...limitParams) as DbFileRow[];
    return rows.map(mapFile);
  }

  private fileRelations(
    inputPath: string,
    direction: 'incoming' | 'outgoing' | 'both',
    kinds: readonly EdgeKind[] | undefined,
    depth: number,
    includeExternal: boolean,
    limit: number,
  ): RelationsResult {
    const canonicalPath = resolveFilePath(this.db, inputPath, this.rootDir);
    const anchor = { type: 'file' as const, path: canonicalPath };
    const wantImportsOnly = !kinds || (kinds.length === 1 && kinds[0] === 'import');

    if (wantImportsOnly) {
      const fetchFileImports = (filePath: string, dir: 'incoming' | 'outgoing', remaining: number): EdgeRecord[] => {
        const { clause: limitClause, params: limitParams } = limitSql(remaining);
        const sql = dir === 'incoming'
          ? `SELECT source_file, target_file, raw_specifier, external_package, line
             FROM file_imports WHERE target_file = ? ORDER BY source_file ASC ${limitClause}`
          : `SELECT source_file, target_file, raw_specifier, external_package, line
             FROM file_imports WHERE source_file = ?${includeExternal ? '' : ' AND target_file IS NOT NULL'}
             ORDER BY target_file ASC, raw_specifier ASC ${limitClause}`;
        const rows = this.db.prepare(sql).all(filePath, ...limitParams) as DbImportRow[];
        return rows.map((r) => ({
          kind: 'import',
          sourceId: r.source_file,
          sourceName: r.source_file,
          sourceFile: r.source_file,
          targetId: r.target_file ?? r.raw_specifier,
          targetName: r.target_file ?? r.external_package ?? r.raw_specifier,
          targetFile: r.target_file,
          targetScipId: null,
          targetIsExternal: r.target_file === null,
          line: r.line,
          col: null,
          roles: 0,
        }));
      };

      if (direction === 'both') {
        const half = Number.isFinite(limit) ? Math.ceil(limit / 2) : Number.POSITIVE_INFINITY;
        let inc = walkFrontiers(canonicalPath, depth, half, (p, rem) => fetchFileImports(p, 'incoming', rem), (e) => e.sourceFile);
        const outLimit = Number.isFinite(limit) ? limit - inc.edges.length : Number.POSITIVE_INFINITY;
        const out = walkFrontiers(canonicalPath, depth, outLimit, (p, rem) => fetchFileImports(p, 'outgoing', rem), (e) => e.targetFile);
        if (inc.truncated && inc.edges.length + out.edges.length < limit) {
          inc = walkFrontiers(canonicalPath, depth, limit - out.edges.length, (p, rem) => fetchFileImports(p, 'incoming', rem), (e) => e.sourceFile);
        }
        return {
          anchor,
          direction,
          depthUsed: Math.max(inc.depthUsed, out.depthUsed),
          edges: dedupeEdges([...inc.edges, ...out.edges]),
          truncated: inc.truncated || out.truncated,
        };
      }
      const res = walkFrontiers(
        canonicalPath,
        depth,
        limit,
        (p, rem) => fetchFileImports(p, direction, rem),
        (e) => (direction === 'incoming' ? e.sourceFile : e.targetFile),
      );
      return { anchor, direction, depthUsed: res.depthUsed, edges: res.edges, truncated: res.truncated };
    }

    // Symbol edges anchored at this file, expanded across connected files up to `depth` hops
    const fetchFileEdges = (filePath: string, dir: 'incoming' | 'outgoing', remaining: number): EdgeRecord[] => {
      const clauses = [dir === 'incoming' ? 'tgt.file_path = ?' : 'e.source_file = ?'];
      const params: unknown[] = [filePath];
      if (!includeExternal) clauses.push('tgt.id IS NOT NULL');
      if (kinds) {
        clauses.push(`e.kind IN (${kinds.map(() => '?').join(', ')})`);
        params.push(...kinds);
      }
      const { clause: limitClause, params: limitParams } = limitSql(remaining);
      const rows = this.db.prepare(`
        ${EDGE_SELECT}
        WHERE ${clauses.join(' AND ')}
        ORDER BY e.source_file ASC, e.line ASC, e.col ASC
        ${limitClause}
      `).all(...params, ...limitParams) as DbEdgeJoinRow[];
      return rows.map((r) => mapEdge(r));
    };

    if (direction === 'both') {
      const half = Number.isFinite(limit) ? Math.ceil(limit / 2) : Number.POSITIVE_INFINITY;
      let inc = walkFrontiers(canonicalPath, depth, half, (p, rem) => fetchFileEdges(p, 'incoming', rem), (e) => e.sourceFile);
      const outLimit = Number.isFinite(limit) ? limit - inc.edges.length : Number.POSITIVE_INFINITY;
      const out = walkFrontiers(canonicalPath, depth, outLimit, (p, rem) => fetchFileEdges(p, 'outgoing', rem), (e) => (e.targetIsExternal ? null : e.targetFile));
      if (inc.truncated && inc.edges.length + out.edges.length < limit) {
        inc = walkFrontiers(canonicalPath, depth, limit - out.edges.length, (p, rem) => fetchFileEdges(p, 'incoming', rem), (e) => e.sourceFile);
      }
      return {
        anchor,
        direction,
        depthUsed: Math.max(inc.depthUsed, out.depthUsed),
        edges: dedupeEdges([...inc.edges, ...out.edges]),
        truncated: inc.truncated || out.truncated,
      };
    }

    const res = walkFrontiers(
      canonicalPath,
      depth,
      limit,
      (p, rem) => fetchFileEdges(p, direction, rem),
      (e) => (direction === 'incoming' ? e.sourceFile : (e.targetIsExternal ? null : e.targetFile)),
    );
    return { anchor, direction, depthUsed: res.depthUsed, edges: res.edges, truncated: res.truncated };
  }
}

function resolveDirectoryDepth(
  rows: ReadonlyArray<{ path: string }>,
  explicitDepth: number | undefined,
): number {
  if (explicitDepth !== undefined) {
    return clampMin(explicitDepth, 1, 1);
  }
  const topDirs = new Set<string>();
  let hasNestedUnderDir = false;
  for (const row of rows) {
    const parts = row.path.split('/');
    if (parts.length > 1) {
      const top = parts[0];
      if (top) topDirs.add(top);
      if (parts.length > 2) hasNestedUnderDir = true;
    }
  }
  return topDirs.size === 1 && hasNestedUnderDir ? 2 : 1;
}

function bucketDirectory(filePath: string, depth: number): string {
  const parts = filePath.split('/');
  if (parts.length <= 1) return '.';
  return parts.slice(0, -1).slice(0, depth).join('/');
}

function dedupeEdges(edges: readonly EdgeRecord[]): EdgeRecord[] {
  const seen = new Set<string>();
  const unique: EdgeRecord[] = [];
  for (const edge of edges) {
    const key = edgeDedupeKey(edge);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(edge);
  }
  return unique;
}

function addPathPrefixFilter(
  column: string,
  filter: { prefix: string; dirOnly: boolean },
  clauses: string[],
  params: unknown[],
): void {
  // UTF-8/BINARY range bounds: `'/'` is 0x2F and `'0'` is 0x30 (no byte between them),
  // so `col >= '<prefix>/' AND col < '<prefix>0'` is exact, case-sensitive, immune to
  // LIKE wildcards, and enables B-tree index range scans in SQLite.
  const lower = `${filter.prefix}/`;
  const upper = `${filter.prefix}0`;
  if (filter.dirOnly) {
    clauses.push(`(${column} >= ? AND ${column} < ?)`);
    params.push(lower, upper);
  } else {
    clauses.push(`(${column} = ? OR (${column} >= ? AND ${column} < ?))`);
    params.push(filter.prefix, lower, upper);
  }
}

function splitFileLines(rawSource: string, lineCount: number): { lines: string[]; totalLines: number } {
  if (rawSource.length === 0) {
    return { lines: [], totalLines: 0 };
  }
  const lines = rawSource.split(/\r?\n/u);
  if (rawSource.endsWith('\n')) lines.pop();
  return {
    lines,
    totalLines: lineCount > 0 ? lineCount : lines.length,
  };
}

function clampMin(value: number | undefined, fallback: number, min: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.trunc(value));
}

function resolveLimit(value: number | null | undefined, fallback: number): number {
  if (value === null) return Number.POSITIVE_INFINITY;
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.trunc(value));
}

function limitSql(limit: number): { clause: string; params: number[] } {
  return Number.isFinite(limit) ? { clause: 'LIMIT ?', params: [limit] } : { clause: '', params: [] };
}
