import type { Database } from '../db/read-only.js';
import { catalogFileMatchesScope, listCatalogFiles } from '../db/queries/catalog.js';
import { getSymbolById, getSymbolsByName, listSymbols, type SymbolRow } from '../db/queries/symbols.js';
import type { FileRow } from '../db/queries/files.js';
import { resolveIndexedFile, resolveSymbolAnchor, toIndexedPathPrefix } from '../paths.js';
import { diffSymbols } from '../queries/diff.js';
import { getSnippet } from '../queries/snippet.js';
import type { CatalogService, ReadScope, SymbolSelector } from './contracts.js';

type FileListOptions = ReadScope & { limit?: number; offset?: number };

function resolveCatalogSymbol(db: Database.Database, selector: SymbolSelector): SymbolRow {
  const symbol = 'id' in selector
    ? getSymbolById(db, selector.id)
    : resolveSymbolAnchor(db, selector);
  if (!symbol || !catalogFileMatchesScope(db, symbol.file_id, selector)) {
    throw new Error(`No symbol found matching ${'id' in selector ? selector.id : selector.name} in the requested scope`);
  }
  return symbol;
}

export class SqliteCatalogService implements CatalogService {
  #db: Database.Database;

  constructor(db: Database.Database) { this.#db = db; }

  file(path: string, scope: ReadScope = {}): FileRow | undefined {
    const file = resolveIndexedFile(this.#db, path, scope.branch);
    return file && catalogFileMatchesScope(this.#db, file.id, scope) ? file : undefined;
  }

  files(options: FileListOptions = {}): FileRow[] {
    return listCatalogFiles(this.#db, options);
  }

  symbol(selector: SymbolSelector): SymbolRow {
    return resolveCatalogSymbol(this.#db, selector);
  }

  symbols(options: Parameters<CatalogService['symbols']>[0] = {}): SymbolRow[] {
    const filters = {
      branch: options.branch,
      language: options.language,
      unit: options.unit,
      kind: options.kind,
      pathPrefix: toIndexedPathPrefix(this.#db, options.pathPrefix, options.branch),
    };
    const offset = Math.max(0, options.offset ?? 0);
    const limit = options.limit === undefined ? undefined : Math.min(Math.max(0, Math.floor(options.limit)), 10_000);
    if (options.name) {
      const matches = getSymbolsByName(this.#db, options.name, {
        ...filters, matchMode: options.matchMode ?? 'exact',
      });
      if (limit === undefined) return matches.slice(offset);
      return matches.slice(offset, offset + limit);
    }
    return listSymbols(this.#db, { ...filters, limit, offset });
  }

  snippet: CatalogService['snippet'] = (args) => getSnippet(this.#db, args);
  diff: CatalogService['diff'] = (args) => diffSymbols(this.#db, args);
}
