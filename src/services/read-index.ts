import { openReadOnly, type Database } from '../db/read-only.js';
import { getFileById, listFilesByScope } from '../db/queries/files.js';
import { fileScope } from '../db/queries/helpers.js';
import { getSymbolById, getSymbolsByName, listSymbols, type SymbolRow } from '../db/queries/symbols.js';
import { inspectLoreSchema } from '../db/schema-info.js';
import { getArchitecture } from '../queries/architecture.js';
import { getBlame } from '../queries/blame.js';
import { getCohesion } from '../queries/cohesion.js';
import { getDependents } from '../queries/dependents.js';
import { diffSymbols } from '../queries/diff.js';
import { queryGraph } from '../queries/graph.js';
import { getHistory } from '../queries/history.js';
import { lookup } from '../queries/lookup.js';
import { getMetrics } from '../queries/metrics.js';
import { searchSymbols } from '../queries/search.js';
import { getSnippet } from '../queries/snippet.js';
import { getStructure } from '../queries/structure.js';
import { traceCalls } from '../queries/trace.js';
import { clearQueryEmbeddingCache } from '../embeddings/query-cache.js';
import { resolveIndexedFile, resolveSymbolAnchor, toIndexedPathPrefix } from '../paths.js';
import { validateIndex } from '../validation/index-health.js';
import { readFreshness } from '../validation/queries.js';
import type { BlameArgs } from '../queries/types.js';
import type { BlameHistoryResult, BlameOwnershipResult, BlameResult } from '../queries/blame.js';
import type { IndexerRunInfo, IndexRunInfo } from '../validation/types.js';
import type { CatalogService, GitService, ReadIndex, ReadIndexOptions, SymbolSelector } from './contracts.js';
import { repoPath } from './keys.js';

function scopeMatches(db: Database.Database, symbol: SymbolRow, selector: SymbolSelector): boolean {
  if (selector.branch !== undefined && symbol.file_branch !== selector.branch) return false;
  const file = getFileById(db, symbol.file_id, selector.branch);
  if (!file || (selector.language !== undefined && file.language !== selector.language)) return false;
  if (selector.unit !== undefined) {
    const scope = fileScope('f', { unit: selector.unit });
    const match = db.prepare(`SELECT 1 FROM effective_files f WHERE f.id = ? AND ${scope.clauses.join(' AND ')}`)
      .get(file.id, ...scope.params);
    if (!match) return false;
  }
  return true;
}

function catalog(db: Database.Database): CatalogService {
  return {
    file(path, scope) {
      const file = resolveIndexedFile(db, path, scope?.branch);
      if (!file || (scope?.language !== undefined && file.language !== scope.language)) return undefined;
      if (scope?.unit !== undefined) {
        const filter = fileScope('f', { unit: scope.unit });
        const match = db.prepare(`SELECT 1 FROM effective_files f WHERE f.id = ? AND ${filter.clauses.join(' AND ')}`)
          .get(file.id, ...filter.params);
        if (!match) return undefined;
      }
      if (scope?.pathPrefix !== undefined) {
        const prefix = toIndexedPathPrefix(db, scope.pathPrefix, scope.branch);
        if (prefix && !file.path.startsWith(prefix)) return undefined;
      }
      return file;
    },
    files(options = {}) {
      return listFilesByScope(db, {
        ...options, pathPrefix: toIndexedPathPrefix(db, options.pathPrefix, options.branch),
      });
    },
    symbol(selector) {
      const symbol = 'id' in selector
        ? getSymbolById(db, selector.id)
        : resolveSymbolAnchor(db, selector);
      if (!symbol || !scopeMatches(db, symbol, selector)) {
        throw new Error(`No symbol found matching ${'id' in selector ? selector.id : selector.name} in the requested scope`);
      }
      return symbol;
    },
    symbols(options) {
      const filters = {
        branch: options.branch, language: options.language, unit: options.unit, kind: options.kind,
        pathPrefix: toIndexedPathPrefix(db, options.pathPrefix, options.branch),
      };
      return options.name
        ? getSymbolsByName(db, options.name, { ...filters, matchMode: options.matchMode }).slice(
            options.offset ?? 0, options.limit === undefined ? undefined : (options.offset ?? 0) + options.limit,
          )
        : listSymbols(db, { ...filters, limit: options.limit ?? 100, offset: options.offset });
    },
    snippet: args => getSnippet(db, args),
    diff: args => diffSymbols(db, args),
  };
}

