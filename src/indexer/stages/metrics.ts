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
import type { PipelineContext, PipelineStage } from '../pipeline.js';
import {
  deleteRowsByIds,
  SQLITE_PARAMETER_BATCH,
  uniqueIds,
} from './stage-helpers.js';

const CALLABLE_KINDS = new Set(['function', 'method', 'constructor']);
const CHAR_LITERAL_ONLY_LANGUAGES = new Set(['ocaml', 'haskell', 'elm']);

export interface ComputedSymbolMetrics {
  lineCount: number;
  paramCount: number;
  cyclomatic: number;
  maxNesting: number;
}

/**
 * Replace comments and string literals with whitespace while preserving
 * newlines so control-flow keywords and braces inside comments/strings never
 * inflate complexity or nesting metrics.
 */
export function maskCommentsAndStrings(source: string, language: string): string {
  const commentStyle = getLanguageDescriptor(language)?.commentStyle ?? 'slash';
  const supportsHashComments = commentStyle === 'hash';
  const supportsSlashComments = commentStyle === 'slash' || language === 'bash';
  const supportsDashComments = commentStyle === 'dash';
  const supportsLuaBlockComments = supportsDashComments && language === 'lua';
  const supportsBraceDashBlockComments = supportsDashComments && language !== 'lua';
  const supportsOcamlBlockComments = commentStyle === 'ocaml';
  const charLiteralOnly = CHAR_LITERAL_ONLY_LANGUAGES.has(language);

  let out = '';
  let state:
    | 'code'
    | 'line-comment'
    | 'block-comment'
    | 'lua-block-comment'
    | 'brace-dash-comment'
    | 'ocaml-block-comment'
    | 'single'
    | 'double'
    | 'backtick'
    | 'triple-single'
    | 'triple-double' = 'code';
  let escaped = false;
  let commentDepth = 0;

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
      if (ch === ']' && next === ']') {
        out += '  ';
        i++;
        state = 'code';
      } else {
        out += ch === '\n' || ch === '\r' ? ch : ' ';
      }
      continue;
    }

    if (state === 'brace-dash-comment') {
      if (ch === '{' && next === '-') {
        out += '  ';
        i++;
        commentDepth++;
      } else if (ch === '-' && next === '}') {
        out += '  ';
        i++;
        commentDepth--;
        if (commentDepth === 0) state = 'code';
      } else {
        out += ch === '\n' || ch === '\r' ? ch : ' ';
      }
      continue;
    }

    if (state === 'ocaml-block-comment') {
      if (ch === '(' && next === '*') {
        out += '  ';
        i++;
        commentDepth++;
      } else if (ch === '*' && next === ')') {
        out += '  ';
        i++;
        commentDepth--;
        if (commentDepth === 0) state = 'code';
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
    } else if (
      supportsLuaBlockComments
      && ch === '-'
      && next === '-'
      && next2 === '['
      && source[i + 3] === '['
    ) {
      out += '    ';
      i += 3;
      state = 'lua-block-comment';
    } else if (supportsBraceDashBlockComments && ch === '{' && next === '-') {
      out += '  ';
      i++;
      commentDepth = 1;
      state = 'brace-dash-comment';
    } else if (supportsDashComments && ch === '-' && next === '-') {
      out += '  ';
      i++;
      state = 'line-comment';
    } else if (supportsOcamlBlockComments && ch === '(' && next === '*') {
      out += '  ';
      i++;
      commentDepth = 1;
      state = 'ocaml-block-comment';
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
      if (charLiteralOnly) {
        const charLiteralEnd = matchCharLiteralEnd(source, i);
        if (charLiteralEnd !== -1) {
          out += ' '.repeat(charLiteralEnd - i + 1);
          i = charLiteralEnd;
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
 * Matches a single-quoted character literal (e.g. `'a'`, `'\n'`, `'\''`, `'\x41'`)
 * for languages where `'` is also used for prime identifiers or type variables.
 */
function matchCharLiteralEnd(source: string, start: number): number {
  const next = source[start + 1];
  if (next === undefined || next === '\n' || next === '\r') return -1;
  if (next === '\\') {
    const escaped = source[start + 2];
    if (escaped === undefined || escaped === '\n' || escaped === '\r') return -1;
    const limit = Math.min(source.length, start + 13);
    for (let j = start + 3; j < limit; j++) {
      const c = source[j]!;
      if (c === '\n' || c === '\r') return -1;
      if (c === "'") return j;
    }
    return -1;
  }
  if (next !== "'" && source[start + 2] === "'") {
    return start + 2;
  }
  return -1;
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
}

const CALLABLE_SELECT_SQL = `SELECT s.id, s.file_id, s.kind, s.start_line, s.end_line, s.signature,
              f.language, f.source
         FROM effective_symbols s
         JOIN effective_files f ON f.id = s.file_id`;

function queryCallableSymbols(
  db: Database.Database,
  extraWhere = '',
  params: ReadonlyArray<string | number> = [],
): CallableSymbolRow[] {
  return db
    .prepare(
      `${CALLABLE_SELECT_SQL}
        WHERE s.kind IN ('function', 'method', 'constructor')${extraWhere ? ` AND ${extraWhere}` : ''}
        ORDER BY s.file_id ASC, s.id ASC`,
    )
    .all(...params) as CallableSymbolRow[];
}

export class MetricsStage implements PipelineStage {
  readonly name = 'metrics';

  async execute(context: PipelineContext, mode: 'build' | 'update'): Promise<void> {
    const { db, layer, generation, branch } = context;
    if (mode === 'build' || layer === 'baseline') {
      const rows = queryCallableSymbols(db);
      if (rows.length === 0) return;
      db.transaction(() => insertMetricRowsInTx(db, rows, layer, generation))();
      return;
    }

    const staleIds = uniqueIds(context.staleSymbolIds);
    const changedPaths = [...new Set(context.changedSourcePaths)];
    const rows: CallableSymbolRow[] = [];
    for (let offset = 0; offset < changedPaths.length; offset += SQLITE_PARAMETER_BATCH) {
      const batch = changedPaths.slice(offset, offset + SQLITE_PARAMETER_BATCH);
      const placeholders = batch.map(() => '?').join(', ');
      rows.push(...queryCallableSymbols(db, `f.branch = ? AND f.path IN (${placeholders})`, [branch, ...batch]));
    }

    const currentIds = uniqueIds(rows.map((row) => row.id));
    db.transaction(() => {
      deleteRowsByIds(db, 'symbol_metrics', 'symbol_id', staleIds);
      deleteRowsByIds(db, 'symbol_metrics', 'symbol_id', currentIds);
      insertMetricRowsInTx(db, rows, layer, generation);
    })();
  }
}

function insertMetricRowsInTx(
  db: Database.Database,
  rows: CallableSymbolRow[],
  layer: string,
  generation: number,
): void {
  const insert = db.prepare(
    `INSERT OR REPLACE INTO symbol_metrics
       (symbol_id, line_count, param_count, cyclomatic, max_nesting, layer, generation)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );

  // Cache split lines per file_id to avoid re-splitting large files per symbol.
  let cachedFileId = -1;
  let cachedLines: string[] = [];

  for (const row of rows) {
    if (!CALLABLE_KINDS.has(row.kind)) continue;
    if (row.file_id !== cachedFileId) {
      cachedFileId = row.file_id;
      cachedLines = row.source ? row.source.split('\n') : [];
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
