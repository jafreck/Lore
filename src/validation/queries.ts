/**
 * @module validation/queries
 *
 * Read-only SQLite queries and metric aggregators backing index-health
 * validation. All queries reference unqualified `effective_*` views so
 * connection-local staging views shadow persistent views automatically.
 */

import type Database from 'better-sqlite3';
import { getBranchRevision } from '../db/meta.js';
import { readOverlayStructuralGaps } from '../db/queries/files.js';
import type {
  CoverageMetrics,
  DuplicateSymbolRow,
  FileCoverageRow,
  IndexHealthReport,
  IndexRunInfo,
  IndexerDiagnosticInfo,
  IndexerRunInfo,
  InternalFileCoverageRow,
  InternalUnresolvedRow,
  ReferenceCoverage,
  ResolutionMethodMetric,
  ResolutionMethodRow,
  SpanRow,
  UnitCoverageMetrics,
  ValidateIndexOptions,
} from './types.js';

// ─── SQLite queries ───────────────────────────────────────────────────────────

export function readFileCoverage(
  db: Database.Database,
  branch: string | undefined,
): FileCoverageRow[] {
  const sql = `
    WITH symbol_counts AS (
      SELECT file_id, COUNT(*) AS total FROM effective_symbols GROUP BY file_id
    ), call_counts AS (
          SELECT r.file_id, COUNT(*) AS total,
            SUM(CASE WHEN target.id IS NOT NULL THEN 1 ELSE 0 END) AS resolved,
            SUM(CASE WHEN r.resolution_method = 'external_definition' THEN 1 ELSE 0 END) AS external
          FROM effective_symbol_refs r
          LEFT JOIN effective_symbols target ON target.id = r.callee_id
          WHERE r.file_id IS NOT NULL GROUP BY r.file_id
    ), type_counts AS (
          SELECT r.file_id, COUNT(*) AS total,
            SUM(CASE WHEN target.id IS NOT NULL THEN 1 ELSE 0 END) AS resolved,
            SUM(CASE WHEN r.resolution_method = 'external_definition' THEN 1 ELSE 0 END) AS external
          FROM effective_type_refs r
          LEFT JOIN effective_symbols target ON target.id = r.type_id
          GROUP BY r.file_id
    ), import_counts AS (
          SELECT r.file_id, COUNT(*) AS total,
        SUM(CASE WHEN target.id IS NOT NULL
          AND r.resolution_method NOT LIKE 'include_%'
              THEN 1 ELSE 0 END) AS internal_resolved,
        SUM(CASE WHEN r.resolved_id IS NULL
          AND r.resolution_method IN ('external_dependency', 'external_definition')
              THEN 1 ELSE 0 END) AS external_resolved,
        SUM(CASE WHEN target.id IS NOT NULL
          AND r.resolution_method LIKE 'include_%'
              THEN 1 ELSE 0 END) AS heuristic
          FROM effective_file_imports r
          LEFT JOIN effective_files target ON target.id = r.resolved_id
          GROUP BY r.file_id
    )
    SELECT f.id, f.path, f.branch, f.language, f.indexed_at, f.layer, f.generation,
           COALESCE(sc.total, 0) AS symbols,
           COALESCE(cc.total, 0) AS calls,
           COALESCE(cc.resolved, 0) AS calls_resolved,
           COALESCE(cc.external, 0) AS calls_external,
           COALESCE(tc.total, 0) AS types,
           COALESCE(tc.resolved, 0) AS types_resolved,
           COALESCE(tc.external, 0) AS types_external,
           COALESCE(ic.total, 0) AS imports,
           COALESCE(ic.internal_resolved, 0) AS imports_internal_resolved,
           COALESCE(ic.external_resolved, 0) AS imports_external_resolved,
           COALESCE(ic.heuristic, 0) AS imports_heuristic,
           u.unit_key AS unit_key,
           u.root_path AS unit_root,
           u.ecosystem AS unit_ecosystem,
           u.tier AS unit_tier
    FROM effective_files f
    LEFT JOIN effective_project_units u ON u.id = f.unit_id
    LEFT JOIN symbol_counts sc ON sc.file_id = f.id
    LEFT JOIN call_counts cc ON cc.file_id = f.id
    LEFT JOIN type_counts tc ON tc.file_id = f.id
    LEFT JOIN import_counts ic ON ic.file_id = f.id
    ${branch !== undefined ? 'WHERE f.branch = ?' : ''}
    ORDER BY f.path, f.branch`;
  return (branch !== undefined ? db.prepare(sql).all(branch) : db.prepare(sql).all()) as FileCoverageRow[];
}

