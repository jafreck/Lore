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

const BRACE_LANGUAGES = new Set([
  'c',
  'cpp',
  'go',
  'java',
  'kotlin',
  'scala',
  'csharp',
  'rust',
  'javascript',
  'typescript',
  'php',
  'dart',
  'swift',
  'zig',
  'objc',
]);
const BRACE_KINDS = new Set(['function', 'method', 'constructor', 'class', 'interface', 'struct', 'enum', 'type_alias']);
const OBJC_BRACE_KINDS = new Set(['function', 'method', 'struct', 'enum']);
const TRIPLE_DOUBLE_QUOTE_LANGUAGES = new Set(['kotlin', 'scala', 'dart', 'swift']);
const NESTED_BLOCK_COMMENT_LANGUAGES = new Set(['kotlin', 'scala', 'swift', 'rust']);
const PYTHON_BLOCK_KINDS = new Set(['function', 'method', 'class']);
const RUBY_BLOCK_KINDS = new Set(['function', 'method', 'class']);
const ADA_SUBPROGRAM_KINDS = new Set(['function', 'method', 'constructor']);
const ADA_RECORD_KINDS = new Set(['struct', 'class', 'interface', 'type_alias']);

/**
 * Recover the closing-brace (or Python indentation / Ruby `end` / Ada `end` block)
 * line/column when a SCIP indexer omits `enclosingRange`. Coordinates are 0-based
 * (matching normalized SCIP occurrences).
 */
export function recoverBraceSpan(
  source: string,
  language: string,
  kind: string,
  defLine: number,
  defChar: number,
  positions?: SourcePositionConverter,
): RecoveredSpan | null {
  if (language === 'python') {
    return PYTHON_BLOCK_KINDS.has(kind) ? recoverPythonSpan(source, defLine, positions) : null;
  }
  if (language === 'ruby') {
    return RUBY_BLOCK_KINDS.has(kind) ? recoverRubySpan(source, defLine, positions) : null;
  }
  if (language === 'ada') {
    return recoverAdaSpan(source, kind, defLine, defChar, positions);
  }
  if (!BRACE_LANGUAGES.has(language)) return null;
  const pos = positions ?? new SourcePositionConverter(source);

  if ((language === 'c' || language === 'cpp') && kind === 'macro') {
    let endLine = Math.max(0, defLine);
    for (let i = 0; i < 1024; i++) {
      const line = pos.lineText(endLine);
      if (line === null || !/\\[ \t]*$/u.test(line)) break;
      if (pos.lineStart(endLine + 1) === null) break;
      endLine++;
    }
    return { startLine: defLine, endLine, endCharacter: pos.lineText(endLine)?.length ?? 0 };
  }

  const isJsTsFunctionVar = (language === 'javascript' || language === 'typescript')
    && (kind === 'variable' || kind === 'constant');
  if (language === 'objc' && !OBJC_BRACE_KINDS.has(kind)) return null;
  if (!BRACE_KINDS.has(kind) && !isJsTsFunctionVar) return null;
  const startOffset = pos.toSourceOffset(defLine, defChar, PositionEncoding.UTF16CodeUnitOffsetFromLineStart);
  if (startOffset === null) return null;

  const lineLimit = pos.lineStart(defLine + MAX_SCAN_LINES) ?? source.length;
  const scanEnd = Math.min(source.length, startOffset + MAX_SCAN_CHARS, lineLimit);

  const isKotlinOrScalaExprCandidate = (language === 'kotlin' || language === 'scala')
    && (kind === 'function' || kind === 'method' || kind === 'constructor');

  // For JS/TS variable/constant declarations, require passing the top-level `=`
  // initializer (ignoring any TS type annotation before `=`) and then seeing a
  // function/arrow token (`=>` or whole-word `function`) before `{`.
  let sawInitializerAssign = !isJsTsFunctionVar;
  let sawFunctionToken = !isJsTsFunctionVar;
  let sawParamsAfterAssign = false;
  let sawReturnColonAfterParams = false;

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
    else if (ch === ')' && parenDepth > 0) {
      parenDepth--;
      if (parenDepth === 0 && bracketDepth === 0 && sawInitializerAssign && !sawFunctionToken) {
        sawParamsAfterAssign = true;
      }
    } else if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    else if (top && (ch === ';' || ch === '}')) return null; // prototype / declaration
    else if (
      top
      && isKotlinOrScalaExprCandidate
      && ch === '='
      && source[i + 1] !== '>'
      && source[i + 1] !== '='
      && source[i - 1] !== '!'
      && source[i - 1] !== '<'
      && source[i - 1] !== '>'
    ) {
      // Kotlin/Scala expression-body functions (`fun f(x: Int) = x + 1` or `def f(x: Int) = x + 1`)
      // have no braces and no semicolons. Only continue if the next code token after `=` is `{`.
      const nextToken = skipWhitespaceAndComments(source, i + 1, scanEnd, language);
      if (nextToken >= scanEnd || source[nextToken] !== '{') return null;
      bodyStart = nextToken;
      break;
    } else if (top && !sawInitializerAssign) {
      if (ch === '{') {
        // Inline object type inside TS variable type annotation (e.g. `const fn: () => { ok: boolean } = ...`)
        const close = findMatchingBrace(source, i, scanEnd, language);
        if (close === null) return null;
        i = close + 1;
        continue;
      }
      if (
        ch === '='
        && source[i + 1] !== '>'
        && source[i + 1] !== '='
        && source[i - 1] !== '!'
        && source[i - 1] !== '<'
        && source[i - 1] !== '>'
      ) {
        sawInitializerAssign = true;
      }
    } else if (top && !sawFunctionToken && ch === ':' && sawParamsAfterAssign) {
      sawReturnColonAfterParams = true;
    } else if (top && !sawFunctionToken && ch === '=' && source[i + 1] === '>') {
      sawFunctionToken = true;
      i += 2;
      continue;
    } else if (
      top
      && !sawFunctionToken
      && source.startsWith('function', i)
      && !/[\w$]/u.test(source[i - 1] ?? '')
      && !/[\w$]/u.test(source[i + 8] ?? '')
    ) {
      sawFunctionToken = true;
      i += 8;
      continue;
    } else if (top && ch === '{') {
      if (!sawFunctionToken) {
        if (sawReturnColonAfterParams) {
          // Inline object return type on an arrow function (e.g. `= (x): { ok: boolean } => { ... }`)
          const close = findMatchingBrace(source, i, scanEnd, language);
          if (close === null) return null;
          i = close + 1;
          continue;
        }
        return null;
      }
      bodyStart = i;
      break;
    }
    i++;
  }
  if (bodyStart === null) return null;

  const bodyEnd = findMatchingBrace(source, bodyStart, scanEnd, language);
  if (bodyEnd === null) return null;
  const endLine = pos.lineOfOffset(bodyEnd);
  const endLineStart = pos.lineStart(endLine);
  if (endLineStart === null) return null;
  return { startLine: defLine, endLine, endCharacter: bodyEnd - endLineStart + 1 };
}

