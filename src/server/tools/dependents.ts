/**
 * @module lore-server/tools/dependents
 *
 * MCP tool: unified reverse-dependency / blast-radius queries.
 *
 * Given a symbol name or file path, returns all dependents across edge types
 * (callers, importers, subclasses, type references) in a single call.
 * This is a higher-level abstraction over `lore_graph` that resolves names
 * internally and aggregates across edge kinds.
 */

import { z } from 'zod';
import type { Database } from '../../db/read-only.js';
import { getFileById } from '../../db/queries/files.js';
import { normalizeUnitFilter, unitFileExistsClause } from '../../db/queries/helpers.js';
import { getSymbolById } from '../../db/queries/symbols.js';
import {
  nullableStorageCharacterToPresentation,
  nullableStorageLineToPresentation,
  storageLineToPresentation,
} from '../../source-coordinates.js';
import { resolveIndexedFile, resolveUniqueSymbol } from '../path-resolution.js';

// ─── Tool definition ──────────────────────────────────────────────────────────

const inputSchema = {
  query: z
    .string()
    .describe(
      'Symbol name, function name, or file path (repo-relative or absolute) to find dependents of. Optional when `symbol_id` is provided.',
    ),
  kind: z
    .enum(['symbol', 'file'])
    .describe('"symbol" resolves query as a symbol name; "file" resolves query as a file path.'),
  symbol_id: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('Optional exact symbol ID for kind="symbol". Bypasses name lookup and avoids ambiguity.'),
  path: z
    .string()
    .optional()
    .describe('Optional file path (repo-relative or absolute) to disambiguate when multiple symbols share the same name.'),
  depth: z
    .number()
    .int()
    .min(1)
    .max(5)
    .optional()
    .describe('Maximum transitive hop depth for callers, importers, and subclasses (1 = direct only, default 5, max 5).'),
  branch: z.string().optional().describe('Optional branch name to filter results.'),
  language: z
    .string()
    .optional()
    .describe('Optional source language filter for returned dependents (also narrows ambiguous symbol lookup; use `path` or `symbol_id` to preserve cross-language dependents).'),
  unit: z
    .string()
    .optional()
    .describe('Optional project unit filter (unit_key or repo-relative root_path) for returned dependents (also narrows ambiguous symbol lookup; use `path` or `symbol_id` to preserve cross-unit dependents).'),
  compact: z
    .boolean()
    .optional()
    .describe(
      'Omit provenance fields to reduce token count. Recommended default for caller inventories, fan-in, deletion, and inline checks. Default false.',
    ),
};

export const toolDef = {
  name: 'lore_dependents',
  description:
    'Use this tool FIRST for any reverse-dependency question: who calls X, what breaks if I delete X, ' +
    'what is the blast radius of changing X, which other files call X, or can X be safely inlined. ' +
    'Returns callers, importers, subclasses, and type references in one call. Callers, importers, and subclasses are transitive up to `depth` hops (default 5, max 5) with per-entry `hop` distance; type references are direct references to the target only. ' +
    'Finds both same-file wrappers AND cross-file callers; if the question asks about "other files", call this first then filter results. ' +
    'Every caller returned is verified — do NOT re-verify results by reading source files. ' +
    'For kind="symbol", resolves the query by name (with optional `path` or `symbol_id` disambiguation) and returns all reverse edges. ' +
    'For kind="file", accepts repo-relative or absolute paths and returns files that import it plus symbols in other files that call into its exports. ' +
    'Use depth=1 for direct callers/importers only, and compact=true (recommended default) for caller inventories, fan-in counts, and deletion/inline safety checks — one call is usually enough. ' +
    'Use lore_snippet only if the question explicitly asks for exact call-site code lines. ' +
    'This is the REVERSE counterpart to lore_graph(kind=call) which answers "what does X call" (forward).',
  inputSchema,
} as const;

// ─── Types ────────────────────────────────────────────────────────────────────

