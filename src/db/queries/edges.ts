/**
 * @module lore-server/db/queries/edges
 *
 * Resolved call-graph edges, type refs, and symbol relationship queries.
 */

import type Database from 'better-sqlite3';
import {
  nullableStorageCharacterToPresentation,
  nullableStorageLineToPresentation,
  storageLineToPresentation,
} from '../../source-coordinates.js';

// ─── Shared edge-list filter helper ──────────────────────────────────────────

interface CommonEdgeListOptions {
  resolvedOnly?: boolean;
  fileId?: number;
  branch?: string;
  methods?: string[];
  limit?: number;
}

interface EdgeFilterColumns {
  targetCol: string;
  targetJoinCol: string;
  fileIdCol: string;
  branchCol: string;
  methodCol: string;
}

function buildEdgeFilterWhere(
  options: CommonEdgeListOptions,
  cols: EdgeFilterColumns,
  extra?: { clause: string; value: string | number },
): { whereClause: string; params: Array<string | number> } {
  const where: string[] = [`(${cols.targetCol} IS NULL OR ${cols.targetJoinCol} IS NOT NULL)`];
  const params: Array<string | number> = [];

  if (options.resolvedOnly) {
    where.push(`${cols.targetCol} IS NOT NULL`);
  }
  if (options.fileId !== undefined) {
    where.push(`${cols.fileIdCol} = ?`);
    params.push(options.fileId);
  }
  if (options.branch !== undefined) {
    where.push(`${cols.branchCol} = ?`);
    params.push(options.branch);
  }
  if (extra) {
    where.push(extra.clause);
    params.push(extra.value);
  }
  if (options.methods !== undefined && options.methods.length > 0) {
    const ph = options.methods.map(() => '?').join(', ');
    where.push(`${cols.methodCol} IN (${ph})`);
    params.push(...options.methods);
  }

  params.push(options.limit ?? 100_000);
  return { whereClause: `WHERE ${where.join(' AND ')}`, params };
}

// ─── Resolved call-graph edges ────────────────────────────────────────────────

export interface ResolvedEdge {
  ref_id: number;
  caller_id: number;
  caller_name: string;
  caller_kind: string;
  caller_file_id: number;
  caller_file_path: string;
  callee_id: number | null;
  callee_name: string;
  callee_kind: string | null;
  callee_file_id: number | null;
  callee_file_path: string | null;
  /** One-based source line. */
  call_line: number;
  /** One-based UTF-16 character, or null when unavailable. */
  call_character: number | null;
  call_kind: string;
  resolution_method: string;
}

export interface ListResolvedEdgesOptions extends CommonEdgeListOptions {}

/**
 * Returns pre-resolved call-graph edges from `symbol_refs`, joining through
 * `symbols` and `files` to denormalize caller/callee metadata.
 */
export function listResolvedEdges(
  db: Database.Database,
  options: ListResolvedEdgesOptions = {},
): ResolvedEdge[] {
  const { whereClause, params } = buildEdgeFilterWhere(options, {
    targetCol: 'sr.callee_id',
    targetJoinCol: 's_callee.id',
    fileIdCol: 'sr.file_id',
    branchCol: 'f_caller.branch',
    methodCol: 'sr.resolution_method',
  });

  const rows = db
    .prepare(
      `SELECT sr.id          AS ref_id,
              sr.caller_id,
              s_caller.name  AS caller_name,
              s_caller.kind  AS caller_kind,
              s_caller.file_id AS caller_file_id,
              f_caller.path  AS caller_file_path,
              sr.callee_id,
              sr.callee_name,
              s_callee.kind  AS callee_kind,
              s_callee.file_id AS callee_file_id,
              f_callee.path  AS callee_file_path,
              sr.call_line,
              sr.call_character,
              sr.call_kind,
              sr.resolution_method
         FROM effective_symbol_refs sr
         JOIN effective_symbols s_caller  ON s_caller.id = sr.caller_id
         JOIN effective_files   f_caller  ON f_caller.id = s_caller.file_id
         LEFT JOIN effective_symbols s_callee ON s_callee.id = sr.callee_id
         LEFT JOIN effective_files   f_callee ON f_callee.id = s_callee.file_id
         ${whereClause}
         ORDER BY sr.caller_id ASC, sr.call_line ASC
         LIMIT ?`,
    )
    .all(...params) as ResolvedEdge[];
  return rows.map((row) => ({
    ...row,
    call_line: storageLineToPresentation(row.call_line),
    call_character: nullableStorageCharacterToPresentation(row.call_character),
  }));
}

// ─── Type-ref edges ───────────────────────────────────────────────────────────

export interface TypeRefEdge {
  ref_id: number;
  symbol_id: number | null;
  symbol_name: string | null;
  symbol_kind: string | null;
  symbol_file_id: number | null;
  symbol_file_path: string | null;
  type_id: number | null;
  type_name: string;
  type_name_bare: string;
  type_kind: string | null;
  type_file_id: number | null;
  type_file_path: string | null;
  ref_kind: string;
  /** One-based source line. */
  ref_line: number;
  /** One-based UTF-16 character, or null when unavailable. */
  ref_character: number | null;
  resolution_method: string;
}

