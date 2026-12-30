/**
 * @module indexer/louvain
 *
 * Deterministic CSR sparse graph and Louvain modularity optimization with
 * connected-component enforcement at every macro iteration.
 */

export interface UndirectedEdge {
  u: number;
  v: number;
  w: number;
}

export interface SparseGraph {
  readonly n: number;
  readonly offsets: Int32Array;
  readonly neighbors: Int32Array;
  readonly weights: Float64Array;
  readonly degrees: Float64Array;
  readonly selfLoops: Float64Array;
  readonly twoM: number;
}

const EPS = 1e-12;
const MAX_LOCAL_MOVE_PASSES = 20;
const MAX_MACRO_ITERS = 16;

export function buildSparseGraph(
  n: number,
  undirectedEdges: ReadonlyArray<UndirectedEdge>,
  selfLoopsInput?: Float64Array,
): SparseGraph {
  const adjMaps: Array<Map<number, number>> = Array.from({ length: n }, () => new Map());
  const selfLoops = new Float64Array(n);
  if (selfLoopsInput) {
    selfLoops.set(selfLoopsInput);
  }
  for (const edge of undirectedEdges) {
    if (edge.w <= 0) continue;
    if (edge.u === edge.v) {
      selfLoops[edge.u] = selfLoops[edge.u]! + edge.w;
      continue;
    }
    const mapU = adjMaps[edge.u]!;
    mapU.set(edge.v, (mapU.get(edge.v) ?? 0) + edge.w);
    const mapV = adjMaps[edge.v]!;
    mapV.set(edge.u, (mapV.get(edge.u) ?? 0) + edge.w);
  }

  const offsets = new Int32Array(n + 1);
  let totalEntries = 0;
  for (let u = 0; u < n; u++) {
    offsets[u] = totalEntries;
    totalEntries += adjMaps[u]!.size;
  }
  offsets[n] = totalEntries;

  const neighbors = new Int32Array(totalEntries);
  const weights = new Float64Array(totalEntries);
  const degrees = new Float64Array(n);
  let twoM = 0;

  for (let u = 0; u < n; u++) {
    const sorted = [...adjMaps[u]!.entries()].sort((a, b) => a[0] - b[0]);
    let pos = offsets[u]!;
    let deg = 2 * selfLoops[u]!;
    for (const [v, w] of sorted) {
      neighbors[pos] = v;
      weights[pos] = w;
      deg += w;
      pos++;
    }
    degrees[u] = deg;
    twoM += deg;
  }

  return { n, offsets, neighbors, weights, degrees, selfLoops, twoM };
}

export function aggregateGraph(
  graph: SparseGraph,
  partition: Int32Array,
  commCount: number,
  keepSelfLoops = true,
): SparseGraph {
  const edgeAccum = new Map<number, Map<number, number>>();
  const selfLoops = new Float64Array(commCount);

  for (let u = 0; u < graph.n; u++) {
    const cu = partition[u]!;
    if (keepSelfLoops) {
      selfLoops[cu] = selfLoops[cu]! + graph.selfLoops[u]!;
    }
    const start = graph.offsets[u]!;
    const end = graph.offsets[u + 1]!;
    for (let idx = start; idx < end; idx++) {
      const v = graph.neighbors[idx]!;
      if (v < u) continue;
      const cv = partition[v]!;
      const w = graph.weights[idx]!;
      if (cu === cv) {
        if (keepSelfLoops) {
          selfLoops[cu] = selfLoops[cu]! + w;
        }
      } else {
        const a = cu < cv ? cu : cv;
        const b = cu < cv ? cv : cu;
        let row = edgeAccum.get(a);
        if (!row) {
          row = new Map();
          edgeAccum.set(a, row);
        }
        row.set(b, (row.get(b) ?? 0) + w);
      }
    }
  }

  const edges: UndirectedEdge[] = [];
  for (const [a, row] of edgeAccum) {
    for (const [b, w] of row) {
      edges.push({ u: a, v: b, w });
    }
  }
  return buildSparseGraph(commCount, edges, selfLoops);
}