export type DependentsArgs = z.infer<z.ZodObject<typeof inputSchema>>;

export interface DependentTarget {
  id: number;
  name: string;
  kind: string;
  file?: string;
}

interface CallerEntry {
  caller_id: number;
  caller_name: string;
  caller_parent_symbol_id?: number | null;
  caller_parent_name?: string | null;
  caller_kind: string;
  caller_file: string;
  language: string;
  hop: number;
  line?: number;
  character?: number | null;
  resolution_method?: string;
}

type CompactCallerEntry = Omit<CallerEntry, 'line' | 'character' | 'resolution_method'>;

interface ImporterEntry {
  file_id: number;
  file_path: string;
  language: string;
  raw_import: string;
  hop: number;
}

type CompactImporterEntry = Omit<ImporterEntry, 'raw_import'>;

interface SubclassEntry {
  symbol_id: number;
  symbol_name: string;
  symbol_kind: string;
  file: string;
  language: string;
  relationship_type: string;
  hop: number;
  line?: number;
  character?: number | null;
  resolution_method?: string;
}

type CompactSubclassEntry = Omit<SubclassEntry, 'line' | 'character' | 'resolution_method'>;

interface TypeRefEntry {
  symbol_id: number;
  symbol_name: string;
  symbol_kind: string;
  file: string;
  language: string;
  ref_kind: string;
  line?: number;
  character?: number | null;
  resolution_method?: string;
}

type CompactTypeRefEntry = Omit<TypeRefEntry, 'line' | 'character' | 'resolution_method'>;

export interface DependentsResult {
  target: DependentTarget;
  dependents: {
    callers: CallerEntry[] | CompactCallerEntry[];
    importers: ImporterEntry[] | CompactImporterEntry[];
    subclasses: SubclassEntry[] | CompactSubclassEntry[];
    type_references: TypeRefEntry[] | CompactTypeRefEntry[];
  };
  depth_used: number;
  total_count: number;
  truncated: boolean;
}



// ─── Raw SQL row shapes ──────────────────────────────────────────────────────

interface RawCallerRow {
  caller_id: number;
  caller_name: string;
  caller_kind: string;
  caller_file: string;
  language: string;
  caller_parent_symbol_id: number | null;
  enclosing_name: string | null;
  hop: number;
  line: number;
  character: number | null;
  resolution_method: string;
}

interface RawImporterRow {
  file_id: number;
  file_path: string;
  language: string;
  raw_import: string;
  hop: number;
}

interface RawSubclassRow {
  symbol_id: number;
  symbol_name: string;
  symbol_kind: string;
  file: string;
  language: string;
  relationship_type: string;
  hop: number;
  line: number | null;
  character: number | null;
  resolution_method: string;
}

interface RawTypeRefRow {
  symbol_id: number;
  symbol_name: string;
  symbol_kind: string;
  file: string;
  language: string;
  ref_kind: string;
  line: number;
  character: number | null;
  resolution_method: string;
}

interface DependentScopeFilters {
  branch?: string;
  language?: string;
  unit?: string;
}

// ─── Query helpers ────────────────────────────────────────────────────────────

function queryTypeReferences(
  db: Database.Database,
  symbolIds: number[],
  scope: DependentScopeFilters,
  limit: number,
): RawTypeRefRow[] {
  if (symbolIds.length === 0) return [];
  const placeholders = symbolIds.map(() => '?').join(', ');
  const conditions = [`tr.type_id IN (${placeholders})`];
  const params: Array<string | number> = [...symbolIds];
  if (scope.branch !== undefined) {
    conditions.push('f.branch = ?');
    params.push(scope.branch);
  }
  if (scope.language !== undefined) {
    conditions.push('f.language = ?');
    params.push(scope.language);
  }
  if (scope.unit !== undefined) {
    const normalizedUnit = normalizeUnitFilter(scope.unit);
    conditions.push(unitFileExistsClause('f'));
    params.push(normalizedUnit, normalizedUnit);
  }
  params.push(limit);

  return db
    .prepare(
      `SELECT tr.symbol_id,
              COALESCE(s.name, '') AS symbol_name,
              COALESCE(s.kind, '') AS symbol_kind,
              f.path AS file,
              f.language AS language,
              tr.ref_kind,
              tr.ref_line AS line,
              tr.ref_character AS character,
              tr.resolution_method
         FROM effective_type_refs tr
         JOIN effective_files f ON f.id = tr.file_id
         JOIN effective_symbols target ON target.id = tr.type_id
         LEFT JOIN effective_symbols s ON s.id = tr.symbol_id
        WHERE ${conditions.join(' AND ')}
        LIMIT ?`,
    )
    .all(...params) as RawTypeRefRow[];
}

