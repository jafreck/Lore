import type { Database } from '../db/read-only.js';
import { MAX_RESULT_LIMIT } from '../db/queries/helpers.js';
import { getSymbolById, getSymbolsByName, listSymbols, type SymbolRow } from '../db/queries/symbols.js';
import { fileMatchesScope, listFilesByScope } from '../db/queries/files.js';
import { resolveIndexedFile, resolveSymbolAnchor, toIndexedPathPrefix } from '../paths.js';
import { diffSymbols } from '../queries/diff.js';
import { getSnippet } from '../queries/snippet.js';
import type { CatalogService, ReadScope, SymbolSelector } from './contracts.js';

function resolveCatalogSymbol(db: Database.Database, selector: SymbolSelector): SymbolRow {
  const symbol = 'id' in selector
    ? getSymbolById(db, selector.id)
    : resolveSymbolAnchor(db, selector);
  if (!symbol || !fileMatchesScope(db, symbol.file_id, selector)) {
    throw new Error(`No symbol found matching ${'id' in selector ? selector.id : selector.name} in the requested scope`);
  }
  return symbol;
}

export function createCatalogService(db: Database.Database): CatalogService {
  return {
    file(path, scope: ReadScope = {}) {
      const file = resolveIndexedFile(db, path, scope.branch);
      return file && fileMatchesScope(db, file.id, {
        ...scope, pathPrefix: toIndexedPathPrefix(db, scope.pathPrefix, scope.branch),
      }) ? file : undefined;
    },
    files(options = {}) {
      return listFilesByScope(db, {
        ...options, pathPrefix: toIndexedPathPrefix(db, options.pathPrefix, options.branch),
      });
    },
    symbol: selector => resolveCatalogSymbol(db, selector),
    symbols(options = {}) {
      const filters = {
        branch: options.branch,
        language: options.language,
        unit: options.unit,
        kind: options.kind,
        pathPrefix: toIndexedPathPrefix(db, options.pathPrefix, options.branch),
      };
      const offset = Math.max(0, options.offset ?? 0);
      const limit = options.limit === undefined ? undefined : Math.min(Math.max(0, Math.floor(options.limit)), MAX_RESULT_LIMIT);
      if (options.name) {
        const matches = getSymbolsByName(db, options.name, {
          ...filters, matchMode: options.matchMode ?? 'exact',
        });
        if (limit === undefined) return matches.slice(offset);
        return matches.slice(offset, offset + limit);
      }
      return listSymbols(db, { ...filters, limit, offset });
    },
    snippet: args => getSnippet(db, args),
    diff: args => diffSymbols(db, args),
  };
}
