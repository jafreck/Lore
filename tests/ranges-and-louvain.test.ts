import { describe, expect, it } from 'vitest';
import { compareText, countMergedLines, mergeLineRanges } from '../src/db/ranges.js';
import {
  aggregateGraph,
  buildSparseGraph,
  clusterConnectedLouvain,
  type UndirectedEdge,
} from '../src/indexer/louvain.js';

describe('db/ranges', () => {
  it('compares strings deterministically by UTF-16 code unit order', () => {
    expect(compareText('a', 'b')).toBe(-1);
    expect(compareText('b', 'a')).toBe(1);
    expect(compareText('same', 'same')).toBe(0);
    expect(compareText('B', 'a')).toBe(-1);
  });

  it('merges overlapping, adjacent, unsorted, and out-of-bounds line ranges cleanly', () => {
    expect(mergeLineRanges([], 100)).toEqual([]);
    expect(mergeLineRanges([{ start: 1, end: 5 }], 0)).toEqual([]);
    expect(mergeLineRanges([{ start: 1, end: 5 }], -10)).toEqual([]);

    // Overlapping + adjacent + nested + clamped to [1, fileLines]
    const merged = mergeLineRanges(
      [
        { start: 10, end: 15 },
        { start: -5, end: 3 },
        { start: 4, end: 6 },
        { start: 12, end: 13 },
        { start: 16, end: 25 },
      ],
      20,
    );
    expect(merged).toEqual([
      { start: 1, end: 6 },
      { start: 10, end: 20 },
    ]);

    // Inverted spans are dropped
    expect(mergeLineRanges([{ start: 10, end: 5 }], 20)).toEqual([]);
  });

  it('counts merged lines accurately and caps at fileLines', () => {
    expect(countMergedLines([], 50)).toBe(0);
    expect(
      countMergedLines(
        [
          { start: 1, end: 10 },
          { start: 5, end: 12 },
          { start: 20, end: 25 },
        ],
        50,
      ),
    ).toBe(18);
    expect(countMergedLines([{ start: 1, end: 100 }], 25)).toBe(25);
  });
});

describe('indexer/louvain', () => {
  it('builds a symmetric CSR graph, deduplicating parallel edges and tracking self-loops', () => {
    const graph = buildSparseGraph(3, [
      { u: 0, v: 1, w: 2 },
      { u: 1, v: 0, w: 3 },
      { u: 0, v: 0, w: 4 },
      { u: 1, v: 2, w: 0 }, // ignored (w <= 0)
      { u: 1, v: 2, w: -1 }, // ignored (w <= 0)
    ]);

    expect(graph.n).toBe(3);
    expect(Array.from(graph.selfLoops)).toEqual([4, 0, 0]);
    // Node 0: self-loop contributes 2*4=8 + edge(0,1)=5 -> 13; Node 1: 5; Node 2: 0
    expect(Array.from(graph.degrees)).toEqual([13, 5, 0]);
    expect(graph.twoM).toBe(18);
    expect(graph.offsets[2]).toBe(graph.offsets[3]); // node 2 isolated
  });

  it('aggregates graphs with keepSelfLoops=true and keepSelfLoops=false', () => {
    const graph = buildSparseGraph(4, [
      { u: 0, v: 1, w: 3 },
      { u: 2, v: 3, w: 4 },
      { u: 1, v: 2, w: 1 },
    ]);
    const partition = new Int32Array([0, 0, 1, 1]);

    const withLoops = aggregateGraph(graph, partition, 2, true);
    expect(withLoops.n).toBe(2);
    expect(Array.from(withLoops.selfLoops)).toEqual([3, 4]);
    expect(withLoops.twoM).toBe(graph.twoM);

    const withoutLoops = aggregateGraph(graph, partition, 2, false);
    expect(withoutLoops.n).toBe(2);
    expect(Array.from(withoutLoops.selfLoops)).toEqual([0, 0]);
    expect(Array.from(withoutLoops.degrees)).toEqual([1, 1]);
    expect(withoutLoops.twoM).toBe(2);
  });

  it('handles empty, single-node, and edgeless graphs cleanly', () => {
    const empty = clusterConnectedLouvain(buildSparseGraph(0, []), 1.0);
    expect(empty.count).toBe(0);
    expect(Array.from(empty.partition)).toEqual([]);

    const single = clusterConnectedLouvain(buildSparseGraph(1, []), 1.0);
    expect(single.count).toBe(1);
    expect(Array.from(single.partition)).toEqual([0]);

    const edgeless = clusterConnectedLouvain(buildSparseGraph(4, []), 1.0);
    expect(edgeless.count).toBe(4);
    expect(Array.from(edgeless.partition)).toEqual([0, 1, 2, 3]);
  });

  it('separates weakly bridged cliques deterministically and enforces connected communities', () => {
    const edges: UndirectedEdge[] = [];
    // Two 4-cliques (0..3 and 4..7) linked by a single weak bridge (3-4)
    for (let base = 0; base <= 4; base += 4) {
      for (let i = base; i < base + 4; i++) {
        for (let j = i + 1; j < base + 4; j++) {
          edges.push({ u: i, v: j, w: 5 });
        }
      }
    }
    edges.push({ u: 3, v: 4, w: 0.5 });

    const graph = buildSparseGraph(8, edges);
    const runA = clusterConnectedLouvain(graph, 1.5);
    const runB = clusterConnectedLouvain(graph, 1.5);

    expect(runA.count).toBe(2);
    expect(Array.from(runA.partition)).toEqual(Array.from(runB.partition));
    expect(runA.partition[0]).toBe(runA.partition[1]);
    expect(runA.partition[0]).toBe(runA.partition[2]);
    expect(runA.partition[0]).toBe(runA.partition[3]);
    expect(runA.partition[4]).toBe(runA.partition[5]);
    expect(runA.partition[4]).toBe(runA.partition[6]);
    expect(runA.partition[4]).toBe(runA.partition[7]);
    expect(runA.partition[0]).not.toBe(runA.partition[4]);
  });

  it('never merges disconnected components into the same community', () => {
    const graph = buildSparseGraph(6, [
      { u: 0, v: 1, w: 2 },
      { u: 1, v: 2, w: 2 },
      { u: 3, v: 4, w: 2 },
      { u: 4, v: 5, w: 2 },
    ]);
    const run = clusterConnectedLouvain(graph, 1.0);
    expect(run.count).toBe(2);
    expect(new Set([run.partition[0], run.partition[1], run.partition[2]]).size).toBe(1);
    expect(new Set([run.partition[3], run.partition[4], run.partition[5]]).size).toBe(1);
    expect(run.partition[0]).not.toBe(run.partition[3]);
  });
});