export function readSpanRows(
  db: Database.Database,
  branch: string | undefined,
): SpanRow[] {
  const branchWhere = branch !== undefined ? 'WHERE branch = ?' : '';
  const params = branch !== undefined ? [branch] : [];
  return db.prepare(`
    WITH file_bounds AS MATERIALIZED (
      SELECT id
      FROM effective_files
      ${branchWhere}
    )
    SELECT 'symbol' AS entity, s.id, s.file_id,
           s.start_line, s.start_character, s.end_line, s.end_character,
      s.selection_line, s.selection_character
    FROM effective_symbols s JOIN file_bounds f ON f.id = s.file_id
    UNION ALL
    SELECT 'call', r.id, r.file_id, r.call_line, r.call_character,
      r.call_line, r.call_character, NULL, NULL
    FROM effective_symbol_refs r JOIN file_bounds f ON f.id = r.file_id
    WHERE r.file_id IS NOT NULL
    UNION ALL
    SELECT 'type', r.id, r.file_id, r.ref_line, r.ref_character,
      r.ref_line, r.ref_character, NULL, NULL
    FROM effective_type_refs r JOIN file_bounds f ON f.id = r.file_id
    UNION ALL
    SELECT 'relationship', r.id, r.file_id, r.line, r.character,
      r.line, r.character, NULL, NULL
    FROM effective_symbol_relationships r JOIN file_bounds f ON f.id = r.file_id
    WHERE r.line IS NOT NULL
    ORDER BY 1, 3, 2
  `).all(...params) as SpanRow[];
}

export function readUtf16LineLengths(
  db: Database.Database,
  branch: string | undefined,
  selectedIds: ReadonlySet<number>,
): Map<number, number[]> {
  const sql = 'SELECT id, source FROM effective_files'
    + (branch !== undefined ? ' WHERE branch = ?' : '')
    + ' ORDER BY id';
  const rows = (branch !== undefined ? db.prepare(sql).iterate(branch) : db.prepare(sql).iterate()) as
    IterableIterator<{ id: number; source: string }>;
  const result = new Map<number, number[]>();
  for (const row of rows) {
    if (!selectedIds.has(row.id)) continue;
    // JavaScript string length is the number of UTF-16 code units, matching
    // LSP and Lore's persisted character-coordinate convention.
    result.set(row.id, row.source.split(/\r\n|\r|\n/u).map((line) => line.length));
  }
  return result;
}

export function invalidSpanReason(row: SpanRow, lineLengths: readonly number[] | undefined): string | null {
  if (row.start_line === null || row.end_line === null) return 'missing line coordinate';
  if (!Number.isSafeInteger(row.start_line) || !Number.isSafeInteger(row.end_line)) {
    return 'line coordinate is not an integer';
  }
  if (row.start_line < 0 || row.end_line < 0) return 'negative line coordinate';
  if (row.start_character !== null && !Number.isSafeInteger(row.start_character)) {
    return 'start character is not an integer';
  }
  if (row.end_character !== null && !Number.isSafeInteger(row.end_character)) {
    return 'end character is not an integer';
  }
  if (row.start_character !== null && row.start_character < 0) return 'negative start character';
  if (row.end_character !== null && row.end_character < 0) return 'negative end character';
  if (row.end_line < row.start_line) return 'end precedes start';
  if (row.end_line === row.start_line
    && row.start_character !== null && row.end_character !== null
    && row.end_character < row.start_character) return 'end character precedes start';
  if (!lineLengths || row.start_line >= lineLengths.length || row.end_line >= lineLengths.length) {
    return 'line coordinate is outside the stored source snapshot';
  }
  if (row.start_character !== null && row.start_character > lineLengths[row.start_line]!) {
    return 'start character is outside the UTF-16 line length';
  }
  if (row.end_character !== null && row.end_character > lineLengths[row.end_line]!) {
    return 'end character is outside the UTF-16 line length';
  }
  if (row.selection_line !== null && !Number.isSafeInteger(row.selection_line)) {
    return 'selection line is not an integer';
  }
  if (row.selection_character !== null && !Number.isSafeInteger(row.selection_character)) {
    return 'selection character is not an integer';
  }
  if (row.selection_line !== null
    && (row.selection_line < row.start_line || row.selection_line > row.end_line)) {
    return 'selection line is outside the symbol span';
  }
  if (row.selection_character !== null && row.selection_character < 0) {
    return 'negative selection character';
  }
  if (row.selection_character !== null && row.selection_line === null) {
    return 'selection character has no selection line';
  }
  if (row.selection_line !== null && row.selection_line >= lineLengths.length) {
    return 'selection line is outside the stored source snapshot';
  }
  if (row.selection_line !== null && row.selection_character !== null
    && row.selection_character > lineLengths[row.selection_line]!) {
    return 'selection character is outside the UTF-16 line length';
  }
  if (row.selection_line === row.start_line
    && row.selection_character !== null && row.start_character !== null
    && row.selection_character < row.start_character) {
    return 'selection character precedes the symbol span';
  }
  if (row.selection_line === row.end_line
    && row.selection_character !== null && row.end_character !== null
    && row.selection_character > row.end_character) {
    return 'selection character follows the symbol span';
  }
  return null;
}

