import type { Database } from '../db/read-only.js';
import { fileScope } from '../db/queries/helpers.js';
import type { ResolutionMethod } from '../resolution/resolution-method.js';
import { nullableStorageCharacterToPresentation, nullableStorageLineToPresentation } from '../source-coordinates.js';
import type { GraphArgs } from './types.js';

export interface GraphEdge {
  source_id: number | null;
  source_name: string;
  source_parent_symbol_id?: number | null;
  source_parent_name?: string | null;
  source_file_path?: string | null;
  source_branch: string;
  source_language?: string;
  source_unit?: string;
  target_id: number | null;
  target_name: string;
  target_file_path?: string | null;
  target_language?: string | null;
  target_unit?: string;
  call_kind?: string;
  ref_kind?: string;
  hop?: number;
  line?: number | null;
  character?: number | null;
  resolution_method?: ResolutionMethod;
  definition_path?: string | null;
  definition_line?: number | null;
  definition_character?: number | null;
}

export type CompactGraphEdge = Omit<
  GraphEdge,
  | 'line'
  | 'character'
  | 'resolution_method'
  | 'definition_path'
  | 'definition_line'
  | 'definition_character'
  | 'source_language'
  | 'target_language'
  | 'source_unit'
  | 'target_unit'
>;

interface EdgeQuerySpec {
  selectFrom: string;
  sourceCol: string;
  targetCol: string;
  branchCol: string;
  sourceFileAlias: string;
  targetFileAlias: string;
  baseConditions: readonly string[];
  present: boolean;
}

