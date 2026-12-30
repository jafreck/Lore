import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createFreshDb, setMeta, type Database } from '../src/db/schema.js';
import {
  CommunityNotFoundError,
  LoreIndex,
  indexCodebase,
  openLore,
} from '../src/index.js';
import { rebuildCommunities } from '../src/indexer/communities.js';
import { createLoreMcpServer } from '../src/mcp.js';
import { SymbolRole, buildScipBuffer } from './helpers/scip-fixture.js';

const COMMUNITY_ID_RE = /^c-[0-9a-f]{16}$/;
const GOLDEN_DIR = resolve(import.meta.dirname, 'fixtures', 'golden');

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(join(tmpdir(), 'lore-comm-test-'));
  tempDirs.push(dir);
  return fs.realpathSync(dir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface FixtureFile {
  path: string;
  lines: number;
  language?: string;
}

interface FixtureSymbol {
  id: string;
  file: string;
  name: string;
  kind?: string;
  parentId?: string | null;
  startLine: number;
  endLine: number;
  signature?: string | null;
  exported?: boolean;
}

interface FixtureEdge {
  from: string | null;
  fromFile: string;
  to: string;
  kind?: string;
}

interface FixtureImport {
  from: string;
  to: string;
}

function buildGraphDb(spec: {
  files: FixtureFile[];
  symbols?: FixtureSymbol[];
  edges?: FixtureEdge[];
  imports?: FixtureImport[];
}): { db: Database.Database; lore: LoreIndex } {
  const db = createFreshDb(':memory:');
  setMeta(db, 'root_dir', '/repo');
  setMeta(db, 'indexed_at', '2026-01-01T00:00:00.000Z');
  const insertFile = db.prepare(`
    INSERT INTO files (path, language, hash, mtime_ms, size_bytes, line_count, source, scip_indexed)
    VALUES (?, ?, ?, 1000, ?, ?, ?, 1)
  `);
  const insertSym = db.prepare(`
    INSERT INTO symbols (
      id, scip_id, file_path, name, qualified_name, tokens, kind, parent_id,
      start_line, start_col, end_line, end_col, selection_line, selection_col,
      signature, documentation, is_exported
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 1, ?, 1, ?, NULL, ?)
  `);
  const insertEdge = db.prepare(`
    INSERT INTO edges (kind, source_id, source_file, target_id, target_name, target_scip_id, line, col, roles)
    VALUES (?, ?, ?, ?, ?, NULL, 1, 1, 0)
  `);
  const insertImport = db.prepare(`
    INSERT INTO file_imports (source_file, target_file, raw_specifier, external_package, line)
    VALUES (?, ?, ?, NULL, 1)
  `);

  db.transaction(() => {
    for (const f of spec.files) {
      const src = Array.from({ length: f.lines }, (_, i) => `line ${i + 1}`).join('\n');
      insertFile.run(f.path, f.language ?? 'typescript', `h-${f.path}`, src.length, f.lines, src);
    }
    for (const s of spec.symbols ?? []) {
      insertSym.run(
        s.id,
        `scip:${s.id}`,
        s.file,
        s.name,
        s.name,
        s.name.toLowerCase(),
        s.kind ?? 'function',
        s.parentId ?? null,
        s.startLine,
        s.endLine,
        s.startLine,
        s.signature ?? null,
        s.exported === false ? 0 : 1,
      );
    }
    for (const e of spec.edges ?? []) {
      insertEdge.run(e.kind ?? 'call', e.from, e.fromFile, e.to, e.to);
    }
    for (const imp of spec.imports ?? []) {
      insertImport.run(imp.from, imp.to, imp.to);
    }
  })();

  rebuildCommunities(db);
  return { db, lore: new LoreIndex(db) };
}

function addCliqueEdges(
  edges: FixtureEdge[],
  nodes: Array<{ id: string; file: string }>,
  weight = 1,
): void {
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      for (let k = 0; k < weight; k++) {
        edges.push({ from: nodes[i]!.id, fromFile: nodes[i]!.file, to: nodes[j]!.id });
        edges.push({ from: nodes[j]!.id, fromFile: nodes[j]!.file, to: nodes[i]!.id });
      }
    }
  }
}

