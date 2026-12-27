/**
 * @module scip/spans
 *
 * 1. Sweep-line `SymbolSpanIndex` for O(log N) narrowest-enclosing-symbol lookup.
 * 2. Bounded brace-delimited span recovery for SCIP indexers that omit
 *    `Occurrence.enclosingRange` (notably `scip-clang` and `scip-go`).
 */

import { PositionEncoding } from './scip_pb.js';
import { SourcePositionConverter } from './positions.js';

export interface SymbolSpan {
  id: string;
  startLine: number;
  endLine: number;
}

interface Boundary {
  line: number;
  op: 'add' | 'remove';
  span: SymbolSpan;
}

/**
 * Piecewise-constant narrowest-containing-symbol index for a single file.
 * Works with any line numbering convention (1-based in Lore).
 */
export class SymbolSpanIndex {
  private readonly starts: number[] = [];
  private readonly ids: Array<string | null> = [];

  constructor(spans: readonly SymbolSpan[]) {
    const valid = spans.filter(
      (s) => Number.isFinite(s.startLine) && Number.isFinite(s.endLine) && s.endLine >= s.startLine,
    );
    if (valid.length === 0) return;

    const boundaries: Boundary[] = [];
    for (const span of valid) {
      boundaries.push({ line: span.startLine, op: 'add', span });
      if (span.endLine < Number.MAX_SAFE_INTEGER) {
        boundaries.push({ line: span.endLine + 1, op: 'remove', span });
      }
    }
    boundaries.sort((a, b) => a.line - b.line);

    const active = new Set<string>();
    const heap: SymbolSpan[] = [];
    for (let i = 0; i < boundaries.length;) {
      const line = boundaries[i]!.line;
      let end = i + 1;
      while (end < boundaries.length && boundaries[end]!.line === line) end++;

      for (let k = i; k < end; k++) {
        if (boundaries[k]!.op === 'remove') active.delete(boundaries[k]!.span.id);
      }
      for (let k = i; k < end; k++) {
        if (boundaries[k]!.op === 'add') {
          active.add(boundaries[k]!.span.id);
          heapPush(heap, boundaries[k]!.span);
        }
      }
      while (heap[0] && !active.has(heap[0].id)) heapPop(heap);

      const winner = heap[0]?.id ?? null;
      if (this.ids.at(-1) !== winner) {
        this.starts.push(line);
        this.ids.push(winner);
      }
      i = end;
    }
  }

  /** Return the ID of the narrowest symbol whose `[startLine, endLine]` covers `line`. */
  find(line: number): string | null {
    let low = 0;
    let high = this.starts.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.starts[mid]! <= line) low = mid + 1;
      else high = mid;
    }
    return low === 0 ? null : (this.ids[low - 1] ?? null);
  }
}

function isNarrower(a: SymbolSpan, b: SymbolSpan): boolean {
  const aw = a.endLine - a.startLine;
  const bw = b.endLine - b.startLine;
  return aw < bw
    || (aw === bw && a.startLine > b.startLine)
    || (aw === bw && a.startLine === b.startLine && a.id < b.id);
}

function heapPush(heap: SymbolSpan[], span: SymbolSpan): void {
  let i = heap.push(span) - 1;
  while (i > 0) {
    const parent = (i - 1) >>> 1;
    if (!isNarrower(heap[i]!, heap[parent]!)) break;
    [heap[i], heap[parent]] = [heap[parent]!, heap[i]!];
    i = parent;
  }
}

function heapPop(heap: SymbolSpan[]): void {
  const last = heap.pop();
  if (!last || heap.length === 0) return;
  heap[0] = last;
  let i = 0;
  for (;;) {
    const left = i * 2 + 1;
    if (left >= heap.length) return;
    const right = left + 1;
    const child = right < heap.length && isNarrower(heap[right]!, heap[left]!) ? right : left;
    if (!isNarrower(heap[child]!, heap[i]!)) return;
    [heap[i], heap[child]] = [heap[child]!, heap[i]!];
    i = child;
  }
}

// ─── Bounded brace-block span recovery (0-based input/output) ────────────────

export interface RecoveredSpan {
  startLine: number;
  endLine: number;
  endCharacter: number;
}

const MAX_SCAN_CHARS = 512 * 1024;
const MAX_SCAN_LINES = 10_000;

