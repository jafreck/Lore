import { describe, expect, it } from 'vitest';
import {
  findDuplicateSupplement,
  planLspSupplementation,
  stableMatchSymbols,
  type ExistingSupplementSymbol,
  type IncomingSupplementSymbol,
  type LspPlanningFileState,
} from '../../src/indexer/providers/lsp-planning.js';

function symbol(
  kind: string,
  startLine: number,
  endLine: number,
): LspPlanningFileState['symbols'][number] {
  return { kind, range: { startLine, endLine } };
}

function existing(overrides: Partial<ExistingSupplementSymbol>): ExistingSupplementSymbol {
  return {
    id: 1,
    parentId: null,
    path: '/repo/a.cpp',
    name: 'run',
    kind: 'function',
    parentChain: [],
    signature: 'void run()',
    range: { startLine: 1, startCharacter: 0, endLine: 1, endCharacter: 10 },
    selectionLine: 1,
    selectionCharacter: 5,
    ...overrides,
  };
}

function incoming(overrides: Partial<IncomingSupplementSymbol>): IncomingSupplementSymbol {
  return {
    index: 0,
    parentIndex: null,
    path: '/repo/a.cpp',
    name: 'run',
    kind: 'function',
    parentChain: [],
    signature: 'void run()',
    detail: 'void run()',
    docComment: null,
    documentSymbol: null,
    provenance: 'lsp',
    range: { startLine: 1, startCharacter: 0, endLine: 1, endCharacter: 10 },
    selectionLine: 1,
    selectionCharacter: 5,
    ...overrides,
  };
}

describe('planLspSupplementation', () => {
  it('selects unsourced, zero-symbol, and degenerate C files without rescanning healthy or non-C SCIP files', () => {
    const files = [
      { path: '/repo/healthy.cpp', language: 'cpp' },
      { path: '/repo/empty.h', language: 'c' },
      { path: '/repo/degenerate.c', language: 'c' },
      { path: '/repo/covered.ts', language: 'typescript' },
      { path: '/repo/fallback.py', language: 'python' },
    ];
    const states = new Map<string, LspPlanningFileState>([
      ['/repo/healthy.cpp', { symbols: [symbol('function', 1, 8)] }],
      ['/repo/empty.h', { symbols: [] }],
      ['/repo/degenerate.c', { symbols: [symbol('function', 4, 4)] }],
      ['/repo/covered.ts', { symbols: [symbol('function', 2, 2)] }],
      ['/repo/fallback.py', { symbols: [] }],
    ]);
    const sourced = new Set(files.slice(0, 4).map((file) => file.path));
    const plan = planLspSupplementation(files, states, sourced, {
      maxFiles: 20,
      fileConcurrency: 3,
      strict: false,
    });

    expect(plan.files.map((file) => [file.path, file.reasons])).toEqual([
      ['/repo/fallback.py', ['unsourced']],
      ['/repo/empty.h', ['zero-symbols']],
      ['/repo/degenerate.c', ['degenerate-spans']],
    ]);
    expect(plan.skippedScipFiles).toBe(1);
    expect(plan.complete).toBe(true);
  });

  it('caps deterministically and reports an incomplete plan', () => {
    const files = [
      { path: '/repo/b.py', language: 'python' },
      { path: '/repo/a.py', language: 'python' },
    ];
    const states = new Map<string, LspPlanningFileState>(files.map(file => [file.path, { symbols: [] }]));

    const plan = planLspSupplementation(files, states, new Set(), {
      maxFiles: 1,
      fileConcurrency: 2,
      strict: false,
    });

    expect(plan.files.map((file) => file.path)).toEqual(['/repo/a.py']);
    expect(plan.skippedByCap).toBe(1);
    expect(plan.complete).toBe(false);
  });

});

