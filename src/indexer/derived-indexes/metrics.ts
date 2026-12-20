/**
 * @module indexer/stages/metrics
 *
 * Pipeline stage: compute per-symbol complexity metrics (`line_count`,
 * `param_count`, `cyclomatic`, `max_nesting`) for callable symbols directly
 * from persisted `files.source`, symbol spans, and signatures.
 *
 * Operates deterministically without requiring a tree-sitter runtime:
 * comments and string literals are masked before counting branch points and
 * nesting depth.
 */

import type { Database } from '../../db/schema.js';
import { getLanguageDescriptor } from '../../languages/registry.js';
import type { BaselineDerivedInput, OverlayDerivedInput } from '../../services/contracts.js';
import {
  SQLITE_PARAMETER_BATCH,
  uniqueIds,
} from '../../db/queries/helpers.js';
import { deleteRowsByIds, readDerivedSource, type DerivedInvalidation } from './types.js';

const CALLABLE_KINDS = new Set(['function', 'method', 'constructor']);
const CHAR_LITERAL_LANGUAGES = new Set([
  'c', 'cpp', 'csharp', 'elm', 'go', 'haskell', 'java', 'julia',
  'kotlin', 'objc', 'ocaml', 'rust', 'scala', 'swift', 'zig',
]);

export interface ComputedSymbolMetrics {
  lineCount: number;
  paramCount: number;
  cyclomatic: number;
  maxNesting: number;
}

function matchLuaLongBracketOpen(source: string, index: number): number | null {
  if (source[index] !== '[') return null;
  let j = index + 1;
  while (j < source.length && source[j] === '=') j++;
  return source[j] === '[' ? j - index - 1 : null;
}

function matchCharLiteralEnd(source: string, start: number): number | null {
  if (start + 1 >= source.length) return null;
  const c1 = source[start + 1]!;
  if (c1 === '\n' || c1 === '\r' || c1 === "'") return null;
  if (c1 !== '\\') {
    const step = (source.codePointAt(start + 1) ?? 0) > 0xffff ? 2 : 1;
    return source[start + 1 + step] === "'" ? start + 1 + step : null;
  }
  if (start + 2 >= source.length) return null;
  const c2 = source[start + 2]!;
  if (c2 === '\n' || c2 === '\r') return null;
  if (source[start + 3] === "'") return start + 3;
  const limit = Math.min(source.length - 1, start + 14);
  for (let j = start + 3; j <= limit; j++) {
    const ch = source[j]!;
    if (ch === "'") return j;
    if (!/[0-9A-Za-z_{}^&]/u.test(ch)) return null;
  }
  return null;
}

/**
 * Replace comments and string literals with whitespace while preserving
 * newlines so control-flow keywords and braces inside comments/strings never
 * inflate complexity or nesting metrics.
 */
