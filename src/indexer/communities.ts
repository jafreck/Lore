import { createHash } from 'node:crypto';
import type { Database } from '../db/schema.js';
import type { CommunityNodeKind } from '../types.js';

interface FileRow {
  path: string;
  line_count: number;
}

interface SymbolRow {
  id: string;
  file_path: string;
  name: string;
  qualified_name: string;
  kind: string;
  parent_id: string | null;
  start_line: number;
  end_line: number;
  is_exported: number;
}

interface EdgeRow {
  source_id: string | null;
  source_file: string;
  target_id: string;
  kind: string;
}

interface ImportRow {
  source_file: string;
  target_file: string;
}

interface Entity {
  readonly key: string;
  readonly symbolId: string | null;
  readonly filePath: string;
  readonly name: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly isExported: boolean;
  inDegree: number;
  outDegree: number;
}

interface SparseGraph {
  readonly n: number;
  readonly offsets: Int32Array;
  readonly neighbors: Int32Array;
  readonly weights: Float64Array;
  readonly degrees: Float64Array;
  readonly selfLoops: Float64Array;
  readonly twoM: number;
}

interface TreeNode {
  id: string;
  parentId: string | null;
  level: number;
  children: TreeNode[];
  members: Entity[];
  label: string;
  kind: CommunityNodeKind;
  hubSymbols: string[];
  sampleFiles: string[];
  symbolCount: number;
  fileCount: number;
  totalLines: number;
}

const LEAF_GAMMA = 1.5;
const COARSEN_GAMMA = 1.0;
const MAX_HIERARCHY_LEVELS = 6;
const ROOT_MAX = 24;
const MIN_COARSEN_NODES = 4;
const GROUP_TARGET = 8;
const EPS = 1e-12;
const MAX_LOCAL_MOVE_PASSES = 20;
const MAX_LEIDEN_MACRO_ITERS = 16;

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sha12(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex').slice(0, 12);
}

function dirnamePosix(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx < 0 ? '.' : filePath.slice(0, idx);
}

function basenamePosix(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx < 0 ? filePath : filePath.slice(idx + 1);
}

