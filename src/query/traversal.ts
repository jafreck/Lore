/**
 * @module query/traversal
 *
 * Pure deterministic graph traversal primitives:
 *   - Multi-hop BFS frontier expansion (incoming / outgoing / both)
 *   - Shortest call path between two symbols (BFS)
 *   - Bounded forward call tree expansion (BFS/DFS with cycle guards)
 */

import type { EdgeRecord } from '../types.js';

export interface FrontierResult {
  edges: EdgeRecord[];
  depthUsed: number;
  truncated: boolean;
}

/** Canonical identity key for deduplicating graph edges across traversal frontiers. */
export function edgeDedupeKey(edge: EdgeRecord): string {
  return `${edge.kind}\0${edge.sourceId ?? ''}\0${edge.targetId}\0${edge.sourceFile}\0${edge.line ?? ''}\0${edge.col ?? ''}`;
}

/**
 * Expand graph frontiers from `seedId` up to `maxDepth` hops and `limit` edges.
 */
export function walkFrontiers(
  seedId: string,
  maxDepth: number,
  limit: number,
  fetchStep: (nodeId: string, remaining: number) => EdgeRecord[],
  nextNodeId: (edge: EdgeRecord) => string | null,
): FrontierResult {
  const visitedNodes = new Set<string>([seedId]);
  const seenEdges = new Set<string>();
  const collected: EdgeRecord[] = [];
  let frontier: string[] = [seedId];
  let depthUsed = 0;
  let truncated = false;

  for (let hop = 1; hop <= maxDepth && frontier.length > 0; hop++) {
    const nextFrontier: string[] = [];
    let foundAtHop = false;

    for (const nodeId of frontier) {
      const remaining = limit - collected.length;
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      const stepEdges = fetchStep(nodeId, remaining + 1);
      for (const edge of stepEdges) {
        const key = edgeDedupeKey(edge);
        if (seenEdges.has(key)) continue;
        if (collected.length >= limit) {
          truncated = true;
          break;
        }
        seenEdges.add(key);
        collected.push({ ...edge, hop });
        foundAtHop = true;

        const next = nextNodeId(edge);
        if (next && !visitedNodes.has(next)) {
          visitedNodes.add(next);
          nextFrontier.push(next);
        }
      }
      if (truncated) break;
    }

    if (foundAtHop) depthUsed = hop;
    if (truncated) break;
    frontier = nextFrontier;
  }

  return { edges: collected, depthUsed, truncated };
}

export interface CallStepEdge {
  targetId: string;
  callLine: number | null;
  callFile: string | null;
}

export interface PathNode {
  symbolId: string;
  depth: number;
  callLine: number | null;
  callFile: string | null;
}

/**
 * Find the shortest directed call path from `fromId` to `toId` via BFS.
 * Returns `null` when unreachable within `maxDepth`.
 */
export function findShortestPath(
  fromId: string,
  toId: string,
  maxDepth: number,
  getCallees: (symbolId: string) => CallStepEdge[],
): PathNode[] | null {
  if (fromId === toId) {
    return [{ symbolId: fromId, depth: 0, callLine: null, callFile: null }];
  }

  const visited = new Set<string>([fromId]);
  const parent = new Map<string, { prevId: string; callLine: number | null; callFile: string | null }>();
  let frontier: string[] = [fromId];

  for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth++) {
    const nextFrontier: string[] = [];
    for (const current of frontier) {
      for (const edge of getCallees(current)) {
        if (visited.has(edge.targetId)) continue;
        visited.add(edge.targetId);
        parent.set(edge.targetId, { prevId: current, callLine: edge.callLine, callFile: edge.callFile });
        if (edge.targetId === toId) {
          return reconstructPath(fromId, toId, parent);
        }
        nextFrontier.push(edge.targetId);
      }
    }
    frontier = nextFrontier;
  }

  return null;
}

function reconstructPath(
  fromId: string,
  toId: string,
  parent: ReadonlyMap<string, { prevId: string; callLine: number | null; callFile: string | null }>,
): PathNode[] {
  const reversed: Array<{ symbolId: string; callLine: number | null; callFile: string | null }> = [];
  let cursor: string | undefined = toId;
  while (cursor && cursor !== fromId) {
    const info = parent.get(cursor);
    if (!info) break;
    reversed.push({ symbolId: cursor, callLine: info.callLine, callFile: info.callFile });
    cursor = info.prevId;
  }
  reversed.push({ symbolId: fromId, callLine: null, callFile: null });
  reversed.reverse();
  return reversed.map((node, index) => ({ ...node, depth: index }));
}

/**
 * Expand a bounded forward call tree from `fromId` using deterministic DFS.
 */
export function expandCallTree(
  fromId: string,
  maxDepth: number,
  maxNodes: number,
  getCallees: (symbolId: string) => CallStepEdge[],
): { nodes: PathNode[]; truncated: boolean } {
  const nodes: PathNode[] = [{ symbolId: fromId, depth: 0, callLine: null, callFile: null }];
  const visited = new Set<string>([fromId]);
  let truncated = false;

  const dfs = (current: string, depth: number): void => {
    if (depth >= maxDepth || truncated) return;
    for (const edge of getCallees(current)) {
      if (visited.has(edge.targetId)) continue;
      if (nodes.length >= maxNodes) {
        truncated = true;
        return;
      }
      visited.add(edge.targetId);
      nodes.push({
        symbolId: edge.targetId,
        depth: depth + 1,
        callLine: edge.callLine,
        callFile: edge.callFile,
      });
      dfs(edge.targetId, depth + 1);
      if (truncated) return;
    }
  };

  dfs(fromId, 0);
  return { nodes, truncated };
}