export function maskCommentsAndStrings(source: string, language: string): string {
  const commentStyle = getLanguageDescriptor(language)?.commentStyle ?? 'slash';
  const supportsSlashComments = commentStyle === 'slash';
  const supportsHashComments = commentStyle === 'hash';
  const supportsDashComments = commentStyle === 'dash';
  const supportsOcamlComments = commentStyle === 'ocaml';
  const usesCharLiterals = CHAR_LITERAL_LANGUAGES.has(language);

  let out = '';
  let state:
    | 'code'
    | 'line-comment'
    | 'block-comment'
    | 'lua-block-comment'
    | 'nested-brace-comment'
    | 'nested-paren-comment'
    | 'single'
    | 'double'
    | 'backtick'
    | 'triple-single'
    | 'triple-double' = 'code';
  let escaped = false;
  let blockCommentDepth = 0;
  let luaBlockEqCount = 0;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    const next = source[i + 1];
    const next2 = source[i + 2];

    if (state === 'line-comment') {
      if (ch === '\n' || ch === '\r') {
        out += ch;
        state = 'code';
      } else {
        out += ' ';
      }
      continue;
    }

    if (state === 'block-comment') {
      if (ch === '*' && next === '/') {
        out += '  ';
        i++;
        state = 'code';
      } else {
        out += ch === '\n' || ch === '\r' ? ch : ' ';
      }
      continue;
    }

    if (state === 'lua-block-comment') {
      if (
        ch === ']'
        && source.slice(i + 1, i + 1 + luaBlockEqCount) === '='.repeat(luaBlockEqCount)
        && source[i + 1 + luaBlockEqCount] === ']'
      ) {
        out += ' '.repeat(2 + luaBlockEqCount);
        i += 1 + luaBlockEqCount;
        state = 'code';
      } else {
        out += ch === '\n' || ch === '\r' ? ch : ' ';
      }
      continue;
    }

    if (state === 'nested-brace-comment') {
      if (ch === '{' && next === '-') {
        out += '  ';
        i++;
        blockCommentDepth++;
      } else if (ch === '-' && next === '}') {
        out += '  ';
        i++;
        blockCommentDepth--;
        if (blockCommentDepth === 0) state = 'code';
      } else {
        out += ch === '\n' || ch === '\r' ? ch : ' ';
      }
      continue;
    }

    if (state === 'nested-paren-comment') {
      if (ch === '(' && next === '*') {
        out += '  ';
        i++;
        blockCommentDepth++;
      } else if (ch === '*' && next === ')') {
        out += '  ';
        i++;
        blockCommentDepth--;
        if (blockCommentDepth === 0) state = 'code';
      } else {
        out += ch === '\n' || ch === '\r' ? ch : ' ';
      }
      continue;
    }

    if (state === 'triple-single') {
      if (ch === "'" && next === "'" && next2 === "'") {
        out += '   ';
        i += 2;
        state = 'code';
      } else {
        out += ch === '\n' || ch === '\r' ? ch : ' ';
      }
      continue;
    }

    if (state === 'triple-double') {
      if (ch === '"' && next === '"' && next2 === '"') {
        out += '   ';
        i += 2;
        state = 'code';
      } else {
        out += ch === '\n' || ch === '\r' ? ch : ' ';
      }
      continue;
    }

    if (state === 'single' || state === 'double' || state === 'backtick') {
      if (ch === '\n' || ch === '\r') {
        out += ch;
        if (state !== 'backtick') {
          state = 'code';
          escaped = false;
        }
        continue;
      }
      out += ' ';
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (
        (state === 'single' && ch === "'")
        || (state === 'double' && ch === '"')
        || (state === 'backtick' && ch === '`')
      ) {
        state = 'code';
      }
      continue;
    }

    // state === 'code'
    if (supportsSlashComments && ch === '/' && next === '/') {
      out += '  ';
      i++;
      state = 'line-comment';
    } else if (supportsSlashComments && ch === '/' && next === '*') {
      out += '  ';
      i++;
      state = 'block-comment';
    } else if (supportsHashComments && ch === '#') {
      out += ' ';
      state = 'line-comment';
    } else if (supportsDashComments && language === 'lua' && ch === '-' && next === '-') {
      const eqCount = matchLuaLongBracketOpen(source, i + 2);
      if (eqCount !== null) {
        luaBlockEqCount = eqCount;
        out += ' '.repeat(4 + eqCount);
        i += 3 + eqCount;
        state = 'lua-block-comment';
      } else {
        out += '  ';
        i++;
        state = 'line-comment';
      }
    } else if (supportsDashComments && ch === '-' && next === '-') {
      out += '  ';
      i++;
      state = 'line-comment';
    } else if (supportsDashComments && language !== 'lua' && ch === '{' && next === '-') {
      out += '  ';
      i++;
      blockCommentDepth = 1;
      state = 'nested-brace-comment';
    } else if (supportsOcamlComments && ch === '(' && next === '*') {
      out += '  ';
      i++;
      blockCommentDepth = 1;
      state = 'nested-paren-comment';
    } else if (language === 'python' && ch === '"' && next === '"' && next2 === '"') {
      out += '   ';
      i += 2;
      state = 'triple-double';
    } else if (language === 'python' && ch === "'" && next === "'" && next2 === "'") {
      out += '   ';
      i += 2;
      state = 'triple-single';
    } else if (ch === '"') {
      out += ' ';
      state = 'double';
    } else if (ch === "'") {
      if (usesCharLiterals) {
        if (i > 0 && /[A-Za-z0-9_']/u.test(source[i - 1]!)) {
          out += ch;
          continue;
        }
        const charEnd = matchCharLiteralEnd(source, i);
        if (charEnd !== null) {
          out += ' '.repeat(charEnd - i + 1);
          i = charEnd;
        } else {
          out += ch;
        }
      } else {
        out += ' ';
        state = 'single';
      }
    } else if (ch === '`') {
      out += ' ';
      state = 'backtick';
    } else {
      out += ch;
    }
  }

  return out;
}