function moveNodesFast(
  graph: SparseGraph,
  comm: Int32Array,
  gamma: number,
): boolean {
  const { n, offsets, neighbors, weights, degrees, twoM } = graph;
  if (n <= 1 || twoM <= 0) return false;

  const commTot = new Float64Array(n);
  const commSize = new Int32Array(n);
  for (let u = 0; u < n; u++) {
    const c = comm[u]!;
    commTot[c] = commTot[c]! + degrees[u]!;
    commSize[c] = commSize[c]! + 1;
  }

  const emptyStack = new Int32Array(n);
  let emptyTop = 0;
  for (let c = n - 1; c >= 0; c--) {
    if (commSize[c] === 0) {
      emptyStack[emptyTop++] = c;
    }
  }

  const queue = new Int32Array(n);
  const inQueue = new Uint8Array(n);
  let qHead = 0;
  let qTail = 0;
  let qLen = 0;
  for (let u = 0; u < n; u++) {
    queue[qTail] = u;
    qTail = (qTail + 1) % n;
    inQueue[u] = 1;
    qLen++;
  }

  const edgeWeightToComm = new Float64Array(n);
  const seenStamp = new Int32Array(n);
  const touched = new Int32Array(n);
  let stamp = 0;
  let anyMoved = false;
  let steps = 0;
  const maxSteps = n * MAX_LOCAL_MOVE_PASSES;

  while (qLen > 0 && steps < maxSteps) {
    const u = queue[qHead]!;
    qHead = (qHead + 1) % n;
    qLen--;
    inQueue[u] = 0;
    steps++;

    const start = offsets[u]!;
    const end = offsets[u + 1]!;
    if (start === end) continue;

    const oldC = comm[u]!;
    const ku = degrees[u]!;
    const oldTotMinusU = commTot[oldC]! - ku;

    stamp++;
    let touchedCount = 0;
    seenStamp[oldC] = stamp;
    edgeWeightToComm[oldC] = 0;
    touched[touchedCount++] = oldC;

    for (let idx = start; idx < end; idx++) {
      const v = neighbors[idx]!;
      const c = comm[v]!;
      if (seenStamp[c] !== stamp) {
        seenStamp[c] = stamp;
        edgeWeightToComm[c] = weights[idx]!;
        touched[touchedCount++] = c;
      } else {
        edgeWeightToComm[c] = edgeWeightToComm[c]! + weights[idx]!;
      }
    }

    const kOld = edgeWeightToComm[oldC]!;
    let bestC = oldC;
    let bestGain = 0;

    for (let i = 0; i < touchedCount; i++) {
      const c = touched[i]!;
      if (c === oldC) continue;
      const gain = (edgeWeightToComm[c]! - kOld) - (gamma * ku * (commTot[c]! - oldTotMinusU)) / twoM;
      if (gain > bestGain + EPS || (Math.abs(gain - bestGain) <= EPS && gain > EPS && c < bestC)) {
        bestGain = gain;
        bestC = c;
      }
    }

    if (commSize[oldC]! > 1 && emptyTop > 0) {
      const emptyGain = -kOld + (gamma * ku * oldTotMinusU) / twoM;
      if (emptyGain > bestGain + EPS) {
        bestGain = emptyGain;
        bestC = emptyStack[emptyTop - 1]!;
      }
    }

    if (bestC !== oldC) {
      if (commSize[bestC] === 0 && emptyTop > 0 && emptyStack[emptyTop - 1] === bestC) {
        emptyTop--;
      }
      comm[u] = bestC;
      commTot[oldC] = oldTotMinusU;
      commSize[oldC] = commSize[oldC]! - 1;
      if (commSize[oldC] === 0) {
        emptyStack[emptyTop++] = oldC;
      }
      commTot[bestC] = commTot[bestC]! + ku;
      commSize[bestC] = commSize[bestC]! + 1;
      anyMoved = true;

      for (let idx = start; idx < end; idx++) {
        const v = neighbors[idx]!;
        if (comm[v] !== bestC && inQueue[v] === 0) {
          queue[qTail] = v;
          qTail = (qTail + 1) % n;
          inQueue[v] = 1;
          qLen++;
        }
      }
    }
  }

  return anyMoved;
}

function enforceConnectedComponents(
  graph: SparseGraph,
  partition: Int32Array,
): { partition: Int32Array; count: number } {
  const { n, offsets, neighbors } = graph;
  const visited = new Uint8Array(n);
  const result = new Int32Array(n);
  const bfsQueue = new Int32Array(n);
  let nextId = 0;

  for (let start = 0; start < n; start++) {
    if (visited[start]) continue;
    const targetComm = partition[start]!;
    const compId = nextId++;
    let head = 0;
    let tail = 0;
    bfsQueue[tail++] = start;
    visited[start] = 1;
    result[start] = compId;

    while (head < tail) {
      const u = bfsQueue[head++]!;
      const eStart = offsets[u]!;
      const eEnd = offsets[u + 1]!;
      for (let idx = eStart; idx < eEnd; idx++) {
        const v = neighbors[idx]!;
        if (!visited[v] && partition[v] === targetComm) {
          visited[v] = 1;
          result[v] = compId;
          bfsQueue[tail++] = v;
        }
      }
    }
  }

  return { partition: result, count: nextId };
}

function relabelDense(partition: Int32Array): { dense: Int32Array; count: number } {
  const map = new Map<number, number>();
  const dense = new Int32Array(partition.length);
  let next = 0;
  for (let i = 0; i < partition.length; i++) {
    const c = partition[i]!;
    let id = map.get(c);
    if (id === undefined) {
      id = next++;
      map.set(c, id);
    }
    dense[i] = id;
  }
  return { dense, count: next };
}

export function clusterConnectedLouvain(
  graph: SparseGraph,
  gamma: number,
): { partition: Int32Array; count: number } {
  const n = graph.n;
  const mapping = new Int32Array(n);
  for (let i = 0; i < n; i++) mapping[i] = i;
  if (n <= 1 || graph.twoM <= 0) {
    return { partition: mapping, count: n };
  }

  let curGraph = graph;
  for (let iter = 0; iter < MAX_MACRO_ITERS; iter++) {
    const curComm = new Int32Array(curGraph.n);
    for (let i = 0; i < curGraph.n; i++) curComm[i] = i;
    const moved = moveNodesFast(curGraph, curComm, gamma);
    if (!moved) break;

    const { partition: connected, count } = enforceConnectedComponents(curGraph, curComm);
    if (count >= curGraph.n) break;

    for (let u = 0; u < n; u++) {
      mapping[u] = connected[mapping[u]!]!;
    }
    if (count <= 1) break;
    curGraph = aggregateGraph(curGraph, connected, count, true);
  }

  const relabeled = relabelDense(mapping);
  return { partition: relabeled.dense, count: relabeled.count };
}