function recoverPythonSpan(
  source: string,
  defLine: number,
  positions?: SourcePositionConverter,
): RecoveredSpan | null {
  const pos = positions ?? new SourcePositionConverter(source);
  const header = pos.lineText(defLine);
  if (header === null) return null;
  const baseIndent = leadingIndent(header);
  const maxLine = defLine + MAX_SCAN_LINES;

  // Advance past multi-line parameter signatures until we see the block-introducing `:`
  let headerEndLine = defLine;
  let parenDepth = 0;
  let foundColon = false;
  let inTripleQuote: '"""' | "'''" | null = null;
  for (let l = defLine; l <= maxLine; l++) {
    const text = pos.lineText(l);
    if (text === null) break;
    for (let i = 0; i < text.length;) {
      if (inTripleQuote) {
        if (text[i] === '\\') { i += 2; continue; }
        if (text.startsWith(inTripleQuote, i)) {
          inTripleQuote = null;
          i += 3;
          continue;
        }
        i++;
        continue;
      }
      const ch = text[i]!;
      if (ch === '#') break;
      if (text.startsWith('"""', i) || text.startsWith("'''", i)) {
        inTripleQuote = text.slice(i, i + 3) as '"""' | "'''";
        i += 3;
        continue;
      }
      if (ch === '"' || ch === "'") {
        i = skipLineQuoted(text, i + 1, ch);
        continue;
      }
      if (ch === '(' || ch === '[' || ch === '{') parenDepth++;
      else if ((ch === ')' || ch === ']' || ch === '}') && parenDepth > 0) parenDepth--;
      else if (ch === ':' && parenDepth === 0) foundColon = true;
      i++;
    }
    headerEndLine = l;
    if (foundColon && !inTripleQuote) break;
  }
  if (!foundColon) return null;

  let endLine = headerEndLine;
  for (let l = headerEndLine + 1; l <= maxLine; l++) {
    const text = pos.lineText(l);
    if (text === null) break;
    if (inTripleQuote) {
      endLine = l;
      inTripleQuote = advancePythonTripleQuote(text, inTripleQuote);
      continue;
    }
    const trimmed = text.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (leadingIndent(text) <= baseIndent) break;
    endLine = l;
    inTripleQuote = advancePythonTripleQuote(text, null);
  }
  if (endLine <= defLine) return null;
  return { startLine: defLine, endLine, endCharacter: pos.lineText(endLine)?.length ?? 0 };
}

