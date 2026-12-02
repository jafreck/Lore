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
import type { PipelineContext, PipelineStage } from '../pipeline.js';

const CALLABLE_KINDS = new Set(['function', 'method', 'constructor']);
const HASH_COMMENT_LANGUAGES = new Set(['python', 'ruby', 'elixir', 'bash', 'julia']);
const INDENT_NESTING_LANGUAGES = new Set(['python']);
const KEYWORD_LOGIC_LANGUAGES = new Set(['python', 'ruby', 'elixir', 'lua']);
const SQLITE_PARAMETER_BATCH = 400;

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
  const supportsHashComments = HASH_COMMENT_LANGUAGES.has(language);
  const supportsSlashComments = !supportsHashComments || language === 'bash';
  let out = '';
  let state: 'code' | 'line-comment' | 'block-comment' | 'single' | 'double' | 'backtick' | 'triple-single' | 'triple-double' = 'code';
  let escaped = false;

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
      out += ' ';
      state = 'single';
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
  if (KEYWORD_LOGIC_LANGUAGES.has(language)) {
    const kwLogic = masked.match(/\b(?:and|or)\b/gu);
    if (kwLogic) cyclomatic += kwLogic.length;
  }

  // Nesting depth
  let maxNesting = 0;
  if (INDENT_NESTING_LANGUAGES.has(language)) {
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

export class MetricsStage implements PipelineStage {
  readonly name = 'metrics';

  async execute(context: PipelineContext, mode: 'build' | 'update'): Promise<void> {
    if (mode === 'build' || context.layer === 'baseline') {
      computeMetricsForBaseline(context);
      return;
    }
    computeMetricsForOverlay(context);
  }
}

function computeMetricsForBaseline(context: PipelineContext): void {
  const { db, layer, generation } = context;
  const rows = db
    .prepare(
      `SELECT s.id, s.file_id, s.kind, s.start_line, s.end_line, s.signature,
              f.language, f.source
         FROM effective_symbols s
         JOIN effective_files f ON f.id = s.file_id
        WHERE s.kind IN ('function', 'method', 'constructor')
        ORDER BY s.file_id ASC, s.id ASC`,
    )
    .all() as CallableSymbolRow[];

  if (rows.length === 0) return;

  insertMetricRows(db, rows, layer, generation);
}

function computeMetricsForOverlay(context: PipelineContext): void {
  const { db, layer, generation, branch } = context;
  const staleIds = uniqueIds(context.staleSymbolIds);
  const changedPaths = [...new Set(context.changedSourcePaths)];
  const rows: CallableSymbolRow[] = [];

  for (let offset = 0; offset < changedPaths.length; offset += SQLITE_PARAMETER_BATCH) {
    const batch = changedPaths.slice(offset, offset + SQLITE_PARAMETER_BATCH);
    const placeholders = batch.map(() => '?').join(', ');
    rows.push(
      ...(db
        .prepare(
          `SELECT s.id, s.file_id, s.kind, s.start_line, s.end_line, s.signature,
                  f.language, f.source
             FROM effective_symbols s
             JOIN effective_files f ON f.id = s.file_id
            WHERE f.branch = ?
              AND f.path IN (${placeholders})
              AND s.kind IN ('function', 'method', 'constructor')
            ORDER BY s.file_id ASC, s.id ASC`,
        )
        .all(branch, ...batch) as CallableSymbolRow[]),
    );
  }

  const currentIds = uniqueIds(rows.map((row) => row.id));
  db.transaction(() => {
    deleteMetricRows(db, staleIds);
    deleteMetricRows(db, currentIds);
    insertMetricRowsInTx(db, rows, layer, generation);
  })();
}

function insertMetricRows(
  db: Database.Database,
  rows: CallableSymbolRow[],
  layer: string,
  generation: number,
): void {
  db.transaction(() => {
    insertMetricRowsInTx(db, rows, layer, generation);
  })();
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

function deleteMetricRows(db: Database.Database, ids: readonly number[]): void {
  for (let offset = 0; offset < ids.length; offset += SQLITE_PARAMETER_BATCH) {
    const batch = ids.slice(offset, offset + SQLITE_PARAMETER_BATCH);
    db.prepare(
      `DELETE FROM symbol_metrics WHERE symbol_id IN (${batch.map(() => '?').join(', ')})`,
    ).run(...batch);
  }
}

function uniqueIds(ids: readonly number[]): number[] {
  return [...new Set(ids.filter((id) => Number.isSafeInteger(id) && id > 0))];
}