export function readDuplicatePaths(
  db: Database.Database,
  branch: string | undefined,
): Array<{ path: string; branch: string; count: number }> {
  const params = branch !== undefined ? [branch] : [];
  return db.prepare(`SELECT path, branch, COUNT(*) AS count FROM effective_files
    ${branch !== undefined ? 'WHERE branch = ?' : ''}
    GROUP BY path, branch HAVING COUNT(*) > 1 ORDER BY count DESC, path`).all(...params) as Array<{
    path: string; branch: string; count: number;
  }>;
}

export function readDuplicateSymbols(
  db: Database.Database,
  branch: string | undefined,
): DuplicateSymbolRow[] {
  const params = branch !== undefined ? [branch] : [];
  return db.prepare(`
    SELECT s.file_id, s.name, s.kind, s.start_line, s.start_character, COUNT(*) AS count
    FROM effective_symbols s JOIN effective_files f ON f.id = s.file_id
    ${branch !== undefined ? 'WHERE f.branch = ?' : ''}
    GROUP BY s.file_id, s.name, s.kind, s.start_line, COALESCE(s.start_character, -1),
             s.end_line, COALESCE(s.end_character, -1),
             COALESCE(s.selection_line, -1), COALESCE(s.selection_character, -1),
             COALESCE(s.signature, ''), COALESCE(s.parent_symbol_id, -1)
    HAVING COUNT(*) > 1
    ORDER BY count DESC, s.file_id, s.start_line`).all(...params) as DuplicateSymbolRow[];
}

const RESOLUTION_ENTITY_SPECS = [
  {
    entity: 'call',
    table: 'effective_symbol_refs',
    targetTable: 'effective_symbols',
    targetCol: 'callee_id',
    extraWhere: 'r.file_id IS NOT NULL',
    resolvedExpr: 'target.id IS NOT NULL',
    externalExpr: "r.resolution_method = 'external_definition'",
  },
  {
    entity: 'type',
    table: 'effective_type_refs',
    targetTable: 'effective_symbols',
    targetCol: 'type_id',
    extraWhere: '1 = 1',
    resolvedExpr: 'target.id IS NOT NULL',
    externalExpr: "r.resolution_method = 'external_definition'",
  },
  {
    entity: 'relationship',
    table: 'effective_symbol_relationships',
    targetTable: 'effective_symbols',
    targetCol: 'target_symbol_id',
    extraWhere: '1 = 1',
    resolvedExpr: 'target.id IS NOT NULL',
    externalExpr: "r.resolution_method = 'external_definition'",
  },
  {
    entity: 'import',
    table: 'effective_file_imports',
    targetTable: 'effective_files',
    targetCol: 'resolved_id',
    extraWhere: '1 = 1',
    resolvedExpr: "target.id IS NOT NULL OR r.resolution_method IN ('external_dependency', 'external_definition')",
    externalExpr: "r.resolution_method IN ('external_dependency', 'external_definition')",
  },
] as const;

export function readResolutionMethods(
  db: Database.Database,
  branch: string | undefined,
): ResolutionMethodRow[] {
  const branchAnd = branch !== undefined ? 'AND f.branch = ?' : '';
  const params = branch !== undefined ? RESOLUTION_ENTITY_SPECS.map(() => branch) : [];
  const unionSql = RESOLUTION_ENTITY_SPECS.map((spec) => `
    SELECT '${spec.entity}' AS entity, r.file_id, r.resolution_method AS method, COUNT(*) AS count,
           SUM(CASE WHEN ${spec.resolvedExpr} THEN 1 ELSE 0 END) AS resolved,
           SUM(CASE WHEN ${spec.externalExpr} THEN 1 ELSE 0 END) AS external
    FROM ${spec.table} r JOIN effective_files f ON f.id = r.file_id
    LEFT JOIN ${spec.targetTable} target ON target.id = r.${spec.targetCol}
    WHERE ${spec.extraWhere} ${branchAnd}
    GROUP BY r.file_id, r.resolution_method`).join('\n    UNION ALL');
  return db.prepare(unionSql).all(...params) as ResolutionMethodRow[];
}

const CASE_INSENSITIVE_LANGUAGES = new Set([
  'abap',
  'ada',
  'cobol',
  'fortran',
  'pascal',
  'plsql',
  'sql',
  'tsql',
  'vb',
  'vbnet',
]);

const CASE_INSENSITIVE_LANG_SQL = [...CASE_INSENSITIVE_LANGUAGES].map((lang) => `'${lang}'`).join(', ');

const TYPE_SYMBOL_KINDS_SQL = [
  'annotation',
  'class',
  'delegate',
  'enum',
  'interface',
  'module',
  'namespace',
  'protocol',
  'record',
  'struct',
  'trait',
  'type',
  'type_alias',
  'typedef',
  'union',
].map((kind) => `'${kind}'`).join(', ');