function fileStem(filePath: string): string {
  const base = basenamePosix(filePath);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

function mergedIntervalLines(
  spans: ReadonlyArray<{ start: number; end: number }>,
  fileLines: number,
): number {
  if (spans.length === 0 || fileLines <= 0) return 0;
  const clamped = spans
    .map((s) => ({
      start: Math.max(1, Math.min(fileLines, s.start)),
      end: Math.max(1, Math.min(fileLines, s.end)),
    }))
    .filter((s) => s.end >= s.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  if (clamped.length === 0) return 0;
  let total = 0;
  let curStart = clamped[0]!.start;
  let curEnd = clamped[0]!.end;
  for (let i = 1; i < clamped.length; i++) {
    const next = clamped[i]!;
    if (next.start <= curEnd + 1) {
      if (next.end > curEnd) curEnd = next.end;
    } else {
      total += curEnd - curStart + 1;
      curStart = next.start;
      curEnd = next.end;
    }
  }
  total += curEnd - curStart + 1;
  return Math.min(fileLines, total);
}

function buildSparseGraph(
  n: number,
  undirectedEdges: ReadonlyArray<{ u: number; v: number; w: number }>,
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
      selfLoops[edge.u] = (selfLoops[edge.u] ?? 0) + edge.w;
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
    commTot[c] = (commTot[c] ?? 0) + degrees[u]!;
    commSize[c] = (commSize[c] ?? 0) + 1;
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

function refinePartition(
  graph: SparseGraph,
  coarseComm: Int32Array,
  gamma: number,
): { refined: Int32Array; count: number } {
  const { n, offsets, neighbors, weights, degrees, twoM } = graph;
  const membersByCoarse = new Map<number, number[]>();
  for (let u = 0; u < n; u++) {
    const c = coarseComm[u]!;
    const list = membersByCoarse.get(c);
    if (list) list.push(u);
    else membersByCoarse.set(c, [u]);
  }

  const refined = new Int32Array(n);
  const refinedTot = new Float64Array(n);
  const refinedSize = new Int32Array(n);
  for (let u = 0; u < n; u++) {
    refined[u] = u;
    refinedTot[u] = degrees[u]!;
    refinedSize[u] = 1;
  }

  const weightToRef = new Float64Array(n);
  const seenStamp = new Int32Array(n);
  const touched = new Int32Array(n);
  let stamp = 0;

  const sortedCoarseKeys = [...membersByCoarse.keys()].sort((a, b) => a - b);
  for (const c of sortedCoarseKeys) {
    const members = membersByCoarse.get(c)!;
    if (members.length <= 1) continue;

    let totalCoarseDeg = 0;
    for (const u of members) totalCoarseDeg += degrees[u]!;

    for (const u of members) {
      if (refinedSize[refined[u]!]! !== 1) continue;
      const start = offsets[u]!;
      const end = offsets[u + 1]!;
      const ku = degrees[u]!;

      let internalToS = 0;
      stamp++;
      let touchedCount = 0;
      for (let idx = start; idx < end; idx++) {
        const v = neighbors[idx]!;
        if (coarseComm[v] !== c) continue;
        const w = weights[idx]!;
        internalToS += w;
        const rc = refined[v]!;
        if (seenStamp[rc] !== stamp) {
          seenStamp[rc] = stamp;
          weightToRef[rc] = w;
          touched[touchedCount++] = rc;
        } else {
          weightToRef[rc] = weightToRef[rc]! + w;
        }
      }

      if (twoM > 0 && internalToS + EPS < (gamma * ku * (totalCoarseDeg - ku)) / twoM) {
        continue;
      }

      let bestRc = refined[u]!;
      let bestGain = 0;
      for (let i = 0; i < touchedCount; i++) {
        const rc = touched[i]!;
        if (rc === refined[u]) continue;
        const gain = weightToRef[rc]! - (twoM > 0 ? (gamma * ku * refinedTot[rc]!) / twoM : 0);
        if (gain > bestGain + EPS || (Math.abs(gain - bestGain) <= EPS && gain > EPS && rc < bestRc)) {
          bestGain = gain;
          bestRc = rc;
        }
      }

      if (bestRc !== refined[u]) {
        const oldRc = refined[u]!;
        refined[u] = bestRc;
        refinedTot[oldRc] = refinedTot[oldRc]! - ku;
        refinedSize[oldRc] = refinedSize[oldRc]! - 1;
        refinedTot[bestRc] = refinedTot[bestRc]! + ku;
        refinedSize[bestRc] = refinedSize[bestRc]! + 1;
      }
    }
  }

  return enforceConnectedComponents(graph, refined);
}

function enforceConnectedComponents(
  graph: SparseGraph,
  partition: Int32Array,
): { refined: Int32Array; count: number } {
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

  return { refined: result, count: nextId };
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

function aggregateGraph(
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

  const edges: Array<{ u: number; v: number; w: number }> = [];
  for (const [a, row] of edgeAccum) {
    for (const [b, w] of row) {
      edges.push({ u: a, v: b, w });
    }
  }
  return buildSparseGraph(commCount, edges, selfLoops);
}

function runLeidenAtGamma(graph: SparseGraph, gamma: number): { partition: Int32Array; count: number } {
  const n = graph.n;
  const mapping = new Int32Array(n);
  for (let i = 0; i < n; i++) mapping[i] = i;
  if (n <= 1 || graph.twoM <= 0) {
    return { partition: mapping, count: n };
  }

  let curGraph = graph;
  let curComm: Int32Array = new Int32Array(n);
  for (let i = 0; i < n; i++) curComm[i] = i;

  for (let iter = 0; iter < MAX_LEIDEN_MACRO_ITERS; iter++) {
    const moved = moveNodesFast(curGraph, curComm, gamma);
    const { dense: coarseDense, count: coarseCount } = relabelDense(curComm);
    if (!moved && coarseCount === curGraph.n) break;

    const { refined, count: refinedCount } = refinePartition(curGraph, coarseDense, gamma);

    for (let u = 0; u < n; u++) {
      mapping[u] = refined[mapping[u]!]!;
    }

    if (refinedCount >= curGraph.n) {
      if (coarseCount < curGraph.n) {
        const { refined: connectedCoarse, count: ccCount } = enforceConnectedComponents(curGraph, coarseDense);
        if (ccCount < curGraph.n) {
          const nextMap = new Int32Array(n);
          for (let u = 0; u < n; u++) {
            nextMap[u] = connectedCoarse[mapping[u]!]!;
          }
          const finalRelabeled = relabelDense(nextMap);
          return { partition: finalRelabeled.dense, count: finalRelabeled.count };
        }
      }
      break;
    }

    const nextInitialComm = new Int32Array(refinedCount);
    for (let v = 0; v < curGraph.n; v++) {
      nextInitialComm[refined[v]!] = coarseDense[v]!;
    }
    const { dense: nextDenseComm } = relabelDense(nextInitialComm);
    curGraph = aggregateGraph(curGraph, refined, refinedCount);
    curComm = nextDenseComm;
  }

  const finalRelabeled = relabelDense(mapping);
  return { partition: finalRelabeled.dense, count: finalRelabeled.count };
}

function commonDirectoryPrefix(files: readonly string[]): string {
  if (files.length === 0) return '';
  const dirs = files.map((f) => {
    const d = dirnamePosix(f);
    return d === '.' ? [] : d.split('/');
  });
  const first = dirs[0]!;
  let shared = first.length;
  for (let i = 1; i < dirs.length; i++) {
    const parts = dirs[i]!;
    shared = Math.min(shared, parts.length);
    for (let j = 0; j < shared; j++) {
      if (parts[j] !== first[j]) {
        shared = j;
        break;
      }
    }
  }
  return shared > 0 ? first.slice(0, shared).join('/') : '';
}

function dominantDirectory(files: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const f of files) {
    const d = dirnamePosix(f);
    counts.set(d, (counts.get(d) ?? 0) + 1);
  }
  let bestDir = '.';
  let bestCount = -1;
  for (const [d, c] of counts) {
    if (c > bestCount || (c === bestCount && compareText(d, bestDir) < 0)) {
      bestDir = d;
      bestCount = c;
    }
  }
  return bestDir;
}

function shortenPathLabel(pathStr: string): string {
  const parts = pathStr.split('/');
  return parts.length <= 2 ? pathStr : parts.slice(-2).join('/');
}

function computeLabel(
  kind: CommunityNodeKind,
  files: readonly string[],
  hubSymbols: readonly string[],
): string {
  if (files.length === 0) return 'empty';
  if (kind === 'symbol_slice') {
    const base = basenamePosix(files[0]!);
    return hubSymbols[0] ? `${base}:${hubSymbols[0]}` : base;
  }
  if (kind === 'file') {
    return shortenPathLabel(files[0]!);
  }

  const stems = new Set(files.map(fileStem));
  if (stems.size === 1 && files.length <= 4) {
    return [...stems][0]!;
  }

  const commonDir = commonDirectoryPrefix(files);
  if (commonDir) {
    return shortenPathLabel(commonDir);
  }

  const domDir = dominantDirectory(files);
  if (hubSymbols[0]) {
    return domDir !== '.' ? `${shortenPathLabel(domDir)} (${hubSymbols[0]})` : hubSymbols[0];
  }
  return domDir !== '.' ? shortenPathLabel(domDir) : shortenPathLabel(files[0]!);
}

function groupDisconnectedRoots(nodes: TreeNode[]): TreeNode[] {
  let current = nodes;
  let step = 0;
  while (current.length > ROOT_MAX) {
    const buckets = new Map<string, TreeNode[]>();
    for (const node of current) {
      const firstFile = node.sampleFiles[0] ?? '';
      const dir = dirnamePosix(firstFile);
      const segments = dir === '.' ? [] : dir.split('/');
      const depth = Math.max(0, segments.length - step);
      const key = depth > 0 ? segments.slice(0, depth).join('/') : '.';
      const list = buckets.get(key);
      if (list) list.push(node);
      else buckets.set(key, [node]);
    }

    const nextLevel: TreeNode[] = [];
    const sortedKeys = [...buckets.keys()].sort(compareText);
    for (const key of sortedKeys) {
      const group = buckets.get(key)!;
      if (group.length <= GROUP_TARGET) {
        if (group.length === 1) {
          nextLevel.push(group[0]!);
        } else {
          nextLevel.push(makeInternalNode(group));
        }
      } else {
        const chunkSize = Math.max(2, Math.ceil(group.length / Math.max(2, Math.ceil(group.length / GROUP_TARGET))));
        const sortedGroup = [...group].sort((a, b) =>
          compareText(a.sampleFiles[0] ?? a.label, b.sampleFiles[0] ?? b.label),
        );
        for (let i = 0; i < sortedGroup.length; i += chunkSize) {
          const slice = sortedGroup.slice(i, i + chunkSize);
          nextLevel.push(slice.length === 1 ? slice[0]! : makeInternalNode(slice));
        }
      }
    }

    if (nextLevel.length >= current.length) {
      const chunkSize = Math.max(2, Math.ceil(current.length / Math.min(ROOT_MAX, Math.ceil(current.length / GROUP_TARGET))));
      const sorted = [...current].sort((a, b) =>
        compareText(a.sampleFiles[0] ?? a.label, b.sampleFiles[0] ?? b.label),
      );
      const forced: TreeNode[] = [];
      for (let i = 0; i < sorted.length; i += chunkSize) {
        const slice = sorted.slice(i, i + chunkSize);
        forced.push(slice.length === 1 ? slice[0]! : makeInternalNode(slice));
      }
      current = forced;
    } else {
      current = nextLevel;
    }
    step++;
  }
  return current;
}

function makeInternalNode(children: TreeNode[]): TreeNode {
  const sampleFiles: string[] = [];
  for (const child of children) {
    for (const f of child.sampleFiles) {
      if (!sampleFiles.includes(f)) sampleFiles.push(f);
      if (sampleFiles.length >= 5) break;
    }
    if (sampleFiles.length >= 5) break;
  }
  return {
    id: '',
    parentId: null,
    level: 0,
    children,
    members: [],
    label: '',
    kind: 'community',
    hubSymbols: [],
    sampleFiles,
    symbolCount: 0,
    fileCount: 0,
    totalLines: 0,
  };
}

function collapseSingleChildChains(node: TreeNode): TreeNode {
  while (node.children.length === 1) {
    node = node.children[0]!;
  }
  node.children = node.children.map(collapseSingleChildChains);
  return node;
}

function maxTreeDepth(nodes: readonly TreeNode[]): number {
  let max = 0;
  for (const node of nodes) {
    if (node.children.length > 0) {
      const childDepth = 1 + maxTreeDepth(node.children);
      if (childDepth > max) max = childDepth;
    }
  }
  return max;
}

function finalizeNodeMetrics(
  node: TreeNode,
  fileTotalTopSymbols: ReadonlyMap<string, number>,
  fileLineCounts: ReadonlyMap<string, number>,
): Entity[] {
  let allMembers: Entity[];
  if (node.children.length === 0) {
    allMembers = node.members;
    const memberKeys = allMembers.map((e) => e.key).sort(compareText);
    node.id = `c-${sha12(['leaf', ...memberKeys])}`;
  } else {
    allMembers = [];
    for (const child of node.children) {
      const childMembers = finalizeNodeMetrics(child, fileTotalTopSymbols, fileLineCounts);
      for (const m of childMembers) allMembers.push(m);
    }
    const childIds = node.children.map((c) => c.id).sort(compareText);
    node.id = `c-${sha12(['node', ...childIds])}`;
    for (const child of node.children) {
      child.parentId = node.id;
    }
  }

  const byFile = new Map<string, Entity[]>();
  const symbolEntities: Entity[] = [];
  for (const entity of allMembers) {
    const list = byFile.get(entity.filePath);
    if (list) list.push(entity);
    else byFile.set(entity.filePath, [entity]);
    if (entity.symbolId !== null) symbolEntities.push(entity);
  }

  let totalLines = 0;
  const fileStats: Array<{ file: string; symCount: number; lines: number }> = [];
  let wholeSingleFile = false;

  for (const [filePath, list] of byFile) {
    const fileLines = fileLineCounts.get(filePath) ?? 0;
    const totalTop = fileTotalTopSymbols.get(filePath) ?? 0;
    const ownedSyms = list.filter((e) => e.symbolId !== null);
    const isWhole = totalTop === 0 || ownedSyms.length >= totalTop;
    const ownedLines = isWhole
      ? fileLines
      : mergedIntervalLines(
          ownedSyms.map((s) => ({ start: s.startLine, end: s.endLine })),
          fileLines,
        );
    totalLines += ownedLines;
    fileStats.push({ file: filePath, symCount: ownedSyms.length, lines: ownedLines });
    if (byFile.size === 1) wholeSingleFile = isWhole;
  }

  fileStats.sort((a, b) => b.symCount - a.symCount || b.lines - a.lines || compareText(a.file, b.file));
  symbolEntities.sort(
    (a, b) =>
      b.inDegree - a.inDegree
      || b.outDegree - a.outDegree
      || Number(b.isExported) - Number(a.isExported)
      || compareText(a.name, b.name)
      || compareText(a.key, b.key),
  );

  node.symbolCount = symbolEntities.length;
  node.fileCount = byFile.size;
  node.totalLines = totalLines;
  node.hubSymbols = symbolEntities.slice(0, 5).map((s) => s.name);
  node.sampleFiles = fileStats.slice(0, 5).map((f) => f.file);
  node.kind = node.children.length > 0 || node.fileCount > 1
    ? 'community'
    : wholeSingleFile
      ? 'file'
      : 'symbol_slice';
  node.label = computeLabel(
    node.kind,
    fileStats.map((f) => f.file),
    node.hubSymbols,
  );

  return allMembers;
}

function assignLevels(nodes: readonly TreeNode[], level: number, parentId: string | null): void {
  for (const node of nodes) {
    node.level = level;
    node.parentId = parentId;
    if (node.children.length > 0) {
      assignLevels(node.children, level - 1, node.id);
    }
  }
}

export function rebuildCommunities(db: Database.Database): void {
  const files = db.prepare('SELECT path, line_count FROM files ORDER BY path ASC').all() as FileRow[];
  if (files.length === 0) {
    db.transaction(() => {
      db.exec('DELETE FROM community_edges; DELETE FROM community_members; DELETE FROM communities;');
    })();
    return;
  }

  const fileLineCounts = new Map<string, number>();
  for (const f of files) {
    fileLineCounts.set(f.path, f.line_count);
  }

  const symbols = db.prepare(`
    SELECT id, file_path, name, qualified_name, kind, parent_id, start_line, end_line, is_exported
    FROM symbols
    ORDER BY file_path ASC, start_line ASC, id ASC
  `).all() as SymbolRow[];

  const parentById = new Map<string, string | null>();
  for (const s of symbols) {
    parentById.set(s.id, s.parent_id);
  }

  const rootCache = new Map<string, string>();
  const resolveTopLevelRoot = (symId: string): string | null => {
    const cached = rootCache.get(symId);
    if (cached !== undefined) return cached;
    if (!parentById.has(symId)) return null;
    const seen = new Set<string>();
    let cur = symId;
    for (;;) {
      seen.add(cur);
      const parent = parentById.get(cur);
      if (!parent || !parentById.has(parent) || seen.has(parent)) break;
      cur = parent;
    }
    for (const id of seen) rootCache.set(id, cur);
    return cur;
  };

  const entities: Entity[] = [];
  const entityIndexByKey = new Map<string, number>();
  const fileEntities = new Map<string, number[]>();
  const fileTotalTopSymbols = new Map<string, number>();

  for (const s of symbols) {
    if (resolveTopLevelRoot(s.id) !== s.id) continue;
    const fileLines = fileLineCounts.get(s.file_path) ?? 0;
    const startLine = Math.max(1, s.start_line);
    const endLine = Math.max(startLine, fileLines > 0 ? Math.min(fileLines, s.end_line) : s.end_line);
    const idx = entities.length;
    entities.push({
      key: s.id,
      symbolId: s.id,
      filePath: s.file_path,
      name: s.name,
      startLine,
      endLine,
      isExported: s.is_exported === 1,
      inDegree: 0,
      outDegree: 0,
    });
    entityIndexByKey.set(s.id, idx);
    const list = fileEntities.get(s.file_path);
    if (list) list.push(idx);
    else fileEntities.set(s.file_path, [idx]);
    fileTotalTopSymbols.set(s.file_path, (fileTotalTopSymbols.get(s.file_path) ?? 0) + 1);
  }

  for (const f of files) {
    if (fileEntities.has(f.path)) continue;
    const key = `file:${f.path}`;
    const idx = entities.length;
    entities.push({
      key,
      symbolId: null,
      filePath: f.path,
      name: basenamePosix(f.path),
      startLine: 1,
      endLine: Math.max(1, f.line_count),
      isExported: false,
      inDegree: 0,
      outDegree: 0,
    });
    entityIndexByKey.set(key, idx);
    fileEntities.set(f.path, [idx]);
    fileTotalTopSymbols.set(f.path, 0);
  }

  const directedEntityEdges = new Map<string, { from: number; to: number; weight: number }>();
  const addDirectedEntityEdge = (from: number, to: number, weight: number): void => {
    if (from === to) return;
    const key = `${from}:${to}`;
    const existing = directedEntityEdges.get(key);
    if (existing) {
      existing.weight += weight;
    } else {
      directedEntityEdges.set(key, { from, to, weight });
    }
  };

  const edgeRows = db.prepare(`
    SELECT e.source_id, e.source_file, e.target_id, e.kind
    FROM edges e
    JOIN symbols tgt ON tgt.id = e.target_id
  `).all() as EdgeRow[];

  const hasSymbolEdge = new Uint8Array(entities.length);

  for (const row of edgeRows) {
    const tgtRoot = resolveTopLevelRoot(row.target_id);
    if (!tgtRoot) continue;
    const tgtIdx = entityIndexByKey.get(tgtRoot);
    if (tgtIdx === undefined) continue;

    let srcIdx: number | undefined;
    if (row.source_id !== null) {
      const srcRoot = resolveTopLevelRoot(row.source_id);
      if (srcRoot) srcIdx = entityIndexByKey.get(srcRoot);
    } else {
      const list = fileEntities.get(row.source_file);
      if (list && list.length === 1) srcIdx = list[0];
    }
    if (srcIdx === undefined || srcIdx === tgtIdx) continue;

    entities[srcIdx]!.outDegree++;
    entities[tgtIdx]!.inDegree++;
    hasSymbolEdge[srcIdx] = 1;
    hasSymbolEdge[tgtIdx] = 1;
    addDirectedEntityEdge(srcIdx, tgtIdx, 1);
  }

  const fileHasAnySymbolEdge = new Map<string, boolean>();
  for (const [filePath, list] of fileEntities) {
    fileHasAnySymbolEdge.set(filePath, list.some((idx) => hasSymbolEdge[idx] === 1));
  }

  const importRows = db.prepare(
    'SELECT source_file, target_file FROM file_imports WHERE target_file IS NOT NULL',
  ).all() as ImportRow[];

  for (const imp of importRows) {
    if (imp.source_file === imp.target_file) continue;
    const srcList = fileEntities.get(imp.source_file);
    const tgtList = fileEntities.get(imp.target_file);
    if (!srcList?.length || !tgtList?.length) continue;
    if (fileHasAnySymbolEdge.get(imp.source_file) && fileHasAnySymbolEdge.get(imp.target_file)) {
      continue;
    }
    addDirectedEntityEdge(srcList[0]!, tgtList[0]!, 1);
  }

  const atomicMembers: number[][] = [];
  const entityToAtomic = new Int32Array(entities.length).fill(-1);
  const deferredDegreeZero: Array<{ entityIdx: number; filePath: string }> = [];

  for (const f of files) {
    const list = fileEntities.get(f.path)!;
    const connected = list.filter((idx) => hasSymbolEdge[idx] === 1);
    if (connected.length === 0) {
      const atomicId = atomicMembers.length;
      atomicMembers.push(list);
      for (const idx of list) entityToAtomic[idx] = atomicId;
    } else {
      for (const idx of list) {
        if (hasSymbolEdge[idx] === 1) {
          const atomicId = atomicMembers.length;
          atomicMembers.push([idx]);
          entityToAtomic[idx] = atomicId;
        } else {
          deferredDegreeZero.push({ entityIdx: idx, filePath: f.path });
        }
      }
    }
  }

  const baseEdges: Array<{ u: number; v: number; w: number }> = [];
  for (const edge of directedEntityEdges.values()) {
    const u = entityToAtomic[edge.from]!;
    const v = entityToAtomic[edge.to]!;
    if (u >= 0 && v >= 0 && u !== v) {
      baseEdges.push({ u, v, w: edge.weight });
    }
  }

  const baseGraph = buildSparseGraph(atomicMembers.length, baseEdges);
  const leafRun = runLeidenAtGamma(baseGraph, LEAF_GAMMA);

  const leafBuckets: Entity[][] = Array.from({ length: leafRun.count }, () => []);
  const entityLeafIndex = new Int32Array(entities.length).fill(-1);

  for (let atomicId = 0; atomicId < atomicMembers.length; atomicId++) {
    const leafIdx = leafRun.partition[atomicId]!;
    for (const entityIdx of atomicMembers[atomicId]!) {
      leafBuckets[leafIdx]!.push(entities[entityIdx]!);
      entityLeafIndex[entityIdx] = leafIdx;
    }
  }

  for (const { entityIdx, filePath } of deferredDegreeZero) {
    const list = fileEntities.get(filePath)!;
    const connectedIndices = list.filter((idx) => entityLeafIndex[idx]! >= 0);
    const distinctLeaves = new Set(connectedIndices.map((idx) => entityLeafIndex[idx]!));
    let chosenLeaf: number;
    if (distinctLeaves.size === 1) {
      chosenLeaf = [...distinctLeaves][0]!;
    } else {
      const targetStart = entities[entityIdx]!.startLine;
      const targetEnd = entities[entityIdx]!.endLine;
      let bestDist = Number.POSITIVE_INFINITY;
      let bestLeaf = connectedIndices[0] !== undefined ? entityLeafIndex[connectedIndices[0]]! : 0;
      for (const connIdx of connectedIndices) {
        const conn = entities[connIdx]!;
        const dist = targetEnd < conn.startLine
          ? conn.startLine - targetEnd
          : conn.endLine < targetStart
            ? targetStart - conn.endLine
            : 0;
        const candLeaf = entityLeafIndex[connIdx]!;
        if (dist < bestDist || (dist === bestDist && candLeaf < bestLeaf)) {
          bestDist = dist;
          bestLeaf = candLeaf;
        }
      }
      chosenLeaf = bestLeaf;
    }
    leafBuckets[chosenLeaf]!.push(entities[entityIdx]!);
    entityLeafIndex[entityIdx] = chosenLeaf;
  }

  let currentNodes: TreeNode[] = leafBuckets.map((members) => ({
    id: '',
    parentId: null,
    level: 0,
    children: [],
    members,
    label: '',
    kind: 'community',
    hubSymbols: [],
    sampleFiles: [...new Set(members.map((m) => m.filePath))].sort(compareText).slice(0, 5),
    symbolCount: 0,
    fileCount: 0,
    totalLines: 0,
  }));

  let curGraph = aggregateGraph(baseGraph, leafRun.partition, leafRun.count, false);
  for (let lvl = 0; lvl < MAX_HIERARCHY_LEVELS; lvl++) {
    if (currentNodes.length < MIN_COARSEN_NODES || curGraph.twoM <= 0) break;
    const run = runLeidenAtGamma(curGraph, COARSEN_GAMMA);
    if (run.count <= 1 || run.count >= currentNodes.length) break;
    const groups: TreeNode[][] = Array.from({ length: run.count }, () => []);
    for (let i = 0; i < currentNodes.length; i++) {
      groups[run.partition[i]!]!.push(currentNodes[i]!);
    }
    currentNodes = groups.map((group) => (group.length === 1 ? group[0]! : makeInternalNode(group)));
    curGraph = aggregateGraph(curGraph, run.partition, run.count, false);
  }

  if (currentNodes.length > ROOT_MAX) {
    currentNodes = groupDisconnectedRoots(currentNodes);
  }

  const roots = currentNodes.map(collapseSingleChildChains);
  const depth = maxTreeDepth(roots);

  for (const root of roots) {
    finalizeNodeMetrics(root, fileTotalTopSymbols, fileLineCounts);
  }
  roots.sort((a, b) => b.totalLines - a.totalLines || b.fileCount - a.fileCount || compareText(a.id, b.id));
  assignLevels(roots, depth, null);

  const allNodes: TreeNode[] = [];
  const pathFromRoot = new Map<string, string[]>();
  const entityLeafNodeId = new Map<number, string>();
  const entityIdxByObject = new Map<Entity, number>();
  for (let i = 0; i < entities.length; i++) {
    entityIdxByObject.set(entities[i]!, i);
  }

  const walkTree = (node: TreeNode, ancestors: readonly string[]): void => {
    const chain = [...ancestors, node.id];
    pathFromRoot.set(node.id, chain);
    allNodes.push(node);
    if (node.children.length === 0) {
      for (const m of node.members) {
        const idx = entityIdxByObject.get(m);
        if (idx !== undefined) entityLeafNodeId.set(idx, node.id);
      }
    } else {
      node.children.sort(
        (a, b) => b.totalLines - a.totalLines || b.fileCount - a.fileCount || compareText(a.id, b.id),
      );
      for (const child of node.children) {
        walkTree(child, chain);
      }
    }
  };
  for (const root of roots) {
    walkTree(root, []);
  }

  const scopedEdges = new Map<string, { parentId: string; fromId: string; toId: string; weight: number }>();
  for (const edge of directedEntityEdges.values()) {
    const srcLeaf = entityLeafNodeId.get(edge.from);
    const tgtLeaf = entityLeafNodeId.get(edge.to);
    if (!srcLeaf || !tgtLeaf || srcLeaf === tgtLeaf) continue;
    const chainA = pathFromRoot.get(srcLeaf)!;
    const chainB = pathFromRoot.get(tgtLeaf)!;
    const minLen = Math.min(chainA.length, chainB.length);
    let diff = 0;
    while (diff < minLen && chainA[diff] === chainB[diff]) diff++;
    if (diff >= chainA.length || diff >= chainB.length) continue;
    const parentId = diff === 0 ? '' : chainA[diff - 1]!;
    const fromId = chainA[diff]!;
    const toId = chainB[diff]!;
    if (fromId === toId) continue;
    const key = `${parentId}\0${fromId}\0${toId}`;
    const existing = scopedEdges.get(key);
    if (existing) existing.weight += edge.weight;
    else scopedEdges.set(key, { parentId, fromId, toId, weight: edge.weight });
  }

  const insertCommunity = db.prepare(`
    INSERT INTO communities (
      id, parent_id, level, label, kind, hub_symbols_json, sample_files_json,
      symbol_count, file_count, total_lines, has_children
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertMember = db.prepare(`
    INSERT INTO community_members (community_id, symbol_id, file_path)
    VALUES (?, ?, ?)
  `);
  const insertEdge = db.prepare(`
    INSERT INTO community_edges (parent_id, from_id, to_id, weight)
    VALUES (?, ?, ?, ?)
  `);

  db.transaction(() => {
    db.exec('DELETE FROM community_edges; DELETE FROM community_members; DELETE FROM communities;');
    for (const node of allNodes) {
      insertCommunity.run(
        node.id,
        node.parentId,
        node.level,
        node.label,
        node.kind,
        JSON.stringify(node.hubSymbols),
        JSON.stringify(node.sampleFiles),
        node.symbolCount,
        node.fileCount,
        node.totalLines,
        node.children.length > 0 ? 1 : 0,
      );
    }
    for (const node of allNodes) {
      if (node.children.length > 0) continue;
      for (const m of node.members) {
        insertMember.run(node.id, m.symbolId, m.filePath);
      }
    }
    const orderedEdges = [...scopedEdges.values()].sort(
      (a, b) => compareText(a.parentId, b.parentId) || compareText(a.fromId, b.fromId) || compareText(a.toId, b.toId),
    );
    for (const edge of orderedEdges) {
      insertEdge.run(edge.parentId, edge.fromId, edge.toId, edge.weight);
    }
  })();
}
