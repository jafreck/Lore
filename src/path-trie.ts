/**
 * @module path-trie
 *
 * Shared portable path-component helpers and directory consensus trie.
 *
 * Each trie node tracks whether every entry registered beneath its directory
 * prefix agrees on a single value (under a caller-supplied equality predicate).
 * Lookups walk down the deepest matching directory prefix in O(depth) time.
 */

export interface DirectoryConsensusNode<T> {
  children: Map<string, DirectoryConsensusNode<T>>;
  candidateCount: number;
  consensus: T | null;
}

/** Split a POSIX or Windows path into normalized non-empty components. */
export function portablePathComponents(filePath: string): string[] {
  return filePath
    .replace(/\\/gu, '/')
    .split('/')
    .filter((component) => component.length > 0 && component !== '.');
}

export function createDirectoryConsensusNode<T>(): DirectoryConsensusNode<T> {
  return { children: new Map(), candidateCount: 0, consensus: null };
}

/** Register `value` at every directory prefix along `segments`. */
export function addDirectoryConsensus<T>(
  root: DirectoryConsensusNode<T>,
  segments: readonly string[],
  value: T,
  equals: (left: T, right: T) => boolean = Object.is,
): void {
  let node = root;
  recordConsensus(node, value, equals);
  for (const segment of segments) {
    let child = node.children.get(segment);
    if (!child) {
      child = createDirectoryConsensusNode<T>();
      node.children.set(segment, child);
    }
    node = child;
    recordConsensus(node, value, equals);
  }
}

/** Walk down the deepest matching prefix of `segments` and return its consensus value. */
export function lookupDirectoryConsensus<T>(
  root: DirectoryConsensusNode<T>,
  segments: readonly string[],
): T | null {
  let node = root;
  for (const segment of segments) {
    const child = node.children.get(segment);
    if (!child) break;
    node = child;
  }
  return node.consensus;
}

function recordConsensus<T>(
  node: DirectoryConsensusNode<T>,
  value: T,
  equals: (left: T, right: T) => boolean,
): void {
  if (node.candidateCount === 0) {
    node.consensus = value;
  } else if (node.consensus !== null && !equals(node.consensus, value)) {
    node.consensus = null;
  }
  node.candidateCount++;
}
