/**
 * @module db/tokenize
 *
 * Deterministic identifier tokenization and FTS5 query builders for code search.
 */

/**
 * Split camelCase, PascalCase, acronyms, snake_case, kebab-case, and qualified
 * separators into space-separated lowercase tokens for FTS5 indexing.
 *
 * Example: `parseHTMLDocument_v2` -> `parse html document v2`
 */
export function splitIdentifierTokens(text: string): string {
  if (!text) return '';
  const spaced = text
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1 $2')
    .replace(/[^A-Za-z0-9]+/gu, ' ')
    .trim()
    .toLowerCase();
  if (!spaced) return '';
  const unique = new Set(spaced.split(/\s+/u).filter((t) => t.length > 0));
  return [...unique].join(' ');
}

/** Build an FTS5 MATCH expression with prefix matching (`AND` or `OR`). */
export function buildFtsMatchQuery(query: string, operator: 'AND' | 'OR'): string | null {
  const rawTokens = query
    .trim()
    .split(/[^A-Za-z0-9]+/u)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  if (rawTokens.length === 0) return null;

  const escaped = rawTokens.map((token) => `"${token.replace(/"/gu, '""')}"*`);
  return escaped.join(` ${operator} `);
}

/** Build a split-token FTS5 MATCH expression for camelCase/snake_case queries. */
export function buildSplitFtsMatchQuery(query: string, operator: 'AND' | 'OR'): string | null {
  const parts = splitIdentifierTokens(query).split(' ').filter((t) => t.length > 0);
  if (parts.length === 0) return null;
  return parts.map((part) => `"${part.replace(/"/gu, '""')}"*`).join(` ${operator} `);
}