describe('stableMatchSymbols', () => {
  it('matches C++ overloads by exact character and signature independent of input order', () => {
    const current = [
      existing({ id: 10, signature: 'void run(int)', selectionLine: 7, selectionCharacter: 5 }),
      existing({ id: 11, signature: 'void run(double)', selectionLine: 7, selectionCharacter: 24 }),
    ];
    const proposed = [
      incoming({ index: 0, signature: 'void run(double)', selectionLine: 7, selectionCharacter: 24 }),
      incoming({ index: 1, signature: 'void run(int)', selectionLine: 7, selectionCharacter: 5 }),
    ];

    expect([...stableMatchSymbols(current, proposed).matches]).toEqual([[0, 11], [1, 10]]);
  });

  it('uses the parent chain to separate nested same-name methods', () => {
    const current = [
      existing({ id: 20, kind: 'method', parentId: 2, parentChain: ['class:Alpha'] }),
      existing({ id: 21, kind: 'method', parentId: 3, parentChain: ['class:Beta'] }),
    ];
    const proposed = [
      incoming({ index: 0, kind: 'method', parentIndex: 1, parentChain: ['class:Beta'] }),
      incoming({ index: 1, kind: 'method', parentIndex: 0, parentChain: ['class:Alpha'] }),
    ];

    expect([...stableMatchSymbols(current, proposed).matches]).toEqual([[0, 21], [1, 20]]);
  });

  it('does not guess between colliding overloads without a signature or exact character', () => {
    const current = [
      existing({
        id: 30, signature: null, selectionCharacter: null,
        range: { startLine: 1, startCharacter: null, endLine: 1, endCharacter: 10 },
      }),
      existing({
        id: 31, signature: null, selectionCharacter: null,
        range: { startLine: 1, startCharacter: null, endLine: 1, endCharacter: 10 },
      }),
    ];
    const proposed = [incoming({ signature: null, selectionCharacter: 6 })];
    const result = stableMatchSymbols(current, proposed);

    expect(result.matches.size).toBe(0);
    expect(result.ambiguousIncoming).toEqual([0]);
  });

  it('uses exact start characters when legacy selection coordinates are absent', () => {
    const current = [
      existing({
        id: 32, signature: null, selectionLine: null, selectionCharacter: null,
        range: { startLine: 7, startCharacter: 0, endLine: 7, endCharacter: 15 },
      }),
      existing({
        id: 33, signature: null, selectionLine: null, selectionCharacter: null,
        range: { startLine: 7, startCharacter: 20, endLine: 7, endCharacter: 40 },
      }),
    ];
    const proposed = [incoming({
      signature: null,
      selectionLine: 7,
      selectionCharacter: 25,
      range: { startLine: 7, startCharacter: 20, endLine: 7, endCharacter: 40 },
    })];
    expect([...stableMatchSymbols(current, proposed).matches]).toEqual([[0, 33]]);
  });
});

describe('findDuplicateSupplement', () => {
  it('detects same-kind, same-parent overlapping symbols', () => {
    const current = existing({ id: 40, parentId: 7, selectionLine: null, selectionCharacter: null });
    const proposed = incoming({ parentIndex: 1, selectionLine: null, selectionCharacter: null });
    expect(findDuplicateSupplement(proposed, 7, [current])?.id).toBe(40);
  });

  it('preserves overloads with distinct selection points', () => {
    const current = existing({ id: 41, parentId: 7, selectionCharacter: 5 });
    const proposed = incoming({ parentIndex: 1, selectionCharacter: 20 });
    expect(findDuplicateSupplement(proposed, 7, [current])).toBeUndefined();
  });

  it('conservatively deduplicates overlapping legacy rows without selection points', () => {
    const current = existing({
      id: 42,
      parentId: 7,
      signature: 'void run(int)',
      selectionLine: null,
      selectionCharacter: null,
    });
    const proposed = incoming({
      parentIndex: 1,
      signature: 'void run(double)',
      selectionLine: 1,
      selectionCharacter: 20,
    });
    expect(findDuplicateSupplement(proposed, 7, [current])?.id).toBe(42);
  });
});