const INTERNAL_UNRESOLVED_SPECS = [
  {
    entity: 'call',
    table: 'effective_symbol_refs',
    targetIdCol: 'callee_id',
    outputNameCol: 'callee_name',
    matchNameCol: 'callee_name',
    exactNamesCte: 'internal_symbol_names_exact',
    lowerNamesCte: 'internal_symbol_names_lower',
  },
  {
    entity: 'type',
    table: 'effective_type_refs',
    targetIdCol: 'type_id',
    outputNameCol: 'type_name',
    matchNameCol: 'type_name_bare',
    exactNamesCte: 'internal_type_names_exact',
    lowerNamesCte: 'internal_type_names_lower',
  },
  {
    entity: 'relationship',
    table: 'effective_symbol_relationships',
    targetIdCol: 'target_symbol_id',
    outputNameCol: 'target_symbol_name',
    matchNameCol: 'target_symbol_name',
    exactNamesCte: 'internal_symbol_names_exact',
    lowerNamesCte: 'internal_symbol_names_lower',
  },
] as const;

export function readInternalUnresolved(
  db: Database.Database,
  branch: string | undefined,
): InternalUnresolvedRow[] {
  const branchWhere = branch !== undefined ? 'WHERE branch = ?' : '';
  const params = branch !== undefined ? [branch] : [];
  const defPathExists = `r.definition_path IS NOT NULL AND EXISTS (
    SELECT 1 FROM scoped_files candidate_file WHERE candidate_file.path = r.definition_path
  )`;
  const unionSql = INTERNAL_UNRESOLVED_SPECS.map((spec) => `
    SELECT '${spec.entity}' AS entity, r.id, r.file_id, r.${spec.outputNameCol} AS target,
           CASE WHEN ${defPathExists} THEN 'indexed-definition-path' ELSE 'indexed-symbol-name' END AS reason
    FROM ${spec.table} r JOIN scoped_files f ON f.id = r.file_id
    LEFT JOIN effective_symbols target_symbol ON target_symbol.id = r.${spec.targetIdCol}
    WHERE target_symbol.id IS NULL AND r.resolution_method != 'external_definition'
      AND ((${defPathExists}) OR (
             f.language IN (${CASE_INSENSITIVE_LANG_SQL}) AND EXISTS (
               SELECT 1 FROM ${spec.lowerNamesCte} WHERE lower_name = lower(r.${spec.matchNameCol})
             )
           ) OR (
             f.language NOT IN (${CASE_INSENSITIVE_LANG_SQL}) AND EXISTS (
               SELECT 1 FROM ${spec.exactNamesCte} WHERE name = r.${spec.matchNameCol}
             )
           ))`).join('\n    UNION ALL');

  return db.prepare(`
    WITH scoped_files AS MATERIALIZED (
      SELECT id, path, lower(language) AS language FROM effective_files ${branchWhere}
    ), internal_symbols AS MATERIALIZED (
      SELECT DISTINCT s.name AS name, lower(s.name) AS lower_name, lower(s.kind) AS kind
      FROM effective_symbols s JOIN scoped_files f ON f.id = s.file_id
    ), internal_symbol_names_exact AS MATERIALIZED (
      SELECT DISTINCT name FROM internal_symbols
    ), internal_symbol_names_lower AS MATERIALIZED (
      SELECT DISTINCT lower_name FROM internal_symbols
    ), internal_type_names_exact AS MATERIALIZED (
      SELECT DISTINCT name FROM internal_symbols WHERE kind IN (${TYPE_SYMBOL_KINDS_SQL})
    ), internal_type_names_lower AS MATERIALIZED (
      SELECT DISTINCT lower_name FROM internal_symbols WHERE kind IN (${TYPE_SYMBOL_KINDS_SQL})
    )
    ${unionSql}
    ORDER BY 1, 3, 2
  `).all(...params) as InternalUnresolvedRow[];
}