function advancePythonTripleQuote(line: string, active: '"""' | "'''" | null): '"""' | "'''" | null {
  let state = active;
  for (let i = 0; i < line.length;) {
    if (state) {
      if (line[i] === '\\') { i += 2; continue; }
      if (line.startsWith(state, i)) {
        state = null;
        i += 3;
        continue;
      }
      i++;
      continue;
    }
    const ch = line[i]!;
    if (ch === '#') break;
    if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
      state = line.slice(i, i + 3) as '"""' | "'''";
      i += 3;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = skipLineQuoted(line, i + 1, ch);
      continue;
    }
    i++;
  }
  return state;
}

function skipLineQuoted(line: string, start: number, quote: '"' | "'"): number {
  for (let i = start; i < line.length; i++) {
    if (line[i] === '\\') i++;
    else if (line[i] === quote) return i + 1;
  }
  return line.length;
}

function recoverRubySpan(
  source: string,
  defLine: number,
  positions?: SourcePositionConverter,
): RecoveredSpan | null {
  const pos = positions ?? new SourcePositionConverter(source);
  const header = pos.lineText(defLine);
  if (header === null) return null;
  const maxLine = defLine + MAX_SCAN_LINES;

  const headerCode = stripRubyCommentsAndStrings(header);
  // Single-line endless method (`def foo(x) = x + 1`) or one-line `def foo; 1; end`
  if (/^\s*def\b[^;]*=\s*(?![=>~])/u.test(headerCode) && !/\bdo\b/u.test(headerCode)) return null;
  if (/\bend\b/u.test(headerCode) && countRubyEndTokens(headerCode) >= countRubyBlockOpeners(headerCode)) {
    return null;
  }

  let depth = 1;
  for (let l = defLine + 1; l <= maxLine; l++) {
    const text = pos.lineText(l);
    if (text === null) break;
    const code = stripRubyCommentsAndStrings(text);
    if (!code.trim()) continue;
    depth += countRubyBlockOpeners(code);
    depth -= countRubyEndTokens(code);
    if (depth <= 0) {
      return { startLine: defLine, endLine: l, endCharacter: text.length };
    }
  }
  return null;
}