const STRUCTURAL_EDGE_QUERIES: Record<GraphArgs['kind'], EdgeQuerySpec> = {
  call: {
    selectFrom: `SELECT sr.caller_id  AS source_id,
              s_caller.name AS source_name,
              s_caller.parent_symbol_id AS source_parent_symbol_id,
              sp_caller.name AS source_parent_name,
              f_caller.path AS source_file_path,
              f_caller.branch AS source_branch,
              f_caller.language AS source_language,
              u_src.unit_key AS source_unit,
              sr.callee_id  AS target_id,
              sr.callee_name AS target_name,
              COALESCE(f_callee.path, sr.definition_path) AS target_file_path,
              f_callee.language AS target_language,
              u_dst.unit_key AS target_unit,
              sr.call_kind  AS call_kind,
              sr.call_line AS line,
              sr.call_character AS character,
              sr.resolution_method AS resolution_method,
              sr.definition_path AS definition_path,
              sr.definition_line AS definition_line,
              sr.definition_character AS definition_character
         FROM effective_symbol_refs sr
         JOIN effective_symbols s_caller ON s_caller.id = sr.caller_id
         JOIN effective_files f_caller ON f_caller.id = s_caller.file_id
         LEFT JOIN effective_project_units u_src ON u_src.id = f_caller.unit_id
         LEFT JOIN effective_symbols sp_caller ON sp_caller.id = s_caller.parent_symbol_id
         LEFT JOIN effective_symbols s_callee ON s_callee.id = sr.callee_id
         LEFT JOIN effective_files f_callee ON f_callee.id = s_callee.file_id
         LEFT JOIN effective_project_units u_dst ON u_dst.id = f_callee.unit_id`,
    sourceCol: 'sr.caller_id',
    targetCol: 'sr.callee_id',
    branchCol: 'f_caller.branch',
    sourceFileAlias: 'f_caller',
    targetFileAlias: 'f_callee',
    baseConditions: ['(sr.callee_id IS NULL OR s_callee.id IS NOT NULL)'],
    present: true,
  },
  import: {
    selectFrom: `SELECT fi.file_id   AS source_id,
              f_src.path   AS source_name,
              f_src.branch AS source_branch,
              f_src.language AS source_language,
              u_src.unit_key AS source_unit,
              fi.resolved_id AS target_id,
              COALESCE(f_dst.path, fi.raw_import) AS target_name,
              f_dst.language AS target_language,
              u_dst.unit_key AS target_unit
         FROM effective_file_imports fi
         JOIN effective_files f_src ON f_src.id = fi.file_id
         LEFT JOIN effective_project_units u_src ON u_src.id = f_src.unit_id
         LEFT JOIN effective_files f_dst ON f_dst.id = fi.resolved_id
         LEFT JOIN effective_project_units u_dst ON u_dst.id = f_dst.unit_id`,
    sourceCol: 'fi.file_id',
    targetCol: 'fi.resolved_id',
    branchCol: 'f_src.branch',
    sourceFileAlias: 'f_src',
    targetFileAlias: 'f_dst',
    baseConditions: ['(fi.resolved_id IS NULL OR f_dst.id IS NOT NULL)'],
    present: false,
  },
  inheritance: {
    selectFrom: `SELECT rel.source_symbol_id AS source_id,
              s_src.name AS source_name,
              f_src.path AS source_file_path,
              f_src.branch AS source_branch,
              f_src.language AS source_language,
              u_src.unit_key AS source_unit,
              rel.target_symbol_id AS target_id,
              COALESCE(s_dst.name, rel.target_symbol_name) AS target_name,
              COALESCE(f_dst.path, rel.definition_path) AS target_file_path,
              f_dst.language AS target_language,
              u_dst.unit_key AS target_unit,
              rel.relationship_type AS ref_kind,
              rel.line AS line,
              rel.character AS character,
              rel.resolution_method AS resolution_method,
              rel.definition_path AS definition_path,
              rel.definition_line AS definition_line,
              rel.definition_character AS definition_character
         FROM effective_symbol_relationships rel
         JOIN effective_symbols s_src ON s_src.id = rel.source_symbol_id
         JOIN effective_files f_src ON f_src.id = s_src.file_id
         LEFT JOIN effective_project_units u_src ON u_src.id = f_src.unit_id
         LEFT JOIN effective_symbols s_dst ON s_dst.id = rel.target_symbol_id
         LEFT JOIN effective_files f_dst ON f_dst.id = s_dst.file_id
         LEFT JOIN effective_project_units u_dst ON u_dst.id = f_dst.unit_id`,
    sourceCol: 'rel.source_symbol_id',
    targetCol: 'rel.target_symbol_id',
    branchCol: 'f_src.branch',
    sourceFileAlias: 'f_src',
    targetFileAlias: 'f_dst',
    baseConditions: [
      "rel.relationship_type IN ('extends', 'implements')",
      '(rel.target_symbol_id IS NULL OR s_dst.id IS NOT NULL)',
    ],
    present: true,
  },
  type_dependency: {
    selectFrom: `SELECT tr.symbol_id AS source_id,
              COALESCE(s_src.name, '') AS source_name,
              f_src.path AS source_file_path,
              f_src.branch AS source_branch,
              f_src.language AS source_language,
              u_src.unit_key AS source_unit,
              tr.type_id AS target_id,
              COALESCE(s_dst.name, tr.type_name) AS target_name,
              COALESCE(f_dst.path, tr.definition_path) AS target_file_path,
              f_dst.language AS target_language,
              u_dst.unit_key AS target_unit,
              tr.ref_kind AS ref_kind,
              tr.ref_line AS line,
              tr.ref_character AS character,
              tr.resolution_method AS resolution_method,
              tr.definition_path AS definition_path,
              tr.definition_line AS definition_line,
              tr.definition_character AS definition_character
         FROM effective_type_refs tr
         JOIN effective_files f_src ON f_src.id = tr.file_id
         LEFT JOIN effective_project_units u_src ON u_src.id = f_src.unit_id
         LEFT JOIN effective_symbols s_src ON s_src.id = tr.symbol_id
         LEFT JOIN effective_symbols s_dst ON s_dst.id = tr.type_id
         LEFT JOIN effective_files f_dst ON f_dst.id = s_dst.file_id
         LEFT JOIN effective_project_units u_dst ON u_dst.id = f_dst.unit_id`,
    sourceCol: 'tr.symbol_id',
    targetCol: 'tr.type_id',
    branchCol: 'f_src.branch',
    sourceFileAlias: 'f_src',
    targetFileAlias: 'f_dst',
    baseConditions: ['(tr.type_id IS NULL OR s_dst.id IS NOT NULL)'],
    present: true,
  },
};

