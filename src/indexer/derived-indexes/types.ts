import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { Database } from '../../db/schema.js';
import { batches, SQLITE_PARAMETER_BATCH, uniqueIds } from '../../db/queries/helpers.js';
import type { EmbeddingProvider } from '../../embeddings/embedder.js';
import type { LoreLogger } from '../../logger.js';
import type {
  BaselineDerivedInput,
  FileKey,
  GenerationCleanup,
  OverlayDerivedInput,
  PublicationMetadataKey,
  RepoPath,
  SymbolKey,
} from '../../services/contracts.js';

const SQLITE_SYMBOL_PROVIDER = 'lore.sqlite.symbol';

export interface DerivedStoreOptions {
  db: Database.Database;
  rootDir?: string;
  embedder?: EmbeddingProvider | null;
  history?: boolean | { depth?: number; all?: boolean };
  log?: Pick<LoreLogger, 'indexing'>;
  metadata: (key: PublicationMetadataKey, value: string) => void;
  resolveSymbolKey?: (key: SymbolKey) => number | undefined;
  transaction?: <T>(work: () => T) => T;
}

export interface DerivedInvalidation {
  staleSymbolIds: number[];
  changedPaths: string[];
  affectedFileIds: number[];
  effectiveFileIds: number[];
}

interface SymbolScope {
  generation: number;
  promoted: boolean;
}

interface StoredSymbolScope {
  file_id: number;
  branch: string;
  effective: number;
  overlay_scope: number;
  file_layer: string;
  file_generation: number;
  symbol_layer: string;
  symbol_generation: number;
}

interface SymbolFile {
  id: number;
  effective_id: number | null;
}

/** Internal bridge for legacy numeric invalidation after a fact row was deleted. */
export function sqliteSymbolKey(id: number): SymbolKey {
  return { kind: 'provider', provider: SQLITE_SYMBOL_PROVIDER, id: String(id) };
}

function isSqliteSymbolKey(key: SymbolKey): key is Extract<SymbolKey, { kind: 'provider' }> & { provider: typeof SQLITE_SYMBOL_PROVIDER } {
  return key.kind === 'provider' && key.provider === SQLITE_SYMBOL_PROVIDER;
}

function fileKey(branch: string, path: string, rootDir?: string): FileKey {
  const relativePath = rootDir && isAbsolute(path) ? relative(rootDir, path) : path;
  return {
    branch,
    path: (relativePath ? relativePath.split(sep).join('/') : '.') as RepoPath,
  };
}

function pathVariants(path: string, rootDir?: string): string[] {
  return [...new Set([path, ...(rootDir && !isAbsolute(path) ? [resolve(rootDir, path)] : [])])];
}

export function readDerivedSource(
  input: BaselineDerivedInput | OverlayDerivedInput,
  path: string,
  rootDir?: string,
): string | undefined {
  const key = fileKey(input.branch, path, rootDir);
  return input.sources.get(key)?.source;
}

export function deleteRowsByIds(
  db: Database.Database,
  table: 'symbols_fts' | 'symbol_metrics' | 'symbol_embeddings_hashes',
  idColumn: 'rowid' | 'symbol_id',
  ids: readonly number[],
): void {
  for (const batch of batches(uniqueIds(ids), SQLITE_PARAMETER_BATCH)) {
    db.prepare(`DELETE FROM ${table} WHERE ${idColumn} IN (${batch.map(() => '?').join(', ')})`).run(...batch);
  }
}

function symbolRow(db: Database.Database, id: number): StoredSymbolScope | undefined {
  return db
    .prepare(`SELECT s.file_id, f.branch, f.layer AS file_layer, f.generation AS file_generation,
                     s.layer AS symbol_layer, s.generation AS symbol_generation,
                     CASE WHEN ${overlayScopePredicate()} THEN 1 ELSE 0 END AS overlay_scope,
                     EXISTS (SELECT 1 FROM effective_symbols current WHERE current.id = s.id) AS effective
              FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.id = ?`)
    .get(id) as StoredSymbolScope | undefined;
}

function overlayScopePredicate(): string {
  return `(f.layer = 'overlay' OR (f.layer = 'baseline' AND f.generation <=
    COALESCE((SELECT generation FROM baseline_generations WHERE branch = f.branch), 0)))`;
}