export interface ListTypeRefsOptions extends CommonEdgeListOptions {}

/**
 * Returns type-reference edges from `type_refs`, joining through
 * `symbols` and `files` to denormalize source/target metadata.
 */
export function listTypeRefs(
  db: Database.Database,
  options: ListTypeRefsOptions = {},
): TypeRefEdge[] {
  const { whereClause, params } = buildEdgeFilterWhere(options, {
    targetCol: 'tr.type_id',
    targetJoinCol: 's_dst.id',
    fileIdCol: 'tr.file_id',
    branchCol: 'f_src.branch',
    methodCol: 'tr.resolution_method',
  });

  const rows = db
    .prepare(
      `SELECT tr.id           AS ref_id,
              tr.symbol_id,
              s_src.name      AS symbol_name,
              s_src.kind      AS symbol_kind,
              s_src.file_id   AS symbol_file_id,
              f_src.path      AS symbol_file_path,
              tr.type_id,
              tr.type_name,
              tr.type_name_bare,
              s_dst.kind      AS type_kind,
              s_dst.file_id   AS type_file_id,
              f_dst.path      AS type_file_path,
              tr.ref_kind,
              tr.ref_line,
              tr.ref_character,
              tr.resolution_method
         FROM effective_type_refs tr
         JOIN effective_files f_src ON f_src.id = tr.file_id
         LEFT JOIN effective_symbols s_src ON s_src.id = tr.symbol_id
         LEFT JOIN effective_symbols s_dst ON s_dst.id = tr.type_id
         LEFT JOIN effective_files   f_dst ON f_dst.id = s_dst.file_id
         ${whereClause}
         ORDER BY tr.file_id ASC, tr.ref_line ASC
         LIMIT ?`,
    )
    .all(...params) as TypeRefEdge[];
  return rows.map((row) => ({
    ...row,
    ref_line: storageLineToPresentation(row.ref_line),
    ref_character: nullableStorageCharacterToPresentation(row.ref_character),
  }));
}

// ─── Symbol-relationship edges ────────────────────────────────────────────────

export interface SymbolRelationshipEdge {
  ref_id: number;
  source_symbol_id: number | null;
  source_name: string | null;
  source_kind: string | null;
  source_file_id: number | null;
  source_file_path: string | null;
  target_symbol_id: number | null;
  target_symbol_name: string;
  target_kind: string | null;
  target_file_id: number | null;
  target_file_path: string | null;
  relationship_type: string;
  /** One-based source line, or null when unavailable. */
  line: number | null;
  /** One-based UTF-16 character, or null when unavailable. */
  character: number | null;
  resolution_method: string;
}

export interface ListSymbolRelationshipsOptions extends CommonEdgeListOptions {
  /** Filter by relationship type (e.g. 'extends', 'implements'). */
  relationshipType?: string;
}

/**
 * Returns symbol-relationship edges (extends, implements, etc.) from
 * `symbol_relationships`, joining through `symbols` and `files`.
 */
export function listSymbolRelationships(
  db: Database.Database,
  options: ListSymbolRelationshipsOptions = {},
): SymbolRelationshipEdge[] {
  const { whereClause, params } = buildEdgeFilterWhere(
    options,
    {
      targetCol: 'rel.target_symbol_id',
      targetJoinCol: 's_dst.id',
      fileIdCol: 'rel.file_id',
      branchCol: 'f_src.branch',
      methodCol: 'rel.resolution_method',
    },
    options.relationshipType !== undefined
      ? { clause: 'rel.relationship_type = ?', value: options.relationshipType }
      : undefined,
  );

  const rows = db
    .prepare(
      `SELECT rel.id               AS ref_id,
              rel.source_symbol_id,
              s_src.name           AS source_name,
              s_src.kind           AS source_kind,
              s_src.file_id        AS source_file_id,
              f_src.path           AS source_file_path,
              rel.target_symbol_id,
              rel.target_symbol_name,
              s_dst.kind           AS target_kind,
              s_dst.file_id        AS target_file_id,
              f_dst.path           AS target_file_path,
              rel.relationship_type,
              rel.line,
              rel.character,
              rel.resolution_method
         FROM effective_symbol_relationships rel
         JOIN effective_files f_src ON f_src.id = rel.file_id
         LEFT JOIN effective_symbols s_src ON s_src.id = rel.source_symbol_id
         LEFT JOIN effective_symbols s_dst ON s_dst.id = rel.target_symbol_id
         LEFT JOIN effective_files   f_dst ON f_dst.id = s_dst.file_id
         ${whereClause}
         ORDER BY rel.file_id ASC, rel.line ASC
         LIMIT ?`,
    )
    .all(...params) as SymbolRelationshipEdge[];
  return rows.map((row) => ({
    ...row,
    line: nullableStorageLineToPresentation(row.line),
    character: nullableStorageCharacterToPresentation(row.character),
  }));
}