function getStructuralEdges(
  db: Database.Database,
  args: GraphArgs,
  limit: number,
  present = true,
): GraphEdge[] {
  const spec = STRUCTURAL_EDGE_QUERIES[args.kind] ?? STRUCTURAL_EDGE_QUERIES.type_dependency;
  const conditions = [...spec.baseConditions];
  const params: Array<string | number> = [];

  if (args.source_id !== undefined) {
    conditions.push(`${spec.sourceCol} = ?`);
    params.push(args.source_id);
  }
  if (args.target_id !== undefined) {
    conditions.push(`${spec.targetCol} = ?`);
    params.push(args.target_id);
  }
  const scope = fileScope(spec.sourceFileAlias, { branch: args.branch, unit: args.unit });
  conditions.push(...scope.clauses);
  params.push(...scope.params);
  if (args.language !== undefined) {
    conditions.push(`${spec.sourceFileAlias}.language = ? AND (${spec.targetFileAlias}.id IS NULL OR ${spec.targetFileAlias}.language = ?)`);
    params.push(args.language, args.language);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const edges = db.prepare(`${spec.selectFrom}\n        ${whereClause}\n        LIMIT ?`).all(...params, limit) as GraphEdge[];
  return edges.map((edge) => present ? normalizeGraphEdge(edge, spec.present) : edge);
}

function normalizeGraphEdge(edge: GraphEdge, presentCoords: boolean): GraphEdge {
  const normalized: GraphEdge = presentCoords ? presentGraphEdge(edge) : { ...edge };
  if (normalized.source_unit == null) delete normalized.source_unit;
  if (normalized.target_unit == null) delete normalized.target_unit;
  return normalized;
}

function presentGraphEdge(edge: GraphEdge): GraphEdge {
  const presented = { ...edge };
  if (edge.line !== undefined) {
    presented.line = nullableStorageLineToPresentation(edge.line);
  }
  if (edge.character !== undefined) {
    presented.character = nullableStorageCharacterToPresentation(edge.character);
  }
  if (edge.definition_line !== undefined) {
    presented.definition_line = nullableStorageLineToPresentation(edge.definition_line);
  }
  if (edge.definition_character !== undefined) {
    presented.definition_character = nullableStorageCharacterToPresentation(edge.definition_character);
  }
  return presented;
}


export interface CallEdge { callee_id: number; callee_name: string; call_line: number; resolution_method: string; }

export interface ReverseGraphSpec {
  nodeCol: string;
  recursiveSelect: string;
  recursiveJoins: string;
  recursiveBranchJoin?: string;
  recursiveExtraWhere?: string;
  outerSelect: string;
  outerJoins: string;
  outerExtraWhere?: string;
  groupBy: string;
  orderBy: string;
}

export class GraphStore {
  constructor(private readonly db: Database.Database) {}

  edges(args: GraphArgs, limit: number): GraphEdge[] { return getStructuralEdges(this.db, args, limit); }

  outgoingCalls(callerId: number, options: { branch?: string; languages?: readonly string[] } = {}): CallEdge[] {
    const spec = STRUCTURAL_EDGE_QUERIES.call;
    const conditions = ['sr.caller_id = ?', 'sr.callee_id IS NOT NULL'];
    const params: Array<string | number> = [callerId];
    if (options.branch !== undefined) { conditions.push('f_caller.branch = ?', 'f_callee.branch = ?'); params.push(options.branch, options.branch); }
    if (options.languages?.length) { conditions.push('f_callee.language IN (' + options.languages.map(() => '?').join(', ') + ')'); params.push(...options.languages); }
    return (this.db.prepare(spec.selectFrom + ' WHERE ' + conditions.join(' AND ') + ' ORDER BY sr.call_line ASC').all(...params) as GraphEdge[])
      .map(edge => ({ callee_id: edge.target_id!, callee_name: edge.target_name, call_line: edge.line!, resolution_method: edge.resolution_method! }));
  }

  reverse<T>(spec: ReverseGraphSpec, seeds: readonly number[], scope: { branch?: string; language?: string; unit?: string }, depth: number, limit: number): T[] {
    if (seeds.length === 0) return [];
    const params: Array<string | number> = [JSON.stringify(seeds), depth];
    const recursiveBranchJoin = scope.branch !== undefined ? (spec.recursiveBranchJoin ?? '') : '';
    const recursiveBranchCond = scope.branch !== undefined ? 'AND f_r.branch = ?' : '';
    if (scope.branch !== undefined) params.push(scope.branch);
    const outer = fileScope('f', scope);
    params.push(...outer.params, limit);
    return this.db.prepare(`WITH RECURSIVE
      seeds(id) AS (SELECT value FROM json_each(?)),
      reachable(${spec.nodeCol}, depth) AS (
        SELECT id, 0 FROM seeds UNION SELECT ${spec.recursiveSelect}, r.depth + 1
        FROM reachable r ${spec.recursiveJoins} ${recursiveBranchJoin}
        WHERE r.depth < ? ${spec.recursiveExtraWhere ?? ''} ${recursiveBranchCond}
      ),
      min_depths(${spec.nodeCol}, hop) AS (SELECT ${spec.nodeCol}, MIN(depth) FROM reachable GROUP BY ${spec.nodeCol})
      SELECT ${spec.outerSelect} FROM min_depths e ${spec.outerJoins}
      WHERE e.hop > 0 ${spec.outerExtraWhere ?? ''} ${outer.clauses.map((clause) => `AND ${clause}`).join(' ')}
      GROUP BY ${spec.groupBy} ORDER BY ${spec.orderBy} LIMIT ?`).all(...params) as T[];
  }
}