function matchesCleanupScope(row: StoredSymbolScope, scope?: SymbolScope): boolean {
  if (row.file_layer !== row.symbol_layer || row.file_generation !== row.symbol_generation) return false;
  if (!scope) return Boolean(row.overlay_scope);
  if (scope.promoted) {
    return row.file_layer === 'overlay'
      ? row.file_generation === 0
      : row.file_layer === 'baseline' && row.file_generation < scope.generation;
  }
  return scope.generation === 0
    ? row.file_layer === 'overlay' && row.file_generation === 0
    : row.file_layer === 'baseline' && row.file_generation === scope.generation;
}

function cleanupScopePredicate(alias: 'f' | 's', scope: SymbolScope): { sql: string; params: number[] } {
  if (scope.promoted) {
    return {
      sql: `((${alias}.layer = 'overlay' AND ${alias}.generation = 0) OR (${alias}.layer = 'baseline' AND ${alias}.generation < ?))`,
      params: [scope.generation],
    };
  }
  if (scope.generation === 0) return { sql: `${alias}.layer = 'overlay' AND ${alias}.generation = 0`, params: [] };
  return { sql: `${alias}.layer = 'baseline' AND ${alias}.generation = ?`, params: [scope.generation] };
}

function resolveSymbolIds(
  db: Database.Database,
  keys: readonly SymbolKey[],
  branch: string,
  options: Pick<DerivedStoreOptions, 'rootDir' | 'resolveSymbolKey'>,
  scope?: SymbolScope,
  seen = new Set<SymbolKey>(),
): number[] {
  const ids = new Set<number>();
  for (const key of keys) {
    if (seen.has(key)) continue;
    const nextSeen = new Set(seen);
    nextSeen.add(key);
    if (key.file && key.file.branch !== branch) continue;
    if (isSqliteSymbolKey(key)) {
      const id = Number(key.id);
      if (Number.isSafeInteger(id) && id > 0) {
        const row = symbolRow(db, id);
        if (!row || row.branch === branch) ids.add(id);
      }
      continue;
    }
    const external = options.resolveSymbolKey?.(key);
    if (external !== undefined && Number.isSafeInteger(external) && external > 0) {
      const row = symbolRow(db, external);
      if (row && row.branch === branch && !row.effective && matchesCleanupScope(row, scope)) {
        ids.add(external);
        continue;
      }
      if (!row && !scope) {
        ids.add(external);
        continue;
      }
    }
    if (key.kind === 'provider') continue;

    const paths = pathVariants(key.file.path, options.rootDir);
    const parentIds = key.parent ? resolveSymbolIds(db, [key.parent], branch, options, scope, nextSeen) : undefined;
    if (parentIds && parentIds.length === 0) continue;
    const where = [
      'f.branch = ?',
      `f.path IN (${paths.map(() => '?').join(', ')})`,
      's.name = ?',
      's.kind = ?',
      'COALESCE(s.selection_line, s.start_line) = ?',
      'COALESCE(s.selection_character, s.start_character, 0) = ?',
      'NOT EXISTS (SELECT 1 FROM effective_symbols current WHERE current.id = s.id)',
    ];
    const params: Array<string | number> = [
      branch,
      ...paths,
      key.name,
      key.symbolKind,
      key.selection.line,
      key.selection.character,
    ];
    if (parentIds) {
      where.push(`s.parent_symbol_id IN (${parentIds.map(() => '?').join(', ')})`);
      params.push(...parentIds);
    }
    if (scope) {
      const fileScope = cleanupScopePredicate('f', scope);
      const symbolScope = cleanupScopePredicate('s', scope);
      where.push(fileScope.sql, symbolScope.sql, 's.layer = f.layer', 's.generation = f.generation');
      params.push(...fileScope.params, ...symbolScope.params);
    } else {
      where.push(overlayScopePredicate(), 's.layer = f.layer', 's.generation = f.generation');
    }
    const rows = db
      .prepare(`SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id WHERE ${where.join(' AND ')} ORDER BY s.id`)
      .all(...params) as Array<{ id: number }>;
    for (const row of rows) ids.add(row.id);
  }
  return [...ids];
}

function symbolFiles(db: Database.Database, ids: readonly number[]): SymbolFile[] {
  const files = new Map<number, SymbolFile>();
  for (const batch of batches(ids, SQLITE_PARAMETER_BATCH)) {
    const rows = db
      .prepare(`SELECT DISTINCT f.id, current.id AS effective_id
                FROM symbols s JOIN files f ON f.id = s.file_id
                LEFT JOIN effective_files current ON current.path = f.path AND current.branch = f.branch
                WHERE s.id IN (${batch.map(() => '?').join(', ')})`)
      .all(...batch) as SymbolFile[];
    for (const row of rows) files.set(row.id, row);
  }
  return [...files.values()];
}