function stripRubyCommentsAndStrings(line: string): string {
  let out = '';
  for (let i = 0; i < line.length;) {
    const ch = line[i]!;
    if (ch === '#') break;
    if (ch === '"' || ch === "'") {
      i = skipLineQuoted(line, i + 1, ch);
      out += ' ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function countRubyBlockOpeners(code: string): number {
  let count = 0;
  // Block openers at statement start or after assignment/delimiter (excludes postfix `x if cond`)
  const stmtOpenerRe = /(?:^\s*|[;=(&|]\s*|\breturn\s+)(?:class|module|def|begin|case|if|unless|while|until|for)\b/gu;
  for (let m = stmtOpenerRe.exec(code); m; m = stmtOpenerRe.exec(code)) {
    // Ignore endless method `def foo = expr`
    if (/\bdef\b/u.test(m[0]) && /^\s*[^;]*=\s*(?![=>~])/u.test(code.slice(m.index + m[0].length))) {
      continue;
    }
    count++;
  }
  // `do` / `do |args|` block openers
  const doRe = /(?<![.:@$])\bdo\b(?:\s*\|[^|]*\|)?(?=\s*(?:;|$))/gu;
  for (let m = doRe.exec(code); m; m = doRe.exec(code)) count++;
  return count;
}

function countRubyEndTokens(code: string): number {
  let count = 0;
  const endRe = /(?<![.:@$])\bend\b/gu;
  for (let m = endRe.exec(code); m; m = endRe.exec(code)) count++;
  return count;
}

const ADA_NON_BLOCK_END_KEYWORDS = new Set(['if', 'loop', 'case', 'record', 'select']);
const ADA_NON_BODY_AFTER_IS = new Set(['new', 'separate', 'abstract', 'null', 'with']);
const ADA_BLOCK_DECL_KEYWORDS = new Set(['procedure', 'function', 'entry', 'package', 'task', 'protected']);

interface AdaToken {
  readonly kind: 'word' | 'punct';
  readonly value: string;
  readonly offset: number;
  readonly endOffset: number;
}

function nextAdaToken(source: string, start: number, limit: number): AdaToken | null {
  let i = start;
  while (i < limit) {
    const ch = source[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i++;
      continue;
    }
    if (ch === '-' && source[i + 1] === '-') {
      const nl = source.indexOf('\n', i + 2);
      i = nl < 0 || nl >= limit ? limit : nl + 1;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < limit) {
        if (source[i] === '"') {
          if (source[i + 1] === '"') {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        if (source[i] === '\n') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "'") {
      // Distinguish Ada character literal `'x'` from attribute tick `Foo'Range`
      if (i + 2 < limit && source[i + 2] === "'" && source[i + 1] !== '\n') {
        i += 3;
      } else {
        i++;
      }
      continue;
    }
    if (/[A-Za-z_]/u.test(ch)) {
      const begin = i;
      i++;
      while (i < limit && /[A-Za-z0-9_]/u.test(source[i]!)) i++;
      return { kind: 'word', value: source.slice(begin, i).toLowerCase(), offset: begin, endOffset: i };
    }
    if (ch === '(' || ch === ')' || ch === ';') {
      return { kind: 'punct', value: ch, offset: i, endOffset: i + 1 };
    }
    i++;
  }
  return null;
}

function makeAdaSpan(pos: SourcePositionConverter, startLine: number, endOffset: number): RecoveredSpan | null {
  const endLine = pos.lineOfOffset(endOffset);
  if (endLine <= startLine) return null;
  const endLineStart = pos.lineStart(endLine);
  if (endLineStart === null) return null;
  return { startLine, endLine, endCharacter: endOffset - endLineStart + 1 };
}

function recoverAdaSpan(
  source: string,
  kind: string,
  defLine: number,
  defChar: number,
  positions?: SourcePositionConverter,
): RecoveredSpan | null {
  const isSubprogram = ADA_SUBPROGRAM_KINDS.has(kind);
  const isRecord = ADA_RECORD_KINDS.has(kind);
  if (!isSubprogram && !isRecord) return null;

  const pos = positions ?? new SourcePositionConverter(source);
  const startOffset = pos.toSourceOffset(defLine, defChar, PositionEncoding.UTF16CodeUnitOffsetFromLineStart);
  if (startOffset === null) return null;

  const lineLimit = pos.lineStart(defLine + MAX_SCAN_LINES) ?? source.length;
  const scanEnd = Math.min(source.length, startOffset + MAX_SCAN_CHARS, lineLimit);

  if (isRecord) {
    return recoverAdaRecordSpan(source, pos, defLine, startOffset, scanEnd);
  }

  // Scan the subprogram signature (handling multi-line params, return types, and SPARK aspects)
  // until we hit `;` (declaration/spec) or `is` (possible body or expression function).
  let cursor = startOffset;
  let parenDepth = 0;
  let sawIs = false;
  while (cursor < scanEnd) {
    const tok = nextAdaToken(source, cursor, scanEnd);
    if (!tok) return null;
    cursor = tok.endOffset;
    if (tok.kind === 'punct') {
      if (tok.value === '(') parenDepth++;
      else if (tok.value === ')' && parenDepth > 0) parenDepth--;
      else if (tok.value === ';' && parenDepth === 0) {
        return makeAdaSpan(pos, defLine, tok.offset);
      }
    } else if (parenDepth === 0 && tok.value === 'is') {
      sawIs = true;
      break;
    } else if (parenDepth === 0 && tok.value === 'renames') {
      return scanAdaToSemicolon(source, pos, defLine, cursor, scanEnd);
    }
  }
  if (!sawIs) return null;

  // Peek the first token after `is` to distinguish bodies from expression/null/abstract/separate/generic-instantiation forms
  const afterIs = nextAdaToken(source, cursor, scanEnd);
  if (!afterIs) return null;
  if (
    (afterIs.kind === 'punct' && afterIs.value === '(')
    || (afterIs.kind === 'word' && ADA_NON_BODY_AFTER_IS.has(afterIs.value))
  ) {
    return scanAdaToSemicolon(source, pos, defLine, cursor, scanEnd);
  }

  // Track nested `end [Name];` blocks: each entry indicates whether its own `begin` has already been seen.
  // `end if/loop/case/record/select` are ignored because they never close a subprogram/package/declare block.
  const blockStack: Array<{ sawBegin: boolean }> = [{ sawBegin: false }];
  let pendingDecl = false;
  let pendingAccept = false;
  let prevWord = '';
  parenDepth = 0;

  while (cursor < scanEnd) {
    const tok = nextAdaToken(source, cursor, scanEnd);
    if (!tok) return null;
    cursor = tok.endOffset;

    if (tok.kind === 'punct') {
      if (tok.value === '(') parenDepth++;
      else if (tok.value === ')' && parenDepth > 0) parenDepth--;
      else if (tok.value === ';' && parenDepth === 0) {
        pendingDecl = false;
        pendingAccept = false;
        prevWord = '';
      }
      continue;
    }

    if (parenDepth > 0) {
      prevWord = tok.value;
      continue;
    }

    const w = tok.value;
    if (w === 'end') {
      const next = nextAdaToken(source, cursor, scanEnd);
      if (next && next.kind === 'word' && ADA_NON_BLOCK_END_KEYWORDS.has(next.value)) {
        cursor = next.endOffset;
        prevWord = next.value;
        continue;
      }
      blockStack.pop();
      if (blockStack.length === 0) {
        return scanAdaToSemicolon(source, pos, defLine, cursor, scanEnd);
      }
      pendingDecl = false;
      pendingAccept = false;
      prevWord = 'end';
      continue;
    }

    if (ADA_BLOCK_DECL_KEYWORDS.has(w) && prevWord !== 'access' && prevWord !== 'with' && prevWord !== 'end') {
      pendingDecl = true;
      prevWord = w;
      continue;
    }

    if (w === 'renames') {
      pendingDecl = false;
      prevWord = w;
      continue;
    }

    if (w === 'is' && pendingDecl) {
      pendingDecl = false;
      const peek = nextAdaToken(source, cursor, scanEnd);
      if (
        peek
        && !(peek.kind === 'punct' && peek.value === '(')
        && !(peek.kind === 'word' && ADA_NON_BODY_AFTER_IS.has(peek.value))
      ) {
        blockStack.push({ sawBegin: false });
      }
      prevWord = w;
      continue;
    }

    if (w === 'declare') {
      blockStack.push({ sawBegin: false });
      prevWord = w;
      continue;
    }

    if (w === 'accept') {
      pendingAccept = true;
      prevWord = w;
      continue;
    }

    if (w === 'do' && pendingAccept) {
      pendingAccept = false;
      blockStack.push({ sawBegin: true });
      prevWord = w;
      continue;
    }

    if (w === 'begin') {
      const top = blockStack[blockStack.length - 1];
      if (top && !top.sawBegin) {
        top.sawBegin = true;
      } else {
        blockStack.push({ sawBegin: true });
      }
      prevWord = w;
      continue;
    }

    prevWord = w;
  }

  return null;
}

function recoverAdaRecordSpan(
  source: string,
  pos: SourcePositionConverter,
  defLine: number,
  startOffset: number,
  scanEnd: number,
): RecoveredSpan | null {
  let cursor = startOffset;
  let parenDepth = 0;
  let recordDepth = 0;
  let prevWord = '';

  while (cursor < scanEnd) {
    const tok = nextAdaToken(source, cursor, scanEnd);
    if (!tok) return null;
    cursor = tok.endOffset;

    if (tok.kind === 'punct') {
      if (tok.value === '(') parenDepth++;
      else if (tok.value === ')' && parenDepth > 0) parenDepth--;
      else if (tok.value === ';' && parenDepth === 0 && recordDepth === 0) {
        return makeAdaSpan(pos, defLine, tok.offset);
      }
      continue;
    }

    if (parenDepth > 0) {
      prevWord = tok.value;
      continue;
    }

    if (tok.value === 'end') {
      const next = nextAdaToken(source, cursor, scanEnd);
      if (next && next.kind === 'word' && next.value === 'record') {
        cursor = next.endOffset;
        if (recordDepth > 0) {
          recordDepth--;
          if (recordDepth === 0) {
            return scanAdaToSemicolon(source, pos, defLine, cursor, scanEnd);
          }
        }
        prevWord = 'record';
        continue;
      }
    } else if (tok.value === 'record' && prevWord !== 'null' && prevWord !== 'end') {
      recordDepth++;
    }
    prevWord = tok.value;
  }
  return null;
}

function scanAdaToSemicolon(
  source: string,
  pos: SourcePositionConverter,
  defLine: number,
  start: number,
  scanEnd: number,
): RecoveredSpan | null {
  let cursor = start;
  let parenDepth = 0;
  while (cursor < scanEnd) {
    const tok = nextAdaToken(source, cursor, scanEnd);
    if (!tok) return null;
    cursor = tok.endOffset;
    if (tok.kind === 'punct') {
      if (tok.value === '(') parenDepth++;
      else if (tok.value === ')' && parenDepth > 0) parenDepth--;
      else if (tok.value === ';' && parenDepth === 0) {
        return makeAdaSpan(pos, defLine, tok.offset);
      }
    }
  }
  return null;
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

function skipWhitespaceAndComments(source: string, i: number, limit: number, language: string): number {
  let cur = i;
  while (cur < limit) {
    const ch = source[cur]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      cur++;
      continue;
    }
    if (ch === '/' && (source[cur + 1] === '/' || source[cur + 1] === '*')) {
      const next = skipNonCode(source, cur, limit, language);
      if (next > cur) {
        cur = next;
        continue;
      }
    }
    break;
  }
  return cur;
}

function skipNonCode(source: string, i: number, limit: number, language: string): number {
  const ch = source[i];
  const next = source[i + 1];
  if (ch === '/' && next === '/') {
    const nl = source.indexOf('\n', i + 2);
    return nl < 0 || nl >= limit ? limit : nl + 1;
  }
  if (ch === '/' && next === '*') {
    if (NESTED_BLOCK_COMMENT_LANGUAGES.has(language)) {
      return skipNestedBlockComment(source, i + 2, limit);
    }
    const end = source.indexOf('*/', i + 2);
    return end < 0 || end + 2 > limit ? limit : end + 2;
  }
  if (language === 'zig' && ch === '\\' && next === '\\') {
    const nl = source.indexOf('\n', i + 2);
    return nl < 0 || nl >= limit ? limit : nl + 1;
  }
  if (ch === '"') {
    if (TRIPLE_DOUBLE_QUOTE_LANGUAGES.has(language) && source.startsWith('"""', i)) {
      const allowEscapes = language === 'dart' || language === 'swift';
      return skipTripleQuoted(source, i + 3, '"""', limit, allowEscapes);
    }
    return skipQuoted(source, i + 1, '"', limit);
  }
  if (ch === "'") {
    if (language === 'rust') {
      return skipRustCharOrLifetime(source, i, limit);
    }
    if (language === 'dart' && source.startsWith("'''", i)) {
      return skipTripleQuoted(source, i + 3, "'''", limit, true);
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

function skipNestedBlockComment(source: string, start: number, limit: number): number {
  let depth = 1;
  for (let i = start; i + 1 < limit;) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '*') {
      depth++;
      i += 2;
      continue;
    }
    if (ch === '*' && next === '/') {
      depth--;
      i += 2;
      if (depth === 0) return i;
      continue;
    }
    i++;
  }
  return limit;
}

function skipTripleQuoted(
  source: string,
  start: number,
  delim: '"""' | "'''",
  limit: number,
  allowEscapes: boolean,
): number {
  for (let i = start; i < limit;) {
    if (allowEscapes && source[i] === '\\') {
      i += 2;
      continue;
    }
    if (source.startsWith(delim, i)) return i + 3;
    i++;
  }
  return limit;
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