export function classifyInternalImports(
  db: Database.Database,
  branch: string | undefined,
  selected: InternalFileCoverageRow[],
  allFiles: InternalFileCoverageRow[],
): InternalUnresolvedRow[] {
  const selectedIds = new Set(selected.map((row) => row.id));
  const sql = `SELECT i.id, i.file_id, i.raw_import
    FROM effective_file_imports i JOIN effective_files f ON f.id = i.file_id
    LEFT JOIN effective_files target_file ON target_file.id = i.resolved_id
    WHERE target_file.id IS NULL AND i.resolution_method = 'unresolved'
      ${branch !== undefined ? 'AND f.branch = ?' : ''}
    ORDER BY f.path, i.id`;
  const rows = (branch !== undefined ? db.prepare(sql).all(branch) : db.prepare(sql).all()) as Array<{
    id: number; file_id: number; raw_import: string;
  }>;
  const indexedRelativePaths = allFiles.map((file) => file.relativePath);
  return rows.flatMap((row): InternalUnresolvedRow[] => {
    if (!selectedIds.has(row.file_id)) return [];
    const raw = row.raw_import.trim().replace(/^<|>$/gu, '').replace(/^['"]|['"]$/gu, '').replace(/\\/gu, '/');
    const explicitlyRelative = raw.startsWith('./') || raw.startsWith('../') || raw.startsWith('/');
    const normalized = raw.replace(/^\.\//u, '').replace(/^(\.\.\/)+/u, '');
    const suffixMatch = normalized.length > 0 && indexedRelativePaths.some((candidate) =>
      candidate === normalized
        || candidate.endsWith(`/${normalized}`)
        || candidate.replace(/\.[^/.]+$/u, '') === normalized
        || candidate.replace(/\.[^/.]+$/u, '').endsWith(`/${normalized}`));
    if (!explicitlyRelative && !suffixMatch) return [];
    return [{
      entity: 'import',
      id: row.id,
      file_id: row.file_id,
      target: row.raw_import,
      reason: 'internal-import-path',
    }];
  });
}

export function readProvenance(
  db: Database.Database,
  branch: string | undefined,
): IndexHealthReport['provenance'] {
  const promotedGeneration = readPromotedGeneration(db, branch);
  const empty = {
    latestRun: null,
    latestBaselineRun: null,
    indexers: [],
    compilationDatabases: [],
    promotedGeneration,
    diagnostics: {
      compiler: [],
      positionConversions: [],
      supplementation: [],
    },
  } satisfies IndexHealthReport['provenance'];

  const latestRaw = readLatestIndexRun(db, branch);
  const baselineRaw = readLatestIndexRun(db, branch, 'baseline');
  const runIds = [...new Set([latestRaw?.id, baselineRaw?.id].filter((id): id is string => Boolean(id)))];
  if (runIds.length === 0) return empty;
  const placeholders = runIds.map(() => '?').join(', ');
  const indexers = (db.prepare(
    `SELECT * FROM indexer_runs WHERE run_id IN (${placeholders}) ORDER BY id`,
  ).all(...runIds) as IndexerRunDbRow[]).map(mapIndexerRun);
  const toDiagnostic = (row: IndexerRunInfo): IndexerDiagnosticInfo => ({
    runId: row.runId,
    indexer: row.indexer,
    languages: row.languages,
    status: row.status,
    details: row.details,
  });
  return {
    latestRun: latestRaw ? mapIndexRun(latestRaw) : null,
    latestBaselineRun: baselineRaw ? mapIndexRun(baselineRaw) : null,
    indexers,
    compilationDatabases: indexers.filter((row) => row.provider === 'compdb'),
    promotedGeneration,
    diagnostics: {
      compiler: indexers
        .filter((row) => detailObject(row.details, 'compilerDiagnostics') !== null)
        .map(toDiagnostic),
      positionConversions: indexers
        .filter((row) => detailObject(row.details, 'positionConversion') !== null)
        .map(toDiagnostic),
      supplementation: indexers
        .filter((row) => detailObject(row.details, 'supplementation') !== null)
        .map(toDiagnostic),
    },
  };
}

/** Read arbitrary run provenance without assuming it is the latest attempt. */
export function readRunReport(
  db: Database.Database,
  runId: string,
): { run: IndexRunInfo; providers: IndexerRunInfo[] } | undefined {
  const run = db.prepare('SELECT * FROM index_runs WHERE id = ?').get(runId) as IndexRunDbRow | undefined;
  if (!run) return undefined;
  const providers = db.prepare('SELECT * FROM indexer_runs WHERE run_id = ? ORDER BY id')
    .all(runId) as IndexerRunDbRow[];
  return { run: mapIndexRun(run), providers: providers.map(mapIndexerRun) };
}

export function applyCandidateProvenance(
  provenance: IndexHealthReport['provenance'],
  options: ValidateIndexOptions,
): void {
  if (options.candidateGeneration !== undefined) {
    provenance.promotedGeneration = options.candidateGeneration;
  }
  if (!options.candidateRunId || !options.candidateRunStatus) return;

  for (const run of [provenance.latestRun, provenance.latestBaselineRun]) {
    if (run?.id !== options.candidateRunId) continue;
    if (options.candidateGeneration === undefined) provenance.promotedGeneration = run.generation;
    run.status = options.candidateRunStatus;
    run.completedAt = options.candidateRunCompletedAt ?? Math.floor(Date.now() / 1000);
    run.fallbackDegraded = options.candidateFallbackDegraded ?? run.fallbackDegraded;
    run.error = null;
  }
}

export function readCandidateBranch(
  db: Database.Database,
  generation: number | undefined,
  runId: string | undefined,
): string | undefined {
  if (runId !== undefined) {
    const row = db.prepare(
      `SELECT branch FROM index_runs WHERE id = ? AND layer = 'baseline'
       ${generation !== undefined ? 'AND generation = ?' : ''}`,
    ).get(...(generation !== undefined ? [runId, generation] : [runId])) as { branch: string } | undefined;
    return row?.branch;
  }
  if (generation === undefined) return undefined;
  const rows = db.prepare(
    `SELECT branch FROM (
       SELECT branch FROM index_runs WHERE layer = 'baseline' AND generation = ?
       UNION
       SELECT branch FROM branch_revisions WHERE pending_generation = ?
     ) ORDER BY branch LIMIT 2`,
  ).all(generation, generation) as Array<{ branch: string }>;
  return rows.length === 1 ? rows[0]!.branch : undefined;
}

export function readFreshness(
  db: Database.Database,
  branch: string | undefined,
  candidateGeneration?: number,
  candidateRunId?: string,
): IndexHealthReport['freshness'] {
  const branchClause = branch !== undefined ? 'AND f.branch = ?' : '';
  const queryArgs = branch !== undefined ? [branch] : [];
  const baseline = candidateGeneration === undefined
    ? db.prepare(
        `SELECT MAX(f.indexed_at) AS latest
           FROM files f
           JOIN baseline_generations promoted
             ON promoted.branch = f.branch
            AND promoted.generation = f.generation
          WHERE f.layer = 'baseline' ${branchClause}`,
      ).get(...queryArgs) as { latest: number | null }
    : db.prepare(
        `SELECT MAX(f.indexed_at) AS latest
           FROM files f
          WHERE f.layer = 'baseline'
            AND f.generation = ? ${branchClause}`,
      ).get(candidateGeneration, ...queryArgs) as { latest: number | null };
  const latest = db.prepare(
    `SELECT MAX(f.indexed_at) AS latest FROM effective_files f WHERE 1 = 1 ${branchClause}`,
  ).get(...queryArgs) as { latest: number | null };
  const overlays = db.prepare(
    `SELECT COUNT(*) AS files,
            COALESCE((SELECT COUNT(*)
                        FROM effective_symbols s
                        JOIN effective_files sf ON sf.id = s.file_id
                       WHERE sf.layer = 'overlay' ${branch !== undefined ? 'AND sf.branch = ?' : ''}), 0) AS symbols
       FROM effective_files f
      WHERE f.layer = 'overlay' ${branchClause}`,
  ).get(...(branch !== undefined ? [branch, branch] : [])) as { files: number; symbols: number };
  const dirty = db.prepare(
    `SELECT COUNT(*) AS count, MIN(dirty_since) AS oldest FROM dirty_files
     ${branch !== undefined ? 'WHERE branch = ?' : ''}`,
  ).get(...queryArgs) as { count: number; oldest: number | null };
  const now = Math.floor(Date.now() / 1000);
  const revision = branch !== undefined ? getBranchRevision(db, branch) : undefined;
  const baselineHeadSha = candidateGeneration !== undefined || candidateRunId !== undefined
    ? readCandidateHeadSha(db, branch, candidateGeneration, candidateRunId)
    : revision?.baselineHeadSha ?? null;
  const overlayGaps = readOverlayStructuralGaps(db, branch);
  return {
    source: latest.latest === null ? 'empty' : dirty.count > 0 ? 'mixed' : 'baseline',
    baselineAgeSeconds: baseline.latest === null ? null : Math.max(0, now - baseline.latest),
    latestIndexedAt: latest.latest,
    dirtyFiles: dirty.count,
    overlayFiles: overlays.files,
    overlaySymbols: overlays.symbols,
    overlaySymbolLessFiles: overlayGaps.total,
    overlaySymbolLessPaths: overlayGaps.paths,
    oldestDirtyAt: dirty.oldest,
    pendingGeneration: revision?.pendingGeneration ?? null,
    baselineHeadSha,
    overlayHeadSha: revision?.overlayHeadSha ?? null,
  };
}

export function readOnlyBranch(db: Database.Database): string | undefined {
  for (const table of ['effective_files', 'baseline_generations', 'branch_revisions']) {
    const rows = db.prepare(
      `SELECT DISTINCT branch FROM ${table} ORDER BY branch LIMIT 2`,
    ).all() as Array<{ branch: string }>;
    if (rows.length > 0) return rows.length === 1 ? rows[0]!.branch : undefined;
  }
  return undefined;
}

// ─── Aggregations & helpers ───────────────────────────────────────────────────

export function aggregateCoverage(rows: InternalFileCoverageRow[]): CoverageMetrics {
  const files = rows.length;
  const filesWithSymbols = rows.filter((row) => row.symbols > 0).length;
  const filesWithCallRefs = rows.filter((row) => row.calls > 0).length;
  const filesWithTypeRefs = rows.filter((row) => row.types > 0).length;
  const filesWithImports = rows.filter((row) => row.imports > 0).length;
  const calls = referenceCoverage(
    sum(rows, (row) => row.calls),
    sum(rows, (row) => row.calls_resolved),
    sum(rows, (row) => row.calls_external),
  );
  const types = referenceCoverage(
    sum(rows, (row) => row.types),
    sum(rows, (row) => row.types_resolved),
    sum(rows, (row) => row.types_external),
  );
  const importTotal = sum(rows, (row) => row.imports);
  const importInternalResolved = sum(rows, (row) => row.imports_internal_resolved);
  const importExternalResolved = sum(rows, (row) => row.imports_external_resolved);
  const importHeuristic = sum(rows, (row) => row.imports_heuristic);
  const importResolved = importInternalResolved + importExternalResolved + importHeuristic;
  return {
    files,
    filesWithSymbols,
    symbolLessFiles: files - filesWithSymbols,
    symbols: sum(rows, (row) => row.symbols),
    symbolCoverage: ratio(filesWithSymbols, files),
    filesWithCallRefs,
    callFileCoverage: ratio(filesWithCallRefs, files),
    calls,
    filesWithTypeRefs,
    typeFileCoverage: ratio(filesWithTypeRefs, files),
    types,
    filesWithImports,
    importFileCoverage: ratio(filesWithImports, files),
    imports: {
      total: importTotal,
      internalResolved: importInternalResolved,
      externalResolved: importExternalResolved,
      heuristic: importHeuristic,
      resolved: importResolved,
      unresolved: Math.max(0, importTotal - importResolved),
      resolutionRate: ratio(importResolved, importTotal),
    },
  };
}

export function emptyCoverage(): CoverageMetrics {
  return aggregateCoverage([]);
}

export function aggregateCoverageBy(
  rows: InternalFileCoverageRow[],
  key: (row: InternalFileCoverageRow) => string,
): Record<string, CoverageMetrics> {
  const grouped = new Map<string, InternalFileCoverageRow[]>();
  for (const row of rows) {
    const name = key(row);
    const values = grouped.get(name) ?? [];
    values.push(row);
    grouped.set(name, values);
  }
  return Object.fromEntries([...grouped.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, values]) => [name, aggregateCoverage(values)]));
}

export function aggregateCoverageByUnit(
  rows: InternalFileCoverageRow[],
): Record<string, UnitCoverageMetrics> {
  const grouped = new Map<string, InternalFileCoverageRow[]>();
  for (const row of rows) {
    if (!row.unitKey) continue;
    const values = grouped.get(row.unitKey) ?? [];
    values.push(row);
    grouped.set(row.unitKey, values);
  }
  return Object.fromEntries([...grouped.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([unitKey, values]) => {
      const first = values[0]!;
      return [unitKey, {
        ...aggregateCoverage(values),
        unitKey,
        rootPath: first.unitRoot ?? '.',
        ecosystem: first.unitEcosystem ?? 'unknown',
        tier: first.unitTier,
        languages: [...new Set(values.map((row) => row.language))].sort(),
      }];
    }));
}

export function referenceCoverage(total: number, resolved: number, external: number): ReferenceCoverage {
  const classified = Math.min(total, resolved + external);
  return {
    total,
    resolved,
    external,
    unresolved: Math.max(0, total - classified),
    resolutionRate: ratio(classified, total),
  };
}

export function aggregateResolutionMethods(rows: ResolutionMethodRow[]): ResolutionMethodMetric[] {
  const totals = countBy(rows, (row) => row.entity, (row) => row.count);
  const grouped = new Map<string, { entity: ResolutionMethodMetric['entity']; method: string; count: number }>();
  for (const row of rows) {
    const key = `${row.entity}\0${row.method}`;
    const current = grouped.get(key) ?? { entity: row.entity, method: row.method, count: 0 };
    current.count += row.count;
    grouped.set(key, current);
  }
  return [...grouped.values()]
    .map((row) => ({ ...row, rate: row.count / (totals[row.entity] ?? row.count) }))
    .sort((a, b) => a.entity.localeCompare(b.entity) || b.count - a.count || a.method.localeCompare(b.method));
}

export function aggregateRelationshipCoverage(rows: ResolutionMethodRow[]): ReferenceCoverage {
  const relationshipRows = rows.filter((row) => row.entity === 'relationship');
  const total = sum(relationshipRows, (row) => row.count);
  const resolved = sum(relationshipRows, (row) => row.resolved);
  const external = sum(relationshipRows, (row) => row.external);
  return referenceCoverage(total, resolved, external);
}

export function buildSpanEntityMetrics(
  rows: SpanRow[],
  invalidRows: SpanRow[],
): Record<string, { total: number; invalid: number }> {
  const totals = countBy(rows, (row) => row.entity);
  const invalid = countBy(invalidRows, (row) => row.entity);
  return Object.fromEntries(['symbol', 'call', 'type', 'relationship'].map((entity) => [entity, {
    total: totals[entity] ?? 0,
    invalid: invalid[entity] ?? 0,
  }]));
}

export function countRowsByFileLanguage<T extends { file_id: number }>(
  rows: T[],
  files: Map<number, InternalFileCoverageRow>,
  excessField?: keyof T,
): Record<string, number> {
  const result: Record<string, number> = {};
  for (const row of rows) {
    const language = files.get(row.file_id)?.language;
    if (!language) continue;
    const raw = excessField ? row[excessField] : 1;
    const amount = typeof raw === 'number' ? (excessField ? Math.max(0, raw - 1) : raw) : 1;
    result[language] = (result[language] ?? 0) + amount;
  }
  return result;
}

export function countBy<T>(
  values: readonly T[],
  key: (value: T) => string,
  amount: (value: T) => number = () => 1,
): Record<string, number> {
  const result: Record<string, number> = {};
  for (const value of values) {
    const name = key(value);
    result[name] = (result[name] ?? 0) + amount(value);
  }
  return result;
}

export function sum<T>(values: readonly T[], select: (value: T) => number): number {
  let total = 0;
  for (const value of values) total += select(value);
  return total;
}

export function excessCount(values: Array<{ count: number }>): number {
  return sum(values, (value) => Math.max(0, value.count - 1));
}

export function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}

