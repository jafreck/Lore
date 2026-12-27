/**
 * @module scip/positions
 *
 * Converts SCIP occurrence ranges from UTF-8 byte offsets or UTF-32 code-point
 * offsets into UTF-16 character columns so JavaScript source slicing and
 * 1-based editor coordinates are exact across all SCIP indexers.
 */

import { PositionEncoding, type Document as ScipDocument } from './scip_pb.js';

function resolvePositionEncoding(doc: ScipDocument, language: string): PositionEncoding {
  // scip-clang emits UTF-8 byte offsets while leaving positionEncoding unspecified.
  return doc.positionEncoding === PositionEncoding.UnspecifiedPositionEncoding
    && (language === 'c' || language === 'cpp')
    ? PositionEncoding.UTF8CodeUnitOffsetFromLineStart
    : doc.positionEncoding;
}

/**
 * Return true when `doc` uses a non-UTF-16 position encoding (UTF-8 or UTF-32,
 * including `scip-clang`'s unspecified encoding for C/C++) and therefore needs
 * file source text to normalize occurrence columns into UTF-16.
 */
export function needsPositionNormalization(doc: ScipDocument, language: string): boolean {
  const encoding = resolvePositionEncoding(doc, language);
  return (
    encoding !== PositionEncoding.UnspecifiedPositionEncoding
    && encoding !== PositionEncoding.UTF16CodeUnitOffsetFromLineStart
  );
}

/** Normalize every occurrence range in `doc` to UTF-16 columns (0-based, matching JS strings). */
export function normalizeDocumentPositions(
  doc: ScipDocument,
  source: string,
  language: string,
  converter?: SourcePositionConverter,
): ScipDocument {
  const encoding = resolvePositionEncoding(doc, language);

  if (
    encoding === PositionEncoding.UnspecifiedPositionEncoding
    || encoding === PositionEncoding.UTF16CodeUnitOffsetFromLineStart
  ) {
    return doc;
  }

  // ASCII fast path: UTF-8, UTF-16, and UTF-32 offsets are identical.
  if (!/[^\x00-\x7f]/u.test(source)) {
    return { ...doc, positionEncoding: PositionEncoding.UTF16CodeUnitOffsetFromLineStart };
  }

  const conv = converter ?? new SourcePositionConverter(source);
  return {
    ...doc,
    positionEncoding: PositionEncoding.UTF16CodeUnitOffsetFromLineStart,
    occurrences: doc.occurrences.map((occ) => ({
      ...occ,
      range: conv.rangeToUtf16(occ.range, encoding),
      enclosingRange: conv.rangeToUtf16(occ.enclosingRange, encoding),
    })),
  };
}

export class SourcePositionConverter {
  private lineStarts: number[] | null = null;

  constructor(private readonly source: string) {}

  lineStart(line: number): number | null {
    if (!Number.isInteger(line) || line < 0) return null;
    return this.getLineStarts()[line] ?? null;
  }

  lineOfOffset(offset: number): number {
    if (offset <= 0) return 0;
    const starts = this.getLineStarts();
    if (offset >= this.source.length) return starts.length - 1;
    let low = 0;
    let high = starts.length;
    while (low + 1 < high) {
      const mid = (low + high) >>> 1;
      if (starts[mid]! <= offset) low = mid;
      else high = mid;
    }
    return low;
  }

  lineEnd(line: number): number | null {
    const start = this.lineStart(line);
    if (start === null) return null;
    const starts = this.getLineStarts();
    let end = line + 1 < starts.length ? starts[line + 1]! - 1 : this.source.length;
    if (end > start && this.source.charCodeAt(end - 1) === 13) end--;
    return end;
  }

  lineText(line: number): string | null {
    const start = this.lineStart(line);
    const end = this.lineEnd(line);
    return start === null || end === null ? null : this.source.slice(start, end);
  }

  toUtf16Column(line: number, character: number, encoding: PositionEncoding): number | null {
    const start = this.lineStart(line);
    const end = this.lineEnd(line);
    if (start === null || end === null) return null;

    const requested = Number.isFinite(character) ? Math.max(0, Math.trunc(character)) : 0;
    const text = this.source.slice(start, end);

    if (encoding === PositionEncoding.UTF8CodeUnitOffsetFromLineStart) {
      return utf8OffsetToUtf16(text, requested);
    }
    if (encoding === PositionEncoding.UTF32CodeUnitOffsetFromLineStart) {
      return utf32OffsetToUtf16(text, requested);
    }
    return Math.min(requested, text.length);
  }

  toSourceOffset(line: number, character: number, encoding: PositionEncoding): number | null {
    const start = this.lineStart(line);
    const col = this.toUtf16Column(line, character, encoding);
    return start === null || col === null ? null : start + col;
  }

  rangeToUtf16(range: readonly number[], encoding: PositionEncoding): number[] {
    if (range.length === 3) {
      const line = range[0] ?? 0;
      return [
        line,
        this.toUtf16Column(line, range[1] ?? 0, encoding) ?? 0,
        this.toUtf16Column(line, range[2] ?? 0, encoding) ?? 0,
      ];
    }
    if (range.length >= 4) {
      const startLine = range[0] ?? 0;
      const endLine = range[2] ?? startLine;
      return [
        startLine,
        this.toUtf16Column(startLine, range[1] ?? 0, encoding) ?? 0,
        endLine,
        this.toUtf16Column(endLine, range[3] ?? 0, encoding) ?? 0,
      ];
    }
    return [...range];
  }

  private getLineStarts(): number[] {
    if (this.lineStarts) return this.lineStarts;
    const starts = [0];
    for (let i = 0; i < this.source.length; i++) {
      if (this.source.charCodeAt(i) === 10) starts.push(i + 1);
    }
    this.lineStarts = starts;
    return starts;
  }
}

function utf8OffsetToUtf16(text: string, requested: number): number {
  let utf8 = 0;
  let utf16 = 0;
  while (utf16 < text.length && utf8 < requested) {
    const cp = text.codePointAt(utf16)!;
    const w16 = cp > 0xffff ? 2 : 1;
    const w8 = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (utf8 + w8 > requested) break;
    utf8 += w8;
    utf16 += w16;
  }
  return utf16;
}

function utf32OffsetToUtf16(text: string, requested: number): number {
  let cpCount = 0;
  let utf16 = 0;
  while (utf16 < text.length && cpCount < requested) {
    const cp = text.codePointAt(utf16)!;
    utf16 += cp > 0xffff ? 2 : 1;
    cpCount++;
  }
  return utf16;
}
