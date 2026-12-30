/**
 * @module indexer/communities
 *
 * Builds and persists a deterministic hierarchical symbol-community tree in
 * SQLite (`communities`, `community_members`, `community_edges`) from SCIP
 * symbols, edges, and file imports.
 */

import { createHash } from 'node:crypto';
import { compareText, countMergedLines } from '../db/ranges.js';
import type { Database } from '../db/schema.js';
import type { CommunityNodeKind, EdgeKind } from '../types.js';
import {
  aggregateGraph,
  buildSparseGraph,
  clusterConnectedLouvain,
  type UndirectedEdge,
} from './louvain.js';

interface FileRow {
  path: string;
  line_count: number;
}

interface SymbolRow {
  id: string;
  file_path: string;
  name: string;
  parent_id: string | null;
  start_line: number;
  end_line: number;
  is_exported: number;
}

interface AggregatedEdgeRow {
  source_id: string | null;
  source_file: string;
  target_id: string;
  kind: EdgeKind;
  cnt: number;
}

interface ImportRow {
  source_file: string;
  target_file: string;
}

interface Entity {
  readonly idx: number;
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

interface DirectedEntityEdge {
  readonly from: number;
  readonly to: number;
  rawCount: number;
  kindScore: number;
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

const EDGE_KIND_WEIGHT: Record<EdgeKind, number> = {
  call: 3.0,
  implements: 3.0,
  extends: 3.0,
  overrides: 3.0,
  type_ref: 1.5,
  reference: 1.0,
  import: 0.5,
};

function sha16(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex').slice(0, 16);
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

function collectNodeFiles(node: TreeNode, out: Set<string> = new Set()): Set<string> {
  if (node.children.length === 0) {
    for (const m of node.members) out.add(m.filePath);
  } else {
    for (const child of node.children) collectNodeFiles(child, out);
  }
  return out;
}

function makeInternalNode(children: TreeNode[]): TreeNode {
  return {
    id: '',
    parentId: null,
    level: 0,
    children,
    members: [],
    label: '',
    kind: 'community',
    hubSymbols: [],
    sampleFiles: [],
    symbolCount: 0,
    fileCount: 0,
    totalLines: 0,
  };
}

function groupDisconnectedRoots(nodes: TreeNode[]): TreeNode[] {
  let current = nodes;
  let step = 0;
  while (current.length > ROOT_MAX) {
    const nodeMeta = new Map<TreeNode, { domDir: string; sortKey: string }>();
    const buckets = new Map<string, TreeNode[]>();
    for (const node of current) {
      const files = [...collectNodeFiles(node)].sort(compareText);
      const domDir = dominantDirectory(files);
      nodeMeta.set(node, { domDir, sortKey: `${domDir}\0${files[0] ?? ''}` });
      const segments = domDir === '.' ? [] : domDir.split('/');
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
        nextLevel.push(group.length === 1 ? group[0]! : makeInternalNode(group));
      } else {
        const chunkSize = Math.max(2, Math.ceil(group.length / Math.max(2, Math.ceil(group.length / GROUP_TARGET))));
        const sortedGroup = [...group].sort((a, b) => compareText(nodeMeta.get(a)!.sortKey, nodeMeta.get(b)!.sortKey));
        for (let i = 0; i < sortedGroup.length; i += chunkSize) {
          const slice = sortedGroup.slice(i, i + chunkSize);
          nextLevel.push(slice.length === 1 ? slice[0]! : makeInternalNode(slice));
        }
      }
    }

    if (nextLevel.length < current.length) {
      current = nextLevel;
    } else if (buckets.size === 1) {
      const chunkSize = Math.max(2, Math.ceil(current.length / Math.min(ROOT_MAX, Math.ceil(current.length / GROUP_TARGET))));
      const sorted = [...current].sort((a, b) => compareText(nodeMeta.get(a)!.sortKey, nodeMeta.get(b)!.sortKey));
      const forced: TreeNode[] = [];
      for (let i = 0; i < sorted.length; i += chunkSize) {
        const slice = sorted.slice(i, i + chunkSize);
        forced.push(slice.length === 1 ? slice[0]! : makeInternalNode(slice));
      }
      current = forced;
    }
    step++;
  }
  return current;
}

function collapseSingleChildChains(node: TreeNode): TreeNode {
  while (node.children.length === 1) {
    node = node.children[0]!;
  }
  node.children = node.children.map(collapseSingleChildChains);
  return node;
}

function finalizeNodeMetrics(
  node: TreeNode,
  fileTotalTopSymbols: ReadonlyMap<string, number>,
  fileLineCounts: ReadonlyMap<string, number>,
): Entity[] {
  let allMembers: Entity[];
  let totalLines = 0;

  if (node.children.length === 0) {
    allMembers = node.members;
    const memberKeys = allMembers.map((e) => e.key).sort(compareText);
    node.id = `c-${sha16(['leaf', ...memberKeys])}`;
    node.level = 0;
  } else {
    allMembers = [];
    let maxChildLevel = 0;
    for (const child of node.children) {
      const childMembers = finalizeNodeMetrics(child, fileTotalTopSymbols, fileLineCounts);
      for (const m of childMembers) allMembers.push(m);
      if (child.level > maxChildLevel) maxChildLevel = child.level;
      totalLines += child.totalLines;
    }
    node.level = maxChildLevel + 1;
    const childIds = node.children.map((c) => c.id).sort(compareText);
    node.id = `c-${sha16(['node', ...childIds])}`;
    node.children.sort(
      (a, b) => b.totalLines - a.totalLines || b.fileCount - a.fileCount || compareText(a.id, b.id),
    );
  }

  const byFile = new Map<string, Entity[]>();
  const symbolEntities: Entity[] = [];
  for (const entity of allMembers) {
    const list = byFile.get(entity.filePath);
    if (list) list.push(entity);
    else byFile.set(entity.filePath, [entity]);
    if (entity.symbolId !== null) symbolEntities.push(entity);
  }

  const fileStats: Array<{ file: string; symCount: number; lines: number }> = [];
  let wholeSingleFile = false;

  for (const [filePath, list] of byFile) {
    const fileLines = fileLineCounts.get(filePath) ?? 0;
    const totalTop = fileTotalTopSymbols.get(filePath) ?? 0;
    const ownedSyms = list.filter((e) => e.symbolId !== null);
    const isWhole = totalTop === 0 || ownedSyms.length >= totalTop;
    const ownedLines = isWhole
      ? fileLines
      : countMergedLines(
          ownedSyms.map((s) => ({ start: s.startLine, end: s.endLine })),
          fileLines,
        );
    if (node.children.length === 0) {
      totalLines += ownedLines;
    }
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

/**
 * Rebuild all persisted community tables (`communities`, `community_members`,
 * `community_edges`) deterministically from `files`, `symbols`, `edges`, and
 * `file_imports`. Returns the total number of persisted community nodes.
 */
export function rebuildCommunities(db: Database.Database): number {
  const files = db.prepare('SELECT path, line_count FROM files ORDER BY path ASC').all() as FileRow[];
  if (files.length === 0) {
    db.transaction(() => {
      db.exec('DELETE FROM community_edges; DELETE FROM community_members; DELETE FROM communities;');
    })();
    return 0;
  }

  const fileLineCounts = new Map<string, number>();
  for (const f of files) {
    fileLineCounts.set(f.path, f.line_count);
  }

  const symbols = db.prepare(`
    SELECT id, file_path, name, parent_id, start_line, end_line, is_exported
    FROM symbols
    ORDER BY file_path ASC, start_line ASC, id ASC
  `).all() as SymbolRow[];

  const parentById = new Map<string, string | null>();
  const fileById = new Map<string, string>();
  for (const s of symbols) {
    parentById.set(s.id, s.parent_id);
    fileById.set(s.id, s.file_path);
  }

  const rootCache = new Map<string, string>();
  const resolveTopLevelRoot = (symId: string): string | null => {
    const cached = rootCache.get(symId);
    if (cached !== undefined) return cached;
    if (!parentById.has(symId)) return null;
    const seen = new Set<string>();
    let cur = symId;
    const curFile = fileById.get(cur);
    for (;;) {
      seen.add(cur);
      const parent = parentById.get(cur);
      if (!parent || !parentById.has(parent) || seen.has(parent)) break;
      if (fileById.get(parent) !== curFile) break;
      cur = parent;
    }
    for (const id of seen) rootCache.set(id, cur);
    return cur;
  };

  const entities: Entity[] = [];
  const entityIndexByKey = new Map<string, number>();
  const fileEntities = new Map<string, number[]>();
  const fileTotalTopSymbols = new Map<string, number>();
  const crossFileParentLinks: Array<{ childId: string; parentId: string }> = [];

  for (const s of symbols) {
    if (resolveTopLevelRoot(s.id) !== s.id) continue;
    const fileLines = fileLineCounts.get(s.file_path) ?? 0;
    const startLine = fileLines > 0 ? Math.max(1, Math.min(fileLines, s.start_line)) : Math.max(1, s.start_line);
    const endLine = Math.max(startLine, fileLines > 0 ? Math.min(fileLines, s.end_line) : s.end_line);
    const idx = entities.length;
    entities.push({
      idx,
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
    if (s.parent_id !== null && parentById.has(s.parent_id) && fileById.get(s.parent_id) !== s.file_path) {
      crossFileParentLinks.push({ childId: s.id, parentId: s.parent_id });
    }
  }

  for (const f of files) {
    if (fileEntities.has(f.path)) continue;
    const key = `file:${f.path}`;
    const idx = entities.length;
    entities.push({
      idx,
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

  const directedEntityEdges = new Map<string, DirectedEntityEdge>();
  const addDirectedEntityEdge = (from: number, to: number, rawCount: number, kindScore: number): void => {
    if (from === to) return;
    const key = `${from}:${to}`;
    const existing = directedEntityEdges.get(key);
    if (existing) {
      existing.rawCount += rawCount;
      existing.kindScore += kindScore;
    } else {
      directedEntityEdges.set(key, { from, to, rawCount, kindScore });
    }
  };

  const hasSymbolEdge = new Uint8Array(entities.length);

  for (const { childId, parentId } of crossFileParentLinks) {
    const srcIdx = entityIndexByKey.get(childId);
    const parentRoot = resolveTopLevelRoot(parentId);
    const tgtIdx = parentRoot ? entityIndexByKey.get(parentRoot) : undefined;
    if (srcIdx === undefined || tgtIdx === undefined || srcIdx === tgtIdx) continue;
    entities[srcIdx]!.outDegree += 1;
    entities[tgtIdx]!.inDegree += 1;
    hasSymbolEdge[srcIdx] = 1;
    hasSymbolEdge[tgtIdx] = 1;
    addDirectedEntityEdge(srcIdx, tgtIdx, 1, EDGE_KIND_WEIGHT.implements);
  }

  const edgeStmt = db.prepare(`
    SELECT e.source_id, e.source_file, e.target_id, e.kind, COUNT(*) AS cnt
    FROM edges e
    JOIN symbols tgt ON tgt.id = e.target_id
    GROUP BY e.source_id, e.source_file, e.target_id, e.kind
  `);

  const moduleLevelEdges: Array<{ sourceFile: string; tgtIdx: number; kind: EdgeKind; cnt: number }> = [];

  for (const row of edgeStmt.iterate() as IterableIterator<AggregatedEdgeRow>) {
    const tgtRoot = resolveTopLevelRoot(row.target_id);
    if (!tgtRoot) continue;
    const tgtIdx = entityIndexByKey.get(tgtRoot);
    if (tgtIdx === undefined) continue;

    if (row.source_id === null) {
      if (entities[tgtIdx]!.filePath !== row.source_file) {
        moduleLevelEdges.push({ sourceFile: row.source_file, tgtIdx, kind: row.kind, cnt: row.cnt });
      }
      continue;
    }

    const srcRoot = resolveTopLevelRoot(row.source_id);
    const srcIdx = srcRoot ? entityIndexByKey.get(srcRoot) : undefined;
    if (srcIdx === undefined || srcIdx === tgtIdx) continue;

    entities[srcIdx]!.outDegree += row.cnt;
    entities[tgtIdx]!.inDegree += row.cnt;
    hasSymbolEdge[srcIdx] = 1;
    hasSymbolEdge[tgtIdx] = 1;

    const kindWeight = EDGE_KIND_WEIGHT[row.kind] ?? 1.0;
    const kindScore = kindWeight * (1 + 0.25 * Math.log2(Math.max(1, row.cnt)));
    addDirectedEntityEdge(srcIdx, tgtIdx, row.cnt, kindScore);
  }

  const fileHasAnySymbolEdge = new Map<string, boolean>();
  const fileAnchor = new Map<string, number>();
  for (const [filePath, list] of fileEntities) {
    const hasAny = list.some((idx) => hasSymbolEdge[idx] === 1);
    fileHasAnySymbolEdge.set(filePath, hasAny);
    if (list.length === 0) continue;
    if (!hasAny) {
      fileAnchor.set(filePath, list[0]!);
      continue;
    }
    let bestIdx = -1;
    let bestDeg = -1;
    for (const idx of list) {
      if (hasSymbolEdge[idx] !== 1) continue;
      const deg = entities[idx]!.inDegree + entities[idx]!.outDegree;
      if (deg > bestDeg) {
        bestDeg = deg;
        bestIdx = idx;
      }
    }
    fileAnchor.set(filePath, bestIdx >= 0 ? bestIdx : list[0]!);
  }

  for (const modEdge of moduleLevelEdges) {
    const srcFileHasEdge = fileHasAnySymbolEdge.get(modEdge.sourceFile) ?? false;
    if (modEdge.kind === 'import' && srcFileHasEdge) {
      continue;
    }
    const srcIdx = fileAnchor.get(modEdge.sourceFile);
    if (srcIdx === undefined) continue;

    const tgtFile = entities[modEdge.tgtIdx]!.filePath;
    const tgtFileHasEdge = fileHasAnySymbolEdge.get(tgtFile) ?? false;
    let tgtIdx = modEdge.tgtIdx;
    if (modEdge.kind === 'import' && tgtFileHasEdge && hasSymbolEdge[tgtIdx] !== 1) {
      const anchor = fileAnchor.get(tgtFile);
      if (anchor !== undefined) tgtIdx = anchor;
    }
    if (srcIdx === tgtIdx) continue;

    const kindWeight = EDGE_KIND_WEIGHT[modEdge.kind] ?? 1.0;
    const kindScore = kindWeight * (1 + 0.25 * Math.log2(Math.max(1, modEdge.cnt)));
    addDirectedEntityEdge(srcIdx, tgtIdx, modEdge.cnt, kindScore);

    if (modEdge.kind !== 'import') {
      entities[srcIdx]!.outDegree += modEdge.cnt;
      entities[tgtIdx]!.inDegree += modEdge.cnt;
      if (tgtFileHasEdge) {
        hasSymbolEdge[tgtIdx] = 1;
      }
    }
  }

  const importStmt = db.prepare(`
    SELECT DISTINCT source_file, target_file
    FROM file_imports
    WHERE target_file IS NOT NULL
    ORDER BY source_file ASC, target_file ASC
  `);
  for (const imp of importStmt.iterate() as IterableIterator<ImportRow>) {
    if (imp.source_file === imp.target_file) continue;
    if (fileHasAnySymbolEdge.get(imp.source_file) && fileHasAnySymbolEdge.get(imp.target_file)) {
      continue;
    }
    const srcIdx = fileAnchor.get(imp.source_file);
    const tgtIdx = fileAnchor.get(imp.target_file);
    if (srcIdx === undefined || tgtIdx === undefined) continue;
    addDirectedEntityEdge(srcIdx, tgtIdx, 1, EDGE_KIND_WEIGHT.import);
  }

  const atomicMembers: number[][] = [];
  const entityToAtomic = new Int32Array(entities.length).fill(-1);
  const deferredFiles: Array<{ anchors: number[]; deferred: number[] }> = [];

  for (const f of files) {
    const list = fileEntities.get(f.path)!;
    const connected = list.filter((idx) => hasSymbolEdge[idx] === 1);
    if (connected.length === 0) {
      const atomicId = atomicMembers.length;
      atomicMembers.push(list);
      for (const idx of list) entityToAtomic[idx] = atomicId;
    } else {
      const deferred: number[] = [];
      for (const idx of list) {
        if (hasSymbolEdge[idx] === 1) {
          const atomicId = atomicMembers.length;
          atomicMembers.push([idx]);
          entityToAtomic[idx] = atomicId;
        } else {
          deferred.push(idx);
        }
      }
      if (deferred.length > 0) {
        deferredFiles.push({ anchors: connected, deferred });
      }
    }
  }

  const distinctInSources = new Int32Array(entities.length);
  for (const edge of directedEntityEdges.values()) {
    distinctInSources[edge.to] = distinctInSources[edge.to]! + 1;
  }

  const baseEdges: UndirectedEdge[] = [];
  for (const edge of directedEntityEdges.values()) {
    const u = entityToAtomic[edge.from]!;
    const v = entityToAtomic[edge.to]!;
    if (u >= 0 && v >= 0 && u !== v) {
      const hubFactor = 1 / Math.sqrt(Math.max(1, distinctInSources[edge.to]! - 2));
      baseEdges.push({ u, v, w: edge.kindScore * hubFactor });
    }
  }

  const baseGraph = buildSparseGraph(atomicMembers.length, baseEdges);
  const leafRun = clusterConnectedLouvain(baseGraph, LEAF_GAMMA);

  const leafBuckets: Entity[][] = Array.from({ length: leafRun.count }, () => []);
  const entityLeafIndex = new Int32Array(entities.length).fill(-1);

  for (let atomicId = 0; atomicId < atomicMembers.length; atomicId++) {
    const leafIdx = leafRun.partition[atomicId]!;
    for (const entityIdx of atomicMembers[atomicId]!) {
      leafBuckets[leafIdx]!.push(entities[entityIdx]!);
      entityLeafIndex[entityIdx] = leafIdx;
    }
  }

  for (const { anchors, deferred } of deferredFiles) {
    const distinctLeaves = new Set<number>();
    for (const anchorIdx of anchors) {
      distinctLeaves.add(entityLeafIndex[anchorIdx]!);
    }
    if (distinctLeaves.size === 1) {
      const onlyLeaf = [...distinctLeaves][0]!;
      for (const entityIdx of deferred) {
        leafBuckets[onlyLeaf]!.push(entities[entityIdx]!);
        entityLeafIndex[entityIdx] = onlyLeaf;
      }
      continue;
    }
    for (const entityIdx of deferred) {
      const targetStart = entities[entityIdx]!.startLine;
      const targetEnd = entities[entityIdx]!.endLine;
      let bestDist = Number.POSITIVE_INFINITY;
      let bestLeaf = entityLeafIndex[anchors[0]!]!;
      for (const anchorIdx of anchors) {
        const anchor = entities[anchorIdx]!;
        const dist = targetEnd < anchor.startLine
          ? anchor.startLine - targetEnd
          : anchor.endLine < targetStart
            ? targetStart - anchor.endLine
            : 0;
        const candLeaf = entityLeafIndex[anchorIdx]!;
        if (dist < bestDist || (dist === bestDist && candLeaf < bestLeaf)) {
          bestDist = dist;
          bestLeaf = candLeaf;
        }
      }
      leafBuckets[bestLeaf]!.push(entities[entityIdx]!);
      entityLeafIndex[entityIdx] = bestLeaf;
    }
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
    sampleFiles: [],
    symbolCount: 0,
    fileCount: 0,
    totalLines: 0,
  }));

  let curGraph = aggregateGraph(baseGraph, leafRun.partition, leafRun.count, false);
  for (let lvl = 0; lvl < MAX_HIERARCHY_LEVELS; lvl++) {
    if (currentNodes.length < MIN_COARSEN_NODES || curGraph.twoM <= 0) break;
    const run = clusterConnectedLouvain(curGraph, COARSEN_GAMMA);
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
  for (const root of roots) {
    finalizeNodeMetrics(root, fileTotalTopSymbols, fileLineCounts);
  }
  roots.sort((a, b) => b.totalLines - a.totalLines || b.fileCount - a.fileCount || compareText(a.id, b.id));

  const allNodes: TreeNode[] = [];
  const pathFromRoot = new Map<string, string[]>();
  const entityLeafNodeId = new Map<number, string>();

  const walkTree = (node: TreeNode, parentId: string | null, ancestors: readonly string[]): void => {
    node.parentId = parentId;
    const chain = [...ancestors, node.id];
    pathFromRoot.set(node.id, chain);
    allNodes.push(node);
    if (node.children.length === 0) {
      for (const m of node.members) {
        entityLeafNodeId.set(m.idx, node.id);
      }
    } else {
      for (const child of node.children) {
        walkTree(child, node.id, chain);
      }
    }
  };
  for (const root of roots) {
    walkTree(root, null, []);
  }

  const scopedEdges = new Map<string, { parentId: string | null; fromId: string; toId: string; weight: number }>();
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
    const parentId = diff === 0 ? null : chainA[diff - 1]!;
    const fromId = chainA[diff]!;
    const toId = chainB[diff]!;
    if (fromId === toId) continue;
    const key = `${fromId}\0${toId}`;
    const existing = scopedEdges.get(key);
    if (existing) existing.weight += edge.rawCount;
    else scopedEdges.set(key, { parentId, fromId, toId, weight: edge.rawCount });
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
      (a, b) =>
        compareText(a.parentId ?? '', b.parentId ?? '')
        || compareText(a.fromId, b.fromId)
        || compareText(a.toId, b.toId),
    );
    for (const edge of orderedEdges) {
      insertEdge.run(edge.parentId, edge.fromId, edge.toId, edge.weight);
    }
  })();

  return allNodes.length;
}