/**
 * Count formal parameters from a symbol signature or its first declaration line,
 * respecting nested generics/brackets and ignoring receiver params (`this`,
 * `self`, `cls`) and `void`.
 */
export function countParameters(signature: string | null | undefined, headerText?: string): number {
  const source = signature?.trim() || headerText?.trim() || '';
  const openIdx = source.indexOf('(');
  if (openIdx === -1) return 0;

  // Find matching closing parenthesis.
  let depth = 0;
  let closeIdx = -1;
  for (let i = openIdx; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
  }
  if (closeIdx === -1) return 0;

  const inner = source.slice(openIdx + 1, closeIdx).trim();
  if (!inner || inner === 'void') return 0;

  // Split by top-level commas (outside nested (), [], {}, <>).
  const params: string[] = [];
  let current = '';
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let angle = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (ch === '{') brace++;
    else if (ch === '}') brace = Math.max(0, brace - 1);
    else if (ch === '<') angle++;
    else if (ch === '>' && inner[i - 1] !== '=') angle = Math.max(0, angle - 1);
    else if (ch === ',' && paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
      params.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) params.push(current.trim());

  let count = 0;
  for (const param of params) {
    if (!param) continue;
    const stripped = param.replace(/^&?(?:mut\s+)?/u, '').split(/[:=\s]/u)[0]?.trim();
    if (stripped === 'self' || stripped === 'this' || stripped === 'cls') continue;
    count++;
  }
  return count;
}

/** Compute cyclomatic complexity and max nesting for a single symbol body. */
export function computeSymbolMetrics(
  symbolSource: string,
  language: string,
  signature: string | null | undefined,
  startLine: number,
  endLine: number,
): ComputedSymbolMetrics {
  const descriptor = getLanguageDescriptor(language);
  const lineCount = Math.max(1, endLine - startLine + 1);
  const masked = maskCommentsAndStrings(symbolSource, language);
  const firstHeaderLine = masked.split('\n').slice(0, 3).join(' ');
  const paramCount = countParameters(signature, firstHeaderLine);

  // Cyclomatic complexity starts at 1 for the entry path.
  let cyclomatic = 1;

  // Control-flow branch keywords
  const branchKeywordMatches = masked.match(
    /\b(?:if|elif|for|while|case|catch|except|when|unless|until|rescue)\b/gu,
  );
  if (branchKeywordMatches) {
    cyclomatic += branchKeywordMatches.length;
  }

  // Short-circuit / nullish / ternary operators
  const logicalOpMatches = masked.match(/&&|\|\||\?\?/gu);
  if (logicalOpMatches) {
    cyclomatic += logicalOpMatches.length;
  }
  // Ternary `?` (not `?.`, `??`, or optional parameter `?:`)
  const ternaryMatches = masked.match(/(?<!\?)\?(?![.?:])/gu);
  if (ternaryMatches) {
    cyclomatic += ternaryMatches.length;
  }
  if (descriptor?.keywordLogic) {
    const kwLogic = masked.match(/\b(?:and|or)\b/gu);
    if (kwLogic) cyclomatic += kwLogic.length;
  }

  // Nesting depth
  let maxNesting = 0;
  if (descriptor?.indentNesting) {
    const lines = masked.split('\n');
    const indents: number[] = [];
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i]!;
      if (!line.trim()) continue;
      const expanded = line.replace(/\t/gu, '    ');
      const leading = expanded.length - expanded.trimStart().length;
      indents.push(leading);
    }
    if (indents.length > 0) {
      const baseIndent = Math.min(...indents);
      const distinctLevels = [...new Set(indents.filter((indent) => indent > baseIndent))].sort(
        (a, b) => a - b,
      );
      maxNesting = distinctLevels.length;
    }
  } else {
    // Track brace depth inside the function body, discounting the function's
    // own outer `{ ... }` block so a flat function has maxNesting = 0.
    let braceDepth = 0;
    let sawBodyOpen = false;
    for (let i = 0; i < masked.length; i++) {
      const ch = masked[i]!;
      if (ch === '{') {
        braceDepth++;
        if (!sawBodyOpen) {
          sawBodyOpen = true;
        } else {
          const innerDepth = braceDepth - 1;
          if (innerDepth > maxNesting) maxNesting = innerDepth;
        }
      } else if (ch === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
      }
    }
  }

  return { lineCount, paramCount, cyclomatic, maxNesting };
}

interface CallableSymbolRow {
  id: number;
  file_id: number;
  kind: string;
  start_line: number;
  end_line: number;
  signature: string | null;
  language: string;
  source: string;
  path: string;
}

