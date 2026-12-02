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

import type { Database } from '../../db/read-only.js';
import { getFileById } from '../../db/queries/files.js';
import { getSymbolsByName, getSymbolById } from '../../db/queries/symbols.js';
import {
  nullableStorageCharacterToPresentation,
  nullableStorageLineToPresentation,
  storageLineToPresentation,
} from '../../source-coordinates.js';
import { resolveIndexedFile } from '../path-resolution.js';

// ─── Tool definition ──────────────────────────────────────────────────────────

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
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Symbol name, function name, or file path (repo-relative or absolute) to find dependents of. Optional when `symbol_id` is provided.',
      },
      kind: {
        type: 'string',
        enum: ['symbol', 'file'],
        description:
          '"symbol" resolves query as a symbol name; "file" resolves query as a file path.',
      },
      symbol_id: {
        type: 'integer',
        minimum: 1,
        description:
          'Optional exact symbol ID for kind="symbol". Bypasses name lookup and avoids ambiguity.',
      },
      path: {
        type: 'string',
        description:
          'Optional file path (repo-relative or absolute) to disambiguate when multiple symbols share the same name.',
      },
      depth: {
        type: 'integer',
        minimum: 1,
        maximum: 5,
        description:
          'Maximum transitive hop depth for callers, importers, and subclasses (1 = direct only, default 5, max 5).',
      },
      branch: {
        type: 'string',
        description: 'Optional branch name to filter results.',
      },
      compact: {
        type: 'boolean',
        description:
          'Omit provenance fields to reduce token count. Recommended default for caller inventories, fan-in, deletion, and inline checks. Default false.',
      },
    },
    required: ['query', 'kind'],
  },
} as const;

// ─── Types ────────────────────────────────────────────────────────────────────

export interface DependentsArgs {
  query: string;
  kind: 'symbol' | 'file';
  symbol_id?: number;
  path?: string;
  depth?: number;
  branch?: string;
  compact?: boolean;
}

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
  hop: number;
  line?: number;
  character?: number | null;
  resolution_method?: string;
}

interface CompactCallerEntry {
  caller_id: number;
  caller_name: string;
  caller_parent_symbol_id?: number | null;
  caller_parent_name?: string | null;
  caller_kind: string;
  caller_file: string;
  hop: number;
}

interface ImporterEntry {
  file_id: number;
  file_path: string;
  raw_import: string;
  hop: number;
}

interface CompactImporterEntry {
  file_id: number;
  file_path: string;
  hop: number;
}

interface SubclassEntry {
  symbol_id: number;
  symbol_name: string;
  symbol_kind: string;
  file: string;
  relationship_type: string;
  hop: number;
  line?: number;
  character?: number | null;
  resolution_method?: string;
}

interface CompactSubclassEntry {
  symbol_id: number;
  symbol_name: string;
  symbol_kind: string;
  file: string;
  relationship_type: string;
  hop: number;
}

interface TypeRefEntry {
  symbol_id: number;
  symbol_name: string;
  symbol_kind: string;
  file: string;
  ref_kind: string;
  line?: number;
  character?: number | null;
  resolution_method?: string;
}

interface CompactTypeRefEntry {
  symbol_id: number;
  symbol_name: string;
  symbol_kind: string;
  file: string;
  ref_kind: string;
}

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
  raw_import: string;
  hop: number;
}

interface RawSubclassRow {
  symbol_id: number;
  symbol_name: string;
  symbol_kind: string;
  file: string;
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
  ref_kind: string;
  line: number;
  character: number | null;
  resolution_method: string;
}

// ─── Query helpers ────────────────────────────────────────────────────────────