describe('hierarchical symbol communities', () => {
  it('handles an empty database cleanly', () => {
    const { lore } = buildGraphDb({ files: [] });
    try {
      const graph = lore.communityGraph();
      expect(graph.nodes).toEqual([]);
      expect(graph.edges).toEqual([]);
      expect(graph.scope).toEqual([]);
      expect(graph.totals).toEqual({ nodes: 0, edges: 0, files: 0, symbols: 0, lines: 0 });
      expect(lore.status().communities).toBe(0);
      expect(() => lore.resolveCommunity('c-0000000000000000')).toThrow(CommunityNotFoundError);
      expect(() => lore.communityGraph({ parentId: 'c-0000000000000000' })).toThrow(CommunityNotFoundError);
    } finally {
      lore.close();
    }
  });

  it('clusters flat directories by call graph rather than directory buckets', () => {
    const files: FixtureFile[] = [];
    const symbols: FixtureSymbol[] = [];
    const edges: FixtureEdge[] = [];

    const groups = ['auth', 'billing', 'search'];
    for (const g of groups) {
      const groupNodes: Array<{ id: string; file: string }> = [];
      for (let i = 1; i <= 4; i++) {
        const file = `src/${g}_${i}.ts`;
        const id = `${g}_${i}`;
        files.push({ path: file, lines: 40 });
        symbols.push({ id, file, name: `${g}Fn${i}`, startLine: 1, endLine: 40 });
        groupNodes.push({ id, file });
      }
      addCliqueEdges(edges, groupNodes, 2);
    }

    const { lore } = buildGraphDb({ files, symbols, edges });
    try {
      const root = lore.communityGraph();
      expect(root.nodes).toHaveLength(3);
      expect(root.totals.files).toBe(12);
      expect(root.totals.symbols).toBe(12);
      expect(root.totals.lines).toBe(480);

      for (const node of root.nodes) {
        expect(node.id).toMatch(COMMUNITY_ID_RE);
        expect(node.level).toBe(0);
        const resolved = lore.resolveCommunity(node.id);
        expect(resolved.kind).toBe(node.kind);
        expect(resolved.hubSymbols).toEqual(node.hubSymbols);
        expect(resolved.sampleFiles).toEqual(node.sampleFiles);
        expect(resolved.wholeFiles).toHaveLength(4);
        expect(resolved.partialFiles).toEqual([]);
        const prefixes = new Set(resolved.wholeFiles.map((f) => f.replace(/^src\/([a-z]+)_\d+\.ts$/, '$1')));
        expect(prefixes.size).toBe(1);
      }
    } finally {
      lore.close();
    }
  });

  it('resists utility hub gravity wells when unrelated domains repeatedly call a shared logger', () => {
    const files: FixtureFile[] = [
      { path: 'src/logger.ts', lines: 30 },
    ];
    const symbols: FixtureSymbol[] = [
      { id: 'log_info', file: 'src/logger.ts', name: 'logInfo', startLine: 1, endLine: 30 },
    ];
    const edges: FixtureEdge[] = [];

    for (const domain of ['auth', 'billing', 'search']) {
      const members: Array<{ id: string; file: string }> = [];
      for (let i = 1; i <= 4; i++) {
        const file = `src/${domain}_${i}.ts`;
        const id = `${domain}_${i}`;
        files.push({ path: file, lines: 25 });
        symbols.push({ id, file, name: `${domain}Op${i}`, startLine: 1, endLine: 25 });
        members.push({ id, file });
        // Every domain function logs 5 times via the shared utility hub
        for (let k = 0; k < 5; k++) {
          edges.push({ from: id, fromFile: file, to: 'log_info', kind: 'call' });
        }
      }
      addCliqueEdges(edges, members, 1);
    }

    const { lore } = buildGraphDb({ files, symbols, edges });
    try {
      const root = lore.communityGraph();
      // The 3 domains must remain separated rather than collapsing into a single mega-community
      expect(root.nodes.length).toBeGreaterThanOrEqual(3);
      const resolvedGroups = root.nodes.map((n) => lore.resolveCommunity(n.id).wholeFiles);
      for (const domain of ['auth', 'billing', 'search']) {
        const domainGroup = resolvedGroups.find((g) => g.includes(`src/${domain}_1.ts`));
        expect(domainGroup).toBeDefined();
        expect(domainGroup).toContain(`src/${domain}_2.ts`);
        expect(domainGroup).toContain(`src/${domain}_3.ts`);
        expect(domainGroup).toContain(`src/${domain}_4.ts`);
        for (const other of ['auth', 'billing', 'search']) {
          if (other !== domain) {
            expect(domainGroup).not.toContain(`src/${other}_1.ts`);
          }
        }
      }
    } finally {
      lore.close();
    }
  });

  it('groups C-style include/ headers together with their src/ implementations', () => {
    const files: FixtureFile[] = [
      { path: 'include/tar.h', lines: 30, language: 'c' },
      { path: 'src/tar.c', lines: 120, language: 'c' },
      { path: 'include/zip.h', lines: 25, language: 'c' },
      { path: 'src/zip.c', lines: 110, language: 'c' },
    ];
    const symbols: FixtureSymbol[] = [
      { id: 'tar_hdr', file: 'include/tar.h', name: 'TarHeader', kind: 'struct', startLine: 1, endLine: 20 },
      { id: 'tar_read', file: 'src/tar.c', name: 'tar_read', startLine: 1, endLine: 60 },
      { id: 'tar_write', file: 'src/tar.c', name: 'tar_write', startLine: 61, endLine: 120 },
      { id: 'zip_hdr', file: 'include/zip.h', name: 'ZipEntry', kind: 'struct', startLine: 1, endLine: 20 },
      { id: 'zip_read', file: 'src/zip.c', name: 'zip_read', startLine: 1, endLine: 55 },
      { id: 'zip_write', file: 'src/zip.c', name: 'zip_write', startLine: 56, endLine: 110 },
    ];
    const edges: FixtureEdge[] = [
      { from: 'tar_read', fromFile: 'src/tar.c', to: 'tar_hdr', kind: 'type_ref' },
      { from: 'tar_write', fromFile: 'src/tar.c', to: 'tar_hdr', kind: 'type_ref' },
      { from: 'tar_write', fromFile: 'src/tar.c', to: 'tar_read', kind: 'call' },
      { from: 'zip_read', fromFile: 'src/zip.c', to: 'zip_hdr', kind: 'type_ref' },
      { from: 'zip_write', fromFile: 'src/zip.c', to: 'zip_hdr', kind: 'type_ref' },
      { from: 'zip_write', fromFile: 'src/zip.c', to: 'zip_read', kind: 'call' },
    ];

    const { lore } = buildGraphDb({ files, symbols, edges });
    try {
      const root = lore.communityGraph();
      expect(root.nodes).toHaveLength(2);
      const fileSets = root.nodes.map((n) => lore.resolveCommunity(n.id).wholeFiles.sort());
      expect(fileSets).toContainEqual(['include/tar.h', 'src/tar.c']);
      expect(fileSets).toContainEqual(['include/zip.h', 'src/zip.c']);
      expect(root.nodes.map((n) => n.label).sort()).toEqual(['tar', 'zip']);
    } finally {
      lore.close();
    }
  });

  it('splits mega-files at symbol granularity, rolls up child-symbol edges, preserves disjoint ranges, and keeps totalLines additive', () => {
    const files: FixtureFile[] = [{ path: 'src/god.ts', lines: 200 }];
    const symbols: FixtureSymbol[] = [
      { id: 'OrderSvc', file: 'src/god.ts', name: 'OrderService', kind: 'class', startLine: 1, endLine: 50, signature: 'class OrderService' },
      { id: 'OrderSvc.run', file: 'src/god.ts', name: 'run', kind: 'method', parentId: 'OrderSvc', startLine: 10, endLine: 30 },
      { id: 'parseOrder', file: 'src/god.ts', name: 'parseOrder', startLine: 51, endLine: 90, signature: 'function parseOrder()' },
      { id: 'orderConst', file: 'src/god.ts', name: 'ORDER_LIMIT', kind: 'constant', startLine: 92, endLine: 95 },
      { id: 'AuthSvc', file: 'src/god.ts', name: 'AuthService', kind: 'class', startLine: 110, endLine: 155, signature: 'class AuthService' },
      { id: 'AuthSvc.check', file: 'src/god.ts', name: 'check', kind: 'method', parentId: 'AuthSvc', startLine: 120, endLine: 145 },
      { id: 'hashPass', file: 'src/god.ts', name: 'hashPass', startLine: 160, endLine: 200, signature: 'function hashPass()' },
    ];
    const edges: FixtureEdge[] = [
      { from: 'OrderSvc.run', fromFile: 'src/god.ts', to: 'parseOrder' },
      { from: 'parseOrder', fromFile: 'src/god.ts', to: 'OrderSvc' },
      { from: 'AuthSvc.check', fromFile: 'src/god.ts', to: 'hashPass' },
      { from: 'hashPass', fromFile: 'src/god.ts', to: 'AuthSvc' },
    ];

    const { lore } = buildGraphDb({ files, symbols, edges });
    try {
      const root = lore.communityGraph();
      expect(root.nodes).toHaveLength(2);
      expect(root.totals.files).toBe(1);
      expect(root.totals.symbols).toBe(5);
      expect(root.totals.lines).toBe(root.nodes.reduce((sum, n) => sum + n.totalLines, 0));

      const resolved = root.nodes.map((n) => lore.resolveCommunity(n.id));
      for (const n of root.nodes) {
        expect(n.kind).toBe('symbol_slice');
        expect(n.fileCount).toBe(1);
      }

      const symSets = resolved.map((r) => r.symbols.map((s) => s.id).sort());
      expect(symSets).toContainEqual(['OrderSvc', 'orderConst', 'parseOrder']);
      expect(symSets).toContainEqual(['AuthSvc', 'hashPass']);

      for (const r of resolved) {
        expect(r.wholeFiles).toEqual([]);
        expect(r.partialFiles).toHaveLength(1);
        expect(r.partialFiles[0]!.filePath).toBe('src/god.ts');
        expect(r.partialFiles[0]!.ranges.length).toBeGreaterThanOrEqual(1);
        expect(r.symbols.every((s) => s.filePath === 'src/god.ts')).toBe(true);
      }

      const allRanges = resolved.flatMap((r) => r.partialFiles[0]!.ranges).sort((a, b) => a.start - b.start);
      for (let i = 1; i < allRanges.length; i++) {
        expect(allRanges[i]!.start).toBeGreaterThan(allRanges[i - 1]!.end);
      }
    } finally {
      lore.close();
    }
  });

  it('preserves module-level (source_id IS NULL) edges in multi-symbol files and file_imports into degree-0-first files', () => {
    const files: FixtureFile[] = [
      { path: 'src/entry.ts', lines: 30 },
      { path: 'src/service.ts', lines: 60 },
      { path: 'src/barrel.ts', lines: 5 },
      { path: 'src/other.ts', lines: 20 },
    ];
    const symbols: FixtureSymbol[] = [
      // Multi-symbol entry file with module-level (source_id = null) call into service.ts
      { id: 'entryHelperA', file: 'src/entry.ts', name: 'entryHelperA', startLine: 1, endLine: 10 },
      { id: 'entryHelperB', file: 'src/entry.ts', name: 'entryHelperB', startLine: 11, endLine: 20 },
      // Multi-symbol target file whose FIRST symbol is degree-0 (deferred) while second is connected
      { id: 'svcConst', file: 'src/service.ts', name: 'SVC_VERSION', kind: 'constant', startLine: 1, endLine: 3 },
      { id: 'svcRun', file: 'src/service.ts', name: 'svcRun', startLine: 10, endLine: 50 },
      { id: 'otherFn', file: 'src/other.ts', name: 'otherFn', startLine: 1, endLine: 20 },
    ];
    const edges: FixtureEdge[] = [
      { from: null, fromFile: 'src/entry.ts', to: 'svcRun', kind: 'call' },
    ];
    const imports: FixtureImport[] = [
      // Zero-symbol barrel imports service.ts (whose first symbol svcConst has degree 0)
      { from: 'src/barrel.ts', to: 'src/service.ts' },
    ];

    const { lore } = buildGraphDb({ files, symbols, edges, imports });
    try {
      const root = lore.communityGraph();
      const groupWithSvc = root.nodes
        .map((n) => lore.resolveCommunity(n.id).wholeFiles)
        .find((fsList) => fsList.includes('src/service.ts'));
      expect(groupWithSvc).toBeDefined();
      expect(groupWithSvc).toContain('src/entry.ts');
      expect(groupWithSvc).toContain('src/barrel.ts');
      expect(groupWithSvc).not.toContain('src/other.ts');
    } finally {
      lore.close();
    }
  });

  it('builds a multi-level hierarchy (depth >= 2) with bottom-up leaf levels, breadcrumbs, additive lines, and caps', () => {
    const files: FixtureFile[] = [
      // Standalone disconnected leaf to verify unbalanced tree keeps leaf level === 0
      { path: 'standalone/alone.ts', lines: 15 },
    ];
    const symbols: FixtureSymbol[] = [
      { id: 'alone_fn', file: 'standalone/alone.ts', name: 'aloneFn', startLine: 1, endLine: 15 },
    ];
    const edges: FixtureEdge[] = [];

    for (let domain = 0; domain < 3; domain++) {
      const subReps: Array<{ id: string; file: string }> = [];
      for (let sub = 0; sub < 3; sub++) {
        const leafReps: Array<{ id: string; file: string }> = [];
        for (let leaf = 0; leaf < 3; leaf++) {
          const clique: Array<{ id: string; file: string }> = [];
          for (let k = 0; k < 4; k++) {
            const file = `d${domain}/s${sub}/l${leaf}/f${k}.ts`;
            const id = `d${domain}_s${sub}_l${leaf}_f${k}`;
            files.push({ path: file, lines: 20 });
            symbols.push({ id, file, name: `fn_${id}`, startLine: 1, endLine: 20, signature: `function fn_${id}()` });
            clique.push({ id, file });
          }
          addCliqueEdges(edges, clique, 6);
          leafReps.push(clique[0]!);
        }
        addCliqueEdges(edges, leafReps, 2);
        subReps.push(leafReps[0]!);
      }
      addCliqueEdges(edges, subReps, 1);
    }
    edges.push({ from: 'd0_s0_l0_f0', fromFile: 'd0/s0/l0/f0.ts', to: 'd1_s0_l0_f0' });
    edges.push({ from: 'd1_s0_l0_f0', fromFile: 'd1/s0/l0/f0.ts', to: 'd0_s0_l0_f0' });

    const { lore } = buildGraphDb({ files, symbols, edges });
    try {
      const root = lore.communityGraph();
      expect(root.level).toBeGreaterThanOrEqual(2);
      expect(root.scope).toEqual([]);
      expect(root.totals.files).toBe(files.length);
      expect(root.totals.symbols).toBe(symbols.length);
      expect(root.totals.lines).toBe(root.nodes.reduce((sum, n) => sum + n.totalLines, 0));

      // Unbalanced leaf root MUST have level === 0 (never inherited from maxTreeDepth)
      const aloneRoot = root.nodes.find((n) => !n.canDrillDown && n.sampleFiles.includes('standalone/alone.ts'));
      expect(aloneRoot).toBeDefined();
      expect(aloneRoot!.level).toBe(0);

      const drillableRoot = root.nodes.find((n) => n.canDrillDown && n.level >= 2);
      expect(drillableRoot).toBeDefined();

      const depth1 = lore.communityGraph({ parentId: drillableRoot!.id });
      expect(depth1.parentId).toBe(drillableRoot!.id);
      expect(depth1.scope).toEqual([{ id: drillableRoot!.id, label: drillableRoot!.label }]);
      expect(depth1.nodes.length).toBeGreaterThanOrEqual(2);
      expect(depth1.totals.lines).toBe(drillableRoot!.totalLines);
      expect(depth1.nodes.reduce((sum, n) => sum + n.totalLines, 0)).toBe(drillableRoot!.totalLines);

      const drillableMid = depth1.nodes.find((n) => n.canDrillDown);
      expect(drillableMid).toBeDefined();

      const depth2 = lore.communityGraph({ parentId: drillableMid!.id });
      expect(depth2.scope).toEqual([
        { id: drillableRoot!.id, label: drillableRoot!.label },
        { id: drillableMid!.id, label: drillableMid!.label },
      ]);
      expect(depth2.nodes.length).toBeGreaterThanOrEqual(2);
      for (const leaf of depth2.nodes) {
        if (!leaf.canDrillDown) expect(leaf.level).toBe(0);
      }

      const rootResolved = lore.resolveCommunity(drillableRoot!.id);
      const childResolvedFiles = new Set<string>();
      for (const child of depth1.nodes) {
        const cr = lore.resolveCommunity(child.id);
        for (const f of cr.wholeFiles) childResolvedFiles.add(f);
        for (const pf of cr.partialFiles) childResolvedFiles.add(pf.filePath);
      }
      expect(childResolvedFiles.size).toBe(rootResolved.wholeFiles.length + rootResolved.partialFiles.length);

      const capped = lore.communityGraph({ maxNodes: 1, maxEdges: 0 });
      expect(capped.nodes).toHaveLength(1);
      expect(capped.truncatedNodes).toBe(root.nodes.length > 1);
      expect(capped.edges).toEqual([]);
    } finally {
      lore.close();
    }
  });

  it('accounts for 100% of indexed files including zero-symbol files and caps wide disconnected graphs by dominant directory', () => {
    const files: FixtureFile[] = [];
    const symbols: FixtureSymbol[] = [];
    const imports: FixtureImport[] = [];

    for (let i = 0; i < 30; i++) {
      const dir = i < 15 ? 'pkg_a' : 'pkg_b';
      files.push({ path: `${dir}/empty_${i}.ts`, lines: 10 });
    }
    files.push({ path: 'pkg_a/real.ts', lines: 25 });
    symbols.push({ id: 'realFn', file: 'pkg_a/real.ts', name: 'realFn', startLine: 1, endLine: 25 });
    imports.push({ from: 'pkg_a/empty_0.ts', to: 'pkg_a/real.ts' });

    const { lore } = buildGraphDb({ files, symbols, imports });
    try {
      const root = lore.communityGraph();
      expect(root.nodes.length).toBeLessThanOrEqual(24);
      expect(root.totals.files).toBe(31);

      const seenFiles = new Set<string>();
      for (const node of root.nodes) {
        const resolved = lore.resolveCommunity(node.id);
        for (const f of resolved.wholeFiles) seenFiles.add(f);
        for (const pf of resolved.partialFiles) seenFiles.add(pf.filePath);
      }
      expect(seenFiles.size).toBe(31);
      expect(seenFiles.has('pkg_a/empty_0.ts')).toBe(true);
      expect(seenFiles.has('pkg_b/empty_29.ts')).toBe(true);
    } finally {
      lore.close();
    }
  });

  it('produces deterministic IDs on golden SCIP fixtures and supports 7-tool MCP (lore_communities + lore_inspect)', async () => {
    const tmp = makeTmpDir();
    const polyglotRoot = join(GOLDEN_DIR, 'polyglot-demo');
    const dbA = join(tmp, 'polyglot-a.db');
    const dbB = join(tmp, 'polyglot-b.db');
    const scipFiles = [
      join(polyglotRoot, 'go', 'index.scip'),
      join(polyglotRoot, 'ts', 'index.scip'),
    ];

    const resA = await indexCodebase({ rootDir: polyglotRoot, dbPath: dbA, scipFiles, runIndexers: false });
    const resB = await indexCodebase({ rootDir: polyglotRoot, dbPath: dbB, scipFiles, runIndexers: false });
    expect(resA.communities).toBeGreaterThan(0);
    expect(resA.communities).toBe(resB.communities);

    const loreA = openLore(dbA);
    const loreB = openLore(dbB);
    const server = createLoreMcpServer(loreA);
    const client = new Client({ name: 'comm-mcp-test', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      expect(loreA.status().communities).toBe(resA.communities);
      const graphA = loreA.communityGraph();
      const graphB = loreB.communityGraph();
      expect(graphA).toEqual(graphB);
      expect(graphA.totals.files).toBe(resA.files);

      // Verify 100% file coverage across communities on a real golden SCIP repo
      const coveredFiles = new Set<string>();
      for (const node of graphA.nodes) {
        const r = loreA.resolveCommunity(node.id);
        for (const f of r.wholeFiles) coveredFiles.add(f);
        for (const pf of r.partialFiles) coveredFiles.add(pf.filePath);
      }
      expect(coveredFiles.size).toBe(resA.files);

      // MCP lore_communities at root matches communityGraph()
      const mcpRoot = JSON.parse(
        ((await client.callTool({ name: 'lore_communities', arguments: {} })) as { content: Array<{ text: string }> }).content[0]!.text,
      ) as typeof graphA;
      expect(mcpRoot).toEqual(graphA);

      // MCP lore_communities drilling into a leaf auto-resolves members (no empty graph dead-end)
      const leafNode = graphA.nodes.find((n) => !n.canDrillDown)!;
      expect(leafNode).toBeDefined();
      const mcpLeaf = JSON.parse(
        ((await client.callTool({ name: 'lore_communities', arguments: { parent_id: leafNode.id } })) as { content: Array<{ text: string }> }).content[0]!.text,
      );
      expect(mcpLeaf).toEqual(loreA.resolveCommunity(leafNode.id));

      // MCP lore_inspect({ community_id }) resolves any community ID
      const mcpInspected = JSON.parse(
        ((await client.callTool({ name: 'lore_inspect', arguments: { community_id: leafNode.id } })) as { content: Array<{ text: string }> }).content[0]!.text,
      );
      expect(mcpInspected).toEqual(loreA.resolveCommunity(leafNode.id));

      // Missing community ID returns structured COMMUNITY_NOT_FOUND error
      const missing = await client.callTool({
        name: 'lore_inspect',
        arguments: { community_id: 'c-deadbeef00000000' },
      });
      expect(missing.isError).toBe(true);
      const missingPayload = JSON.parse(
        (missing as { content: Array<{ text: string }> }).content[0]!.text,
      ) as { error: string };
      expect(missingPayload.error).toBe('COMMUNITY_NOT_FOUND');

      // MCP lore_inspect supports include_symbols=false and max_symbols=1
      const noSyms = JSON.parse(
        ((await client.callTool({
          name: 'lore_inspect',
          arguments: { community_id: leafNode.id, include_symbols: false },
        })) as { content: Array<{ text: string }> }).content[0]!.text,
      ) as ReturnType<LoreIndex['resolveCommunity']>;
      expect(noSyms.symbols).toEqual([]);
      expect(noSyms.truncatedSymbols).toBe(false);
      expect(noSyms.wholeFiles).toEqual(loreA.resolveCommunity(leafNode.id).wholeFiles);

      // MCP lore_inspect rejects conflicting selectors with community_id (matching CLI)
      const conflictName = await client.callTool({
        name: 'lore_inspect',
        arguments: { community_id: leafNode.id, name: 'run' },
      });
      expect(conflictName.isError).toBe(true);
      expect((conflictName as { content: Array<{ text: string }> }).content[0]!.text).toContain('Cannot combine');

      const conflictPath = await client.callTool({
        name: 'lore_inspect',
        arguments: { community_id: leafNode.id, path: 'ts/index.ts' },
      });
      expect(conflictPath.isError).toBe(true);
      expect((conflictPath as { content: Array<{ text: string }> }).content[0]!.text).toContain('Cannot combine');
    } finally {
      await client.close();
      await server.close();
      loreA.close();
      loreB.close();
    }
  });

  it('produces identical deterministic community IDs for synthetic indexCodebase with zero-symbol files', async () => {
    const root = makeTmpDir();
    fs.mkdirSync(join(root, 'src'), { recursive: true });
    fs.writeFileSync(join(root, 'tsconfig.json'), '{}');
    fs.writeFileSync(join(root, 'src/a.ts'), 'export function run() {\n  return helper();\n}\nexport function helper() {\n  return 42;\n}\n');
    fs.writeFileSync(join(root, 'src/empty.ts'), '// no symbols\n');

    const P = 'scip-typescript npm demo 1.0.0';
    const scipPath = join(root, 'index.scip');
    fs.writeFileSync(scipPath, buildScipBuffer([
      {
        relativePath: 'src/a.ts',
        language: 'typescript',
        symbols: [
          { symbol: `${P} src/\`a.ts\`/run().`, displayName: 'run', kind: 17 },
          { symbol: `${P} src/\`a.ts\`/helper().`, displayName: 'helper', kind: 17 },
        ],
        occurrences: [
          { range: [0, 16, 19], enclosingRange: [0, 0, 2, 1], symbol: `${P} src/\`a.ts\`/run().`, symbolRoles: SymbolRole.Definition },
          { range: [1, 9, 15], symbol: `${P} src/\`a.ts\`/helper().`, symbolRoles: 0 },
          { range: [3, 16, 22], enclosingRange: [3, 0, 5, 1], symbol: `${P} src/\`a.ts\`/helper().`, symbolRoles: SymbolRole.Definition },
        ],
      },
    ], { projectRoot: pathToFileURL(root).toString() }));

    const dbA = join(root, 'a.db');
    const dbB = join(root, 'b.db');
    await indexCodebase({ rootDir: root, dbPath: dbA, scipFiles: [scipPath], runIndexers: false });
    await indexCodebase({ rootDir: root, dbPath: dbB, scipFiles: [scipPath], runIndexers: false });

    const loreA = openLore(dbA);
    const loreB = openLore(dbB);
    try {
      expect(loreA.communityGraph()).toEqual(loreB.communityGraph());
      expect(loreA.communityGraph().totals.files).toBe(2);
    } finally {
      loreA.close();
      loreB.close();
    }
  });

  it('preserves cross-file parent_id methods (Go receivers / C++ out-of-line) as entities in their own files and links them to their parent type', () => {
    const files: FixtureFile[] = [
      { path: 'go/types.go', lines: 40, language: 'go' },
      { path: 'go/handlers.go', lines: 90, language: 'go' },
      { path: 'cpp/foo.h', lines: 30, language: 'cpp' },
      { path: 'cpp/foo.cpp', lines: 80, language: 'cpp' },
    ];
    const symbols: FixtureSymbol[] = [
      { id: 'Server', file: 'go/types.go', name: 'Server', kind: 'struct', startLine: 1, endLine: 25 },
      { id: 'Server.HandleA', file: 'go/handlers.go', name: 'HandleA', kind: 'method', parentId: 'Server', startLine: 1, endLine: 40 },
      { id: 'Server.HandleA.local', file: 'go/handlers.go', name: 'parseReq', kind: 'function', parentId: 'Server.HandleA', startLine: 10, endLine: 20 },
      { id: 'Server.HandleB', file: 'go/handlers.go', name: 'HandleB', kind: 'method', parentId: 'Server', startLine: 45, endLine: 85 },
      { id: 'Foo', file: 'cpp/foo.h', name: 'Foo', kind: 'class', startLine: 1, endLine: 25 },
      { id: 'Foo.bar', file: 'cpp/foo.cpp', name: 'bar', kind: 'method', parentId: 'Foo', startLine: 1, endLine: 40 },
      { id: 'Foo.baz', file: 'cpp/foo.cpp', name: 'baz', kind: 'method', parentId: 'Foo', startLine: 42, endLine: 75 },
    ];
    const edges: FixtureEdge[] = [
      // Nested child inside HandleA calls HandleB in the same file
      { from: 'Server.HandleA.local', fromFile: 'go/handlers.go', to: 'Server.HandleB', kind: 'call' },
      { from: 'Foo.baz', fromFile: 'cpp/foo.cpp', to: 'Foo.bar', kind: 'call' },
    ];

    const { db, lore } = buildGraphDb({ files, symbols, edges });
    try {
      const root = lore.communityGraph();
      expect(root.nodes).toHaveLength(2);
      // 6 top-level entities (Server, HandleA, HandleB, Foo, bar, baz); local nested symbol rolls up to HandleA
      expect(root.totals.symbols).toBe(6);

      const resolved = root.nodes.map((n) => lore.resolveCommunity(n.id));
      const goComm = resolved.find((r) => r.wholeFiles.includes('go/types.go'));
      const cppComm = resolved.find((r) => r.wholeFiles.includes('cpp/foo.h'));
      expect(goComm).toBeDefined();
      expect(cppComm).toBeDefined();
      expect(goComm!.wholeFiles.sort()).toEqual(['go/handlers.go', 'go/types.go']);
      expect(goComm!.symbols.map((s) => s.id).sort()).toEqual(['Server', 'Server.HandleA', 'Server.HandleB']);
      expect(cppComm!.wholeFiles.sort()).toEqual(['cpp/foo.cpp', 'cpp/foo.h']);
      expect(cppComm!.symbols.map((s) => s.id).sort()).toEqual(['Foo', 'Foo.bar', 'Foo.baz']);

      // Confirm handlers.go and foo.cpp have real symbol members (never zero-symbol synthetics)
      const nullMembers = db.prepare(
        "SELECT file_path FROM community_members WHERE symbol_id IS NULL",
      ).all() as Array<{ file_path: string }>;
      expect(nullMembers).toEqual([]);
    } finally {
      lore.close();
    }
  });

  it('does not let source_id IS NULL import edges hijack list[0] into a 1-line symbol_slice and deduplicates file_imports', () => {
    const files: FixtureFile[] = [
      { path: 'src/feature.ts', lines: 100 },
      { path: 'src/feature_helper.ts', lines: 60 },
      { path: 'src/logger.ts', lines: 40 },
      { path: 'src/metrics.ts', lines: 40 },
      { path: 'src/barrel.ts', lines: 10 },
    ];
    const symbols: FixtureSymbol[] = [
      // Top-of-file constant (list[0]) with NO real symbol edges
      { id: 'FEATURE_FLAG', file: 'src/feature.ts', name: 'FEATURE_FLAG', kind: 'constant', startLine: 1, endLine: 1 },
      { id: 'runFeature', file: 'src/feature.ts', name: 'runFeature', startLine: 5, endLine: 50 },
      { id: 'finishFeature', file: 'src/feature.ts', name: 'finishFeature', startLine: 55, endLine: 95 },
      { id: 'helperA', file: 'src/feature_helper.ts', name: 'helperA', startLine: 1, endLine: 30 },
      { id: 'helperB', file: 'src/feature_helper.ts', name: 'helperB', startLine: 32, endLine: 60 },
      { id: 'logInfo', file: 'src/logger.ts', name: 'logInfo', startLine: 1, endLine: 40 },
      { id: 'recordMetric', file: 'src/metrics.ts', name: 'recordMetric', startLine: 1, endLine: 40 },
    ];
    const edges: FixtureEdge[] = [
      // Strong feature clique
      { from: 'runFeature', fromFile: 'src/feature.ts', to: 'finishFeature', kind: 'call' },
      { from: 'runFeature', fromFile: 'src/feature.ts', to: 'helperA', kind: 'call' },
      { from: 'finishFeature', fromFile: 'src/feature.ts', to: 'helperB', kind: 'call' },
      { from: 'helperA', fromFile: 'src/feature_helper.ts', to: 'helperB', kind: 'call' },
      { from: 'helperB', fromFile: 'src/feature_helper.ts', to: 'runFeature', kind: 'call' },
      // Separate telemetry clique
      { from: 'logInfo', fromFile: 'src/logger.ts', to: 'recordMetric', kind: 'call' },
      { from: 'recordMetric', fromFile: 'src/metrics.ts', to: 'logInfo', kind: 'call' },
      // Repeated SCIP import edges (source_id = null, kind = 'import') from src/feature.ts to telemetry
      { from: null, fromFile: 'src/feature.ts', to: 'logInfo', kind: 'import' },
      { from: null, fromFile: 'src/feature.ts', to: 'logInfo', kind: 'import' },
      { from: null, fromFile: 'src/feature.ts', to: 'recordMetric', kind: 'import' },
      { from: null, fromFile: 'src/feature.ts', to: 'recordMetric', kind: 'import' },
    ];

    const { db, lore } = buildGraphDb({
      files,
      symbols,
      edges,
      imports: [
        // Duplicate (source_file, target_file) rows with different specifiers
        { from: 'src/barrel.ts', to: 'src/logger.ts' },
        { from: 'src/barrel.ts', to: 'src/logger.ts' },
      ],
    });
    try {
      const root = lore.communityGraph();
      const resolved = root.nodes.map((n) => lore.resolveCommunity(n.id));
      const featureComm = resolved.find((r) => r.wholeFiles.includes('src/feature.ts'));
      expect(featureComm).toBeDefined();
      expect(featureComm!.partialFiles).toEqual([]);
      expect(featureComm!.wholeFiles.sort()).toEqual(['src/feature.ts', 'src/feature_helper.ts']);
      expect(featureComm!.symbols.map((s) => s.id)).toContain('FEATURE_FLAG');
      // FEATURE_FLAG must NOT be inflated into the top hub symbol by import edges
      expect(featureComm!.hubSymbols[0]).not.toBe('FEATURE_FLAG');

      // Verify idx_community_members_symbol exists in schema
      const idx = db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_community_members_symbol'",
      ).get() as { name: string } | undefined;
      expect(idx?.name).toBe('idx_community_members_symbol');
    } finally {
      lore.close();
    }
  });

  it('assigns deferred degree-0 symbols strictly to nearest fixed connected anchor without cascading mid-loop', () => {
    const files: FixtureFile[] = [
      { path: 'src/split.ts', lines: 200 },
      { path: 'src/a1.ts', lines: 30 },
      { path: 'src/a2.ts', lines: 30 },
      { path: 'src/b1.ts', lines: 30 },
      { path: 'src/b2.ts', lines: 30 },
    ];
    const symbols: FixtureSymbol[] = [
      { id: 'topAnchor', file: 'src/split.ts', name: 'topAnchor', startLine: 1, endLine: 10 },
      { id: 'd1', file: 'src/split.ts', name: 'D1', kind: 'constant', startLine: 30, endLine: 32 },
      { id: 'd2', file: 'src/split.ts', name: 'D2', kind: 'constant', startLine: 70, endLine: 72 },
      { id: 'd3', file: 'src/split.ts', name: 'D3', kind: 'constant', startLine: 110, endLine: 112 },
      { id: 'd4', file: 'src/split.ts', name: 'D4', kind: 'constant', startLine: 140, endLine: 142 },
      { id: 'd5', file: 'src/split.ts', name: 'D5', kind: 'constant', startLine: 162, endLine: 164 },
      { id: 'botAnchor', file: 'src/split.ts', name: 'botAnchor', startLine: 190, endLine: 200 },
      { id: 'a1', file: 'src/a1.ts', name: 'a1', startLine: 1, endLine: 30 },
      { id: 'a2', file: 'src/a2.ts', name: 'a2', startLine: 1, endLine: 30 },
      { id: 'b1', file: 'src/b1.ts', name: 'b1', startLine: 1, endLine: 30 },
      { id: 'b2', file: 'src/b2.ts', name: 'b2', startLine: 1, endLine: 30 },
    ];
    const edges: FixtureEdge[] = [];
    addCliqueEdges(edges, [
      { id: 'topAnchor', file: 'src/split.ts' },
      { id: 'a1', file: 'src/a1.ts' },
      { id: 'a2', file: 'src/a2.ts' },
    ], 2);
    addCliqueEdges(edges, [
      { id: 'botAnchor', file: 'src/split.ts' },
      { id: 'b1', file: 'src/b1.ts' },
      { id: 'b2', file: 'src/b2.ts' },
    ], 2);

    const { lore } = buildGraphDb({ files, symbols, edges });
    try {
      const root = lore.communityGraph();
      expect(root.nodes).toHaveLength(2);
      const resolved = root.nodes.map((n) => lore.resolveCommunity(n.id));
      const topComm = resolved.find((r) => r.symbols.some((s) => s.id === 'topAnchor'))!;
      const botComm = resolved.find((r) => r.symbols.some((s) => s.id === 'botAnchor'))!;

      const topIds = new Set(topComm.symbols.map((s) => s.id));
      const botIds = new Set(botComm.symbols.map((s) => s.id));
      // d1 (L30) and d2 (L70) are closer to topAnchor (L10) than botAnchor (L190)
      expect(topIds.has('d1')).toBe(true);
      expect(topIds.has('d2')).toBe(true);
      // d3 (L110: dist 100 vs 78), d4 (L140: dist 130 vs 48), d5 (L162: dist 152 vs 26)
      // are all strictly closer to botAnchor (L190) than topAnchor (L10)
      expect(botIds.has('d3')).toBe(true);
      expect(botIds.has('d4')).toBe(true);
      expect(botIds.has('d5')).toBe(true);
    } finally {
      lore.close();
    }
  });

  it('ascends parent directories in groupDisconnectedRoots when >24 disconnected roots occupy distinct subdirectories', () => {
    const files: FixtureFile[] = [];
    const symbols: FixtureSymbol[] = [];
    for (let i = 0; i < 15; i++) {
      files.push({ path: `pkg_a/sub_${String(i).padStart(2, '0')}/f.ts`, lines: 10 });
      symbols.push({ id: `a_${i}`, file: `pkg_a/sub_${String(i).padStart(2, '0')}/f.ts`, name: `aFn${i}`, startLine: 1, endLine: 10 });
      files.push({ path: `pkg_b/sub_${String(i).padStart(2, '0')}/f.ts`, lines: 10 });
      symbols.push({ id: `b_${i}`, file: `pkg_b/sub_${String(i).padStart(2, '0')}/f.ts`, name: `bFn${i}`, startLine: 1, endLine: 10 });
    }

    const { lore } = buildGraphDb({ files, symbols });
    try {
      const root = lore.communityGraph();
      expect(root.nodes.length).toBeLessThanOrEqual(24);
      expect(root.totals.files).toBe(30);

      for (const node of root.nodes) {
        const resolved = lore.resolveCommunity(node.id);
        const topDirs = new Set(resolved.wholeFiles.map((f) => f.split('/')[0]));
        // Directory ascension must group by pkg_a and pkg_b before flat chunking across unrelated packages
        expect(topDirs.size).toBe(1);
      }
    } finally {
      lore.close();
    }
  });

  it('emits directed community_edges with exact orientation, aggregated weights, cross-level LCA placement, and truncation', () => {
    const files: FixtureFile[] = [];
    const symbols: FixtureSymbol[] = [];
    const edges: FixtureEdge[] = [];

    // 3 domains, each with 3 sub-cliques of 4 files to create depth >= 1 with known directed inter-community edges
    const rep = (d: number, s: number): { id: string; file: string } => ({
      id: `d${d}_s${s}_0`,
      file: `d${d}/s${s}/f0.ts`,
    });

    for (let d = 0; d < 3; d++) {
      for (let s = 0; s < 3; s++) {
        const clique: Array<{ id: string; file: string }> = [];
        for (let k = 0; k < 4; k++) {
          const file = `d${d}/s${s}/f${k}.ts`;
          const id = `d${d}_s${s}_${k}`;
          files.push({ path: file, lines: 20 });
          symbols.push({ id, file, name: `fn_${id}`, startLine: 1, endLine: 20 });
          clique.push({ id, file });
        }
        addCliqueEdges(edges, clique, 6);
      }
      // Directed sibling edges inside each domain (strongly binding s0, s1, s2 into one domain):
      // s0 -> s1 (weight 4 via 2 symbol pairs), s1 -> s2 (weight 3 via 2 symbol pairs), s2 -> s0 (weight 2)
      for (let k = 0; k < 2; k++) {
        edges.push({ from: `d${d}_s0_${k}`, fromFile: `d${d}/s0/f${k}.ts`, to: `d${d}_s1_${k}`, kind: 'call' });
        edges.push({ from: `d${d}_s0_${k}`, fromFile: `d${d}/s0/f${k}.ts`, to: `d${d}_s1_${k}`, kind: 'call' });
        edges.push({ from: `d${d}_s1_${k}`, fromFile: `d${d}/s1/f${k}.ts`, to: `d${d}_s2_${k}`, kind: 'call' });
        edges.push({ from: `d${d}_s2_${k}`, fromFile: `d${d}/s2/f${k}.ts`, to: `d${d}_s0_${k}`, kind: 'call' });
      }
      edges.push({ from: rep(d, 1).id, fromFile: rep(d, 1).file, to: rep(d, 2).id, kind: 'call' });
    }

    // Weak directed cross-domain edges ONLY one way:
    // d0 -> d1 (weight 3 across two calls), d1 -> d2 (weight 1)
    for (let w = 0; w < 3; w++) {
      edges.push({ from: rep(0, 0).id, fromFile: rep(0, 0).file, to: rep(1, 0).id, kind: 'reference' });
    }
    edges.push({ from: rep(1, 2).id, fromFile: rep(1, 2).file, to: rep(2, 0).id, kind: 'reference' });

    const { lore } = buildGraphDb({ files, symbols, edges });
    try {
      const root = lore.communityGraph();
      expect(root.nodes).toHaveLength(3);
      const idForDomain = (prefix: string): string => {
        const hit = root.nodes.find((n) => lore.resolveCommunity(n.id, { includeSymbols: false }).wholeFiles.some((f) => f.startsWith(`${prefix}/`)));
        expect(hit).toBeDefined();
        return hit!.id;
      };
      const d0Id = idForDomain('d0');
      const d1Id = idForDomain('d1');
      const d2Id = idForDomain('d2');

      // Positive oriented edges at root level with exact aggregated weights (sorted DESC by weight)
      expect(root.edges).toEqual([
        { from: d0Id, to: d1Id, weight: 3 },
        { from: d1Id, to: d2Id, weight: 1 },
      ]);
      expect(root.totals.edges).toBe(2);
      expect(root.truncatedEdges).toBe(false);

      // Edge truncation preserves top-weighted edge and sets truncatedEdges = true
      const trunc = lore.communityGraph({ maxEdges: 1 });
      expect(trunc.edges).toEqual([{ from: d0Id, to: d1Id, weight: 3 }]);
      expect(trunc.totals.edges).toBe(2);
      expect(trunc.truncatedEdges).toBe(true);

      // Drill into d0: sibling community_edges scoped to parentId = d0Id
      const d0Children = lore.communityGraph({ parentId: d0Id });
      expect(d0Children.nodes).toHaveLength(3);
      const childIdForSub = (subPrefix: string): string => {
        const hit = d0Children.nodes.find((n) => lore.resolveCommunity(n.id, { includeSymbols: false }).wholeFiles.some((f) => f.startsWith(subPrefix)));
        expect(hit).toBeDefined();
        return hit!.id;
      };
      const s0Id = childIdForSub('d0/s0/');
      const s1Id = childIdForSub('d0/s1/');
      const s2Id = childIdForSub('d0/s2/');
      expect(d0Children.edges).toEqual([
        { from: s0Id, to: s1Id, weight: 4 },
        { from: s1Id, to: s2Id, weight: 3 },
        { from: s2Id, to: s0Id, weight: 2 },
      ]);
    } finally {
      lore.close();
    }
  });

  it('bounds resolveCommunity.symbols with includeSymbols/maxSymbols/truncatedSymbols and clamps out-of-bounds lines', () => {
    const files: FixtureFile[] = [{ path: 'src/many.ts', lines: 50 }];
    const symbols: FixtureSymbol[] = [
      // Deliberately out-of-bounds line range to verify query clamping
      { id: 'sym_0', file: 'src/many.ts', name: 'sym0', startLine: 0, endLine: 999 },
      { id: 'sym_1', file: 'src/many.ts', name: 'sym1', startLine: 10, endLine: 20 },
      { id: 'sym_2', file: 'src/many.ts', name: 'sym2', startLine: 21, endLine: 30 },
      { id: 'sym_3', file: 'src/many.ts', name: 'sym3', startLine: 31, endLine: 40 },
    ];
    const { lore } = buildGraphDb({ files, symbols });
    try {
      const root = lore.communityGraph();
      expect(root.nodes).toHaveLength(1);
      const commId = root.nodes[0]!.id;

      const full = lore.resolveCommunity(commId);
      expect(full.symbols).toHaveLength(4);
      expect(full.truncatedSymbols).toBe(false);
      expect(full.symbols[0]!.startLine).toBe(1);
      expect(full.symbols[0]!.endLine).toBe(50);

      const capped = lore.resolveCommunity(commId, { maxSymbols: 2 });
      expect(capped.symbols).toHaveLength(2);
      expect(capped.truncatedSymbols).toBe(true);
      expect(capped.symbolCount).toBe(4);
      expect(capped.wholeFiles).toEqual(['src/many.ts']);

      const omitted = lore.resolveCommunity(commId, { includeSymbols: false });
      expect(omitted.symbols).toEqual([]);
      expect(omitted.truncatedSymbols).toBe(false);
      expect(omitted.symbolCount).toBe(4);
      expect(omitted.wholeFiles).toEqual(['src/many.ts']);

      const unbounded = lore.resolveCommunity(commId, { maxSymbols: Number.POSITIVE_INFINITY });
      expect(unbounded.symbols).toHaveLength(4);
      expect(unbounded.truncatedSymbols).toBe(false);
    } finally {
      lore.close();
    }
  });
});
