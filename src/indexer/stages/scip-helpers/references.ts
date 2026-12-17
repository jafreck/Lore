/**
 * @module indexer/stages/scip-helpers/references
 *
 * Pure data-processing primitives for SCIP span containment, internal/external
 * prefix classification, deterministic definition selection, and C/C++ reference
 * target disambiguation.
 */

import { resolve } from 'node:path';
import { SymbolRole } from '../../../scip/scip_pb.js';
import { portablePathComponents } from '../../../path-trie.js';
import { compareStableText } from './documents.js';

export interface SymbolSpan {
  id: number;
  startLine: number;
  endLine: number;
}

interface SpanBoundary {
  line: number;
  operation: 'add' | 'remove';
  span: SymbolSpan;
}

/**
 * Piecewise-constant narrowest-containing-symbol index for one file.
 * Construction uses a sweep line and priority heap; lookup is a binary search
 * over at most two boundaries per input span.
 */
export class SymbolSpanIndex {
  private readonly segmentStarts: number[] = [];
  private readonly segmentSymbolIds: Array<number | null> = [];
  readonly length: number;

  constructor(spans: readonly SymbolSpan[]) {
    const validSpans = spans.filter(span =>
      Number.isFinite(span.startLine)
      && Number.isFinite(span.endLine)
      && span.endLine >= span.startLine,
    );
    this.length = validSpans.length;
    if (validSpans.length === 0) return;

    const boundaries: SpanBoundary[] = [];
    for (const span of validSpans) {
      boundaries.push({ line: span.startLine, operation: 'add', span });
      if (span.endLine < Number.MAX_SAFE_INTEGER) {
        boundaries.push({ line: span.endLine + 1, operation: 'remove', span });
      }
    }
    boundaries.sort((left, right) => left.line - right.line);

    const active = new Set<number>();
    const heap: SymbolSpan[] = [];
    for (let index = 0; index < boundaries.length;) {
      const line = boundaries[index]!.line;
      let end = index + 1;
      while (end < boundaries.length && boundaries[end]!.line === line) end++;

      // Removals and additions at the same boundary are applied together so
      // inclusive end lines and same-line spans retain their exact semantics.
      for (let cursor = index; cursor < end; cursor++) {
        const boundary = boundaries[cursor]!;
        if (boundary.operation === 'remove') active.delete(boundary.span.id);
      }
      for (let cursor = index; cursor < end; cursor++) {
        const boundary = boundaries[cursor]!;
        if (boundary.operation === 'add') {
          active.add(boundary.span.id);
          heapPush(heap, boundary.span);
        }
      }
      while (heap[0] && !active.has(heap[0].id)) heapPop(heap);

      const winner = heap[0]?.id ?? null;
      if (this.segmentSymbolIds.at(-1) !== winner) {
        this.segmentStarts.push(line);
        this.segmentSymbolIds.push(winner);
      }
      index = end;
    }
  }

  find(line: number): number | null {
    let low = 0;
    let high = this.segmentStarts.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.segmentStarts[middle]! <= line) low = middle + 1;
      else high = middle;
    }
    return low === 0 ? null : (this.segmentSymbolIds[low - 1] ?? null);
  }

  /** Exposed for structural scale tests; lookups remain logarithmic in this count. */
  get segmentCount(): number {
    return this.segmentStarts.length;
  }
}

function spanIsNarrower(left: SymbolSpan, right: SymbolSpan): boolean {
  const leftWidth = left.endLine - left.startLine;
  const rightWidth = right.endLine - right.startLine;
  return leftWidth < rightWidth
    || (leftWidth === rightWidth && left.startLine > right.startLine)
    || (leftWidth === rightWidth && left.startLine === right.startLine && left.id < right.id);
}

function heapPush(heap: SymbolSpan[], span: SymbolSpan): void {
  let index = heap.push(span) - 1;
  while (index > 0) {
    const parent = (index - 1) >>> 1;
    if (!spanIsNarrower(heap[index]!, heap[parent]!)) break;
    [heap[index], heap[parent]] = [heap[parent]!, heap[index]!];
    index = parent;
  }
}

