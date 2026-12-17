/** Pure traversal strategies shared by graph and trace queries. */
export function walkFrontiers<T, E>(
  seed: T,
  depth: number,
  limit: number,
  fetch: (id: T, remaining: number) => E[],
  key: (edge: E) => string,
  next: (edge: E) => T | null,
): { edges: Array<{ edge: E; hop: number }>; hops: number } {
  const seen = new Set<string>();
  const visited = new Set<T>([seed]);
  const edges: Array<{ edge: E; hop: number }> = [];
  let frontier = [seed];
  let hops = 0;
  for (let hop = 1; hop <= depth && frontier.length > 0 && edges.length < limit; hop++) {
    const found: E[] = [];
    for (const id of frontier) {
      const remaining = limit - edges.length - found.length;
      if (remaining <= 0) break;
      found.push(...fetch(id, remaining));
    }
    const nextFrontier: T[] = [];
    let added = 0;
    for (const edge of found) {
      const edgeKey = key(edge);
      if (seen.has(edgeKey)) continue;
      seen.add(edgeKey);
      edges.push({ edge, hop }); added++;
      const id = next(edge);
      if (id !== null && !visited.has(id)) { visited.add(id); nextFrontier.push(id); }
    }
    if (added > 0) hops++;
    frontier = nextFrontier;
  }
  return { edges, hops };
}

export function depthFirst<T, E>(
  seed: T, depth: number, maxNodes: number, fetch: (id: T) => E[], next: (edge: E) => T,
): { frames: Array<{ id: T; depth: number; edge?: E }>; truncated: boolean } {
  const frames: Array<{ id: T; depth: number; edge?: E }> = [];
  const stack: Array<{ id: T; depth: number; edge?: E }> = [{ id: seed, depth: 0 }];
  const visited = new Set<T>();
  let truncated = false;
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (visited.has(frame.id)) continue;
    if (frames.length >= maxNodes) { truncated = true; break; }
    visited.add(frame.id);
    frames.push(frame);
    if (frame.depth < depth) {
      const edges = fetch(frame.id);
      for (let index = edges.length - 1; index >= 0; index--) {
        const edge = edges[index]!;
        const id = next(edge);
        if (!visited.has(id)) stack.push({ id, depth: frame.depth + 1, edge });
      }
    } else if (frame.depth === depth && fetch(frame.id).some((edge) => !visited.has(next(edge)))) {
      truncated = true;
    }
  }
  return { frames, truncated };
}

export function shortestPath<T, E>(
  from: T, to: T, depth: number, fetch: (id: T) => E[], next: (edge: E) => T,
): Array<{ id: T; depth: number; edge?: E }> | undefined {
  const visited = new Set<T>([from]);
  const parents = new Map<T, { id: T; edge: E }>();
  const queue: Array<{ id: T; depth: number }> = [{ id: from, depth: 0 }];
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const frame = queue[cursor]!;
    if (frame.id === to) {
      const path: Array<{ id: T; depth: number; edge?: E }> = [{ id: to, depth: frame.depth }];
      for (let current = to; current !== from;) {
        const parent = parents.get(current)!;
        path[path.length - 1]!.edge = parent.edge;
        path.push({ id: parent.id, depth: path.at(-1)!.depth - 1 });
        current = parent.id;
      }
      path.reverse();
      return path;
    }
    if (frame.depth >= depth) continue;
    for (const edge of fetch(frame.id)) {
      const id = next(edge);
      if (visited.has(id)) continue;
      visited.add(id);
      parents.set(id, { id: frame.id, edge });
      queue.push({ id, depth: frame.depth + 1 });
    }
  }
  return undefined;
}