const BRACE_LANGUAGES = new Set(['c', 'cpp', 'go', 'java', 'csharp', 'rust', 'javascript', 'typescript']);
const BRACE_KINDS = new Set(['function', 'method', 'constructor', 'class', 'interface', 'struct', 'enum', 'type_alias']);
const PYTHON_BLOCK_KINDS = new Set(['function', 'method', 'class']);

/**
 * Recover the closing-brace (or Python indentation-block) line/column when a
 * SCIP indexer omits `enclosingRange`. Coordinates are 0-based (matching
 * normalized SCIP occurrences).
 */
export function recoverBraceSpan(
  source: string,
  language: string,
  kind: string,
  defLine: number,
  defChar: number,
): RecoveredSpan | null {
  if (language === 'python') {
    return PYTHON_BLOCK_KINDS.has(kind) ? recoverPythonSpan(source, defLine) : null;
  }
  if (!BRACE_LANGUAGES.has(language)) return null;
  const positions = new SourcePositionConverter(source);

  if ((language === 'c' || language === 'cpp') && kind === 'macro') {
    let endLine = Math.max(0, defLine);
    for (let i = 0; i < 1024; i++) {
      const line = positions.lineText(endLine);
      if (line === null || !/\\[ \t]*$/u.test(line)) break;
      if (positions.lineStart(endLine + 1) === null) break;
      endLine++;
    }
    return { startLine: defLine, endLine, endCharacter: positions.lineText(endLine)?.length ?? 0 };
  }

  const isJsTsFunctionVar = (language === 'javascript' || language === 'typescript')
    && (kind === 'variable' || kind === 'constant');
  if (!BRACE_KINDS.has(kind) && !isJsTsFunctionVar) return null;
  const startOffset = positions.toSourceOffset(defLine, defChar, PositionEncoding.UTF16CodeUnitOffsetFromLineStart);
  if (startOffset === null) return null;

  const lineLimit = positions.lineStart(defLine + MAX_SCAN_LINES) ?? source.length;
  const scanEnd = Math.min(source.length, startOffset + MAX_SCAN_CHARS, lineLimit);

  // For JS/TS variable/constant declarations, only recover a brace body when it
  // belongs to a function/arrow initializer (`=> {` or `function ... {`), not an object literal.
  let sawFunctionToken = !isJsTsFunctionVar;

  // Locate opening `{` of the body while skipping comments, strings, parens, and brackets.
  let parenDepth = 0;
  let bracketDepth = 0;
  let bodyStart: number | null = null;
  for (let i = startOffset; i < scanEnd;) {
    const skipped = skipNonCode(source, i, scanEnd, language);
    if (skipped !== i) { i = skipped; continue; }
    const ch = source[i]!;
    const top = parenDepth === 0 && bracketDepth === 0;
    if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    else if (top && (ch === ';' || ch === '}')) return null; // prototype / declaration
    else if (top && !sawFunctionToken && ch === '=' && source[i + 1] === '>') {
      sawFunctionToken = true;
      i += 2;
      continue;
    } else if (top && !sawFunctionToken && source.startsWith('function', i) && !/[\w$]/u.test(source[i + 8] ?? '')) {
      sawFunctionToken = true;
      i += 8;
      continue;
    } else if (top && ch === '{') {
      if (!sawFunctionToken) return null;
      bodyStart = i;
      break;
    }
    i++;
  }
  if (bodyStart === null) return null;

  const bodyEnd = findMatchingBrace(source, bodyStart, scanEnd, language);
  if (bodyEnd === null) return null;
  const endLine = offsetToLine(positions, defLine, bodyEnd);
  const endLineStart = positions.lineStart(endLine);
  if (endLineStart === null) return null;
  return { startLine: defLine, endLine, endCharacter: bodyEnd - endLineStart + 1 };
}

function recoverPythonSpan(source: string, defLine: number): RecoveredSpan | null {
  const positions = new SourcePositionConverter(source);
  const header = positions.lineText(defLine);
  if (header === null) return null;
  const baseIndent = leadingIndent(header);
  const maxLine = defLine + MAX_SCAN_LINES;

  // Advance past multi-line parameter signatures until we see the block-introducing `:`
  let headerEndLine = defLine;
  let parenDepth = 0;
  let foundColon = false;
  for (let l = defLine; l <= maxLine; l++) {
    const text = positions.lineText(l);
    if (text === null) break;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (ch === '#') break;
      if (ch === '(' || ch === '[' || ch === '{') parenDepth++;
      else if ((ch === ')' || ch === ']' || ch === '}') && parenDepth > 0) parenDepth--;
      else if (ch === ':' && parenDepth === 0) foundColon = true;
    }
    headerEndLine = l;
    if (foundColon) break;
  }
  if (!foundColon) return null;

  let endLine = headerEndLine;
  for (let l = headerEndLine + 1; l <= maxLine; l++) {
    const text = positions.lineText(l);
    if (text === null) break;
    const trimmed = text.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (leadingIndent(text) <= baseIndent) break;
    endLine = l;
  }
  if (endLine <= defLine) return null;
  return { startLine: defLine, endLine, endCharacter: positions.lineText(endLine)?.length ?? 0 };
}