function heapPop(heap: SymbolSpan[]): void {
  const replacement = heap.pop();
  if (!replacement || heap.length === 0) return;
  heap[0] = replacement;
  let index = 0;
  for (;;) {
    const left = index * 2 + 1;
    if (left >= heap.length) return;
    const right = left + 1;
    const child = right < heap.length && spanIsNarrower(heap[right]!, heap[left]!)
      ? right
      : left;
    if (!spanIsNarrower(heap[child]!, heap[index]!)) return;
    [heap[index], heap[child]] = [heap[child]!, heap[index]!];
    index = child;
  }
}

/**
 * Extract SCIP symbol prefixes (scheme + package manager + package + version)
 * that identify symbols belonging to the indexed project.
 */
export function buildInternalPrefixes(
  parsedIndexes: ReadonlyArray<{ documents: ReadonlyArray<{ symbols: ReadonlyArray<{ symbol: string }> }> }>,
): Set<string> {
  const prefixes = new Set<string>();
  for (const idx of parsedIndexes) {
    for (const doc of idx.documents) {
      for (const sym of doc.symbols) {
        if (sym.symbol && !sym.symbol.startsWith('local ')) {
          const parts = sym.symbol.split(' ');
          if (parts.length >= 4) {
            prefixes.add(parts.slice(0, 4).join(' '));
          }
          break; // One per document is enough
        }
      }
    }
  }
  return prefixes;
}

/** Is this symbol from an external package (node_modules, stdlib, etc.)? */
export function isExternalSymbol(scipSymbol: string, internalPrefixes: ReadonlySet<string>): boolean {
  if (internalPrefixes.size === 0) return false;
  for (const prefix of internalPrefixes) {
    if (scipSymbol.startsWith(prefix)) return false;
  }
  return true;
}

/**
 * Build a global SCIP symbol → definition location map from parsed indexes.
 * Real definitions take precedence over forward declarations regardless of document order.
 */
export function buildSymbolDefinitionMap(
  parsedIndexes: ReadonlyArray<{
    documents: ReadonlyArray<{
      relativePath: string;
      occurrences: ReadonlyArray<{ symbolRoles: number; symbol: string; range: number[] }>;
    }>;
  }>,
  rootDir: string,
): Map<string, { filePath: string; line: number; character: number }> {
  interface DefinitionCandidate {
    filePath: string;
    line: number;
    character: number;
    forward: boolean;
  }
  const candidates = new Map<string, DefinitionCandidate[]>();
  for (const idx of parsedIndexes) {
    for (const doc of idx.documents) {
      const absPath = resolve(rootDir, doc.relativePath);
      for (const occ of doc.occurrences) {
        if ((occ.symbolRoles & SymbolRole.Definition) !== 0 && occ.symbol && !occ.symbol.startsWith('local ')) {
          let symbolCandidates = candidates.get(occ.symbol);
          if (!symbolCandidates) {
            symbolCandidates = [];
            candidates.set(occ.symbol, symbolCandidates);
          }
          symbolCandidates.push({
            filePath: absPath,
            line: occ.range[0] ?? 0,
            character: occ.range[1] ?? 0,
            forward: (occ.symbolRoles & SymbolRole.ForwardDefinition) !== 0,
          });
        }
      }
    }
  }

  const symbolDefinitions = new Map<string, { filePath: string; line: number; character: number }>();
  for (const [symbol, symbolCandidates] of candidates) {
    const selected = [...symbolCandidates].sort((left, right) =>
      Number(left.forward) - Number(right.forward)
        || cFamilyDefinitionPriority(left.filePath) - cFamilyDefinitionPriority(right.filePath)
        || compareStableText(left.filePath, right.filePath)
        || left.line - right.line
        || left.character - right.character,
    )[0];
    if (selected) {
      symbolDefinitions.set(symbol, {
        filePath: selected.filePath,
        line: selected.line,
        character: selected.character,
      });
    }
  }
  return symbolDefinitions;
}

export interface ScipReferenceCandidate {
  id: number;
  filePath: string;
  line: number;
  character: number;
  name: string;
  isForward: boolean;
  unitId?: number | null;
}