function blameService(db: Database.Database, checkoutRoot?: string): GitService['blame'] {
  function blame(args: BlameArgs & { mode: 'history' }): Promise<BlameHistoryResult>;
  function blame(args: BlameArgs & { mode: 'ownership' }): Promise<BlameOwnershipResult>;
  function blame(args: BlameArgs & { mode?: 'blame' }): Promise<BlameResult>;
  function blame(args: BlameArgs): Promise<BlameResult | BlameHistoryResult | BlameOwnershipResult>;
  async function blame(args: BlameArgs): Promise<BlameResult | BlameHistoryResult | BlameOwnershipResult> {
    if (checkoutRoot) {
      if (args.path) {
        const file = resolveIndexedFile(db, args.path, args.branch);
        repoPath(checkoutRoot, file?.path ?? args.path);
      } else if (args.symbol) {
        const symbol = resolveSymbolAnchor(db, { name: args.symbol, branch: args.branch });
        if (symbol?.file_path) repoPath(checkoutRoot, symbol.file_path);
      }
    }
    const result = await getBlame(db, args);
    if (args.mode === 'history' && 'mode' in result && result.mode === 'history') return result;
    if (args.mode === 'ownership' && 'mode' in result && result.mode === 'ownership') return result;
    if ((!args.mode || args.mode === 'blame') && !('mode' in result)) return result;
    throw new Error(`Unexpected Git blame result for mode ${args.mode ?? 'blame'}`);
  }
  return blame;
}

function runReport(db: Database.Database, runId: string) {
  const run = db.prepare('SELECT * FROM index_runs WHERE id = ?').get(runId) as {
    id: string; mode: string; root_dir: string; branch: string; layer: string; generation: number;
    started_at: number; completed_at: number | null; status: string; fallback_degraded: number;
    error: string | null; config_json: string | null; head_sha: string | null;
  } | undefined;
  if (!run) return undefined;
  const providers = db.prepare('SELECT * FROM indexer_runs WHERE run_id = ? ORDER BY id')
    .all(runId) as Array<Record<string, unknown>>;
  const json = (value: unknown): unknown => typeof value === 'string' ? JSON.parse(value) : null;
  const info: IndexRunInfo = {
    id: run.id, mode: run.mode, rootDir: run.root_dir, branch: run.branch, layer: run.layer,
    generation: run.generation, startedAt: run.started_at, completedAt: run.completed_at,
    status: run.status, fallbackDegraded: run.fallback_degraded === 1, error: run.error,
    config: json(run.config_json), headSha: run.head_sha,
  };
  const mapped: IndexerRunInfo[] = providers.map(row => ({
    provider: String(row.provider), indexer: String(row.indexer),
    languages: Array.isArray(json(row.languages_json)) ? json(row.languages_json) as string[] : [],
    status: String(row.status), attempted: row.attempted === 1, fallback: row.fallback === 1,
    files: row.files as number | null, symbols: row.symbols as number | null,
    callRefs: row.call_refs as number | null, typeRefs: row.type_refs as number | null,
    imports: row.imports as number | null, message: row.message as string | null,
    details: json(row.details_json), runId, unitKey: row.unit_key as string | null,
    unitRoot: row.unit_root as string | null,
  }));
  return { run: info, providers: mapped };
}

/** Adapt an existing borrowed connection without taking ownership of it. */
export function adaptReadIndex(db: Database.Database, options: ReadIndexOptions = {}): ReadIndex {
  return {
    catalog: catalog(db),
    graph: {
      edges: args => queryGraph(db, args, options.embedder),
      trace: args => traceCalls(db, args),
      dependents: args => getDependents(db, args),
    },
    search: {
      symbols: (args, observer) => searchSymbols(db, args, options.embedder, observer ?? options.searchObserver),
      lookup: args => lookup(db, args, options.embedder),
      clearCache: clearQueryEmbeddingCache,
    },
    architecture: {
      analyze: args => getArchitecture(db, args),
      cohesion: args => getCohesion(db, args ?? {}),
      structure: args => getStructure(db, args),
      metrics: args => getMetrics(db, args),
    },
    health: {
      schema: () => inspectLoreSchema(db),
      freshness(scope) {
        return {
          scope: scope?.branch === undefined ? { kind: 'database' } : { kind: 'branch', branch: scope.branch },
          ...readFreshness(db, scope?.branch),
        };
      },
      validate: opts => validateIndex(db, opts),
      run: id => runReport(db, id),
    },
    git: { history: args => getHistory(db, args, options.embedder), blame: blameService(db, options.checkoutRoot) },
    close() {},
  };
}

/** Open a read-only, schema-compatible Lore index; never starts writers or providers. */
export function openReadIndex(dbPath: string, options: ReadIndexOptions = {}): ReadIndex {
  const db = openReadOnly(dbPath);
  const read = adaptReadIndex(db, options);
  let closed = false;
  return {
    ...read,
    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}