function leadingIndent(line: string): number {
  let width = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === ' ') width += 1;
    else if (ch === '\t') width += 4;
    else break;
  }
  return width;
}

function findMatchingBrace(source: string, openIdx: number, limit: number, language: string): number | null {
  let depth = 0;
  for (let i = openIdx; i < limit;) {
    const skipped = skipNonCode(source, i, limit, language);
    if (skipped !== i) { i = skipped; continue; }
    const ch = source[i]!;
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return null;
}

function skipNonCode(source: string, i: number, limit: number, language: string): number {
  const ch = source[i];
  const next = source[i + 1];
  if (ch === '/' && next === '/') {
    const nl = source.indexOf('\n', i + 2);
    return nl < 0 || nl >= limit ? limit : nl + 1;
  }
  if (ch === '/' && next === '*') {
    const end = source.indexOf('*/', i + 2);
    return end < 0 || end + 2 > limit ? limit : end + 2;
  }
  if (ch === '"') {
    return skipQuoted(source, i + 1, '"', limit);
  }
  if (ch === "'") {
    if (language === 'rust') {
      return skipRustCharOrLifetime(source, i, limit);
    }
    return skipQuoted(source, i + 1, "'", limit);
  }
  if (ch === '`') {
    if (language === 'go') {
      const end = source.indexOf('`', i + 1);
      return end < 0 || end >= limit ? limit : end + 1;
    }
    if (language === 'javascript' || language === 'typescript') {
      return skipJsTemplateLiteral(source, i + 1, limit);
    }
  }
  return i;
}

/**
 * In Rust, `'` introduces either a character literal (`'a'`, `'\n'`, `'\u{1f600}'`)
 * or a lifetime/label (`'a`, `'static`, `'_`). Only consume a closing `'` when it
 * actually forms a char literal; otherwise advance past the lifetime token.
 */
function skipRustCharOrLifetime(source: string, quoteIdx: number, limit: number): number {
  const next = source[quoteIdx + 1];
  if (next === '\\') {
    // Escaped char literal: '\n', '\x7f', '\u{...}'
    let i = quoteIdx + 2;
    while (i < limit && source[i] !== "'" && source[i] !== '\n') i++;
    return i < limit && source[i] === "'" ? i + 1 : quoteIdx + 1;
  }
  if (quoteIdx + 2 < limit && source[quoteIdx + 2] === "'" && next !== '\n') {
    return quoteIdx + 3;
  }
  // Lifetime or label: consume identifier characters after `'`
  let i = quoteIdx + 1;
  while (i < limit && /[\w]/u.test(source[i]!)) i++;
  return i > quoteIdx + 1 ? i : quoteIdx + 1;
}

function skipJsTemplateLiteral(source: string, start: number, limit: number): number {
  for (let i = start; i < limit; i++) {
    const ch = source[i]!;
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '`') return i + 1;
    if (ch === '$' && source[i + 1] === '{') {
      const close = findMatchingBrace(source, i + 1, limit, 'typescript');
      if (close === null) return limit;
      i = close;
    }
  }
  return limit;
}

function skipQuoted(source: string, start: number, quote: '"' | "'", limit: number): number {
  for (let i = start; i < limit; i++) {
    const ch = source[i]!;
    if (ch === '\\') i++;
    else if (ch === quote || ch === '\n') return i + 1;
  }
  return limit;
}

function offsetToLine(positions: SourcePositionConverter, minLine: number, offset: number): number {
  let low = Math.max(0, minLine);
  let high = low + 1;
  while (positions.lineStart(high) !== null && positions.lineStart(high)! <= offset) {
    low = high;
    high *= 2;
  }
  while (low + 1 < high) {
    const mid = (low + high) >>> 1;
    const start = positions.lineStart(mid);
    if (start !== null && start <= offset) low = mid;
    else high = mid;
  }
  return low;
}
