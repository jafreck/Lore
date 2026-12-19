/**
 * @module queries/dependents
 *
 * Query operation: unified reverse-dependency / blast-radius queries.
 *
 * Given a symbol name or file path, returns all dependents across edge types
 * (callers, importers, subclasses, type references) in a single call.
 * This is a higher-level abstraction over `lore_graph` that resolves names
 * internally and aggregates across edge kinds.
 */

import type { Database } from '../db/read-only.js';
import type { DependentsArgs } from './types.js';
import { getFileById } from '../db/queries/files.js';
import { GraphStore, type CallerRow, type ImporterRow, type SubclassRow, type TypeRefRow, type GraphScope } from '../db/queries/graph.js';
import {
  nullableStorageCharacterToPresentation,
  nullableStorageLineToPresentation,
  storageLineToPresentation,
} from '../source-coordinates.js';
import { resolveIndexedFile, resolveSymbolAnchor } from '../paths.js';

// ─── Types ────────────────────────────────────────────────────────────────────

export type { DependentsArgs } from './types.js';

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

// ─── Entry formatting helpers ────────────────────────────────────────────────

function formatCaller(row: CallerRow, compact: boolean): CallerEntry | CompactCallerEntry {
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

function formatSubclass(row: SubclassRow, compact: boolean): SubclassEntry | CompactSubclassEntry {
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

function formatTypeRef(row: TypeRefRow, compact: boolean): TypeRefEntry | CompactTypeRefEntry {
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

// ─── Handler ──────────────────────────────────────────────────────────────────

const INTERNAL_LIMIT = 1000;

/** Unified reverse-dependency / blast-radius query. */
export function getDependents(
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

  const scope: GraphScope = {
    branch: args.branch,
    language: args.language,
    unit: args.unit,
  };

  // Get importers of this file
  const importerRows = new GraphStore(db).importers([file.id], scope, depth, limit);

  // Get symbols defined in this file, then find callers from other files
  const symbolIds = new GraphStore(db).symbolIdsInFiles([file.id], args.branch);
  const callerRows = new GraphStore(db).callers(symbolIds, scope, depth, limit)
    // Exclude callers that are within the same file
    .filter((row) => row.caller_file !== file.path);

  // For files, subclasses and type_references target symbols within the file
  const subclassRows = new GraphStore(db).subclasses(symbolIds, scope, depth, limit);
  const typeRefRows = new GraphStore(db).typeReferences(symbolIds, scope, limit);

  return buildResult(target, callerRows, importerRows, subclassRows, typeRefRows, compact, depth, limit);
}

function handleSymbolDependents(
  db: Database.Database,
  args: DependentsArgs,
  depth: number,
  compact: boolean,
  limit: number,
): DependentsResult {
  const pathHint = args.path ? ` in "${args.path}"` : '';
  const primarySymbol = resolveSymbolAnchor(db, {
    id: args.symbol_id, name: args.query, path: args.path, branch: args.branch, language: args.language, unit: args.unit,
    notFoundMessage: `No symbol found matching name "${args.query}"${pathHint}`,
    ambiguousMessage: (count, candidates) =>
      `Ambiguous: ${count} symbols match "${args.query}". Pass \`path\` or \`symbol_id\` to disambiguate. Candidates: ${JSON.stringify(candidates)}`,
    ambiguousScopeMismatchMessage: (count, scopeDescription, candidates) =>
      `Ambiguous: ${count} symbols match "${args.query}", none in ${scopeDescription}. Pass \`path\` or \`symbol_id\` to disambiguate. Candidates: ${JSON.stringify(candidates)}`,
  });
  if (!primarySymbol) throw new Error(`No symbol found matching name "${args.query}"${pathHint}`);

  const primaryFile = getFileById(db, primarySymbol.file_id, args.branch);

  const target: DependentTarget = {
    id: primarySymbol.id,
    name: primarySymbol.name,
    kind: primarySymbol.kind,
    file: primaryFile?.path,
  };

  const scope: GraphScope = {
    branch: args.branch,
    language: args.language,
    unit: args.unit,
  };

  const callerRows = new GraphStore(db).callers([primarySymbol.id], scope, depth, limit);
  const subclassRows = new GraphStore(db).subclasses([primarySymbol.id], scope, depth, limit);
  const typeRefRows = new GraphStore(db).typeReferences([primarySymbol.id], scope, limit);

  // For symbols, importers are files that import the file containing this symbol
  const importerRows = new GraphStore(db).importers([primarySymbol.file_id], scope, depth, limit);

  return buildResult(target, callerRows, importerRows, subclassRows, typeRefRows, compact, depth, limit);
}

function buildResult(
  target: DependentTarget,
  callerRows: CallerRow[],
  importerRows: ImporterRow[],
  subclassRows: SubclassRow[],
  typeRefRows: TypeRefRow[],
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
