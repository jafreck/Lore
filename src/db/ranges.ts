/**
 * @module db/ranges
 *
 * Pure deterministic comparison and 1-based line-range merging utilities shared
 * across community indexing and querying.
 */

export interface LineRange {
  start: number;
  end: number;
}

export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function mergeLineRanges(
  spans: ReadonlyArray<LineRange>,
  fileLines: number,
): LineRange[] {
  if (spans.length === 0 || fileLines <= 0) return [];
  const sorted = spans
    .map((s) => ({
      start: Math.max(1, Math.min(fileLines, s.start)),
      end: Math.max(1, Math.min(fileLines, s.end)),
    }))
    .filter((s) => s.end >= s.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  if (sorted.length === 0) return [];

  const merged: LineRange[] = [{ ...sorted[0]! }];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!;
    const prev = merged[merged.length - 1]!;
    if (cur.start <= prev.end + 1) {
      if (cur.end > prev.end) prev.end = cur.end;
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

export function countMergedLines(
  spans: ReadonlyArray<LineRange>,
  fileLines: number,
): number {
  let total = 0;
  for (const range of mergeLineRanges(spans, fileLines)) {
    total += range.end - range.start + 1;
  }
  return Math.min(fileLines, total);
}