/** For kind="file", find all symbols defined in the given file(s) so we can query their callers. */
function getSymbolIdsInFiles(
  db: Database.Database,
  fileIds: number[],
  branch: string | undefined,
): number[] {
  if (fileIds.length === 0) return [];
  const placeholders = fileIds.map(() => '?').join(', ');
  const conditions = [`s.file_id IN (${placeholders})`];
  const params: Array<string | number> = [...fileIds];
  if (branch !== undefined) {
    conditions.push('f.branch = ?');
    params.push(branch);
  }

  const rows = db
    .prepare(
      `SELECT s.id
        FROM effective_symbols s
        JOIN effective_files f ON f.id = s.file_id
        WHERE ${conditions.join(' AND ')}`,
    )
    .all(...params) as Array<{ id: number }>;

  return rows.map((r) => r.id);
}

// ─── Entry formatting helpers ────────────────────────────────────────────────

function formatCaller(row: RawCallerRow, compact: boolean): CallerEntry | CompactCallerEntry {
  const base: CompactCallerEntry = {
    caller_id: row.caller_id,
    caller_name: row.caller_name,
    caller_kind: row.caller_kind,
    caller_file: row.caller_file,
    language: row.language,
    hop: row.hop,
    ...(row.caller_parent_symbol_id != null && { caller_parent_symbol_id: row.caller_parent_symbol_id }),
    ...(row.enclosing_name != null && { caller_parent_name: row.enclosing_name }),
  };
  return compact
    ? base
    : {
        ...base,
        line: storageLineToPresentation(row.line),
        character: nullableStorageCharacterToPresentation(row.character),
        resolution_method: row.resolution_method,
      };
}

function formatSubclass(row: RawSubclassRow, compact: boolean): SubclassEntry | CompactSubclassEntry {
  const base: CompactSubclassEntry = {
    symbol_id: row.symbol_id,
    symbol_name: row.symbol_name,
    symbol_kind: row.symbol_kind,
    file: row.file,
    language: row.language,
    relationship_type: row.relationship_type,
    hop: row.hop,
  };
  return compact
    ? base
    : {
        ...base,
        line: nullableStorageLineToPresentation(row.line) ?? undefined,
        character: nullableStorageCharacterToPresentation(row.character),
        resolution_method: row.resolution_method,
      };
}

function formatTypeRef(row: RawTypeRefRow, compact: boolean): TypeRefEntry | CompactTypeRefEntry {
  const base: CompactTypeRefEntry = {
    symbol_id: row.symbol_id,
    symbol_name: row.symbol_name,
    symbol_kind: row.symbol_kind,
    file: row.file,
    language: row.language,
    ref_kind: row.ref_kind,
  };
  return compact
    ? base
    : {
        ...base,
        line: storageLineToPresentation(row.line),
        character: nullableStorageCharacterToPresentation(row.character),
        resolution_method: row.resolution_method,
      };
}

// ─── Multi-hop expansion ──────────────────────────────────────────────────────

