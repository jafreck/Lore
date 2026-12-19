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
  affectedPaths: string[];
  staleFileIds: number[];
}

/** Internal bridge for legacy numeric invalidation after a fact row was deleted. */
export function sqliteSymbolKey(id: number): SymbolKey {
  return { kind: 'provider', provider: SQLITE_SYMBOL_PROVIDER, id: String(id) };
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

function symbolRow(db: Database.Database, id: number): { file_id: number; branch: string } | undefined {
  return db
    .prepare('SELECT s.file_id, f.branch FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.id = ?')
    .get(id) as { file_id: number; branch: string } | undefined;
}

function resolveSymbolIds(
  db: Database.Database,
  keys: readonly SymbolKey[],
  branch: string,
  options: Pick<DerivedStoreOptions, 'rootDir' | 'resolveSymbolKey'>,
  scope?: { generation: number; promoted: boolean; overlay?: boolean },
  seen = new Set<SymbolKey>(),
): number[] {
  const ids = new Set<number>();
  for (const key of keys) {
    if (seen.has(key)) continue;
    const nextSeen = new Set(seen);
    nextSeen.add(key);
    if (key.kind === 'provider' && key.file && key.file.branch !== branch) continue;
    if (key.kind === 'local' && key.file.branch !== branch) continue;
    const external = options.resolveSymbolKey?.(key);
    if (external !== undefined && Number.isSafeInteger(external) && external > 0) {
      const row = symbolRow(db, external);
      if (!row || row.branch === branch) ids.add(external);
      continue;
    }
    if (key.kind === 'provider') {
      if (key.provider === SQLITE_SYMBOL_PROVIDER) {
        const id = Number(key.id);
        if (Number.isSafeInteger(id) && id > 0) {
          const row = symbolRow(db, id);
          if (!row || row.branch === branch) ids.add(id);
        }
      }
      continue;
    }

    const paths = pathVariants(key.file.path, options.rootDir);
    const parentIds = key.parent ? resolveSymbolIds(db, [key.parent], branch, options, scope, nextSeen) : undefined;
    if (parentIds && parentIds.length === 0) continue;
    const where = [
      'f.branch = ?',
      `f.path IN (${paths.map(() => '?').join(', ')})`,
      's.name = ?',
      's.kind = ?',
      '((s.selection_line = ? AND s.selection_character = ?) OR (s.selection_line IS NULL AND s.start_line = ? AND (s.start_character = ? OR (s.start_character IS NULL AND ? = 0))))',
    ];
    const params: Array<string | number> = [
      branch,
      ...paths,
      key.name,
      key.symbolKind,
      key.selection.line,
      key.selection.character,
      key.selection.line,
      key.selection.character,
      key.selection.character,
    ];
    if (parentIds) {
      where.push(`s.parent_symbol_id IN (${parentIds.map(() => '?').join(', ')})`);
      params.push(...parentIds);
    }
    if (scope && !scope.overlay) {
      if (scope.promoted) where.push("(f.layer = 'overlay' OR (f.layer = 'baseline' AND f.generation < ?))");
      else if (scope.generation === 0) where.push("f.layer = 'overlay'");
      else where.push("f.layer = 'baseline' AND f.generation = ?");
      if (scope.promoted || scope.generation !== 0) params.push(scope.generation);
    }
    const rows = db
      .prepare(`SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id WHERE ${where.join(' AND ')} ORDER BY s.id`)
      .all(...params) as Array<{ id: number }>;
    if (scope?.overlay && rows.length > 1) {
      const effective = new Set(
        (
          db
            .prepare(`SELECT id FROM effective_symbols WHERE id IN (${rows.map(() => '?').join(', ')})`)
            .all(...rows.map((row) => row.id)) as Array<{ id: number }>
        ).map((row) => row.id),
      );
      for (const row of rows) if (!effective.has(row.id)) ids.add(row.id);
    } else {
      for (const row of rows) ids.add(row.id);
    }
  }
  return [...ids];
}

function fileIdsForSymbols(db: Database.Database, ids: readonly number[]): number[] {
  const files = new Set<number>();
  for (const batch of batches(ids, SQLITE_PARAMETER_BATCH)) {
    const rows = db
      .prepare(`SELECT DISTINCT file_id FROM symbols WHERE id IN (${batch.map(() => '?').join(', ')})`)
      .all(...batch) as Array<{ file_id: number }>;
    for (const row of rows) files.add(row.file_id);
  }
  return [...files];
}

function staleFilesForPaths(
  db: Database.Database,
  branch: string,
  paths: readonly string[],
): { symbols: number[]; files: number[] } {
  const symbols = new Set<number>();
  const files = new Set<number>();
  for (const batch of batches(paths, SQLITE_PARAMETER_BATCH)) {
    const rows = db
      .prepare(
        `SELECT f.id AS file_id, s.id AS symbol_id
         FROM files f LEFT JOIN symbols s ON s.file_id = f.id
         LEFT JOIN effective_files current ON current.path = f.path AND current.branch = f.branch
        WHERE f.branch = ? AND f.path IN (${batch.map(() => '?').join(', ')})
          AND (current.id IS NULL OR current.id != f.id)`,
      )
      .all(branch, ...batch) as Array<{
      file_id: number;
      symbol_id: number | null;
    }>;
    for (const row of rows) {
      files.add(row.file_id);
      if (row.symbol_id !== null) symbols.add(row.symbol_id);
    }
  }
  return { symbols: [...symbols], files: [...files] };
}

export function overlayInvalidation(options: DerivedStoreOptions, input: OverlayDerivedInput): DerivedInvalidation {
  const changedPaths = [
    ...new Set([...input.delta.changedPaths].flatMap((path) => pathVariants(path, options.rootDir))),
  ];
  const affected = new Set([
    ...[...input.delta.affectedPaths].flatMap((path) => pathVariants(path, options.rootDir)),
    ...changedPaths,
  ]);
  for (const key of input.delta.staleSymbols) {
    if (key.kind === 'local' && key.file.branch === input.branch) {
      for (const path of pathVariants(key.file.path, options.rootDir)) affected.add(path);
    } else if (key.kind === 'provider' && key.file?.branch === input.branch) {
      for (const path of pathVariants(key.file.path, options.rootDir)) affected.add(path);
    }
  }
  const stale = new Set(
    resolveSymbolIds(options.db, input.delta.staleSymbols, input.branch, options, {
      generation: 0,
      promoted: false,
      overlay: true,
    }),
  );
  const inferred = staleFilesForPaths(options.db, input.branch, [...affected]);
  for (const id of inferred.symbols) stale.add(id);
  return {
    staleSymbolIds: [...stale],
    changedPaths,
    affectedPaths: [...affected],
    staleFileIds: [...new Set([...inferred.files, ...fileIdsForSymbols(options.db, [...stale])])],
  };
}

export function cleanupInvalidation(options: DerivedStoreOptions, input: GenerationCleanup): DerivedInvalidation {
  const promoted = options.db
    .prepare('SELECT generation FROM baseline_generations WHERE branch = ?')
    .get(input.branch) as { generation: number } | undefined;
  const scope = {
    generation: input.generation,
    promoted: promoted?.generation === input.generation,
  };
  const stale = new Set(resolveSymbolIds(options.db, input.staleSymbols, input.branch, options, scope));
  const files = new Set(fileIdsForSymbols(options.db, [...stale]));
  if (input.staleSymbols.length > 0) {
    for (const batch of batches([...files], SQLITE_PARAMETER_BATCH)) {
      const effective = options.db.prepare(
        `SELECT id FROM effective_files WHERE branch = ? AND id IN (${batch.map(() => '?').join(', ')})`,
      ).all(input.branch, ...batch) as Array<{ id: number }>;
      for (const row of effective) files.delete(row.id);
    }
    return { staleSymbolIds: [...stale], staleFileIds: [...files], changedPaths: [], affectedPaths: [] };
  }
  const predicate = scope.promoted
    ? "(f.layer = 'overlay' OR (f.layer = 'baseline' AND f.generation < ?))"
    : input.generation === 0
      ? "f.layer = 'overlay'"
      : "f.layer = 'baseline' AND f.generation = ?";
  const params = scope.promoted || input.generation !== 0 ? [input.branch, input.generation] : [input.branch];
  const rows = options.db
    .prepare(
      `SELECT f.id AS file_id, s.id AS symbol_id FROM files f LEFT JOIN symbols s ON s.file_id = f.id
      WHERE f.branch = ? AND ${predicate}`,
    )
    .all(...params) as Array<{ file_id: number; symbol_id: number | null }>;
  for (const row of rows) {
    files.add(row.file_id);
    if (row.symbol_id !== null) stale.add(row.symbol_id);
  }
  return {
    staleSymbolIds: [...stale],
    staleFileIds: [...files],
    changedPaths: [],
    affectedPaths: [],
  };
}