function filesForPaths(
  db: Database.Database,
  branch: string,
  paths: readonly string[],
  symbolPaths: ReadonlySet<string>,
): { symbols: number[]; files: number[]; effective: number[] } {
  const symbols = new Set<number>();
  const files = new Set<number>();
  const effective = new Set<number>();
  for (const batch of batches(paths, SQLITE_PARAMETER_BATCH)) {
    const rows = db
      .prepare(
        `SELECT f.id AS file_id, f.path, s.id AS symbol_id, current.id AS effective_id
         FROM files f
         LEFT JOIN effective_files current ON current.path = f.path AND current.branch = f.branch
         LEFT JOIN symbols s ON s.file_id = f.id AND (current.id IS NULL OR current.id != f.id)
        WHERE f.branch = ? AND f.path IN (${batch.map(() => '?').join(', ')})
           AND ${overlayScopePredicate()}`,
      )
      .all(branch, ...batch) as Array<{
      file_id: number;
      path: string;
      symbol_id: number | null;
      effective_id: number | null;
    }>;
    for (const row of rows) {
      files.add(row.file_id);
      if (row.effective_id !== null) effective.add(row.effective_id);
      if (row.symbol_id !== null && symbolPaths.has(row.path)) symbols.add(row.symbol_id);
    }
  }
  return { symbols: [...symbols], files: [...files], effective: [...effective] };
}

export function overlayInvalidation(options: DerivedStoreOptions, input: OverlayDerivedInput): DerivedInvalidation {
  const changedPaths = [
    ...new Set([...input.delta.changedPaths].flatMap((path) => pathVariants(path, options.rootDir))),
  ];
  const affected = new Set([
    ...[...input.delta.affectedPaths].flatMap((path) => pathVariants(path, options.rootDir)),
    ...changedPaths,
  ]);
  // Key paths refresh reverse dependencies; only explicit file mutations expand symbol invalidation.
  const symbolPaths = new Set(affected);
  for (const key of input.delta.staleSymbols) {
    if (!isSqliteSymbolKey(key) && key.file?.branch === input.branch) {
      for (const path of pathVariants(key.file.path, options.rootDir)) affected.add(path);
    }
  }
  const stale = new Set(resolveSymbolIds(options.db, input.delta.staleSymbols, input.branch, options));
  const inferred = filesForPaths(options.db, input.branch, [...affected], symbolPaths);
  const affectedFiles = new Set(inferred.files);
  const effectiveFiles = new Set(inferred.effective);
  for (const file of symbolFiles(options.db, [...stale])) {
    affectedFiles.add(file.id);
    if (file.effective_id !== null) effectiveFiles.add(file.effective_id);
  }
  for (const id of inferred.symbols) stale.add(id);
  return {
    staleSymbolIds: [...stale],
    changedPaths,
    affectedFileIds: [...affectedFiles],
    effectiveFileIds: [...effectiveFiles],
  };
}

export function cleanupInvalidation(options: DerivedStoreOptions, input: GenerationCleanup): DerivedInvalidation {
  if (input.generation === 0 && input.staleSymbols.length === 0) {
    return { staleSymbolIds: [], affectedFileIds: [], changedPaths: [], effectiveFileIds: [] };
  }
  const promoted = options.db
    .prepare('SELECT generation FROM baseline_generations WHERE branch = ?')
    .get(input.branch) as { generation: number } | undefined;
  const scope = {
    generation: input.generation,
    promoted: promoted?.generation === input.generation,
  };
  const stale = new Set(resolveSymbolIds(options.db, input.staleSymbols, input.branch, options, scope));
  const files = new Set(symbolFiles(options.db, [...stale]).filter((file) => file.effective_id !== file.id).map((file) => file.id));
  if (input.staleSymbols.length > 0) {
    return { staleSymbolIds: [...stale], affectedFileIds: [...files], changedPaths: [], effectiveFileIds: [] };
  }
  const fileScope = cleanupScopePredicate('f', scope);
  const params = [input.branch, ...fileScope.params];
  const rows = options.db
    .prepare(
      `SELECT f.id AS file_id, s.id AS symbol_id FROM files f LEFT JOIN symbols s ON s.file_id = f.id
      WHERE f.branch = ? AND ${fileScope.sql}`,
    )
    .all(...params) as Array<{ file_id: number; symbol_id: number | null }>;
  for (const row of rows) {
    files.add(row.file_id);
    if (row.symbol_id !== null) stale.add(row.symbol_id);
  }
  return {
    staleSymbolIds: [...stale],
    affectedFileIds: [...files],
    changedPaths: [],
    effectiveFileIds: [],
  };
}
