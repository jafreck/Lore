import { describe, expect, it } from 'vitest';
import {
  addDirectoryConsensus,
  createDirectoryConsensusNode,
  lookupDirectoryConsensus,
  portablePathComponents,
} from '../src/path-trie.js';

describe('path-trie', () => {
  it('normalizes POSIX and Windows path components', () => {
    expect(portablePathComponents('./src\\foo//bar/./baz.c')).toEqual(['src', 'foo', 'bar', 'baz.c']);
    expect(portablePathComponents('')).toEqual([]);
  });

  it('tracks deepest directory consensus and clears on disagreement', () => {
    const root = createDirectoryConsensusNode<number>();
    addDirectoryConsensus(root, ['repo', 'pkg-a', 'src'], 1);
    addDirectoryConsensus(root, ['repo', 'pkg-b', 'src'], 2);

    // Distinct subtrees keep their sole consensus; shared parent disagrees -> null
    expect(lookupDirectoryConsensus(root, ['repo', 'pkg-a', 'src', 'nested'])).toBe(1);
    expect(lookupDirectoryConsensus(root, ['repo', 'pkg-b'])).toBe(2);
    expect(lookupDirectoryConsensus(root, ['repo', 'pkg-c'])).toBeNull();
    expect(root.candidateCount).toBe(2);
  });

  it('preserves consensus when multiple entries satisfy custom equality', () => {
    const root = createDirectoryConsensusNode<readonly string[]>();
    const sameList = (a: readonly string[], b: readonly string[]) =>
      a.length === b.length && a.every((v, i) => v === b[i]);

    addDirectoryConsensus(root, ['repo', 'mod', 'a'], ['/inc'], sameList);
    addDirectoryConsensus(root, ['repo', 'mod', 'b'], ['/inc'], sameList);
    expect(lookupDirectoryConsensus(root, ['repo', 'mod', 'c'])).toEqual(['/inc']);

    addDirectoryConsensus(root, ['repo', 'mod', 'd'], ['/other'], sameList);
    expect(lookupDirectoryConsensus(root, ['repo', 'mod', 'c'])).toBeNull();
    expect(lookupDirectoryConsensus(root, ['repo', 'mod', 'a'])).toEqual(['/inc']);
  });
});