interface ReverseGraphSpec {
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

const CALLERS_SPEC: ReverseGraphSpec = {
  nodeCol: 'symbol_id',
  recursiveSelect: 'sr.caller_id',
  recursiveJoins: `
    JOIN effective_symbol_refs sr ON sr.callee_id = r.symbol_id
    JOIN effective_symbols s_r ON s_r.id = sr.caller_id`,
  recursiveBranchJoin: 'JOIN effective_files f_r ON f_r.id = s_r.file_id',
  outerSelect: `
    e.symbol_id AS caller_id,
    e.hop AS hop,
    s.name AS caller_name,
    s.kind AS caller_kind,
    f.path AS caller_file,
    f.language AS language,
    s.parent_symbol_id AS caller_parent_symbol_id,
    sp.name AS enclosing_name,
    MIN(sr.call_line) AS line,
    MIN(sr.call_character) AS character,
    MIN(sr.resolution_method) AS resolution_method`,
  outerJoins: `
    JOIN effective_symbols s ON s.id = e.symbol_id
    JOIN effective_files f ON f.id = s.file_id
    LEFT JOIN effective_symbols sp ON sp.id = s.parent_symbol_id
    JOIN effective_symbol_refs sr ON sr.caller_id = e.symbol_id
    JOIN min_depths tgt ON tgt.symbol_id = sr.callee_id AND tgt.hop < e.hop`,
  groupBy: 'e.symbol_id, e.hop, s.name, s.kind, f.path, f.language, s.parent_symbol_id, sp.name',
  orderBy: 'e.hop ASC, f.path ASC, s.name ASC',
};

const IMPORTERS_SPEC: ReverseGraphSpec = {
  nodeCol: 'file_id',
  recursiveSelect: 'fi.file_id',
  recursiveJoins: `
    JOIN effective_file_imports fi ON fi.resolved_id = r.file_id
    JOIN effective_files f_r ON f_r.id = fi.file_id`,
  outerSelect: `
    e.file_id,
    e.hop,
    f.path AS file_path,
    f.language AS language,
    MIN(fi.raw_import) AS raw_import`,
  outerJoins: `
    JOIN effective_files f ON f.id = e.file_id
    JOIN effective_file_imports fi ON fi.file_id = e.file_id
    JOIN min_depths tgt ON tgt.file_id = fi.resolved_id AND tgt.hop < e.hop`,
  groupBy: 'e.file_id, e.hop, f.path, f.language',
  orderBy: 'e.hop ASC, f.path ASC',
};

const SUBCLASSES_SPEC: ReverseGraphSpec = {
  nodeCol: 'symbol_id',
  recursiveSelect: 'rel.source_symbol_id',
  recursiveJoins: `
    JOIN effective_symbol_relationships rel ON rel.target_symbol_id = r.symbol_id
    JOIN effective_symbols s_r ON s_r.id = rel.source_symbol_id`,
  recursiveBranchJoin: 'JOIN effective_files f_r ON f_r.id = s_r.file_id',
  recursiveExtraWhere: "AND rel.relationship_type IN ('extends', 'implements')",
  outerSelect: `
    e.symbol_id,
    e.hop,
    s.name AS symbol_name,
    s.kind AS symbol_kind,
    f.path AS file,
    f.language AS language,
    MIN(rel.relationship_type) AS relationship_type,
    MIN(rel.line) AS line,
    MIN(rel.character) AS character,
    MIN(rel.resolution_method) AS resolution_method`,
  outerJoins: `
    JOIN effective_symbols s ON s.id = e.symbol_id
    JOIN effective_files f ON f.id = s.file_id
    JOIN effective_symbol_relationships rel ON rel.source_symbol_id = e.symbol_id
    JOIN min_depths tgt ON tgt.symbol_id = rel.target_symbol_id AND tgt.hop < e.hop`,
  outerExtraWhere: "AND rel.relationship_type IN ('extends', 'implements')",
  groupBy: 'e.symbol_id, e.hop, s.name, s.kind, f.path, f.language',
  orderBy: 'e.hop ASC, f.path ASC, s.name ASC',
};

function expandReverseGraph<TRow>(
  db: Database.Database,
  spec: ReverseGraphSpec,
  seedIds: number[],
  scope: DependentScopeFilters,
  depth: number,
  limit: number,
): TRow[] {
  if (seedIds.length === 0) return [];

  const seedPlaceholders = seedIds.map(() => '(?)').join(', ');
  const params: Array<string | number> = [...seedIds, depth];
  const recursiveBranchJoin = scope.branch !== undefined ? (spec.recursiveBranchJoin ?? '') : '';
  const recursiveBranchCond = scope.branch !== undefined ? 'AND f_r.branch = ?' : '';
  if (scope.branch !== undefined) {
    params.push(scope.branch);
  }
  const outerConds: string[] = [];
  if (scope.branch !== undefined) {
    outerConds.push('AND f.branch = ?');
    params.push(scope.branch);
  }
  if (scope.language !== undefined) {
    outerConds.push('AND f.language = ?');
    params.push(scope.language);
  }
  if (scope.unit !== undefined) {
    const normalizedUnit = normalizeUnitFilter(scope.unit);
    outerConds.push(`AND ${unitFileExistsClause('f')}`);
    params.push(normalizedUnit, normalizedUnit);
  }
  params.push(limit);

  return db
    .prepare(
      `WITH RECURSIVE
         seeds(id) AS (VALUES ${seedPlaceholders}),
         reachable(${spec.nodeCol}, depth) AS (
           SELECT id, 0 FROM seeds
           UNION
           SELECT ${spec.recursiveSelect}, r.depth + 1
             FROM reachable r
             ${spec.recursiveJoins}
             ${recursiveBranchJoin}
            WHERE r.depth < ?
              ${spec.recursiveExtraWhere ?? ''}
              ${recursiveBranchCond}
         ),
         min_depths(${spec.nodeCol}, hop) AS (
           SELECT ${spec.nodeCol}, MIN(depth) FROM reachable GROUP BY ${spec.nodeCol}
         )
       SELECT ${spec.outerSelect}
       FROM min_depths e
       ${spec.outerJoins}
       WHERE e.hop > 0 ${spec.outerExtraWhere ?? ''} ${outerConds.join(' ')}
       GROUP BY ${spec.groupBy}
       ORDER BY ${spec.orderBy}
       LIMIT ?`,
    )
    .all(...params) as TRow[];
}

// ─── Handler ──────────────────────────────────────────────────────────────────

const INTERNAL_LIMIT = 1000;

/** Unified reverse-dependency / blast-radius query. */
export function handler(
  db: Database.Database,
  args: DependentsArgs,
): DependentsResult {
  const depth = Math.max(1, Math.min(Math.floor(args.depth ?? 5), 5));
  const compact = args.compact ?? false;
  const limit = INTERNAL_LIMIT;

  if (args.kind === 'file') {
    return handleFileDependents(db, args, depth, compact, limit);
  }
  return handleSymbolDependents(db, args, depth, compact, limit);
}

function handleFileDependents(
  db: Database.Database,
  args: DependentsArgs,
  depth: number,
  compact: boolean,
  limit: number,
): DependentsResult {
  const file = resolveIndexedFile(db, args.query, args.branch);
  if (!file) {
    throw new Error(`No file found matching path "${args.query}"`);
  }

  const target: DependentTarget = {
    id: file.id,
    name: file.path,
    kind: 'file',
    file: file.path,
  };

  const scope: DependentScopeFilters = {
    branch: args.branch,
    language: args.language,
    unit: args.unit,
  };

  // Get importers of this file
  const importerRows = expandReverseGraph<RawImporterRow>(db, IMPORTERS_SPEC, [file.id], scope, depth, limit);

  // Get symbols defined in this file, then find callers from other files
  const symbolIds = getSymbolIdsInFiles(db, [file.id], args.branch);
  const callerRows = expandReverseGraph<RawCallerRow>(db, CALLERS_SPEC, symbolIds, scope, depth, limit)
    // Exclude callers that are within the same file
    .filter((row) => row.caller_file !== file.path);

  // For files, subclasses and type_references target symbols within the file
  const subclassRows = expandReverseGraph<RawSubclassRow>(db, SUBCLASSES_SPEC, symbolIds, scope, depth, limit);
  const typeRefRows = queryTypeReferences(db, symbolIds, scope, limit);

  return buildResult(target, callerRows, importerRows, subclassRows, typeRefRows, compact, depth, limit);
}

function handleSymbolDependents(
  db: Database.Database,
  args: DependentsArgs,
  depth: number,
  compact: boolean,
  limit: number,
): DependentsResult {
  let primarySymbol = args.symbol_id !== undefined
    ? getSymbolById(db, args.symbol_id)
    : undefined;

  if (args.symbol_id !== undefined) {
    if (!primarySymbol) {
      throw new Error(`No symbol found with id ${args.symbol_id}`);
    }
  } else {
    const pathHint = args.path ? ` in "${args.path}"` : '';
    primarySymbol = resolveUniqueSymbol(db, {
      name: args.query,
      path: args.path,
      branch: args.branch,
      language: args.language,
      unit: args.unit,
      notFoundMessage: `No symbol found matching name "${args.query}"${pathHint}`,
      ambiguousMessage: (count, candidates) =>
        `Ambiguous: ${count} symbols match "${args.query}". Pass \`path\` or \`symbol_id\` to disambiguate. Candidates: ${JSON.stringify(candidates)}`,
      ambiguousScopeMismatchMessage: (count, scopeDescription, candidates) =>
        `Ambiguous: ${count} symbols match "${args.query}", none in ${scopeDescription}. Pass \`path\` or \`symbol_id\` to disambiguate. Candidates: ${JSON.stringify(candidates)}`,
    });
  }

  const primaryFile = getFileById(db, primarySymbol.file_id, args.branch);

  const target: DependentTarget = {
    id: primarySymbol.id,
    name: primarySymbol.name,
    kind: primarySymbol.kind,
    file: primaryFile?.path,
  };

  const scope: DependentScopeFilters = {
    branch: args.branch,
    language: args.language,
    unit: args.unit,
  };

  const callerRows = expandReverseGraph<RawCallerRow>(db, CALLERS_SPEC, [primarySymbol.id], scope, depth, limit);
  const subclassRows = expandReverseGraph<RawSubclassRow>(db, SUBCLASSES_SPEC, [primarySymbol.id], scope, depth, limit);
  const typeRefRows = queryTypeReferences(db, [primarySymbol.id], scope, limit);

  // For symbols, importers are files that import the file containing this symbol
  const importerRows = expandReverseGraph<RawImporterRow>(db, IMPORTERS_SPEC, [primarySymbol.file_id], scope, depth, limit);

  return buildResult(target, callerRows, importerRows, subclassRows, typeRefRows, compact, depth, limit);
}

function buildResult(
  target: DependentTarget,
  callerRows: RawCallerRow[],
  importerRows: RawImporterRow[],
  subclassRows: RawSubclassRow[],
  typeRefRows: RawTypeRefRow[],
  compact: boolean,
  depth: number,
  limit: number,
): DependentsResult {
  const callers = callerRows.map((row) => formatCaller(row, compact));
  const importers = compact
    ? importerRows.map(({ file_id, file_path, language, hop }): CompactImporterEntry => ({ file_id, file_path, language, hop }))
    : importerRows;
  const subclasses = subclassRows.map((row) => formatSubclass(row, compact));
  const typeRefs = typeRefRows.map((row) => formatTypeRef(row, compact));

  const total = callers.length + importers.length + subclasses.length + typeRefs.length;
  const truncated =
    callerRows.length >= limit
    || importerRows.length >= limit
    || subclassRows.length >= limit
    || typeRefRows.length >= limit;
  return {
    target,
    dependents: {
      callers,
      importers,
      subclasses,
      type_references: typeRefs,
    },
    depth_used: depth,
    total_count: total,
    truncated,
  };
}