const C_FAMILY_HEADER_RE = /\.(?:h|hh|hpp|hxx|h\+\+|inl)$/i;
const C_FAMILY_SOURCE_RE = /\.(?:c|cc|cpp|cxx|c\+\+|m|mm)$/i;

function cFamilyDefinitionPriority(filePath: string): number {
  if (C_FAMILY_HEADER_RE.test(filePath)) return 0;
  if (C_FAMILY_SOURCE_RE.test(filePath)) return 2;
  return 1;
}

function sharedDirectoryDepth(leftPath: string, rightPath: string): number {
  const leftParts = portablePathComponents(leftPath).slice(0, -1);
  const rightParts = portablePathComponents(rightPath).slice(0, -1);
  const maxLen = Math.min(leftParts.length, rightParts.length);
  let depth = 0;
  while (depth < maxLen && leftParts[depth] === rightParts[depth]) {
    depth++;
  }
  return depth;
}

/**
 * Resolve a SCIP reference occurrence to the best matching Lore symbol row.
 * Prefers real definitions over forward declarations, same-file definitions,
 * same-unit definitions (isolating independent same-language builds with
 * duplicate SCIP symbols while preserving cross-unit shared-package edges),
 * shared C/C++ headers, longest shared directory prefix, and canonical order.
 */
export function resolveScipReferenceTarget(
  referencingFilePath: string,
  candidates: readonly ScipReferenceCandidate[] | undefined,
  canonicalId: number | null,
  referencingUnitId?: number | null,
): ScipReferenceCandidate | null {
  if (!candidates || candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!;

  const realDefinitions = candidates.filter(candidate => !candidate.isForward);
  const pool = realDefinitions.length > 0 ? realDefinitions : candidates;
  if (pool.length === 1) return pool[0]!;

  const sameFile = pool.filter(candidate => candidate.filePath === referencingFilePath);
  if (sameFile.length > 0) {
    return [...sameFile].sort((left, right) =>
      left.line - right.line || left.character - right.character || left.id - right.id,
    )[0]!;
  }

  const sameUnit = referencingUnitId !== undefined && referencingUnitId !== null
    ? pool.filter(candidate => candidate.unitId === referencingUnitId)
    : [];
  const rankedPool = sameUnit.length > 0 ? sameUnit : pool;

  return [...rankedPool].sort((left, right) =>
    cFamilyDefinitionPriority(left.filePath) - cFamilyDefinitionPriority(right.filePath)
      || sharedDirectoryDepth(referencingFilePath, right.filePath)
         - sharedDirectoryDepth(referencingFilePath, left.filePath)
      || Number(left.id !== canonicalId) - Number(right.id !== canonicalId)
      || compareStableText(left.filePath, right.filePath)
      || left.line - right.line
      || left.character - right.character
      || left.id - right.id,
  )[0]!;
}

/** Build a containment index: file_id → SymbolSpanIndex for lexical lookup. */
export function buildContainmentIndex(
  rows: Iterable<{ id: number; file_id: number; start_line: number; end_line: number }>,
): Map<number, SymbolSpanIndex> {
  const grouped = new Map<number, SymbolSpan[]>();
  for (const row of rows) {
    let spans = grouped.get(row.file_id);
    if (!spans) {
      spans = [];
      grouped.set(row.file_id, spans);
    }
    spans.push({ id: row.id, startLine: row.start_line, endLine: row.end_line });
  }
  return new Map([...grouped].map(([fileId, spans]) => [fileId, new SymbolSpanIndex(spans)]));
}

/** Find the innermost symbol span in the containment index containing `line`. */
export function findContainingSymbol(
  fileSymbolSpans: ReadonlyMap<number, SymbolSpanIndex | readonly SymbolSpan[]>,
  fileId: number,
  line: number,
): number | null {
  const spans = fileSymbolSpans.get(fileId);
  if (!spans) return null;
  if (spans instanceof SymbolSpanIndex) return spans.find(line);

  let best: SymbolSpan | null = null;
  for (const span of spans) {
    if (line < span.startLine || line > span.endLine) continue;
    if (!best || spanIsNarrower(span, best)) best = span;
  }
  return best?.id ?? null;
}