const CALLABLE_SELECT_SQL = `SELECT s.id, s.file_id, s.kind, s.start_line, s.end_line, s.signature,
              f.language, f.source, f.path`;

function queryCallableSymbols(
  db: Database.Database,
  extraWhere = '',
  params: ReadonlyArray<string | number> = [],
  baseline = false,
): CallableSymbolRow[] {
  return db
    .prepare(
      `${CALLABLE_SELECT_SQL}
         FROM ${baseline ? 'symbols' : 'effective_symbols'} s
         JOIN ${baseline ? 'files' : 'effective_files'} f ON f.id = s.file_id
        WHERE s.kind IN ('function', 'method', 'constructor')${extraWhere ? ` AND ${extraWhere}` : ''}
        ORDER BY s.file_id ASC, s.id ASC`,
    )
    .all(...params) as CallableSymbolRow[];
}

export function rebuildMetrics(db: Database.Database, input: BaselineDerivedInput, rootDir?: string): void {
  const rows = queryCallableSymbols(
    db,
    "f.branch = ? AND f.layer = 'baseline' AND f.generation = ?",
    [input.branch, input.generation],
    true,
  );
  insertMetricRowsInTx(db, rows, 'baseline', input.generation, input, rootDir);
}

export function refreshOverlayMetrics(
  db: Database.Database,
  input: OverlayDerivedInput,
  invalidation: DerivedInvalidation,
  rootDir?: string,
): void {
  const staleIds = invalidation.staleSymbolIds;
  const changedPaths = invalidation.changedPaths;
  const rows: CallableSymbolRow[] = [];
  const currentIds: number[] = [];
  for (let offset = 0; offset < changedPaths.length; offset += SQLITE_PARAMETER_BATCH) {
    input.control.checkpoint();
    const batch = changedPaths.slice(offset, offset + SQLITE_PARAMETER_BATCH);
    const placeholders = batch.map(() => '?').join(', ');
    rows.push(...queryCallableSymbols(db, `f.branch = ? AND f.path IN (${placeholders})`, [input.branch, ...batch]));
    const symbols = db.prepare(
      `SELECT s.id FROM effective_symbols s JOIN effective_files f ON f.id = s.file_id
       WHERE f.branch = ? AND f.path IN (${placeholders})`,
    ).all(input.branch, ...batch) as Array<{ id: number }>;
    currentIds.push(...symbols.map((symbol) => symbol.id));
  }

  deleteRowsByIds(db, 'symbol_metrics', 'symbol_id', staleIds);
  deleteRowsByIds(db, 'symbol_metrics', 'symbol_id', uniqueIds(currentIds));
  insertMetricRowsInTx(db, rows, 'overlay', 0, input, rootDir);
}

export function deleteMetricRows(db: Database.Database, ids: readonly number[]): void {
  deleteRowsByIds(db, 'symbol_metrics', 'symbol_id', ids);
}

function insertMetricRowsInTx(
  db: Database.Database,
  rows: CallableSymbolRow[],
  layer: string,
  generation: number,
  input: BaselineDerivedInput | OverlayDerivedInput,
  rootDir?: string,
): void {
  const insert = db.prepare(
    `INSERT OR REPLACE INTO symbol_metrics
       (symbol_id, line_count, param_count, cyclomatic, max_nesting, layer, generation)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );

  // Cache split lines per file_id to avoid re-splitting large files per symbol.
  let cachedFileId = -1;
  let cachedLines: string[] = [];

  for (const [index, row] of rows.entries()) {
    if ((index & 255) === 0) input.control.checkpoint();
    if (!CALLABLE_KINDS.has(row.kind)) continue;
    if (row.file_id !== cachedFileId) {
      cachedFileId = row.file_id;
      const source = readDerivedSource(input, row.path, rootDir) ?? row.source;
      cachedLines = source ? source.split('\n') : [];
    }
    const start = Math.max(0, row.start_line);
    const end = Math.min(cachedLines.length - 1, Math.max(start, row.end_line));
    const slice = cachedLines.length > 0 ? cachedLines.slice(start, end + 1).join('\n') : '';
    const metrics = computeSymbolMetrics(slice, row.language, row.signature, row.start_line, row.end_line);
    insert.run(
      row.id,
      metrics.lineCount,
      metrics.paramCount,
      metrics.cyclomatic,
      metrics.maxNesting,
      layer,
      generation,
    );
  }
}