function queryTypeReferences(
  db: Database.Database,
  symbolIds: number[],
  branch: string | undefined,
  limit: number,
): RawTypeRefRow[] {
  if (symbolIds.length === 0) return [];
  const placeholders = symbolIds.map(() => '?').join(', ');
  const conditions = [`tr.type_id IN (${placeholders})`];
  const params: Array<string | number> = [...symbolIds];
  if (branch !== undefined) {
    conditions.push('f.branch = ?');
    params.push(branch);
  }
  params.push(limit);

  return db
    .prepare(
      `SELECT tr.symbol_id,
              COALESCE(s.name, '') AS symbol_name,
              COALESCE(s.kind, '') AS symbol_kind,
              f.path AS file,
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

// ─── Compact helpers ──────────────────────────────────────────────────────────

function compactCaller(row: RawCallerRow): CompactCallerEntry {
  const entry: CompactCallerEntry = {
    caller_id: row.caller_id,
    caller_name: row.caller_name,
    caller_kind: row.caller_kind,
    caller_file: row.caller_file,
    hop: row.hop,
  };
  if (row.caller_parent_symbol_id != null) entry.caller_parent_symbol_id = row.caller_parent_symbol_id;
  if (row.enclosing_name != null) entry.caller_parent_name = row.enclosing_name;
  return entry;
}

function fullCaller(row: RawCallerRow): CallerEntry {
  const entry: CallerEntry = {
    caller_id: row.caller_id,
    caller_name: row.caller_name,
    caller_kind: row.caller_kind,
    caller_file: row.caller_file,
    hop: row.hop,
    line: storageLineToPresentation(row.line),
    character: nullableStorageCharacterToPresentation(row.character),
    resolution_method: row.resolution_method,
  };
  if (row.caller_parent_symbol_id != null) entry.caller_parent_symbol_id = row.caller_parent_symbol_id;
  if (row.enclosing_name != null) entry.caller_parent_name = row.enclosing_name;
  return entry;
}

function fullSubclass(row: RawSubclassRow): SubclassEntry {
  return {
    ...row,
    line: nullableStorageLineToPresentation(row.line) ?? undefined,
    character: nullableStorageCharacterToPresentation(row.character),
  };
}

function fullTypeRef(row: RawTypeRefRow): TypeRefEntry {
  return {
    ...row,
    line: storageLineToPresentation(row.line),
    character: nullableStorageCharacterToPresentation(row.character),
  };
}

function compactImporter(row: RawImporterRow): CompactImporterEntry {
  return {
    file_id: row.file_id,
    file_path: row.file_path,
    hop: row.hop,
  };
}

function compactSubclass(row: RawSubclassRow): CompactSubclassEntry {
  return {
    symbol_id: row.symbol_id,
    symbol_name: row.symbol_name,
    symbol_kind: row.symbol_kind,
    file: row.file,
    relationship_type: row.relationship_type,
    hop: row.hop,
  };
}

function compactTypeRef(row: RawTypeRefRow): CompactTypeRefEntry {
  return {
    symbol_id: row.symbol_id,
    symbol_name: row.symbol_name,
    symbol_kind: row.symbol_kind,
    file: row.file,
    ref_kind: row.ref_kind,
  };
}

// ─── Multi-hop expansion ──────────────────────────────────────────────────────

function expandCallers(
  db: Database.Database,
  seedIds: number[],
  branch: string | undefined,
  depth: number,
  limit: number,
): RawCallerRow[] {
  if (seedIds.length === 0) return [];

  const seedPlaceholders = seedIds.map(() => '(?)').join(', ');
  const params: Array<string | number> = [...seedIds];

  // Branch filter applied in recursive step (filter callers by their file's branch)
  const recursiveBranchJoin = branch !== undefined ? 'JOIN effective_files f_r ON f_r.id = s_r.file_id' : '';
  const recursiveBranchCond = branch !== undefined ? 'AND f_r.branch = ?' : '';

  params.push(depth); // max depth for WHERE r.depth < ? (must come before branch in SQL)
  if (branch !== undefined) params.push(branch);

  // Branch filter applied in outer query
  const outerBranchCond = branch !== undefined ? 'AND f.branch = ?' : '';
  if (branch !== undefined) params.push(branch);

  params.push(limit);

  return db
    .prepare(
      `WITH RECURSIVE
         seeds(id) AS (VALUES ${seedPlaceholders}),
         reachable(symbol_id, depth) AS (
           SELECT id, 0 FROM seeds
           UNION
           SELECT sr.caller_id, r.depth + 1
             FROM reachable r
             JOIN effective_symbol_refs sr ON sr.callee_id = r.symbol_id
             JOIN effective_symbols s_r ON s_r.id = sr.caller_id
             ${recursiveBranchJoin}
            WHERE r.depth < ?
              ${recursiveBranchCond}
         ),
         min_depths(symbol_id, hop) AS (
           SELECT symbol_id, MIN(depth) FROM reachable GROUP BY symbol_id
         )
       SELECT
         e.symbol_id AS caller_id,
         e.hop AS hop,
         s.name AS caller_name,
         s.kind AS caller_kind,
         f.path AS caller_file,
         s.parent_symbol_id AS caller_parent_symbol_id,
         sp.name AS enclosing_name,
         MIN(sr.call_line) AS line,
         MIN(sr.call_character) AS character,
         MIN(sr.resolution_method) AS resolution_method
       FROM min_depths e
      JOIN effective_symbols s ON s.id = e.symbol_id
      JOIN effective_files f ON f.id = s.file_id
      LEFT JOIN effective_symbols sp ON sp.id = s.parent_symbol_id
      JOIN effective_symbol_refs sr ON sr.caller_id = e.symbol_id
      JOIN min_depths tgt ON tgt.symbol_id = sr.callee_id AND tgt.hop < e.hop
       WHERE e.hop > 0 ${outerBranchCond}
       GROUP BY e.symbol_id, e.hop, s.name, s.kind, f.path, s.parent_symbol_id, sp.name
       ORDER BY e.hop ASC, f.path ASC, s.name ASC
       LIMIT ?`,
    )
    .all(...params) as RawCallerRow[];
}

function expandImporters(
  db: Database.Database,
  seedIds: number[],
  branch: string | undefined,
  depth: number,
  limit: number,
): RawImporterRow[] {
  if (seedIds.length === 0) return [];

  const seedPlaceholders = seedIds.map(() => '(?)').join(', ');
  const params: Array<string | number> = [...seedIds];

  // Branch filter applied in recursive step (filter importers by their file's branch)
  const recursiveBranchCond = branch !== undefined ? 'AND f_r.branch = ?' : '';

  params.push(depth); // max depth for WHERE r.depth < ? (must come before branch in SQL)
  if (branch !== undefined) params.push(branch);

  // Branch filter applied in outer query
  const outerBranchCond = branch !== undefined ? 'AND f.branch = ?' : '';
  if (branch !== undefined) params.push(branch);

  params.push(limit);

  return db
    .prepare(
      `WITH RECURSIVE
         seeds(id) AS (VALUES ${seedPlaceholders}),
         reachable(file_id, depth) AS (
           SELECT id, 0 FROM seeds
           UNION
           SELECT fi.file_id, r.depth + 1
             FROM reachable r
             JOIN effective_file_imports fi ON fi.resolved_id = r.file_id
             JOIN effective_files f_r ON f_r.id = fi.file_id
            WHERE r.depth < ?
              ${recursiveBranchCond}
         ),
         min_depths(file_id, hop) AS (
           SELECT file_id, MIN(depth) FROM reachable GROUP BY file_id
         )
       SELECT
         e.file_id,
         e.hop,
         f.path AS file_path,
         MIN(fi.raw_import) AS raw_import
       FROM min_depths e
      JOIN effective_files f ON f.id = e.file_id
      JOIN effective_file_imports fi ON fi.file_id = e.file_id
      JOIN min_depths tgt ON tgt.file_id = fi.resolved_id AND tgt.hop < e.hop
       WHERE e.hop > 0 ${outerBranchCond}
       GROUP BY e.file_id, e.hop, f.path
       ORDER BY e.hop ASC, f.path ASC
       LIMIT ?`,
    )
    .all(...params) as RawImporterRow[];
}

function expandSubclasses(
  db: Database.Database,
  seedIds: number[],
  branch: string | undefined,
  depth: number,
  limit: number,
): RawSubclassRow[] {
  if (seedIds.length === 0) return [];

  const seedPlaceholders = seedIds.map(() => '(?)').join(', ');
  const params: Array<string | number> = [...seedIds];

  // Branch filter applied in recursive step (filter subclasses by their file's branch)
  const recursiveBranchJoin = branch !== undefined ? 'JOIN effective_files f_r ON f_r.id = s_r.file_id' : '';
  const recursiveBranchCond = branch !== undefined ? 'AND f_r.branch = ?' : '';

  params.push(depth); // max depth for WHERE r.depth < ? (must come before branch in SQL)
  if (branch !== undefined) params.push(branch);

  // Branch filter applied in outer query
  const outerBranchCond = branch !== undefined ? 'AND f.branch = ?' : '';
  if (branch !== undefined) params.push(branch);

  params.push(limit);

  return db
    .prepare(
      `WITH RECURSIVE
         seeds(id) AS (VALUES ${seedPlaceholders}),
         reachable(symbol_id, depth) AS (
           SELECT id, 0 FROM seeds
           UNION
           SELECT rel.source_symbol_id, r.depth + 1
             FROM reachable r
             JOIN effective_symbol_relationships rel ON rel.target_symbol_id = r.symbol_id
             JOIN effective_symbols s_r ON s_r.id = rel.source_symbol_id
             ${recursiveBranchJoin}
            WHERE r.depth < ?
              AND rel.relationship_type IN ('extends', 'implements')
              ${recursiveBranchCond}
         ),
         min_depths(symbol_id, hop) AS (
           SELECT symbol_id, MIN(depth) FROM reachable GROUP BY symbol_id
         )
       SELECT
         e.symbol_id,
         e.hop,
         s.name AS symbol_name,
         s.kind AS symbol_kind,
         f.path AS file,
         MIN(rel.relationship_type) AS relationship_type,
         MIN(rel.line) AS line,
         MIN(rel.character) AS character,
         MIN(rel.resolution_method) AS resolution_method
       FROM min_depths e
      JOIN effective_symbols s ON s.id = e.symbol_id
      JOIN effective_files f ON f.id = s.file_id
      JOIN effective_symbol_relationships rel ON rel.source_symbol_id = e.symbol_id
      JOIN min_depths tgt ON tgt.symbol_id = rel.target_symbol_id AND tgt.hop < e.hop
       WHERE e.hop > 0 AND rel.relationship_type IN ('extends', 'implements') ${outerBranchCond}
       GROUP BY e.symbol_id, e.hop, s.name, s.kind, f.path
       ORDER BY e.hop ASC, f.path ASC, s.name ASC
       LIMIT ?`,
    )
    .all(...params) as RawSubclassRow[];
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

  // Get importers of this file
  const importerRows = expandImporters(db, [file.id], args.branch, depth, limit);

  // Get symbols defined in this file, then find callers from other files
  const symbolIds = getSymbolIdsInFiles(db, [file.id], args.branch);
  const callerRows = expandCallers(db, symbolIds, args.branch, depth, limit)
    // Exclude callers that are within the same file
    .filter((row) => row.caller_file !== file.path);

  // For files, subclasses and type_references target symbols within the file
  const subclassRows = expandSubclasses(db, symbolIds, args.branch, depth, limit);
  const typeRefRows = queryTypeReferences(db, symbolIds, args.branch, limit);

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
    let symbols = getSymbolsByName(db, args.query, {
      branch: args.branch,
      matchMode: 'exact',
    });

    if (args.path) {
      const targetFile = resolveIndexedFile(db, args.path, args.branch);
      if (targetFile) {
        symbols = symbols.filter((s) => s.file_id === targetFile.id);
      } else {
        symbols = [];
      }
    }

    if (symbols.length === 0) {
      const pathHint = args.path ? ` in "${args.path}"` : '';
      throw new Error(`No symbol found matching name "${args.query}"${pathHint}`);
    }

    // If multiple symbols share the same name, report ambiguity instead of
    // silently aggregating dependents across different symbols.
    if (symbols.length > 1) {
      const candidates = symbols.slice(0, 10).map((s) => {
        const file = getFileById(db, s.file_id, args.branch);
        return { id: s.id, name: s.name, kind: s.kind, file: file?.path ?? '' };
      });
      throw new Error(
        `Ambiguous: ${symbols.length} symbols match "${args.query}". Pass \`path\` or \`symbol_id\` to disambiguate. Candidates: ${JSON.stringify(candidates)}`,
      );
    }

    primarySymbol = symbols[0]!;
  }

  const primaryFile = getFileById(db, primarySymbol.file_id, args.branch);

  const target: DependentTarget = {
    id: primarySymbol.id,
    name: primarySymbol.name,
    kind: primarySymbol.kind,
    file: primaryFile?.path,
  };

  const callerRows = expandCallers(db, [primarySymbol.id], args.branch, depth, limit);
  const subclassRows = expandSubclasses(db, [primarySymbol.id], args.branch, depth, limit);
  const typeRefRows = queryTypeReferences(db, [primarySymbol.id], args.branch, limit);

  // For symbols, importers are files that import the file containing this symbol
  const importerRows = expandImporters(db, [primarySymbol.file_id], args.branch, depth, limit);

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
  const callers = compact ? callerRows.map(compactCaller) : callerRows.map(fullCaller);
  const importers = compact ? importerRows.map(compactImporter) : importerRows;
  const subclasses = compact ? subclassRows.map(compactSubclass) : subclassRows.map(fullSubclass);
  const typeRefs = compact ? typeRefRows.map(compactTypeRef) : typeRefRows.map(fullTypeRef);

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