export function detailObject(value: unknown, key: string): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const nested = (value as Record<string, unknown>)[key];
  return typeof nested === 'object' && nested !== null && !Array.isArray(nested)
    ? nested as Record<string, unknown>
    : null;
}

export function numericDetail(value: unknown, group: string, key: string): number {
  const raw = detailObject(value, group)?.[key];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
}

function parseJson(value: string | null | undefined): unknown | null {
  if (!value) return null;
  try { return JSON.parse(value) as unknown; } catch { return value; }
}

function readPromotedGeneration(
  db: Database.Database,
  branch: string | undefined,
): number | null {
  if (branch === undefined) {
    const rows = db.prepare(
      'SELECT DISTINCT generation FROM baseline_generations ORDER BY generation LIMIT 2',
    ).all() as Array<{ generation: number }>;
    return rows.length === 1 ? rows[0]!.generation : null;
  }
  const row = db.prepare(
    'SELECT generation FROM baseline_generations WHERE branch = ?',
  ).get(branch) as { generation: number } | undefined;
  return row?.generation ?? null;
}

function readLatestIndexRun(
  db: Database.Database,
  branch: string | undefined,
  layer?: string,
): IndexRunDbRow | undefined {
  const conditions: string[] = [];
  const params: string[] = [];
  if (branch !== undefined) {
    conditions.push('branch = ?');
    params.push(branch);
  }
  if (layer !== undefined) {
    conditions.push('layer = ?');
    params.push(layer);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  return db
    .prepare(`SELECT * FROM index_runs ${where} ORDER BY started_at DESC, rowid DESC LIMIT 1`)
    .get(...params) as IndexRunDbRow | undefined;
}

function readCandidateHeadSha(
  db: Database.Database,
  branch: string | undefined,
  generation: number | undefined,
  runId: string | undefined,
): string | null {
  const conditions = ["layer = 'baseline'"];
  const params: (string | number)[] = [];
  if (branch !== undefined) {
    conditions.push('branch = ?');
    params.push(branch);
  }
  if (generation !== undefined) {
    conditions.push('generation = ?');
    params.push(generation);
  }
  if (runId !== undefined) {
    conditions.push('id = ?');
    params.push(runId);
  }
  const row = db.prepare(
    `SELECT head_sha FROM index_runs WHERE ${conditions.join(' AND ')}
     ORDER BY started_at DESC, rowid DESC LIMIT 1`,
  ).get(...params) as { head_sha: string | null } | undefined;
  return row?.head_sha ?? null;
}

interface IndexRunDbRow {
  id: string;
  mode: string;
  root_dir: string;
  branch: string;
  layer: string;
  generation: number;
  head_sha: string | null;
  started_at: number;
  completed_at: number | null;
  status: string;
  fallback_degraded: number;
  error: string | null;
  config_json: string | null;
}

interface IndexerRunDbRow {
  run_id: string;
  provider: string;
  indexer: string;
  languages_json: string;
  status: string;
  attempted: number;
  fallback: number;
  files: number | null;
  symbols: number | null;
  call_refs: number | null;
  type_refs: number | null;
  imports: number | null;
  message: string | null;
  details_json: string | null;
  unit_key: string | null;
  unit_root: string | null;
}

function mapIndexRun(row: IndexRunDbRow): IndexRunInfo {
  return {
    id: row.id,
    mode: row.mode,
    rootDir: row.root_dir,
    branch: row.branch,
    layer: row.layer,
    generation: row.generation,
    headSha: row.head_sha,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    status: row.status,
    fallbackDegraded: row.fallback_degraded !== 0,
    error: row.error,
    config: parseJson(row.config_json),
  };
}

function mapIndexerRun(row: IndexerRunDbRow): IndexerRunInfo {
  const parsedLanguages = parseJson(row.languages_json);
  return {
    provider: row.provider,
    indexer: row.indexer,
    languages: Array.isArray(parsedLanguages)
      ? parsedLanguages.filter((value): value is string => typeof value === 'string')
      : [],
    status: row.status,
    attempted: row.attempted !== 0,
    fallback: row.fallback !== 0,
    files: row.files,
    symbols: row.symbols,
    callRefs: row.call_refs,
    typeRefs: row.type_refs,
    imports: row.imports,
    message: row.message,
    details: parseJson(row.details_json),
    runId: row.run_id,
    unitKey: row.unit_key ?? null,
    unitRoot: row.unit_root ?? null,
  };
}
