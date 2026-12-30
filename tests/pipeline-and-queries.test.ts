import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { create, toBinary } from '@bufbuild/protobuf';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createFreshDb,
  finalizeAtomicDb,
  makeStagingDbPath,
  openReadOnlyDb,
  setMeta,
} from '../src/db/schema.js';
import { splitIdentifierTokens } from '../src/db/tokenize.js';
import {
  AmbiguousSymbolError,
  FileNotFoundError,
  LoreIndex,
  LoreIndexingError,
  LoreSchemaError,
  SymbolNotFoundError,
  indexCodebase,
  openLore,
} from '../src/index.js';
import { ingestScipIndexes } from '../src/scip/ingest.js';
import {
  DocumentSchema,
  IndexSchema,
  MetadataSchema,
  MultiLineRangeSchema,
  OccurrenceSchema,
  SingleLineRangeSchema,
  SymbolInformationSchema,
} from '../src/scip/scip_pb.js';
import { assertIndexInvariants } from './helpers/index-invariants.js';
import { PositionEncoding, SymbolRole, buildScipBuffer } from './helpers/scip-fixture.js';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(join(tmpdir(), 'lore-e2e-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/**
 * Create a realistic multi-file TypeScript + C + Bash fixture repo and a
 * matching precomputed SCIP buffer covering classes, interfaces, virtual
 * dispatch, calls, references (read/write), type refs, imports, external deps,
 * ambiguous names, and C forward declarations.
 */
function createFixtureWorkspace() {
  const root = fs.realpathSync(makeTmpDir());
  const write = (rel: string, content: string): void => {
    const full = join(root, rel);
    fs.mkdirSync(join(full, '..'), { recursive: true });
    fs.writeFileSync(full, content);
  };

  write('tsconfig.json', '{}');
  write('src/auth.ts', [
    'export interface AuthProvider {',
    '  verify(token: string): boolean;',
    '}',
    '',
    'export const MAX_RETRIES = 3;',
    '',
    'export class JwtAuth implements AuthProvider {',
    '  verify(token: string): boolean {',
    '    return validateFormat(token) && MAX_RETRIES > 0;',
    '  }',
    '}',
    '',
    'function validateFormat(token: string): boolean {',
    '  return token.length > 0;',
    '}',
    '',
  ].join('\n'));

  write('src/handler.ts', [
    'import { JwtAuth, MAX_RETRIES } from "./auth";',
    '',
    'export function handleRequest(auth: JwtAuth, token: string): boolean {',
    '  if (MAX_RETRIES === 0) return false;',
    '  return auth.verify(token);',
    '}',
    '',
    'export function verify(): boolean {',
    '  return true;',
    '}',
    '',
  ].join('\n'));

  write('src/entry.ts', [
    'import { handleRequest } from "./handler";',
    'import { JwtAuth } from "./auth";',
    '',
    'export function main(token: string): boolean {',
    '  const auth = new JwtAuth();',
    '  return handleRequest(auth, token);',
    '}',
    '',
  ].join('\n'));

  write('native/math.h', 'int sum_values(int a, int b);\n');
  write('native/math.c', 'int sum_values(int a, int b) {\n  return a + b;\n}\n');
  write('scripts/check.sh', '#!/bin/sh\necho ok\n');

  const P = 'scip-typescript npm demo 1.0.0';
  const SYM = {
    AuthProvider: `${P} src/\`auth.ts\`/AuthProvider#`,
    AuthProviderVerify: `${P} src/\`auth.ts\`/AuthProvider#verify().`,
    MAX_RETRIES: `${P} src/\`auth.ts\`/MAX_RETRIES.`,
    JwtAuth: `${P} src/\`auth.ts\`/JwtAuth#`,
    JwtAuthVerify: `${P} src/\`auth.ts\`/JwtAuth#verify().`,
    validateFormat: `${P} src/\`auth.ts\`/validateFormat().`,
    handleRequest: `${P} src/\`handler.ts\`/handleRequest().`,
    handlerVerify: `${P} src/\`handler.ts\`/verify().`,
    main: `${P} src/\`entry.ts\`/main().`,
    extConsoleLog: 'scip-typescript npm typescript 5.0 lib/Console#log().',
    cSum: 'scip-clang . . . $ sum_values(deadbeef1234).',
  };

  const scipBuf = buildScipBuffer([
    {
      relativePath: 'src/auth.ts',
      language: 'typescript',
      symbols: [
        { symbol: SYM.AuthProvider, displayName: 'AuthProvider', kind: 21, documentation: ['```ts\ninterface AuthProvider\n```', 'Auth contract'] },
        { symbol: SYM.AuthProviderVerify, displayName: 'verify', kind: 26, documentation: ['```ts\nverify(token: string): boolean\n```'] },
        { symbol: SYM.MAX_RETRIES, displayName: 'MAX_RETRIES', kind: 8, documentation: ['```ts\nconst MAX_RETRIES: 3\n```'] },
        {
          symbol: SYM.JwtAuth,
          displayName: 'JwtAuth',
          kind: 7,
          documentation: ['```ts\nclass JwtAuth\n```', 'JWT implementation'],
          relationships: [{ symbol: SYM.AuthProvider, isImplementation: true }],
        },
        { symbol: SYM.JwtAuthVerify, displayName: 'verify', kind: 26, documentation: ['```ts\nverify(token: string): boolean\n```', 'Verifies JWT'] },
        { symbol: SYM.validateFormat, displayName: 'validateFormat', kind: 17, documentation: ['```ts\nfunction validateFormat(token: string): boolean\n```'] },
      ],
      occurrences: [
        { range: [0, 17, 29], enclosingRange: [0, 0, 2, 1], symbol: SYM.AuthProvider, symbolRoles: SymbolRole.Definition },
        { range: [1, 2, 8], enclosingRange: [1, 2, 1, 33], symbol: SYM.AuthProviderVerify, symbolRoles: SymbolRole.Definition },
        { range: [4, 13, 24], enclosingRange: [4, 0, 4, 29], symbol: SYM.MAX_RETRIES, symbolRoles: SymbolRole.Definition },
        { range: [6, 13, 20], enclosingRange: [6, 0, 10, 1], symbol: SYM.JwtAuth, symbolRoles: SymbolRole.Definition },
        { range: [7, 2, 8], enclosingRange: [7, 2, 9, 3], symbol: SYM.JwtAuthVerify, symbolRoles: SymbolRole.Definition },
        { range: [8, 11, 25], symbol: SYM.validateFormat, symbolRoles: 0 },
        { range: [8, 36, 47], symbol: SYM.MAX_RETRIES, symbolRoles: SymbolRole.ReadAccess },
        { range: [12, 9, 23], enclosingRange: [12, 0, 14, 1], symbol: SYM.validateFormat, symbolRoles: SymbolRole.Definition },
      ],
    },
    {
      relativePath: 'src/handler.ts',
      language: 'typescript',
      symbols: [
        { symbol: SYM.handleRequest, displayName: 'handleRequest', kind: 17, documentation: ['```ts\nfunction handleRequest(auth: JwtAuth, token: string): boolean\n```'] },
        { symbol: SYM.handlerVerify, displayName: 'verify', kind: 17, documentation: ['```ts\nfunction verify(): boolean\n```'] },
      ],
      occurrences: [
        { range: [0, 9, 16], symbol: SYM.JwtAuth, symbolRoles: SymbolRole.Import },
        { range: [0, 18, 29], symbol: SYM.MAX_RETRIES, symbolRoles: SymbolRole.Import },
        { range: [2, 16, 29], enclosingRange: [2, 0, 5, 1], symbol: SYM.handleRequest, symbolRoles: SymbolRole.Definition },
        { range: [2, 36, 43], symbol: SYM.JwtAuth, symbolRoles: 0 },
        { range: [3, 6, 17], symbol: SYM.MAX_RETRIES, symbolRoles: SymbolRole.ReadAccess },
        { range: [4, 14, 20], symbol: SYM.JwtAuthVerify, symbolRoles: 0 },
        { range: [4, 20, 23], symbol: SYM.extConsoleLog, symbolRoles: 0 },
        { range: [7, 16, 22], enclosingRange: [7, 0, 9, 1], symbol: SYM.handlerVerify, symbolRoles: SymbolRole.Definition },
      ],
    },
    {
      relativePath: 'src/entry.ts',
      language: 'typescript',
      symbols: [
        { symbol: SYM.main, displayName: 'main', kind: 17, documentation: ['```ts\nfunction main(token: string): boolean\n```'] },
      ],
      occurrences: [
        { range: [0, 9, 22], symbol: SYM.handleRequest, symbolRoles: SymbolRole.Import },
        { range: [1, 9, 16], symbol: SYM.JwtAuth, symbolRoles: SymbolRole.Import },
        { range: [3, 16, 20], enclosingRange: [3, 0, 6, 1], symbol: SYM.main, symbolRoles: SymbolRole.Definition },
        { range: [4, 19, 26], symbol: SYM.JwtAuth, symbolRoles: 0 },
        { range: [5, 9, 22], symbol: SYM.handleRequest, symbolRoles: 0 },
      ],
    },
    {
      relativePath: 'native/math.h',
      language: 'c',
      symbols: [{ symbol: SYM.cSum, displayName: 'sum_values', kind: 17, documentation: ['```c\nint sum_values(int a, int b)\n```', 'Header doc comment'] }],
      occurrences: [
        { range: [0, 4, 14], symbol: SYM.cSum, symbolRoles: SymbolRole.Definition | SymbolRole.ForwardDefinition },
      ],
    },
    {
      relativePath: 'native/math.c',
      language: 'c',
      symbols: [{ symbol: SYM.cSum, displayName: 'sum_values', kind: 17 }],
      occurrences: [
        // Omit enclosingRange intentionally to verify brace-block span recovery
        { range: [0, 4, 14], symbol: SYM.cSum, symbolRoles: SymbolRole.Definition },
      ],
    },
  ], { projectRoot: pathToFileURL(root).toString() });

  const scipPath = join(root, 'precomputed.scip');
  fs.writeFileSync(scipPath, scipBuf);
  const dbPath = join(root, '.lore', 'lore.db');
  return { root, scipPath, dbPath };
}

describe('batch pipeline and LoreIndex queries', () => {
  it('indexes a polyglot repo atomically and answers all symbol, file, relation, trace, and source queries', async () => {
    const { root, scipPath, dbPath } = createFixtureWorkspace();

    const summary = await indexCodebase({
      rootDir: root,
      dbPath,
      scipFiles: [scipPath],
      runIndexers: false,
    });

    expect(summary.files).toBe(6); // 3 ts + 2 c + 1 sh
    expect(summary.scipIndexedFiles).toBe(5);
    expect(summary.symbols).toBe(10);
    expect(summary.edges).toBeGreaterThan(10);
    expect(summary.imports).toBeGreaterThanOrEqual(2);

    const lore = openLore(dbPath);
    try {
      // 1. status()
      const status = lore.status();
      expect(status.schemaVersion).toBe(1);
      expect(status.files).toBe(6);
      expect(status.scipIndexedFiles).toBe(5);
      expect(status.coveragePercent).toBeCloseTo(83.3, 1);

      // 2. overview()
      const ov = lore.overview();
      expect(ov.languages.map((l) => l.language)).toContain('typescript');
      expect(ov.languages.map((l) => l.language)).toContain('bash');
      expect(ov.directories.some((d) => d.directory === 'src')).toBe(true);
      expect(ov.hubs.length).toBeGreaterThan(0);

      const tsOnlyOv = lore.overview({ language: 'typescript' });
      expect(tsOnlyOv.files).toBe(3);
      expect(tsOnlyOv.units.map((u) => u.id)).toEqual(['js-ts:.']);

      // Uncovered bash unit must NOT be falsely marked indexed when using a precomputed SCIP file
      const bashUnit = status.units.find((u) => u.id === 'bash:.');
      expect(bashUnit?.status).toBe('unindexed');
      expect(bashUnit?.indexer).toBeNull();

      const unitOv = lore.overview({ unit: 'js-ts:.' });
      expect(unitOv.files).toBe(3);
      expect(unitOv.units).toHaveLength(1);

      // 3. search() — exact, FTS5 camelCase/snake_case splitting, filters, file search
      const exactHit = lore.search({ query: 'JwtAuth.verify' });
      expect(exactHit.symbols[0]?.qualifiedName).toBe('JwtAuth.verify');
      expect(exactHit.symbols[0]?.score).toBe(100);

      const splitHit = lore.search({ query: 'validate format' });
      expect(splitHit.symbols.some((s) => s.name === 'validateFormat')).toBe(true);

      const exportedOnly = lore.search({ query: '', exportedOnly: true, language: 'typescript' });
      expect(exportedOnly.symbols.some((s) => s.name === 'validateFormat')).toBe(false);
      expect(exportedOnly.symbols.some((s) => s.name === 'handleRequest')).toBe(true);

      const bothHit = lore.search({ query: 'auth', target: 'both', pathPrefix: 'src/' });
      expect(bothHit.files.map((f) => f.path)).toContain('src/auth.ts');
      expect(bothHit.symbols.length).toBeGreaterThan(0);

      // unit filter on search() for both symbols and files
      const unitSearchHit = lore.search({ query: 'auth', target: 'both', unit: 'js-ts:.' });
      expect(unitSearchHit.symbols.map((s) => s.qualifiedName).sort()).toEqual([
        'AuthProvider',
        'AuthProvider.verify',
        'JwtAuth',
        'JwtAuth.verify',
        'handleRequest',
      ]);
      expect(unitSearchHit.files.map((f) => ({ path: f.path, unitId: f.unitId }))).toEqual([
        { path: 'src/auth.ts', unitId: 'js-ts:.' },
      ]);
      const unitSearchMiss = lore.search({ query: 'auth', target: 'both', unit: 'bash:.' });
      expect(unitSearchMiss.symbols).toEqual([]);
      expect(unitSearchMiss.files).toEqual([]);
      const bashUnitFiles = lore.search({ query: '', target: 'files', unit: 'bash:.' });
      expect(bashUnitFiles.files.map((f) => f.path)).toEqual(['scripts/check.sh']);

      // 4. inspectSymbol() — qualified name, parent/children, virtual dispatch, source
      const jwtDetail = lore.inspectSymbol({ name: 'JwtAuth' }, { includeSource: true });
      expect(jwtDetail.symbol.kind).toBe('class');
      expect(jwtDetail.symbol.startLine).toBe(7); // 1-based!
      expect(jwtDetail.children.map((c) => c.name)).toEqual(['verify']);
      expect(jwtDetail.counts.supertypes).toBe(1);
      expect(jwtDetail.preview.supertypes[0]?.targetName).toBe('AuthProvider');
      expect(jwtDetail.source?.content).toContain('class JwtAuth implements AuthProvider');

      // Virtual dispatch: AuthProvider.verify is overridden by JwtAuth.verify
      const ifaceMethod = lore.inspectSymbol({ name: 'AuthProvider.verify' });
      expect(ifaceMethod.counts.implementations).toBe(1);
      expect(ifaceMethod.preview.implementations[0]?.sourceName).toBe('JwtAuth.verify');

      // C forward declaration prefers concrete .c definition, recovers brace span, and preserves .h docs
      const cSum = lore.inspectSymbol({ name: 'sum_values' });
      expect(cSum.symbol.filePath).toBe('native/math.c');
      expect(cSum.symbol.startLine).toBe(1);
      expect(cSum.symbol.endLine).toBe(3);
      expect(cSum.symbol.documentation).toBe('Header doc comment');
      expect(cSum.counts.references).toBe(1); // header forward declaration recorded as reference

      // Ambiguous symbol throws structured candidates
      let caught: unknown;
      try {
        lore.inspectSymbol({ name: 'verify' });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AmbiguousSymbolError);
      expect((caught as AmbiguousSymbolError).candidates.length).toBe(3);

      // Disambiguated by path + kind
      const handlerVerify = lore.inspectSymbol({ name: 'verify', path: 'src/handler.ts', kind: 'function' });
      expect(handlerVerify.symbol.filePath).toBe('src/handler.ts');

      // Missing symbol throws SymbolNotFoundError
      expect(() => lore.inspectSymbol({ name: 'doesNotExist' })).toThrow(SymbolNotFoundError);
      expect(() => lore.inspectSymbol({ id: '00000000000000000000' })).toThrow(SymbolNotFoundError);

      // 5. inspectFile() — repo-relative AND absolute path normalization
      const authFile = lore.inspectFile(join(root, 'src/auth.ts'));
      expect(authFile.file.path).toBe('src/auth.ts');
      expect(authFile.importers.map((i) => i.sourceFile)).toContain('src/handler.ts');
      expect(authFile.symbols.length).toBe(6);
      expect(() => lore.inspectFile('src/missing.ts')).toThrow(FileNotFoundError);

      // 6. relations() — multi-hop incoming callers, references, outgoing with external, file imports
      const transitiveCallers = lore.relations({
        symbol: { name: 'validateFormat' },
        direction: 'incoming',
        kinds: ['call'],
        depth: 3,
      });
      const callerNames = transitiveCallers.edges.map((e) => `${e.sourceName}@hop${e.hop}`);
      expect(callerNames).toContain('JwtAuth.verify@hop1');
      expect(callerNames).toContain('handleRequest@hop2');
      expect(callerNames).toContain('main@hop3');

      const constRefs = lore.relations({
        symbol: { name: 'MAX_RETRIES' },
        direction: 'incoming',
        kinds: ['reference'],
      });
      expect(constRefs.edges.map((e) => e.sourceName).sort()).toEqual(['JwtAuth.verify', 'handleRequest']);

      const withExternal = lore.relations({
        symbol: { name: 'handleRequest' },
        direction: 'outgoing',
        kinds: ['call'],
        includeExternal: true,
      });
      expect(withExternal.edges.some((e) => e.targetIsExternal && e.targetName === 'log')).toBe(true);

      const bothDirs = lore.relations({
        symbol: { name: 'handleRequest' },
        direction: 'both',
        kinds: ['call'],
      });
      expect(bothDirs.edges.some((e) => e.sourceName === 'main')).toBe(true);
      expect(bothDirs.edges.some((e) => e.targetName === 'JwtAuth.verify')).toBe(true);

      const fileImports = lore.relations({ file: 'src/auth.ts', direction: 'incoming', depth: 2 });
      expect(fileImports.anchor).toEqual({ type: 'file', path: 'src/auth.ts' });
      expect(fileImports.edges.some((e) => e.sourceFile === 'src/handler.ts')).toBe(true);

      const fileSymbolEdges = lore.relations({
        file: 'src/handler.ts',
        direction: 'outgoing',
        kinds: ['call'],
      });
      expect(fileSymbolEdges.edges.some((e) => e.targetName === 'JwtAuth.verify')).toBe(true);

      const fileIncomingSyms = lore.relations({
        file: 'src/auth.ts',
        direction: 'incoming',
        kinds: ['call', 'reference'],
      });
      expect(fileIncomingSyms.edges.length).toBeGreaterThan(0);

      const fileBothImports = lore.relations({
        file: 'src/handler.ts',
        direction: 'both',
        kinds: ['import'],
      });
      expect(fileBothImports.edges.length).toBeGreaterThanOrEqual(2);

      const fileBothSyms = lore.relations({
        file: 'src/handler.ts',
        direction: 'both',
        kinds: ['call'],
      });
      expect(fileBothSyms.edges.length).toBeGreaterThan(0);

      // Multi-hop file-anchored non-import relations (entry.ts -> handler.ts -> auth.ts)
      const fileOutMultiHop = lore.relations({
        file: 'src/entry.ts',
        direction: 'outgoing',
        kinds: ['call'],
        depth: 2,
      });
      expect(fileOutMultiHop.depthUsed).toBe(2);
      expect(fileOutMultiHop.edges.map((e) => `${e.sourceName}->${e.targetName}@hop${e.hop}`)).toEqual([
        'main->handleRequest@hop1',
        'handleRequest->JwtAuth.verify@hop2',
      ]);

      const fileInMultiHop = lore.relations({
        file: 'src/auth.ts',
        direction: 'incoming',
        kinds: ['call'],
        depth: 2,
      });
      expect(fileInMultiHop.depthUsed).toBe(2);
      expect(fileInMultiHop.edges.map((e) => `${e.sourceName}->${e.targetName}@hop${e.hop}`)).toEqual([
        'JwtAuth.verify->validateFormat@hop1',
        'handleRequest->JwtAuth.verify@hop1',
        'main->handleRequest@hop2',
      ]);

      const fileBothMultiHop = lore.relations({
        file: 'src/handler.ts',
        direction: 'both',
        kinds: ['call'],
        depth: 2,
      });
      expect(fileBothMultiHop.depthUsed).toBe(2);
      expect(fileBothMultiHop.edges.map((e) => `${e.sourceName}->${e.targetName}@hop${e.hop}`)).toEqual([
        'main->handleRequest@hop1',
        'handleRequest->JwtAuth.verify@hop1',
        'JwtAuth.verify->validateFormat@hop2',
      ]);

      // File-anchored source via SymbolRef
      const byRef = lore.source({ symbol: { name: 'JwtAuth' } });
      expect(byRef.path).toBe('src/auth.ts');
      expect(byRef.startLine).toBe(7);
      expect(byRef.content).toContain('class JwtAuth implements AuthProvider');

      // Missing anchor in relations() and source()
      expect(() => lore.relations({})).toThrow(SymbolNotFoundError);
      expect(() => lore.source({})).toThrow(FileNotFoundError);

      // Self-path trace & truncated call tree
      const selfPath = lore.trace({ from: { name: 'main' }, to: { name: 'main' } });
      expect(selfPath.found).toBe(true);
      expect(selfPath.steps).toHaveLength(1);

      const truncTree = lore.trace({ from: { name: 'main' }, maxNodes: 2 });
      expect(truncTree.truncated).toBe(true);
      expect(truncTree.steps).toHaveLength(2);

      // Truncated frontier walk
      const truncRels = lore.relations({
        symbol: { name: 'validateFormat' },
        direction: 'incoming',
        kinds: ['call'],
        depth: 3,
        limit: 1,
      });
      expect(truncRels.truncated).toBe(true);
      expect(truncRels.edges).toHaveLength(1);

      // 7. trace() — shortest path & call tree with inline source
      const shortest = lore.trace({
        from: { name: 'main' },
        to: { name: 'validateFormat' },
        includeSource: true,
      });
      expect(shortest.mode).toBe('shortest_path');
      expect(shortest.found).toBe(true);
      expect(shortest.steps.map((s) => s.symbol.qualifiedName)).toEqual([
        'main',
        'handleRequest',
        'JwtAuth.verify',
        'validateFormat',
      ]);
      expect(shortest.steps[0]?.source).toContain('function main');

      const unreachable = lore.trace({
        from: { name: 'validateFormat' },
        to: { name: 'main' },
      });
      expect(unreachable.found).toBe(false);
      expect(unreachable.steps).toEqual([]);

      const tree = lore.trace({ from: { name: 'main' }, maxDepth: 4, maxNodes: 10 });
      expect(tree.mode).toBe('call_tree');
      expect(tree.steps.map((s) => s.symbol.qualifiedName)).toEqual([
        'main',
        'handleRequest',
        'JwtAuth.verify',
        'validateFormat',
      ]);

      // 8. source() — by symbolId & by path with context
      const bySym = lore.source({ symbolId: jwtDetail.symbol.id, contextLines: 1 });
      expect(bySym.startLine).toBe(6);
      expect(bySym.path).toBe('src/auth.ts');

      const byRange = lore.source({ path: 'scripts/check.sh', startLine: 1, endLine: 2 });
      expect(byRange.content).toContain('echo ok');
    } finally {
      lore.close();
      lore.close(); // idempotent close
    }
  });

  it('ingests embedded SCIP document text, class extends, type definitions, and external imports', async () => {
    const root = fs.realpathSync(makeTmpDir());
    const P = 'scip-typescript npm extdemo 1.0.0';
    const scipPath = join(root, 'embedded.scip');
    fs.writeFileSync(scipPath, buildScipBuffer([{
      relativePath: 'src/virtual.ts',
      language: 'typescript',
      text: 'class Base { run() {} }\nclass Sub extends Base { run() {} }\nconst x: Base = new Sub();\n',
      symbols: [
        { symbol: `${P} src/\`virtual.ts\`/Base#`, displayName: 'Base', kind: 7 },
        { symbol: `${P} src/\`virtual.ts\`/Base#run().`, displayName: 'run', kind: 26 },
        {
          symbol: `${P} src/\`virtual.ts\`/Sub#`,
          displayName: 'Sub',
          kind: 7,
          relationships: [{ symbol: `${P} src/\`virtual.ts\`/Base#`, isImplementation: true }],
        },
        {
          symbol: `${P} src/\`virtual.ts\`/Sub#run().`,
          displayName: 'run',
          kind: 26,
          relationships: [{ symbol: `${P} src/\`virtual.ts\`/Base#run().`, isImplementation: true }],
        },
        {
          symbol: `${P} src/\`virtual.ts\`/x.`,
          displayName: 'x',
          kind: 8,
          relationships: [{ symbol: `${P} src/\`virtual.ts\`/Base#`, isTypeDefinition: true }],
        },
      ],
      occurrences: [
        { range: [0, 6, 10], enclosingRange: [0, 0, 23], symbol: `${P} src/\`virtual.ts\`/Base#`, symbolRoles: SymbolRole.Definition },
        { range: [0, 13, 16], symbol: `${P} src/\`virtual.ts\`/Base#run().`, symbolRoles: SymbolRole.Definition },
        { range: [1, 6, 9], enclosingRange: [1, 0, 1, 35], symbol: `${P} src/\`virtual.ts\`/Sub#`, symbolRoles: SymbolRole.Definition },
        { range: [1, 25, 28], symbol: `${P} src/\`virtual.ts\`/Sub#run().`, symbolRoles: SymbolRole.Definition },
        { range: [2, 6, 7], symbol: `${P} src/\`virtual.ts\`/x.`, symbolRoles: SymbolRole.Definition },
        { range: [0, 0, 1], symbol: 'scip-typescript npm lodash 4.0 index/map().', symbolRoles: SymbolRole.Import },
      ],
    }], { projectRoot: pathToFileURL(root).toString() }));

    const dbPath = join(root, 'lore.db');
    const summary = await indexCodebase({ rootDir: root, dbPath, scipFiles: [scipPath], runIndexers: false });
    expect(summary.files).toBe(1);
    expect(summary.symbols).toBe(5);

    const lore = openLore(dbPath);
    try {
      const sub = lore.inspectSymbol({ name: 'Sub' });
      expect(sub.preview.supertypes[0]?.kind).toBe('extends');
      // Must NOT duplicate overrides edge when both class-level and method-level isImplementation are present
      const baseRun = lore.inspectSymbol({ name: 'Base.run' });
      expect(baseRun.counts.implementations).toBe(1);
      const vfile = lore.inspectFile('src/virtual.ts');
      expect(vfile.imports.some((i) => i.externalPackage === 'lodash')).toBe(true);
    } finally {
      lore.close();
    }
  });

  it('handles pathPrefix boundaries, LIKE escaping, decorated exports, excluded SCIP docs, externalSymbols, and empty/CRLF source', async () => {
    const root = fs.realpathSync(makeTmpDir());
    const write = (rel: string, content: string): void => {
      const full = join(root, rel);
      fs.mkdirSync(join(full, '..'), { recursive: true });
      fs.writeFileSync(full, content);
    };

    write('tsconfig.json', '{}');
    write('src/my_pkg/svc.ts', '@Injectable()\r\nexport class AuthSvc {\r\n  run() { return extCall(); }\r\n}\r\n');
    write('src_other/myXpkg/decoy.ts', 'export class Decoy {}\n');
    write('src/empty.ts', '');
    write('generated/ignored.ts', 'export function skipped() {}\n');

    const P = 'scip-typescript npm demo 1.0.0';
    const extFn = 'scip-typescript npm extlib 2.0.0 index/extCall().';
    const scipPath = join(root, 'index.scip');
    fs.writeFileSync(scipPath, buildScipBuffer([
      {
        relativePath: 'src/my_pkg/svc.ts',
        language: 'typescript',
        symbols: [
          { symbol: `${P} src/my_pkg/\`svc.ts\`/AuthSvc#`, displayName: 'AuthSvc', kind: 7 },
          { symbol: `${P} src/my_pkg/\`svc.ts\`/AuthSvc#run().`, displayName: 'run', kind: 26 },
        ],
        occurrences: [
          // enclosingRange starts on decorator line 0 while definition is on line 1
          { range: [1, 13, 20], enclosingRange: [0, 0, 3, 1], symbol: `${P} src/my_pkg/\`svc.ts\`/AuthSvc#`, symbolRoles: SymbolRole.Definition },
          { range: [2, 2, 5], enclosingRange: [2, 2, 2, 27], symbol: `${P} src/my_pkg/\`svc.ts\`/AuthSvc#run().`, symbolRoles: SymbolRole.Definition },
          { range: [2, 17, 24], symbol: extFn, symbolRoles: 0 },
        ],
      },
      {
        relativePath: 'src_other/myXpkg/decoy.ts',
        language: 'typescript',
        symbols: [{ symbol: `${P} src_other/myXpkg/\`decoy.ts\`/Decoy#`, displayName: 'Decoy', kind: 7 }],
        occurrences: [
          { range: [0, 13, 18], enclosingRange: [0, 0, 0, 21], symbol: `${P} src_other/myXpkg/\`decoy.ts\`/Decoy#`, symbolRoles: SymbolRole.Definition },
        ],
      },
      {
        // Excluded by `--exclude` and carries no embedded text -> must NOT be inserted as an empty ghost file
        relativePath: 'generated/ignored.ts',
        language: 'typescript',
        symbols: [{ symbol: `${P} generated/\`ignored.ts\`/skipped().`, displayName: 'skipped', kind: 17 }],
        occurrences: [
          { range: [0, 16, 23], symbol: `${P} generated/\`ignored.ts\`/skipped().`, symbolRoles: SymbolRole.Definition },
        ],
      },
    ], { projectRoot: pathToFileURL(root).toString() }, [
      { symbol: extFn, displayName: 'ExternalCallAlias', kind: 17 },
    ]));

    const dbPath = join(root, '.lore', 'lore.db');
    const summary = await indexCodebase({
      rootDir: root,
      dbPath,
      scipFiles: [scipPath],
      exclude: ['**/generated/**'],
      runIndexers: false,
    });
    expect(summary.files).toBe(3); // svc.ts, decoy.ts, empty.ts — NOT generated/ignored.ts

    const lore = openLore(dbPath);
    try {
      // Decorated export class is detected as exported
      const authSvc = lore.inspectSymbol({ name: 'AuthSvc' });
      expect(authSvc.symbol.isExported).toBe(true);

      // pathPrefix 'src/' must NOT match 'src_other/'
      const underSrc = lore.search({ query: '', target: 'both', pathPrefix: 'src/' });
      expect(underSrc.files.every((f) => f.path.startsWith('src/'))).toBe(true);
      expect(underSrc.symbols.some((s) => s.name === 'Decoy')).toBe(false);

      // Underscore in searchFiles & pathPrefix is escaped (must not match myXpkg)
      const underscoreFiles = lore.search({ query: 'my_pkg', target: 'files' });
      expect(underscoreFiles.files.map((f) => f.path)).toEqual(['src/my_pkg/svc.ts']);

      // External symbol metadata comes from index.externalSymbols and retains targetScipId
      const extEdges = lore.relations({ symbol: { name: 'AuthSvc.run' }, direction: 'outgoing', includeExternal: true });
      expect(extEdges.edges[0]?.targetName).toBe('ExternalCallAlias');
      expect(extEdges.edges[0]?.kind).toBe('call');
      expect(extEdges.edges[0]?.targetIsExternal).toBe(true);
      expect(extEdges.edges[0]?.targetScipId).toBe(extFn);

      // source() handles empty files and strips CRLF cleanly
      const emptySrc = lore.source({ path: 'src/empty.ts' });
      expect(emptySrc.totalLines).toBe(0);
      expect(emptySrc.content).toBe('');

      const crlfSrc = lore.source({ path: 'src/my_pkg/svc.ts', startLine: 1, endLine: 2 });
      expect(crlfSrc.content).toBe('@Injectable()\nexport class AuthSvc {');
      expect(crlfSrc.content).not.toContain('\r');

      // Out-of-bounds/inverted ranges clamp safely
      const clamped = lore.source({ path: 'src/my_pkg/svc.ts', startLine: 99, endLine: 1 });
      expect(clamped.startLine).toBe(4);
      expect(clamped.endLine).toBe(4);
    } finally {
      lore.close();
    }
  });

  it('preserves existing DB and cleans up staging files when re-indexing fails or is aborted', async () => {
    const { root, scipPath, dbPath } = createFixtureWorkspace();
    const initial = await indexCodebase({ rootDir: root, dbPath, scipFiles: [scipPath], runIndexers: false });
    expect(initial.symbols).toBe(10);

    // Corrupt SCIP buffer fails ingestion -> prior DB stays readable & no staging files remain
    const badScip = join(root, 'corrupt.scip');
    fs.writeFileSync(badScip, Buffer.from([0xff, 0xff, 0xff, 0xff, 0x00, 0x7f]));
    await expect(indexCodebase({
      rootDir: root,
      dbPath,
      scipFiles: [badScip],
      runIndexers: false,
    })).rejects.toThrow();

    const loreDirEntries = fs.readdirSync(join(root, '.lore'));
    expect(loreDirEntries.filter((f) => f.includes('.lore-staging-'))).toEqual([]);

    const lore = openLore(dbPath);
    try {
      expect(lore.status().symbols).toBe(10);
    } finally {
      lore.close();
    }

    // Pre-aborted signal rejects immediately
    const preAborted = new AbortController();
    preAborted.abort(new Error('cancelled-before-start'));
    await expect(indexCodebase({
      rootDir: root,
      dbPath,
      scipFiles: [scipPath],
      runIndexers: false,
      signal: preAborted.signal,
    })).rejects.toThrow('cancelled-before-start');

    // Mid-run abort during SCIP collection cleans up cleanly
    const midAbort = new AbortController();
    await expect(indexCodebase({
      rootDir: root,
      dbPath,
      runIndexers: true,
      signal: midAbort.signal,
      _runnerSeams: {
        resolveCommand: () => '/bin/fake',
        exec: async () => {
          midAbort.abort(new Error('mid-run-abort'));
          throw new Error('aborted');
        },
      },
    })).rejects.toThrow();

    // Atomic re-index overwrite updates existing DB cleanly
    fs.writeFileSync(join(root, 'src/extra.ts'), 'export const extra = 1;\n');
    const updated = await indexCodebase({ rootDir: root, dbPath, scipFiles: [scipPath], runIndexers: false });
    expect(updated.files).toBe(7);
  });

  it('streams workspace files in Step 3 without creating a staging DB on Step 2 failure and bounds per-file source reads during SCIP ingest', async () => {
    const root = fs.realpathSync(makeTmpDir());
    const write = (rel: string, content: string | Buffer): void => {
      const full = join(root, rel);
      fs.mkdirSync(join(full, '..'), { recursive: true });
      fs.writeFileSync(full, content);
    };

    write('tsconfig.json', '{}');
    write('src/app.ts', [
      'export function alpha() { return beta(); }',
      'export function beta() { return 1; }',
      'export const VALUE = 42;',
      '',
    ].join('\n'));
    write('src/refs-only.ts', 'import { alpha } from "./app";\nalpha();\n');
    write('src/binary.ts', Buffer.from([0x61, 0x00, 0x62]));
    // Multibyte comment before symbol so UTF-8 byte offset (14) != UTF-16 column (11)
    write('native/calc.c', '/* é🚀 */ int calc(int a) {\n  return a + 1;\n}\n');

    // Step 2 abort/failure must NOT create `.lore/` or any staging SQLite DB at all
    const loreDir = join(root, '.lore');
    const dbPath = join(loreDir, 'lore.db');
    const step2Abort = new AbortController();
    await expect(indexCodebase({
      rootDir: root,
      dbPath,
      runIndexers: true,
      signal: step2Abort.signal,
      _runnerSeams: {
        resolveCommand: () => '/bin/fake',
        exec: async () => {
          expect(fs.existsSync(loreDir)).toBe(false);
          step2Abort.abort(new Error('step2-abort'));
          throw new Error('step2-abort');
        },
      },
    })).rejects.toThrow();
    expect(fs.existsSync(loreDir)).toBe(false);

    const P = 'scip-typescript npm stream 1.0.0';
    const scipBuf = buildScipBuffer([
      {
        relativePath: 'src/app.ts',
        language: 'typescript',
        positionEncoding: PositionEncoding.UTF16CodeUnitOffsetFromLineStart,
        symbols: [
          { symbol: `${P} src/\`app.ts\`/alpha().`, displayName: 'alpha', kind: 17 },
          { symbol: `${P} src/\`app.ts\`/beta().`, displayName: 'beta', kind: 17 },
          { symbol: `${P} src/\`app.ts\`/VALUE.`, displayName: 'VALUE', kind: 8 },
        ],
        occurrences: [
          { range: [0, 16, 21], enclosingRange: [0, 0, 0, 42], symbol: `${P} src/\`app.ts\`/alpha().`, symbolRoles: SymbolRole.Definition },
          { range: [0, 33, 37], symbol: `${P} src/\`app.ts\`/beta().`, symbolRoles: 0 },
          { range: [1, 16, 20], enclosingRange: [1, 0, 1, 36], symbol: `${P} src/\`app.ts\`/beta().`, symbolRoles: SymbolRole.Definition },
          { range: [2, 13, 18], enclosingRange: [2, 0, 2, 24], symbol: `${P} src/\`app.ts\`/VALUE.`, symbolRoles: SymbolRole.Definition },
        ],
      },
      {
        relativePath: 'src/refs-only.ts',
        language: 'typescript',
        positionEncoding: PositionEncoding.UTF16CodeUnitOffsetFromLineStart,
        occurrences: [
          { range: [0, 9, 14], symbol: `${P} src/\`app.ts\`/alpha().`, symbolRoles: SymbolRole.Import },
          { range: [1, 0, 5], symbol: `${P} src/\`app.ts\`/alpha().`, symbolRoles: 0 },
        ],
      },
      {
        relativePath: 'native/calc.c',
        language: 'c',
        positionEncoding: PositionEncoding.UnspecifiedPositionEncoding,
        symbols: [{ symbol: 'scip-clang . . . $ calc(1234).', displayName: 'calc', kind: 17 }],
        occurrences: [
          // '/* ' (3) + 'é' (2 UTF-8 bytes) + '🚀' (4 UTF-8 bytes) + ' */ int ' (8) = 17 UTF-8 bytes -> UTF-16 col 14
          { range: [0, 17, 21], symbol: 'scip-clang . . . $ calc(1234).', symbolRoles: SymbolRole.Definition },
        ],
      },
      {
        // Embedded UTF-8 document not on disk
        relativePath: 'native/embedded.c',
        language: 'c',
        positionEncoding: PositionEncoding.UTF8CodeUnitOffsetFromLineStart,
        text: '/* é🚀 */ int emb() {\n  return 7;\n}\n',
        symbols: [{ symbol: 'scip-clang . . . $ emb(5678).', displayName: 'emb', kind: 17 }],
        occurrences: [
          { range: [0, 17, 20], symbol: 'scip-clang . . . $ emb(5678).', symbolRoles: SymbolRole.Definition },
        ],
      },
    ], { projectRoot: pathToFileURL(root).toString() });

    const scipPath = join(root, 'stream.scip');
    fs.writeFileSync(scipPath, scipBuf);

    // End-to-end streaming index: skips binary.ts, assigns unit_id directly on INSERT,
    // normalizes UTF-8 positions, recovers brace spans, and ingests embedded doc.text
    const summary = await indexCodebase({ rootDir: root, dbPath, scipFiles: [scipPath], runIndexers: false });
    expect(summary.files).toBe(4); // app.ts, refs-only.ts, calc.c, embedded.c (binary.ts skipped)
    expect(summary.scipIndexedFiles).toBe(4);
    expect(summary.symbols).toBe(5);

    const lore = openLore(dbPath);
    try {
      expect(lore.inspectFile('src/app.ts').file.unitId).toBe('js-ts:.');
      expect(() => lore.inspectFile('src/binary.ts')).toThrow(FileNotFoundError);

      const calc = lore.inspectSymbol({ name: 'calc' });
      expect(calc.symbol.selectionCol).toBe(15); // 1-based UTF-16 column (0-based 14 + 1)
      expect(calc.symbol.startLine).toBe(1);
      expect(calc.symbol.endLine).toBe(3);

      const emb = lore.inspectSymbol({ name: 'emb' });
      expect(emb.symbol.selectionCol).toBe(15);
      expect(emb.symbol.startLine).toBe(1);
      expect(emb.symbol.endLine).toBe(3);
    } finally {
      lore.close();
    }

    // Verify bounded SQLite `SELECT source` reads directly inside ingestScipIndexes:
    // - UTF-16 `src/app.ts` (3 symbols): 0 reads in Step 2 + 1 read in Step 4 = 1 total
    // - UTF-16 `src/refs-only.ts` (0 defs): 0 reads in Step 2 + 0 reads in Step 4 = 0 total
    // - Implicit UTF-8 `native/calc.c` (1 symbol): 1 read in Step 2 + 1 read in Step 4 = 2 total
    // - Embedded `native/embedded.c` (1 symbol): 0 reads in Step 2 + 1 read in Step 4 = 1 total
    const memDb = createFreshDb(':memory:');
    try {
      const ins = memDb.prepare(
        'INSERT INTO files (path, language, unit_id, hash, mtime_ms, size_bytes, line_count, source, scip_indexed) VALUES (?, ?, NULL, ?, 0, ?, 1, ?, 0)',
      );
      for (const [rel, lang] of [
        ['src/app.ts', 'typescript'],
        ['src/refs-only.ts', 'typescript'],
        ['native/calc.c', 'c'],
      ] as const) {
        const src = fs.readFileSync(join(root, rel), 'utf8');
        ins.run(rel, lang, 'h', Buffer.byteLength(src), src);
      }

      const sourceReadCounts = new Map<string, number>();
      const origPrepare = memDb.prepare.bind(memDb);
      const prepareSpy = vi.spyOn(memDb, 'prepare').mockImplementation(((sql: string) => {
        const stmt = origPrepare(sql);
        if (sql.trim() === 'SELECT source FROM files WHERE path = ?') {
          const origGet = stmt.get.bind(stmt);
          stmt.get = ((...args: unknown[]) => {
            const p = String(args[0] ?? '');
            sourceReadCounts.set(p, (sourceReadCounts.get(p) ?? 0) + 1);
            return origGet(...args);
          }) as typeof stmt.get;
        }
        return stmt;
      }) as typeof memDb.prepare);

      try {
        const stats = ingestScipIndexes(memDb, root, [{
          buffer: scipBuf,
          fallbackProjectRoot: root,
          source: 'test',
        }]);
        expect(stats.symbols).toBe(5);
      } finally {
        prepareSpy.mockRestore();
      }

      expect(sourceReadCounts.get('src/app.ts')).toBe(1);
      expect(sourceReadCounts.get('src/refs-only.ts')).toBeUndefined();
      expect(sourceReadCounts.get('native/calc.c')).toBe(2);
      expect(sourceReadCounts.get('native/embedded.c')).toBe(1);
    } finally {
      memDb.close();
    }
  });

  it('handles empty repositories and 0%-SCIP repositories cleanly without NaN or errors', async () => {
    const emptyRoot = fs.realpathSync(makeTmpDir());
    const emptyDb = join(emptyRoot, '.lore', 'lore.db');
    const emptySummary = await indexCodebase({ rootDir: emptyRoot, dbPath: emptyDb, runIndexers: false });
    expect(emptySummary.files).toBe(0);
    expect(emptySummary.symbols).toBe(0);

    const loreEmpty = openLore(emptyDb);
    try {
      expect(loreEmpty.status().coveragePercent).toBe(0);
      expect(loreEmpty.overview().coveragePercent).toBe(0);
      expect(loreEmpty.search({ query: 'anything', target: 'both' })).toEqual({ symbols: [], files: [] });
    } finally {
      loreEmpty.close();
    }
  });

  it('handles call cycles, diamond shortest paths, bidirectional budget reclamation, :: lookups, and adversarial FTS5 queries', async () => {
    const root = fs.realpathSync(makeTmpDir());
    fs.mkdirSync(join(root, 'src'), { recursive: true });
    fs.writeFileSync(join(root, 'tsconfig.json'), '{}');
    fs.writeFileSync(join(root, 'src/graph.ts'), [
      'export function a() { b(); x(); }',
      'export function b() { c(); a(); }',
      'export function c() { d(); sink(); }',
      'export function x() { d(); sink(); }',
      'export function d() { d(); }',
      'export function iso() {}',
      'export class Svc { ping() { return 1; } }',
      'export function sink() {}',
      '',
    ].join('\n'));

    const P = 'scip-typescript npm graph 1.0.0';
    const fn = (n: string) => `${P} src/\`graph.ts\`/${n}().`;
    const svc = `${P} src/\`graph.ts\`/Svc#`;
    const ping = `${P} src/\`graph.ts\`/Svc#ping().`;

    const scipPath = join(root, 'graph.scip');
    fs.writeFileSync(scipPath, buildScipBuffer([{
      relativePath: 'src/graph.ts',
      language: 'typescript',
      symbols: [
        ...['a', 'b', 'c', 'x', 'd', 'iso', 'sink'].map((n) => ({ symbol: fn(n), displayName: n, kind: 17 })),
        { symbol: svc, displayName: 'Svc', kind: 7 },
        { symbol: ping, displayName: 'ping', kind: 26 },
      ],
      occurrences: [
        // Definitions
        { range: [0, 16, 17], enclosingRange: [0, 0, 0, 33], symbol: fn('a'), symbolRoles: SymbolRole.Definition },
        { range: [1, 16, 17], enclosingRange: [1, 0, 1, 33], symbol: fn('b'), symbolRoles: SymbolRole.Definition },
        { range: [2, 16, 17], enclosingRange: [2, 0, 2, 36], symbol: fn('c'), symbolRoles: SymbolRole.Definition },
        { range: [3, 16, 17], enclosingRange: [3, 0, 3, 36], symbol: fn('x'), symbolRoles: SymbolRole.Definition },
        { range: [4, 16, 17], enclosingRange: [4, 0, 4, 28], symbol: fn('d'), symbolRoles: SymbolRole.Definition },
        { range: [5, 16, 19], enclosingRange: [5, 0, 5, 24], symbol: fn('iso'), symbolRoles: SymbolRole.Definition },
        { range: [6, 13, 16], enclosingRange: [6, 0, 6, 41], symbol: svc, symbolRoles: SymbolRole.Definition },
        { range: [6, 19, 23], enclosingRange: [6, 19, 6, 39], symbol: ping, symbolRoles: SymbolRole.Definition },
        { range: [7, 16, 20], enclosingRange: [7, 0, 7, 25], symbol: fn('sink'), symbolRoles: SymbolRole.Definition },
        // Calls: a -> b, a -> x; b -> c, b -> a (cycle!); c -> d, c -> sink; x -> d, x -> sink; d -> d (self-recursion)
        { range: [0, 22, 23], symbol: fn('b'), symbolRoles: 0 },
        { range: [0, 27, 28], symbol: fn('x'), symbolRoles: 0 },
        { range: [1, 22, 23], symbol: fn('c'), symbolRoles: 0 },
        { range: [1, 27, 28], symbol: fn('a'), symbolRoles: 0 },
        { range: [2, 22, 23], symbol: fn('d'), symbolRoles: 0 },
        { range: [2, 27, 31], symbol: fn('sink'), symbolRoles: 0 },
        { range: [3, 22, 23], symbol: fn('d'), symbolRoles: 0 },
        { range: [3, 27, 31], symbol: fn('sink'), symbolRoles: 0 },
        { range: [4, 22, 23], symbol: fn('d'), symbolRoles: 0 },
      ],
    }], { projectRoot: pathToFileURL(root).toString() }));

    const dbPath = join(root, '.lore', 'lore.db');
    await indexCodebase({ rootDir: root, dbPath, scipFiles: [scipPath], runIndexers: false });

    const lore = openLore(dbPath);
    try {
      // Diamond shortest path must pick 2-hop a -> x -> d instead of 3-hop a -> b -> c -> d
      const shortest = lore.trace({ from: { name: 'a' }, to: { name: 'd' } });
      expect(shortest.found).toBe(true);
      expect(shortest.steps.map((s) => s.symbol.name)).toEqual(['a', 'x', 'd']);

      // Cycle guard: tracing from cyclic graph to unreachable node terminates cleanly
      const unreachable = lore.trace({ from: { name: 'a' }, to: { name: 'iso' }, maxDepth: 10 });
      expect(unreachable.found).toBe(false);

      // Call tree terminates cleanly in presence of cycles & visits each node once
      const tree = lore.trace({ from: { name: 'a' }, maxDepth: 10, maxNodes: 20 });
      expect(tree.truncated).toBe(false);
      expect(new Set(tree.steps.map((s) => s.symbol.name))).toEqual(new Set(['a', 'b', 'c', 'x', 'd', 'sink']));

      // Bidirectional relations budget reclamation: sink has 2 incoming (c, x) and 0 outgoing
      const bothSink = lore.relations({ symbol: { name: 'sink' }, direction: 'both', kinds: ['call'], limit: 2 });
      expect(bothSink.edges).toHaveLength(2);
      expect(bothSink.truncated).toBe(false);

      // d has 3 distinct call edges (c -> d, x -> d, and self-recursive d -> d), so limit 2 truncates
      const bothD = lore.relations({ symbol: { name: 'd' }, direction: 'both', kinds: ['call'], limit: 2 });
      expect(bothD.edges).toHaveLength(2);
      expect(bothD.truncated).toBe(true);

      // `::` qualified lookup resolves dot-joined `Svc.ping` in both inspectSymbol() and search()
      const viaColons = lore.inspectSymbol({ name: 'Svc::ping' });
      expect(viaColons.symbol.qualifiedName).toBe('Svc.ping');
      const searchColons = lore.search({ query: 'Svc::ping' });
      expect(searchColons.symbols[0]?.qualifiedName).toBe('Svc.ping');
      expect(searchColons.symbols[0]?.score).toBe(100);

      // Adversarial FTS5 queries never throw
      for (const q of ['"Svc"', 'a OR b', 'NOT iso', 'NEAR(a, b)', 'foo-bar:baz*', '((( )))', '']) {
        expect(() => lore.search({ query: q })).not.toThrow();
      }
    } finally {
      lore.close();
    }
  });

  it('decodes SCIP typed range fields (SingleLineRange / MultiLineRange fields 8-11)', async () => {
    const root = fs.realpathSync(makeTmpDir());
    fs.writeFileSync(join(root, 'go.mod'), 'module example.com/typed\n\ngo 1.22\n');
    fs.writeFileSync(join(root, 'app.go'), [
      'package typed',
      'func caller() {',
      '  callee()',
      '}',
      'func callee() {}',
      '',
    ].join('\n'));

    const callerSym = 'scip-go gomod example.com/typed . `example.com/typed`/caller().';
    const calleeSym = 'scip-go gomod example.com/typed . `example.com/typed`/callee().';

    const occCallerDef = create(OccurrenceSchema, {
      symbol: callerSym,
      symbolRoles: SymbolRole.Definition,
      range: [99, 0, 1], // deprecated field; typedRange must take precedence
      typedRange: {
        case: 'singleLineRange',
        value: create(SingleLineRangeSchema, { line: 1, startCharacter: 5, endCharacter: 11 }),
      },
      typedEnclosingRange: {
        case: 'multiLineEnclosingRange',
        value: create(MultiLineRangeSchema, { startLine: 1, startCharacter: 0, endLine: 3, endCharacter: 1 }),
      },
    });
    const occCalleeCall = create(OccurrenceSchema, {
      symbol: calleeSym,
      symbolRoles: 8,
      typedRange: {
        case: 'multiLineRange',
        value: create(MultiLineRangeSchema, { startLine: 2, startCharacter: 2, endLine: 2, endCharacter: 8 }),
      },
    });
    const occCalleeDef = create(OccurrenceSchema, {
      symbol: calleeSym,
      symbolRoles: SymbolRole.Definition,
      typedRange: {
        case: 'singleLineRange',
        value: create(SingleLineRangeSchema, { line: 4, startCharacter: 5, endCharacter: 11 }),
      },
      typedEnclosingRange: {
        case: 'singleLineEnclosingRange',
        value: create(SingleLineRangeSchema, { line: 4, startCharacter: 0, endCharacter: 16 }),
      },
    });

    const idx = create(IndexSchema, {
      metadata: create(MetadataSchema, { projectRoot: pathToFileURL(root).toString() }),
      documents: [create(DocumentSchema, {
        relativePath: 'app.go',
        language: 'go',
        symbols: [
          create(SymbolInformationSchema, { symbol: callerSym, displayName: 'caller', kind: 17 }),
          create(SymbolInformationSchema, { symbol: calleeSym, displayName: 'callee', kind: 17 }),
        ],
        occurrences: [occCallerDef, occCalleeCall, occCalleeDef],
      })],
    });
    const scipPath = join(root, 'typed.scip');
    fs.writeFileSync(scipPath, toBinary(IndexSchema, idx));

    const dbPath = join(root, '.lore', 'lore.db');
    await indexCodebase({ rootDir: root, dbPath, scipFiles: [scipPath], runIndexers: false });

    const lore = openLore(dbPath);
    try {
      const caller = lore.inspectSymbol({ name: 'caller' });
      expect(caller.symbol.startLine).toBe(2);
      expect(caller.symbol.endLine).toBe(4);
      const callee = lore.inspectSymbol({ name: 'callee' });
      expect(callee.symbol.startLine).toBe(5);
      expect(callee.symbol.endLine).toBe(5);

      const trace = lore.trace({ from: { name: 'caller' }, to: { name: 'callee' } });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.name)).toEqual(['caller', 'callee']);
    } finally {
      lore.close();
    }
  });

  it('finalizes batch DBs with FTS5 triggers installed and answers filtered overview() queries accurately', async () => {
    const { root, scipPath, dbPath } = createFixtureWorkspace();
    // Add a root-level source file to verify '.' directory grouping alongside 'src', 'native', 'scripts'
    fs.writeFileSync(join(root, 'root_helper.sh'), '#!/bin/sh\necho root\n');

    await indexCodebase({
      rootDir: root,
      dbPath,
      scipFiles: [scipPath],
      runIndexers: false,
    });

    // Finalized DB has all 3 FTS5 triggers installed and passes FTS5 integrity check
    const rawDb = new Database(dbPath);
    try {
      const triggers = (
        rawDb.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(triggers).toEqual(['symbols_ad', 'symbols_ai', 'symbols_au']);
      expect(() => rawDb.prepare("INSERT INTO symbols_fts(symbols_fts) VALUES('integrity-check')").run()).not.toThrow();
    } finally {
      rawDb.close();
    }

    const lore = openLore(dbPath);
    try {
      const all = lore.overview();
      expect(all.files).toBe(7); // 3 ts + 2 c + 2 sh
      expect(all.scipIndexedFiles).toBe(5);
      expect(all.symbols).toBe(10);
      expect(all.languages.map((l) => [l.language, l.files, l.scipIndexedFiles, l.symbols])).toEqual([
        ['typescript', 3, 3, 9],
        ['bash', 2, 0, 0],
        ['c', 2, 2, 1],
      ]);
      expect(all.directories).toEqual([
        { directory: 'src', files: 3, symbols: 9 },
        { directory: 'native', files: 2, symbols: 1 },
        { directory: '.', files: 1, symbols: 0 },
        { directory: 'scripts', files: 1, symbols: 0 },
      ]);
      expect(lore.overview({ maxDirectories: 2 }).directories).toEqual([
        { directory: 'src', files: 3, symbols: 9 },
        { directory: 'native', files: 2, symbols: 1 },
      ]);

      const unitFiltered = lore.overview({ unit: 'bash:.' });
      expect(unitFiltered.files).toBe(2);
      expect(unitFiltered.scipIndexedFiles).toBe(0);
      expect(unitFiltered.symbols).toBe(0);
      expect(unitFiltered.directories).toEqual([
        { directory: '.', files: 1, symbols: 0 },
        { directory: 'scripts', files: 1, symbols: 0 },
      ]);

      // Combined filters matching zero files produce clean zeroed metrics
      const emptyFiltered = lore.overview({ language: 'c', unit: 'js-ts:.' });
      expect(emptyFiltered.files).toBe(0);
      expect(emptyFiltered.scipIndexedFiles).toBe(0);
      expect(emptyFiltered.symbols).toBe(0);
      expect(emptyFiltered.coveragePercent).toBe(0);
      expect(emptyFiltered.languages).toEqual([]);
      expect(emptyFiltered.directories).toEqual([]);
    } finally {
      lore.close();
    }
  });

  it('auto-descends overview directory depth when a single top-level directory holds nested files and respects explicit depth', async () => {
    const root = fs.realpathSync(makeTmpDir());
    const write = (rel: string, content: string): void => {
      const full = join(root, rel);
      fs.mkdirSync(join(full, '..'), { recursive: true });
      fs.writeFileSync(full, content);
    };
    write('tsconfig.json', '{}');
    write('src/index.ts', 'export const rootVal = 1;\n');
    write('src/query/a.ts', 'export const q = 1;\n');
    write('src/server/b.ts', 'export const s = 1;\n');
    write('src/server/http/c.ts', 'export const h = 1;\n');

    const dbPath = join(root, '.lore', 'lore.db');
    await indexCodebase({ rootDir: root, dbPath, runIndexers: false });

    const lore = openLore(dbPath);
    try {
      const autoOv = lore.overview();
      expect(autoOv.directories.map((d) => d.directory).sort()).toEqual(['src', 'src/query', 'src/server']);

      const depth1 = lore.overview({ directoryDepth: 1 });
      expect(depth1.directories).toEqual([{ directory: 'src', files: 4, symbols: 0 }]);

      const depth3 = lore.overview({ directoryDepth: 3 });
      expect(depth3.directories.map((d) => d.directory).sort()).toEqual([
        'src',
        'src/query',
        'src/server',
        'src/server/http',
      ]);
    } finally {
      lore.close();
    }
  });

  it('caches per-file source lines across multi-step same-file trace({ includeSource: true })', async () => {
    const graphRoot = fs.realpathSync(makeTmpDir());
    fs.mkdirSync(join(graphRoot, 'src'), { recursive: true });
    fs.writeFileSync(join(graphRoot, 'tsconfig.json'), '{}');
    fs.writeFileSync(join(graphRoot, 'src/chain.ts'), [
      'export function step1() {',
      '  step2();',
      '}',
      'export function step2() {',
      '  step3();',
      '}',
      'export function step3() {',
      '  return 42;',
      '}',
      '',
    ].join('\n'));

    const P = 'scip-typescript npm chain 1.0.0';
    const fnSym = (n: string) => `${P} src/\`chain.ts\`/${n}().`;
    const chainScip = join(graphRoot, 'chain.scip');
    fs.writeFileSync(chainScip, buildScipBuffer([{
      relativePath: 'src/chain.ts',
      language: 'typescript',
      symbols: ['step1', 'step2', 'step3'].map((n) => ({ symbol: fnSym(n), displayName: n, kind: 17 })),
      occurrences: [
        { range: [0, 16, 21], enclosingRange: [0, 0, 2, 1], symbol: fnSym('step1'), symbolRoles: SymbolRole.Definition },
        { range: [1, 2, 7], symbol: fnSym('step2'), symbolRoles: 0 },
        { range: [3, 16, 21], enclosingRange: [3, 0, 5, 1], symbol: fnSym('step2'), symbolRoles: SymbolRole.Definition },
        { range: [4, 2, 7], symbol: fnSym('step3'), symbolRoles: 0 },
        { range: [6, 16, 21], enclosingRange: [6, 0, 8, 1], symbol: fnSym('step3'), symbolRoles: SymbolRole.Definition },
      ],
    }], { projectRoot: pathToFileURL(graphRoot).toString() }));

    const chainDb = join(graphRoot, '.lore', 'lore.db');
    await indexCodebase({ rootDir: graphRoot, dbPath: chainDb, scipFiles: [chainScip], runIndexers: false });

    const rawDb = new Database(chainDb, { readonly: true });
    const prepareSpy = vi.spyOn(rawDb, 'prepare');
    const chainLore = new LoreIndex(rawDb);
    try {
      prepareSpy.mockClear();
      const traced = chainLore.trace({
        from: { name: 'step1' },
        to: { name: 'step3' },
        includeSource: true,
      });
      expect(traced.found).toBe(true);
      expect(traced.steps.map((s) => s.symbol.name)).toEqual(['step1', 'step2', 'step3']);
      expect(traced.steps[0]?.source).toBe('export function step1() {\n  step2();\n}');
      expect(traced.steps[1]?.source).toBe('export function step2() {\n  step3();\n}');
      expect(traced.steps[2]?.source).toBe('export function step3() {\n  return 42;\n}');

      // All 3 steps live in src/chain.ts — files table should only be queried once
      const fileQueries = prepareSpy.mock.calls.filter(([sql]) => /FROM\s+files\b/i.test(sql));
      expect(fileQueries).toHaveLength(1);

      // maxSourceLines truncation works accurately on cached lines
      prepareSpy.mockClear();
      const capped = chainLore.trace({
        from: { name: 'step1' },
        includeSource: true,
        maxSourceLines: 2,
      });
      expect(capped.steps.map((s) => s.source)).toEqual([
        'export function step1() {\n  step2();',
        'export function step2() {\n  step3();',
        'export function step3() {\n  return 42;',
      ]);
      const cappedFileQueries = prepareSpy.mock.calls.filter(([sql]) => /FROM\s+files\b/i.test(sql));
      expect(cappedFileQueries).toHaveLength(1);
    } finally {
      chainLore.close();
    }
  });

  it('does not duplicate intra-file edges in bidirectional file-anchored relations', async () => {
    const { root, scipPath, dbPath } = createFixtureWorkspace();
    await indexCodebase({ rootDir: root, dbPath, scipFiles: [scipPath], runIndexers: false });

    const lore = openLore(dbPath);
    try {
      // src/auth.ts contains intra-file call JwtAuth.verify -> validateFormat,
      // plus incoming cross-file calls handleRequest -> JwtAuth.verify -> (hop 2) main -> handleRequest.
      const res = lore.relations({
        file: 'src/auth.ts',
        direction: 'both',
        kinds: ['call'],
        depth: 2,
      });
      expect(res.anchor).toEqual({ type: 'file', path: 'src/auth.ts' });
      expect(res.depthUsed).toBe(2);
      expect(res.truncated).toBe(false);
      expect(res.edges.map((e) => [e.sourceName, e.targetName, e.sourceFile, e.hop])).toEqual([
        ['JwtAuth.verify', 'validateFormat', 'src/auth.ts', 1],
        ['handleRequest', 'JwtAuth.verify', 'src/handler.ts', 1],
        ['main', 'handleRequest', 'src/entry.ts', 2],
      ]);
    } finally {
      lore.close();
    }
  });

  it('resolves out-of-order and multi-level enclosingSymbol chains regardless of depth or sort order', async () => {
    const root = fs.realpathSync(makeTmpDir());
    fs.mkdirSync(join(root, 'src'), { recursive: true });
    fs.writeFileSync(join(root, 'tsconfig.json'), '{}');
    fs.writeFileSync(join(root, 'src/ordering.ts'), [
      'export class Grandparent {}',
      'export class Parent {}',
      'export function child() {}',
      'export class Alpha {}',
      'export class Zeta {}',
      '',
    ].join('\n'));

    const P = 'scip-typescript npm ordering 1.0.0';
    // Deliberately inverted descriptor depths: Grandparent (4) > Parent (2) > child (1)
    const grandparent = `${P} a/b/c/Grandparent#`;
    const parent = `${P} m/Parent#`;
    const child = `${P} child().`;
    // Same descriptor depth (2), child sorts lexicographically before parent
    const alpha = `${P} z/Alpha#`;
    const zeta = `${P} z/Zeta#`;

    const scipPath = join(root, 'ordering.scip');
    fs.writeFileSync(scipPath, buildScipBuffer([{
      relativePath: 'src/ordering.ts',
      language: 'typescript',
      symbols: [
        { symbol: grandparent, displayName: 'Grandparent', kind: 7 },
        { symbol: parent, displayName: 'Parent', kind: 7, enclosingSymbol: grandparent },
        { symbol: child, displayName: 'child', kind: 17, enclosingSymbol: parent },
        { symbol: alpha, displayName: 'Alpha', kind: 7, enclosingSymbol: zeta },
        { symbol: zeta, displayName: 'Zeta', kind: 7 },
      ],
      occurrences: [
        { range: [0, 13, 24], enclosingRange: [0, 0, 0, 27], symbol: grandparent, symbolRoles: SymbolRole.Definition },
        { range: [1, 13, 19], enclosingRange: [1, 0, 1, 22], symbol: parent, symbolRoles: SymbolRole.Definition },
        { range: [2, 16, 21], enclosingRange: [2, 0, 2, 26], symbol: child, symbolRoles: SymbolRole.Definition },
        { range: [3, 13, 18], enclosingRange: [3, 0, 3, 21], symbol: alpha, symbolRoles: SymbolRole.Definition },
        { range: [4, 13, 17], enclosingRange: [4, 0, 4, 20], symbol: zeta, symbolRoles: SymbolRole.Definition },
      ],
    }], { projectRoot: pathToFileURL(root).toString() }));

    const dbPath = join(root, '.lore', 'lore.db');
    await indexCodebase({ rootDir: root, dbPath, scipFiles: [scipPath], runIndexers: false });

    const lore = openLore(dbPath);
    try {
      const gpInfo = lore.inspectSymbol({ name: 'Grandparent' });
      expect(gpInfo.parent).toBeNull();
      expect(gpInfo.symbol.qualifiedName).toBe('Grandparent');
      expect(gpInfo.symbol.isExported).toBe(true);
      expect(gpInfo.children.map((c) => c.name)).toEqual(['Parent']);

      const parentInfo = lore.inspectSymbol({ name: 'Grandparent.Parent' });
      expect(parentInfo.parent?.id).toBe(gpInfo.symbol.id);
      expect(parentInfo.symbol.qualifiedName).toBe('Grandparent.Parent');
      expect(parentInfo.symbol.isExported).toBe(false);
      expect(parentInfo.children.map((c) => c.name)).toEqual(['child']);

      const childInfo = lore.inspectSymbol({ name: 'Grandparent.Parent.child' });
      expect(childInfo.parent?.id).toBe(parentInfo.symbol.id);
      expect(childInfo.symbol.qualifiedName).toBe('Grandparent.Parent.child');
      expect(childInfo.symbol.isExported).toBe(false);

      const zetaInfo = lore.inspectSymbol({ name: 'Zeta' });
      expect(zetaInfo.parent).toBeNull();
      expect(zetaInfo.symbol.isExported).toBe(true);
      expect(zetaInfo.children.map((c) => c.name)).toEqual(['Alpha']);

      const alphaInfo = lore.inspectSymbol({ name: 'Zeta.Alpha' });
      expect(alphaInfo.parent?.id).toBe(zetaInfo.symbol.id);
      expect(alphaInfo.symbol.qualifiedName).toBe('Zeta.Alpha');
      expect(alphaInfo.symbol.isExported).toBe(false);
    } finally {
      lore.close();
    }
  });

  it('guards against self-cycles and mutual cycles in malformed enclosingSymbol entries', async () => {
    const root = fs.realpathSync(makeTmpDir());
    fs.mkdirSync(join(root, 'src'), { recursive: true });
    fs.writeFileSync(join(root, 'tsconfig.json'), '{}');
    fs.writeFileSync(join(root, 'src/cycles.ts'), [
      'export class SelfCycle {}',
      'export class CycleA {}',
      'export class CycleB {}',
      '',
    ].join('\n'));

    const P = 'scip-typescript npm cycles 1.0.0';
    const selfCycle = `${P} SelfCycle#`;
    const cycleA = `${P} CycleA#`;
    const cycleB = `${P} CycleB#`;

    const scipPath = join(root, 'cycles.scip');
    fs.writeFileSync(scipPath, buildScipBuffer([{
      relativePath: 'src/cycles.ts',
      language: 'typescript',
      symbols: [
        { symbol: selfCycle, displayName: 'SelfCycle', kind: 7, enclosingSymbol: selfCycle },
        { symbol: cycleA, displayName: 'CycleA', kind: 7, enclosingSymbol: cycleB },
        { symbol: cycleB, displayName: 'CycleB', kind: 7, enclosingSymbol: cycleA },
      ],
      occurrences: [
        { range: [0, 13, 22], enclosingRange: [0, 0, 0, 25], symbol: selfCycle, symbolRoles: SymbolRole.Definition },
        { range: [1, 13, 19], enclosingRange: [1, 0, 1, 22], symbol: cycleA, symbolRoles: SymbolRole.Definition },
        { range: [2, 13, 19], enclosingRange: [2, 0, 2, 22], symbol: cycleB, symbolRoles: SymbolRole.Definition },
      ],
    }], { projectRoot: pathToFileURL(root).toString() }));

    const dbPath = join(root, '.lore', 'lore.db');
    await indexCodebase({ rootDir: root, dbPath, scipFiles: [scipPath], runIndexers: false });

    const lore = openLore(dbPath);
    try {
      const selfInfo = lore.inspectSymbol({ name: 'SelfCycle' });
      expect(selfInfo.parent).toBeNull();
      expect(selfInfo.symbol.qualifiedName).toBe('SelfCycle');
      expect(selfInfo.symbol.isExported).toBe(true);

      const cycleAInfo = lore.inspectSymbol({ name: 'CycleA' });
      const cycleBInfo = lore.inspectSymbol({ name: 'CycleB' });
      expect(cycleAInfo.parent?.id).toBe(cycleBInfo.symbol.id);
      expect(cycleBInfo.parent?.id).toBe(cycleAInfo.symbol.id);
      expect(cycleAInfo.symbol.qualifiedName).toBe('CycleB.CycleA');
      expect(cycleBInfo.symbol.qualifiedName).toBe('CycleA.CycleB');
    } finally {
      lore.close();
    }
  });

  function createEmbeddedExclusionFixture() {
    const root = fs.realpathSync(makeTmpDir());
    const write = (rel: string, content: string): void => {
      const full = join(root, rel);
      fs.mkdirSync(join(full, '..'), { recursive: true });
      fs.writeFileSync(full, content);
    };

    write('.gitignore', 'ignored-dir/\n');
    write('src/.gitignore', 'local-ignored.ts\n');
    write('tsconfig.json', '{}');
    write('src/keep.ts', 'export function keep() { return 1; }\n');

    const P = 'scip-typescript npm demo 1.0.0';
    const scipPath = join(root, 'embedded-exclusions.scip');
    const hugeText = `export function hugeFn() { return "${'a'.repeat(200)}"; }\n`;

    fs.writeFileSync(scipPath, buildScipBuffer([
      {
        relativePath: 'src/keep.ts',
        language: 'typescript',
        symbols: [{ symbol: `${P} src/\`keep.ts\`/keep().`, displayName: 'keep', kind: 17 }],
        occurrences: [
          { range: [0, 16, 20], enclosingRange: [0, 0, 0, 36], symbol: `${P} src/\`keep.ts\`/keep().`, symbolRoles: SymbolRole.Definition },
        ],
      },
      {
        // Valid non-walked embedded doc (not on disk, not excluded/gitignored/binary, under maxFileBytes)
        relativePath: 'src/virtual-valid.ts',
        language: 'typescript',
        text: 'export function virtualValidFn() { return 5; }\n',
        symbols: [{ symbol: `${P} src/\`virtual-valid.ts\`/virtualValidFn().`, displayName: 'virtualValidFn', kind: 17 }],
        occurrences: [
          { range: [0, 16, 30], enclosingRange: [0, 0, 0, 46], symbol: `${P} src/\`virtual-valid.ts\`/virtualValidFn().`, symbolRoles: SymbolRole.Definition },
        ],
      },
      {
        // Embedded text matching --exclude
        relativePath: 'generated/excluded.ts',
        language: 'typescript',
        text: 'export function excludedFn() { return helper(); }\nexport function helper() { return 0; }\n',
        symbols: [
          { symbol: `${P} generated/\`excluded.ts\`/excludedFn().`, displayName: 'excludedFn', kind: 17 },
          { symbol: `${P} generated/\`excluded.ts\`/helper().`, displayName: 'helper', kind: 17 },
        ],
        occurrences: [
          { range: [0, 16, 26], enclosingRange: [0, 0, 0, 49], symbol: `${P} generated/\`excluded.ts\`/excludedFn().`, symbolRoles: SymbolRole.Definition },
          { range: [0, 38, 44], symbol: `${P} generated/\`excluded.ts\`/helper().`, symbolRoles: 0 },
          { range: [1, 16, 22], enclosingRange: [1, 0, 1, 38], symbol: `${P} generated/\`excluded.ts\`/helper().`, symbolRoles: SymbolRole.Definition },
        ],
      },
      {
        // Embedded text matching root .gitignore
        relativePath: 'ignored-dir/gitignored.ts',
        language: 'typescript',
        text: 'export function gitignoredFn() { return 2; }\n',
        symbols: [{ symbol: `${P} ignored-dir/\`gitignored.ts\`/gitignoredFn().`, displayName: 'gitignoredFn', kind: 17 }],
        occurrences: [
          { range: [0, 16, 28], enclosingRange: [0, 0, 0, 44], symbol: `${P} ignored-dir/\`gitignored.ts\`/gitignoredFn().`, symbolRoles: SymbolRole.Definition },
        ],
      },
      {
        // Embedded text matching nested src/.gitignore
        relativePath: 'src/local-ignored.ts',
        language: 'typescript',
        text: 'export function localIgnoredFn() { return 3; }\n',
        symbols: [{ symbol: `${P} src/\`local-ignored.ts\`/localIgnoredFn().`, displayName: 'localIgnoredFn', kind: 17 }],
        occurrences: [
          { range: [0, 16, 30], enclosingRange: [0, 0, 0, 46], symbol: `${P} src/\`local-ignored.ts\`/localIgnoredFn().`, symbolRoles: SymbolRole.Definition },
        ],
      },
      {
        // Embedded text under ALWAYS_IGNORED_DIRS
        relativePath: 'node_modules/pkg/index.ts',
        language: 'typescript',
        text: 'export function depFn() { return 4; }\n',
        symbols: [{ symbol: `${P} node_modules/pkg/\`index.ts\`/depFn().`, displayName: 'depFn', kind: 17 }],
        occurrences: [
          { range: [0, 16, 21], enclosingRange: [0, 0, 0, 37], symbol: `${P} node_modules/pkg/\`index.ts\`/depFn().`, symbolRoles: SymbolRole.Definition },
        ],
      },
      {
        // Embedded text exceeding maxFileBytes
        relativePath: 'src/huge.ts',
        language: 'typescript',
        text: hugeText,
        symbols: [{ symbol: `${P} src/\`huge.ts\`/hugeFn().`, displayName: 'hugeFn', kind: 17 }],
        occurrences: [
          { range: [0, 16, 22], enclosingRange: [0, 0, 0, hugeText.length - 1], symbol: `${P} src/\`huge.ts\`/hugeFn().`, symbolRoles: SymbolRole.Definition },
        ],
      },
      {
        // Embedded text containing a NUL byte (binary)
        relativePath: 'src/binary.ts',
        language: 'typescript',
        text: 'export const bin = "\0";\n',
        symbols: [{ symbol: `${P} src/\`binary.ts\`/bin.`, displayName: 'bin', kind: 8 }],
        occurrences: [
          { range: [0, 13, 16], enclosingRange: [0, 0, 0, 23], symbol: `${P} src/\`binary.ts\`/bin.`, symbolRoles: SymbolRole.Definition },
        ],
      },
    ], { projectRoot: pathToFileURL(root).toString() }));

    return { root, scipPath, dbPath: join(root, '.lore', 'lore.db') };
  }

  it('enforces exclude, .gitignore, ALWAYS_IGNORED_DIRS, maxFileBytes, and binary checks on embedded SCIP docs while ingesting valid non-walked embedded docs', async () => {
    const { root, scipPath, dbPath } = createEmbeddedExclusionFixture();

    const summary = await indexCodebase({
      rootDir: root,
      dbPath,
      scipFiles: [scipPath],
      exclude: ['**/generated/**'],
      respectGitignore: true,
      maxFileBytes: 120,
      runIndexers: false,
    });
    expect(summary.files).toBe(2); // src/keep.ts + valid non-walked src/virtual-valid.ts
    expect(summary.symbols).toBe(2);
    expect(summary.edges).toBe(0);

    const lore = openLore(dbPath);
    try {
      // Walked file and valid non-walked embedded doc are both ingested
      expect(lore.inspectFile('src/keep.ts').file.path).toBe('src/keep.ts');
      expect(lore.inspectSymbol({ name: 'keep' }).symbol.filePath).toBe('src/keep.ts');
      expect(lore.inspectFile('src/virtual-valid.ts').file.path).toBe('src/virtual-valid.ts');
      expect(lore.inspectSymbol({ name: 'virtualValidFn' }).symbol.filePath).toBe('src/virtual-valid.ts');

      // All 6 excluded, gitignored, ignored-dir, oversized, and binary embedded docs are rejected
      expect(() => lore.inspectFile('generated/excluded.ts')).toThrow(FileNotFoundError);
      expect(() => lore.inspectFile('ignored-dir/gitignored.ts')).toThrow(FileNotFoundError);
      expect(() => lore.inspectFile('src/local-ignored.ts')).toThrow(FileNotFoundError);
      expect(() => lore.inspectFile('node_modules/pkg/index.ts')).toThrow(FileNotFoundError);
      expect(() => lore.inspectFile('src/huge.ts')).toThrow(FileNotFoundError);
      expect(() => lore.inspectFile('src/binary.ts')).toThrow(FileNotFoundError);
      expect(() => lore.inspectSymbol({ name: 'excludedFn' })).toThrow(SymbolNotFoundError);
      expect(() => lore.inspectSymbol({ name: 'helper' })).toThrow(SymbolNotFoundError);
      expect(() => lore.inspectSymbol({ name: 'gitignoredFn' })).toThrow(SymbolNotFoundError);
      expect(() => lore.inspectSymbol({ name: 'localIgnoredFn' })).toThrow(SymbolNotFoundError);
      expect(() => lore.inspectSymbol({ name: 'depFn' })).toThrow(SymbolNotFoundError);
      expect(() => lore.inspectSymbol({ name: 'hugeFn' })).toThrow(SymbolNotFoundError);
      expect(() => lore.inspectSymbol({ name: 'bin' })).toThrow(SymbolNotFoundError);
    } finally {
      lore.close();
    }
  });

  it('ingests .gitignore-matched and valid embedded SCIP docs when respectGitignore is false while still rejecting exclude, ALWAYS_IGNORED_DIRS, maxFileBytes, and binary docs', async () => {
    const { root, scipPath, dbPath } = createEmbeddedExclusionFixture();

    const summary = await indexCodebase({
      rootDir: root,
      dbPath,
      scipFiles: [scipPath],
      exclude: ['**/generated/**'],
      respectGitignore: false,
      maxFileBytes: 120,
      runIndexers: false,
    });
    expect(summary.files).toBe(4); // src/keep.ts, src/virtual-valid.ts, ignored-dir/gitignored.ts, src/local-ignored.ts
    expect(summary.symbols).toBe(4);
    expect(summary.edges).toBe(0);

    const lore = openLore(dbPath);
    try {
      // Walked, valid non-walked, and .gitignore-matched embedded docs are ingested
      expect(lore.inspectFile('src/keep.ts').file.path).toBe('src/keep.ts');
      expect(lore.inspectSymbol({ name: 'keep' }).symbol.filePath).toBe('src/keep.ts');
      expect(lore.inspectFile('src/virtual-valid.ts').file.path).toBe('src/virtual-valid.ts');
      expect(lore.inspectSymbol({ name: 'virtualValidFn' }).symbol.filePath).toBe('src/virtual-valid.ts');
      expect(lore.inspectFile('ignored-dir/gitignored.ts').file.path).toBe('ignored-dir/gitignored.ts');
      expect(lore.inspectSymbol({ name: 'gitignoredFn' }).symbol.filePath).toBe('ignored-dir/gitignored.ts');
      expect(lore.inspectFile('src/local-ignored.ts').file.path).toBe('src/local-ignored.ts');
      expect(lore.inspectSymbol({ name: 'localIgnoredFn' }).symbol.filePath).toBe('src/local-ignored.ts');

      // --exclude, ALWAYS_IGNORED_DIRS, maxFileBytes, and binary docs are still rejected
      expect(() => lore.inspectFile('generated/excluded.ts')).toThrow(FileNotFoundError);
      expect(() => lore.inspectFile('node_modules/pkg/index.ts')).toThrow(FileNotFoundError);
      expect(() => lore.inspectFile('src/huge.ts')).toThrow(FileNotFoundError);
      expect(() => lore.inspectFile('src/binary.ts')).toThrow(FileNotFoundError);
      expect(() => lore.inspectSymbol({ name: 'excludedFn' })).toThrow(SymbolNotFoundError);
      expect(() => lore.inspectSymbol({ name: 'helper' })).toThrow(SymbolNotFoundError);
      expect(() => lore.inspectSymbol({ name: 'depFn' })).toThrow(SymbolNotFoundError);
      expect(() => lore.inspectSymbol({ name: 'hugeFn' })).toThrow(SymbolNotFoundError);
      expect(() => lore.inspectSymbol({ name: 'bin' })).toThrow(SymbolNotFoundError);
    } finally {
      lore.close();
    }
  });

  describe('self-recursive call edges', () => {
    async function indexRecursiveFixture(): Promise<string> {
      const root = fs.realpathSync(makeTmpDir());
      fs.mkdirSync(join(root, 'src'), { recursive: true });
      fs.writeFileSync(join(root, 'tsconfig.json'), '{}');
      fs.writeFileSync(join(root, 'src/recursive.ts'), [
        'export function factorial(n: number): number {',
        '  if (n <= 1) return 1;',
        '  return n * factorial(n - 1);',
        '}',
        'export const countDown = (n: number): number => n <= 0 ? 0 : countDown(n - 1);',
        'export function fib(n: number): number {',
        '  if (n <= 1) return n;',
        '  return fib(n - 1) + fib(n - 2);',
        '}',
        'export class Node {',
        '  next: Node | null = null;',
        '  clone(): Node { return this; }',
        '}',
        '',
      ].join('\n'));

      const P = 'scip-typescript npm recdemo 1.0.0';
      const factorialSym = `${P} src/\`recursive.ts\`/factorial().`;
      const countDownSym = `${P} src/\`recursive.ts\`/countDown().`;
      const fibSym = `${P} src/\`recursive.ts\`/fib().`;
      const nodeSym = `${P} src/\`recursive.ts\`/Node#`;

      const scipPath = join(root, 'recursive.scip');
      fs.writeFileSync(scipPath, buildScipBuffer([{
        relativePath: 'src/recursive.ts',
        language: 'typescript',
        symbols: [
          { symbol: factorialSym, displayName: 'factorial', kind: 17 },
          { symbol: countDownSym, displayName: 'countDown', kind: 17 },
          { symbol: fibSym, displayName: 'fib', kind: 17 },
          { symbol: nodeSym, displayName: 'Node', kind: 7 },
        ],
        occurrences: [
          // Multi-line recursive function definition + duplicate non-Definition ref at declaration token + recursive call
          { range: [0, 16, 25], enclosingRange: [0, 0, 3, 1], symbol: factorialSym, symbolRoles: SymbolRole.Definition },
          { range: [0, 16, 25], symbol: factorialSym, symbolRoles: 0 },
          { range: [2, 13, 22], symbol: factorialSym, symbolRoles: 0 },
          // Single-line recursive function definition + duplicate non-Definition ref at declaration token + same-line recursive call
          { range: [4, 13, 22], enclosingRange: [4, 0, 4, 78], symbol: countDownSym, symbolRoles: SymbolRole.Definition },
          { range: [4, 13, 22], symbol: countDownSym, symbolRoles: 0 },
          { range: [4, 61, 70], symbol: countDownSym, symbolRoles: 0 },
          // Multi-line function with two recursive calls on the same line at different columns
          { range: [5, 16, 19], enclosingRange: [5, 0, 8, 1], symbol: fibSym, symbolRoles: SymbolRole.Definition },
          { range: [7, 9, 12], symbol: fibSym, symbolRoles: 0 },
          { range: [7, 22, 25], symbol: fibSym, symbolRoles: 0 },
          // Class referencing its own type in a field and method return annotation
          { range: [9, 13, 17], enclosingRange: [9, 0, 12, 1], symbol: nodeSym, symbolRoles: SymbolRole.Definition },
          { range: [10, 8, 12], symbol: nodeSym, symbolRoles: 0 },
          { range: [11, 11, 15], symbol: nodeSym, symbolRoles: 0 },
        ],
      }], { projectRoot: pathToFileURL(root).toString() }));

      const dbPath = join(root, '.lore', 'lore.db');
      await indexCodebase({ rootDir: root, dbPath, scipFiles: [scipPath], runIndexers: false });
      return dbPath;
    }

    it('preserves multi-line and single-line self-recursive calls while suppressing declaration tokens and non-call self-refs', async () => {
      const lore = openLore(await indexRecursiveFixture());
      try {
        // Multi-line recursive call edge is preserved; duplicate declaration occurrence is suppressed
        const fact = lore.inspectSymbol({ name: 'factorial' });
        expect(fact.counts.callers).toBe(1);
        expect(fact.counts.callees).toBe(1);
        expect(fact.preview.callers[0]?.sourceId).toBe(fact.symbol.id);
        expect(fact.preview.callers[0]?.targetId).toBe(fact.symbol.id);
        expect(fact.preview.callers[0]?.kind).toBe('call');
        expect(fact.preview.callers[0]?.line).toBe(3);
        expect(fact.preview.callers[0]?.col).toBe(14);

        const factIn = lore.relations({ symbol: { name: 'factorial' }, direction: 'incoming', kinds: ['call'], depth: 5 });
        expect(factIn.edges).toHaveLength(1);
        expect(factIn.edges[0]?.hop).toBe(1);
        expect(factIn.edges[0]?.sourceId).toBe(fact.symbol.id);
        expect(factIn.edges[0]?.targetId).toBe(fact.symbol.id);

        const factOut = lore.relations({ symbol: { name: 'factorial' }, direction: 'outgoing', kinds: ['call'], depth: 5 });
        expect(factOut.edges).toHaveLength(1);
        expect(factOut.edges[0]?.hop).toBe(1);

        const factBoth = lore.relations({ symbol: { name: 'factorial' }, direction: 'both', kinds: ['call'], depth: 5 });
        expect(factBoth.edges).toHaveLength(1);

        // Single-line recursive call on same line as declaration is preserved; exact declaration token is suppressed
        const countDown = lore.inspectSymbol({ name: 'countDown' });
        expect(countDown.counts.callers).toBe(1);
        expect(countDown.counts.callees).toBe(1);
        expect(countDown.preview.callees[0]?.sourceId).toBe(countDown.symbol.id);
        expect(countDown.preview.callees[0]?.targetId).toBe(countDown.symbol.id);
        expect(countDown.preview.callees[0]?.line).toBe(5);
        expect(countDown.preview.callees[0]?.col).toBe(62);

        // Non-call self-references (class type_ref in field/method signature) remain suppressed
        const node = lore.inspectSymbol({ name: 'Node' });
        expect(node.counts.typeUsers).toBe(0);
        expect(node.counts.typeDeps).toBe(0);
      } finally {
        lore.close();
      }
    });

    it('preserves distinct same-line recursive calls in inspectSymbol and relations (incoming, outgoing, and both)', async () => {
      const lore = openLore(await indexRecursiveFixture());
      try {
        const fib = lore.inspectSymbol({ name: 'fib' });
        expect(fib.counts.callers).toBe(2);
        expect(fib.counts.callees).toBe(2);

        const expectedEdges = [
          { sourceId: fib.symbol.id, targetId: fib.symbol.id, kind: 'call', line: 8, col: 10 },
          { sourceId: fib.symbol.id, targetId: fib.symbol.id, kind: 'call', line: 8, col: 23 },
        ];
        const summarize = (edges: ReadonlyArray<{ sourceId: string | null; targetId: string; kind: string; line: number | null; col: number | null }>) =>
          edges.map((e) => ({
            sourceId: e.sourceId,
            targetId: e.targetId,
            kind: e.kind,
            line: e.line,
            col: e.col,
          }));

        for (const direction of ['incoming', 'outgoing', 'both'] as const) {
          const res = lore.relations({ symbol: { name: 'fib' }, direction, kinds: ['call'] });
          expect(res.edges).toHaveLength(2);
          expect(summarize(res.edges)).toEqual(expectedEdges);
        }
      } finally {
        lore.close();
      }
    });

    it('terminates cleanly when tracing call trees and paths on self-recursive functions', async () => {
      const lore = openLore(await indexRecursiveFixture());
      try {
        const factTree = lore.trace({ from: { name: 'factorial' }, maxDepth: 10, maxNodes: 20 });
        expect(factTree.mode).toBe('call_tree');
        expect(factTree.truncated).toBe(false);
        expect(factTree.steps.map((s) => s.symbol.name)).toEqual(['factorial']);

        const fibTree = lore.trace({ from: { name: 'fib' }, maxDepth: 10, maxNodes: 20 });
        expect(fibTree.mode).toBe('call_tree');
        expect(fibTree.truncated).toBe(false);
        expect(fibTree.steps.map((s) => s.symbol.name)).toEqual(['fib']);

        const selfTrace = lore.trace({ from: { name: 'factorial' }, to: { name: 'factorial' }, maxDepth: 10 });
        expect(selfTrace.found).toBe(true);
        expect(selfTrace.steps).toHaveLength(1);

        const unreachableTrace = lore.trace({ from: { name: 'factorial' }, to: { name: 'fib' }, maxDepth: 10 });
        expect(unreachableTrace.found).toBe(false);
        expect(unreachableTrace.steps).toEqual([]);
      } finally {
        lore.close();
      }
    });
  });

  function createReopenFixtureWorkspace() {
    const root = fs.realpathSync(makeTmpDir());
    fs.mkdirSync(join(root, 'src'), { recursive: true });
    fs.writeFileSync(join(root, 'tsconfig.json'), '{}');
    fs.writeFileSync(join(root, 'src/alpha.ts'), 'export function alpha() {\n  return 1;\n}\n');

    const P = 'scip-typescript npm reopen 1.0.0';
    const alphaSym = `${P} src/\`alpha.ts\`/alpha().`;
    const betaSym = `${P} src/\`beta.ts\`/beta().`;

    const scipV1 = join(root, 'v1.scip');
    fs.writeFileSync(scipV1, buildScipBuffer([{
      relativePath: 'src/alpha.ts',
      language: 'typescript',
      symbols: [{ symbol: alphaSym, displayName: 'alpha', kind: 17 }],
      occurrences: [
        { range: [0, 16, 21], enclosingRange: [0, 0, 2, 1], symbol: alphaSym, symbolRoles: SymbolRole.Definition },
      ],
    }], { projectRoot: pathToFileURL(root).toString() }));

    const dbPath = join(root, '.lore', 'lore.db');

    const prepareV2Scip = (): string => {
      fs.writeFileSync(join(root, 'src/alpha.ts'), 'export function alpha() {\n  return 2;\n}\n');
      fs.writeFileSync(join(root, 'src/beta.ts'), 'import { alpha } from "./alpha";\nexport function beta() {\n  return alpha();\n}\n');
      const scipV2 = join(root, 'v2.scip');
      fs.writeFileSync(scipV2, buildScipBuffer([
        {
          relativePath: 'src/alpha.ts',
          language: 'typescript',
          symbols: [{ symbol: alphaSym, displayName: 'alpha', kind: 17 }],
          occurrences: [
            { range: [0, 16, 21], enclosingRange: [0, 0, 2, 1], symbol: alphaSym, symbolRoles: SymbolRole.Definition },
          ],
        },
        {
          relativePath: 'src/beta.ts',
          language: 'typescript',
          symbols: [{ symbol: betaSym, displayName: 'beta', kind: 17 }],
          occurrences: [
            { range: [0, 9, 14], symbol: alphaSym, symbolRoles: SymbolRole.Import },
            { range: [1, 16, 20], enclosingRange: [1, 0, 3, 1], symbol: betaSym, symbolRoles: SymbolRole.Definition },
            { range: [2, 9, 14], symbol: alphaSym, symbolRoles: 0 },
          ],
        },
      ], { projectRoot: pathToFileURL(root).toString() }));
      return scipV2;
    };

    return { root, dbPath, scipV1, prepareV2Scip };
  }

  function createIncompatibleSchemaDb(dbPath: string): void {
    const badDb = createFreshDb(dbPath);
    try {
      badDb.pragma('user_version = 999');
      badDb.pragma('journal_mode = DELETE');
    } finally {
      badDb.close();
    }
  }

  it.skipIf(process.platform === 'win32')('reopens transparently across all query methods after live atomic DB replacement (POSIX)', async () => {
    const { root, dbPath, scipV1, prepareV2Scip } = createReopenFixtureWorkspace();
    await indexCodebase({ rootDir: root, dbPath, scipFiles: [scipV1], runIndexers: false });

    const lore = openLore(dbPath);
    try {
      expect(lore.status().files).toBe(1);
      expect(lore.status().symbols).toBe(1);
      expect(lore.overview().symbols).toBe(1);
      expect(lore.search({ query: 'beta' }).symbols).toEqual([]);
      expect(lore.inspectSymbol({ name: 'alpha' }).symbol.name).toBe('alpha');

      const scipV2 = prepareV2Scip();
      await indexCodebase({ rootDir: root, dbPath, scipFiles: [scipV2], runIndexers: false });

      // Same LoreIndex instance immediately sees all updated data across every query method
      expect(lore.status().files).toBe(2);
      expect(lore.status().symbols).toBe(2);
      expect(lore.overview().files).toBe(2);
      expect(lore.search({ query: 'beta' }).symbols[0]?.name).toBe('beta');
      expect(lore.inspectSymbol({ name: 'beta' }).symbol.filePath).toBe('src/beta.ts');
      expect(lore.inspectFile('src/beta.ts').symbols[0]?.name).toBe('beta');
      expect(lore.fileGraph().edges).toEqual([
        { sourceFile: 'src/beta.ts', targetFile: 'src/alpha.ts', weight: 2, kinds: { call: 1, import: 1 } },
      ]);
      expect(lore.listFileImports().map((i) => ({ src: i.sourceFile, tgt: i.targetFile }))).toEqual([
        { src: 'src/beta.ts', tgt: 'src/alpha.ts' },
      ]);
      expect(lore.relations({ symbol: { name: 'alpha' }, direction: 'incoming', kinds: ['call'] }).edges[0]?.sourceName).toBe('beta');
      expect(lore.trace({ from: { name: 'beta' }, to: { name: 'alpha' } }).found).toBe(true);
      expect(lore.source({ path: 'src/alpha.ts' }).content).toContain('return 2;');
    } finally {
      lore.close();
    }
  });

  it.skipIf(process.platform === 'win32')('preserves live handle across transient deletion, corrupt bytes, and schema-incompatible replacement (POSIX)', async () => {
    const { root, dbPath, scipV1, prepareV2Scip } = createReopenFixtureWorkspace();
    await indexCodebase({ rootDir: root, dbPath, scipFiles: [scipV1], runIndexers: false });

    const lore = openLore(dbPath);
    try {
      expect(lore.status().files).toBe(1);

      // Transient missing DB file keeps existing handle alive instead of crashing
      fs.unlinkSync(dbPath);
      expect(lore.status().files).toBe(1);

      // Corrupt replacement throws a SQLite error without destroying the existing handle
      fs.writeFileSync(dbPath, Buffer.from('not-a-sqlite-database'));
      expect(() => lore.status()).toThrow(/not a database/i);
      fs.unlinkSync(dbPath);
      expect(lore.status().files).toBe(1);

      // Schema-incompatible SQLite DB throws LoreSchemaError without destroying the existing handle
      createIncompatibleSchemaDb(dbPath);
      expect(() => lore.status()).toThrow(LoreSchemaError);
      expect(() => lore.status()).toThrow(/Incompatible Lore schema/i);
      fs.unlinkSync(dbPath);
      expect(lore.status().files).toBe(1);

      // Restoring a valid DB recovers immediately and picks up the new data
      const scipV2 = prepareV2Scip();
      await indexCodebase({ rootDir: root, dbPath, scipFiles: [scipV2], runIndexers: false });
      expect(lore.status().files).toBe(2);
      expect(lore.search({ query: 'beta' }).symbols[0]?.name).toBe('beta');
    } finally {
      lore.close();
    }
  });

  it('reopens via ensureFreshDb and handles missing, corrupt, and schema-incompatible files cross-platform', async () => {
    const { root, dbPath, scipV1 } = createReopenFixtureWorkspace();
    const memDb = createFreshDb(':memory:');
    setMeta(memDb, 'root_dir', root);
    setMeta(memDb, 'indexed_at', '2026-01-01T00:00:00.000Z');

    // Backed by an in-memory handle pointing at a not-yet-created dbPath so every step
    // runs cleanly on Windows without renaming or unlinking over an open OS file handle.
    const lore = new LoreIndex(memDb, dbPath);
    try {
      expect(lore.status().files).toBe(0);

      fs.mkdirSync(join(root, '.lore'), { recursive: true });
      fs.writeFileSync(dbPath, Buffer.from('not-a-sqlite-database'));
      expect(() => lore.status()).toThrow(/not a database/i);
      fs.unlinkSync(dbPath);
      expect(lore.status().files).toBe(0);

      createIncompatibleSchemaDb(dbPath);
      expect(() => lore.status()).toThrow(LoreSchemaError);
      expect(() => lore.status()).toThrow(/Incompatible Lore schema/i);
      fs.unlinkSync(dbPath);
      expect(lore.status().files).toBe(0);

      await indexCodebase({ rootDir: root, dbPath, scipFiles: [scipV1], runIndexers: false });
      expect(lore.status().files).toBe(1);
      expect(lore.inspectSymbol({ name: 'alpha' }).symbol.name).toBe('alpha');
    } finally {
      lore.close();
    }
  });

  it('does not reopen a closed LoreIndex after the database file is replaced', async () => {
    const { root, dbPath, scipV1, prepareV2Scip } = createReopenFixtureWorkspace();
    await indexCodebase({ rootDir: root, dbPath, scipFiles: [scipV1], runIndexers: false });

    const lore = openLore(dbPath);
    expect(lore.status().files).toBe(1);
    lore.close();
    lore.close(); // idempotent

    const scipV2 = prepareV2Scip();
    await indexCodebase({ rootDir: root, dbPath, scipFiles: [scipV2], runIndexers: false });
    expect(() => lore.status()).toThrow(/database connection is not open/i);
  });

  it('supports direct in-memory new LoreIndex(db) without a backing file path', () => {
    const root = fs.realpathSync(makeTmpDir());
    const memDb = createFreshDb(':memory:');
    setMeta(memDb, 'root_dir', root);
    setMeta(memDb, 'indexed_at', '2026-01-01T00:00:00.000Z');
    const memLore = new LoreIndex(memDb);
    try {
      expect(memLore.status().files).toBe(0);
      expect(memLore.overview().rootDir).toBe(root);
      expect(memLore.search({ query: 'anything' }).symbols).toEqual([]);
    } finally {
      memLore.close();
      memLore.close();
    }
  });
});

describe('LoreIndex.search BM25 scoring', () => {
  function createSearchIndex(
    symbols: Array<{ name: string; documentation?: string }>,
  ): LoreIndex {
    const db = createFreshDb(':memory:');
    db.prepare(
      'INSERT INTO files (path, language, hash, mtime_ms, size_bytes, line_count, source, scip_indexed) VALUES (?, ?, ?, ?, ?, ?, ?, 1)',
    ).run('src/fixture.ts', 'typescript', 'h1', 0, 10, 1, '');

    const insertSym = db.prepare(`
      INSERT INTO symbols (
        id, scip_id, file_path, name, qualified_name, tokens, kind, parent_id,
        start_line, start_col, end_line, end_col, selection_line, selection_col,
        signature, documentation, is_exported
      ) VALUES (?, ?, 'src/fixture.ts', ?, ?, ?, 'function', NULL, 1, 1, 1, 10, 1, 1, ?, ?, 1)
    `);

    for (const [i, sym] of symbols.entries()) {
      insertSym.run(
        `sym-${i}`,
        `scip-${i}`,
        sym.name,
        sym.name,
        splitIdentifierTokens(sym.name),
        `function ${sym.name}()`,
        sym.documentation ?? null,
      );
    }

    return new LoreIndex(db);
  }

  it('orders BM25 FTS5 scores monotonically with name matches outscoring doc-only matches and exact matches at 100', () => {
    const lore = createSearchIndex([
      { name: 'alphaToken' },
      { name: 'alphaTokenValidator' },
      { name: 'unrelatedHelper', documentation: 'Mentions alphaToken in docs only.' },
      // Extra non-matching symbols so IDF > 0 for the 3 matching rows
      ...Array.from({ length: 7 }, (_, i) => ({ name: `otherSymbol${i}` })),
    ]);

    try {
      const res = lore.search({ query: 'alphaToken' });
      expect(res.symbols.map((s) => s.name)).toEqual([
        'alphaToken',
        'alphaTokenValidator',
        'unrelatedHelper',
      ]);

      const [exactHit, nameHit, docHit] = res.symbols;
      expect(exactHit!.score).toBe(100);
      expect(nameHit!.score).toBeLessThan(99);
      expect(nameHit!.score).toBeGreaterThan(docHit!.score);
      expect(docHit!.score).toBeGreaterThan(0);

      // Pure FTS5 query (no exact match): monotonic order and name matches outscore doc-only match
      const ftsOnly = lore.search({ query: 'alpha' });
      expect(ftsOnly.symbols.map((s) => s.name)).toEqual([
        'alphaToken',
        'alphaTokenValidator',
        'unrelatedHelper',
      ]);

      const [ftsName1, ftsName2, ftsDoc] = ftsOnly.symbols;
      expect(ftsName1!.score).toBeLessThan(100);
      expect(ftsName1!.score).toBeGreaterThanOrEqual(ftsName2!.score);
      expect(ftsName2!.score).toBeGreaterThan(ftsDoc!.score);
      expect(ftsDoc!.score).toBeGreaterThan(0);
    } finally {
      lore.close();
    }
  });

  it('keeps non-exact FTS5 scores finite and clamped in [0, 100) when IDF <= 0 in tiny 1- and 2-symbol DBs', () => {
    const single = createSearchIndex([{ name: 'alphaToken' }]);
    try {
      const fts = single.search({ query: 'alpha' });
      expect(fts.symbols).toHaveLength(1);
      expect(Number.isFinite(fts.symbols[0]!.score)).toBe(true);
      expect(fts.symbols[0]!.score).toBeGreaterThanOrEqual(0);
      expect(fts.symbols[0]!.score).toBeLessThan(100);

      const exact = single.search({ query: 'alphaToken' });
      expect(exact.symbols).toHaveLength(1);
      expect(exact.symbols[0]!.score).toBe(100);
    } finally {
      single.close();
    }

    const pair = createSearchIndex([
      { name: 'alphaToken' },
      { name: 'alphaTokenValidator' },
    ]);
    try {
      const mixed = pair.search({ query: 'alphaToken' });
      expect(mixed.symbols.map((s) => s.name)).toEqual(['alphaToken', 'alphaTokenValidator']);
      expect(mixed.symbols[0]!.score).toBe(100);
      expect(Number.isFinite(mixed.symbols[1]!.score)).toBe(true);
      expect(mixed.symbols[1]!.score).toBeGreaterThanOrEqual(0);
      expect(mixed.symbols[1]!.score).toBeLessThan(100);

      const ftsOnly = pair.search({ query: 'alpha' });
      expect(ftsOnly.symbols).toHaveLength(2);
      for (const sym of ftsOnly.symbols) {
        expect(Number.isFinite(sym.score)).toBe(true);
        expect(sym.score).toBeGreaterThanOrEqual(0);
        expect(sym.score).toBeLessThan(100);
      }
      expect(ftsOnly.symbols[0]!.score).toBeGreaterThanOrEqual(ftsOnly.symbols[1]!.score);
    } finally {
      pair.close();
    }
  });

  it('restricts unit discovery, indexer execution, and embedded SCIP ingestion via include and languages filters', async () => {
    const root = fs.realpathSync(makeTmpDir());
    const write = (rel: string, content: string): void => {
      const full = join(root, rel);
      fs.mkdirSync(join(full, '..'), { recursive: true });
      fs.writeFileSync(full, content);
    };

    write('pom.xml', '<project><modules><module>core</module></modules></project>');
    write('core/src/App.java', 'public class App {}\n');
    write('core/src/Util.scala', 'object Util {}\n');
    write('other/src/Skip.java', 'public class Skip {}\n');
    write('scripts/helper.py', 'def helper(): pass\n');
    write('web/package.json', '{}');
    write('web/index.ts', 'export const x = 1;\n');

    // Precomputed SCIP index also includes embedded text for out-of-scope files;
    // include/languages filtering must prevent them from leaking into lore.db.
    const scipPath = join(root, 'mixed.scip');
    fs.writeFileSync(scipPath, buildScipBuffer([
      {
        relativePath: 'core/src/App.java',
        language: 'java',
        symbols: [{ symbol: 'scip-java maven p 1 App#', displayName: 'App', kind: 7 }],
        occurrences: [{ range: [0, 13, 16], symbol: 'scip-java maven p 1 App#', symbolRoles: SymbolRole.Definition }],
      },
      {
        relativePath: 'scripts/helper.py',
        language: 'python',
        text: 'def helper(): pass\n',
        symbols: [{ symbol: 'scip-python python p 1 helper/helper().', displayName: 'helper', kind: 17 }],
        occurrences: [{ range: [0, 4, 10], symbol: 'scip-python python p 1 helper/helper().', symbolRoles: SymbolRole.Definition }],
      },
      {
        relativePath: 'other/src/Skip.java',
        language: 'java',
        text: 'public class Skip {}\n',
        symbols: [{ symbol: 'scip-java maven p 1 Skip#', displayName: 'Skip', kind: 7 }],
        occurrences: [{ range: [0, 13, 17], symbol: 'scip-java maven p 1 Skip#', symbolRoles: SymbolRole.Definition }],
      },
    ], { projectRoot: pathToFileURL(root).toString() }));

    const executedCommands: string[] = [];
    const dbPath = join(root, '.lore', 'filtered.db');
    const summary = await indexCodebase({
      rootDir: root,
      dbPath,
      include: ['core/**'],
      languages: ['java'],
      scipFiles: [scipPath],
      runIndexers: true,
      _runnerSeams: {
        resolveCommand: (cmd) => `/bin/${cmd}`,
        exec: async (cmd, args) => {
          executedCommands.push(cmd);
          const outIdx = args.indexOf('--output');
          if (outIdx >= 0) fs.writeFileSync(args[outIdx + 1]!, buildScipBuffer([]));
        },
      },
    });

    // Only the JVM unit (anchored at root pom.xml) was discovered and invoked — never python or js-ts
    expect(summary.units.map((u) => u.id)).toEqual(['jvm:.']);
    expect(executedCommands).toEqual(['/bin/scip-java']);
    expect(summary.files).toBe(1);
    expect(summary.symbols).toBe(1);

    const lore = openLore(dbPath);
    try {
      const files = lore.search({ query: '', target: 'files' }).files;
      expect(files.map((f) => f.path)).toEqual(['core/src/App.java']);
      expect(lore.search({ query: '', target: 'symbols' }).symbols.map((s) => s.name)).toEqual(['App']);
    } finally {
      lore.close();
    }
  });

  it('assigns embedded SCIP .h documents to the filtered C++ language and treats .ipp inline headers as exported', async () => {
    const root = fs.realpathSync(makeTmpDir());
    fs.mkdirSync(join(root, 'include'), { recursive: true });
    fs.mkdirSync(join(root, 'src'), { recursive: true });
    fs.writeFileSync(join(root, 'CMakeLists.txt'), 'project(demo)\n');
    fs.writeFileSync(join(root, 'include/detail.ipp'), 'static inline int detail_fn() { return 1; }\n');
    fs.writeFileSync(join(root, 'src/impl.cpp'), 'int impl_fn() { return 2; }\n');
    fs.writeFileSync(join(root, 'src/legacy.c'), 'int c_only(void) { return 3; }\n');

    const scipPath = join(root, 'cpp.scip');
    fs.writeFileSync(scipPath, buildScipBuffer([
      {
        relativePath: 'include/detail.ipp',
        language: 'cpp',
        symbols: [{ symbol: 'scip-clang . . . $ detail_fn(1111).', displayName: 'detail_fn', kind: 17 }],
        occurrences: [{ range: [0, 18, 27], symbol: 'scip-clang . . . $ detail_fn(1111).', symbolRoles: SymbolRole.Definition }],
      },
      {
        // Embedded generated header not on disk with empty SCIP language
        relativePath: 'include/generated.h',
        language: '',
        text: 'static inline int gen_fn() { return 4; }\n',
        symbols: [{ symbol: 'scip-clang . . . $ gen_fn(2222).', displayName: 'gen_fn', kind: 17 }],
        occurrences: [{ range: [0, 18, 24], symbol: 'scip-clang . . . $ gen_fn(2222).', symbolRoles: SymbolRole.Definition }],
      },
      {
        // Embedded C-tagged header not on disk under a cpp-only filter
        relativePath: 'include/c_tagged.h',
        language: 'c',
        text: 'int c_tagged_fn();\n',
        symbols: [{ symbol: 'scip-clang . . . $ c_tagged_fn(3333).', displayName: 'c_tagged_fn', kind: 17 }],
        occurrences: [{ range: [0, 4, 15], symbol: 'scip-clang . . . $ c_tagged_fn(3333).', symbolRoles: SymbolRole.Definition }],
      },
      {
        // Embedded .c file should stay excluded under languages: ['cpp']
        relativePath: 'src/embedded_legacy.c',
        language: 'c',
        text: 'int excluded_c(void) { return 0; }\n',
        symbols: [{ symbol: 'scip-clang . . . $ excluded_c(4444).', displayName: 'excluded_c', kind: 17 }],
        occurrences: [{ range: [0, 4, 14], symbol: 'scip-clang . . . $ excluded_c(4444).', symbolRoles: SymbolRole.Definition }],
      },
    ], { projectRoot: pathToFileURL(root).toString() }));

    const dbPath = join(root, '.lore', 'cpp.db');
    await indexCodebase({
      rootDir: root,
      dbPath,
      languages: ['cpp'],
      scipFiles: [scipPath],
      runIndexers: false,
    });

    const lore = openLore(dbPath);
    try {
      const files = lore.listFiles();
      expect(files.map((f) => [f.path, f.language])).toEqual([
        ['include/c_tagged.h', 'cpp'],
        ['include/detail.ipp', 'cpp'],
        ['include/generated.h', 'cpp'],
        ['src/impl.cpp', 'cpp'],
      ]);
      expect(lore.inspectSymbol({ name: 'detail_fn' }).symbol.isExported).toBe(true);
      expect(lore.inspectSymbol({ name: 'gen_fn' }).symbol.isExported).toBe(true);
    } finally {
      lore.close();
    }
  });

  it('strict mode throws LoreIndexingError, cleans up staging DBs, and leaves any existing dbPath intact', async () => {
    const root = fs.realpathSync(makeTmpDir());
    fs.writeFileSync(join(root, 'tsconfig.json'), '{}');
    fs.writeFileSync(join(root, 'a.ts'), 'export function hi() { return 1; }\n');
    const scipPath = join(root, 'good.scip');
    fs.writeFileSync(scipPath, buildScipBuffer([{
      relativePath: 'a.ts',
      language: 'typescript',
      symbols: [{ symbol: 'scip-typescript npm p 1 a/hi().', displayName: 'hi', kind: 17 }],
      occurrences: [{ range: [0, 16, 18], symbol: 'scip-typescript npm p 1 a/hi().', symbolRoles: SymbolRole.Definition }],
    }], { projectRoot: pathToFileURL(root).toString() }));

    const outDir = join(root, '.lore');
    const dbPath = join(outDir, 'lore.db');

    // 1. Precomputed SCIP covering all units succeeds under strict: true
    const ok = await indexCodebase({
      rootDir: root,
      dbPath,
      scipFiles: [scipPath],
      runIndexers: false,
      strict: true,
    });
    expect(ok.symbols).toBe(1);
    const existingBytes = fs.readFileSync(dbPath);

    // 2. Indexer failure without precomputed SCIP fails fast, exposes failedUnits, and preserves existing dbPath
    let caughtFail: unknown;
    try {
      await indexCodebase({
        rootDir: root,
        dbPath,
        strict: true,
        _runnerSeams: {
          resolveCommand: () => '/bin/scip-typescript',
          exec: async () => { throw new Error('tsc exploded'); },
        },
      });
    } catch (err) {
      caughtFail = err;
    }
    expect(caughtFail).toBeInstanceOf(LoreIndexingError);
    const indexingErr = caughtFail as LoreIndexingError;
    expect(indexingErr.code).toBe('INDEXING_FAILED');
    expect(indexingErr.failedUnits).toHaveLength(1);
    expect(indexingErr.failedUnits[0]!.id).toBe('js-ts:.');
    expect(indexingErr.failedUnits[0]!.status).toBe('failed');
    expect(indexingErr.message).toContain('tsc exploded');
    expect(fs.readFileSync(dbPath).equals(existingBytes)).toBe(true);
    expect(fs.readdirSync(outDir).filter((f) => f.startsWith('.lore-staging-'))).toEqual([]);

    // 3. Precomputed SCIP leaving an uncovered unit fails after reconciliation, removes staging DB, and preserves dbPath
    fs.writeFileSync(join(root, 'helper.py'), 'def help(): pass\n');
    let caughtUncovered: unknown;
    try {
      await indexCodebase({
        rootDir: root,
        dbPath,
        scipFiles: [scipPath],
        runIndexers: false,
        strict: true,
      });
    } catch (err) {
      caughtUncovered = err;
    }
    expect(caughtUncovered).toBeInstanceOf(LoreIndexingError);
    const uncoveredErr = caughtUncovered as LoreIndexingError;
    expect(uncoveredErr.failedUnits.map((u) => ({ id: u.id, status: u.status }))).toEqual([
      { id: 'python:.', status: 'unindexed' },
    ]);
    expect(fs.readFileSync(dbPath).equals(existingBytes)).toBe(true);
    expect(fs.readdirSync(outDir).filter((f) => f.startsWith('.lore-staging-'))).toEqual([]);
  });

  it('lists all files deterministically and supports unbounded/high-limit library reads on search() and relations()', () => {
    const dir = makeTmpDir();
    const dbPath = join(dir, 'bulk.db');
    const db = createFreshDb(dbPath);
    try {
      setMeta(db, 'root_dir', dir);
      setMeta(db, 'indexed_at', '2026-01-01T00:00:00Z');
      db.prepare(`
        INSERT INTO units (id, root_path, ecosystem, manifest_path, manifest_hash, indexer, status, error)
        VALUES ('js-ts:.', '.', 'js-ts', 'package.json', NULL, 'scip-typescript', 'indexed', NULL),
               ('python:py', 'py', 'python', 'py/pyproject.toml', NULL, 'scip-python', 'indexed', NULL)
      `).run();

      const insertFile = db.prepare(`
        INSERT INTO files (path, language, unit_id, hash, mtime_ms, size_bytes, line_count, source, scip_indexed)
        VALUES (?, ?, ?, 'h', 0, 10, 1, 'export {}', 1)
      `);
      const insertSymbol = db.prepare(`
        INSERT INTO symbols (
          id, scip_id, file_path, name, qualified_name, tokens, kind, parent_id,
          start_line, start_col, end_line, end_col, selection_line, selection_col,
          signature, documentation, is_exported
        ) VALUES (?, ?, ?, ?, ?, ?, 'function', NULL, 1, 1, 1, 10, 1, 1, NULL, NULL, 1)
      `);
      const insertEdge = db.prepare(`
        INSERT INTO edges (kind, source_id, source_file, target_id, target_name, target_scip_id, line, col, roles)
        VALUES ('call', ?, ?, ?, ?, NULL, ?, 1, 0)
      `);
      const insertImport = db.prepare(`
        INSERT INTO file_imports (source_file, target_file, raw_specifier, external_package, line)
        VALUES (?, ?, ?, NULL, 1)
      `);

      db.transaction(() => {
        // 220 TS files + 30 Python files = 250 total files (exceeds the old 200 clamp)
        for (let i = 0; i < 220; i++) {
          const pad = String(i).padStart(3, '0');
          const filePath = `src/mod_${pad}.ts`;
          insertFile.run(filePath, 'typescript', 'js-ts:.');
          const symId = `ts_sym_${pad}`;
          const name = `handleItem_${pad}`;
          insertSymbol.run(symId, `scip-ts ${pad}`, filePath, name, name, splitIdentifierTokens(name));
        }
        for (let i = 0; i < 30; i++) {
          const pad = String(i).padStart(3, '0');
          const filePath = `py/worker_${pad}.py`;
          insertFile.run(filePath, 'python', 'python:py');
          insertImport.run('src/mod_000.ts', filePath, filePath);
        }

        // Hub symbol & hub file with 1,050 outgoing call edges (exceeds the old 1,000 clamp)
        for (let i = 1; i <= 1050; i++) {
          const targetIdx = String(i % 220).padStart(3, '0');
          insertEdge.run('ts_sym_000', 'src/mod_000.ts', `ts_sym_${targetIdx}`, `handleItem_${targetIdx}`, i);
        }
      })();
    } finally {
      db.close();
    }

    const lore = openLore(dbPath);
    try {
      // listFiles(): all files in deterministic path ASC order without cap
      const allFiles = lore.listFiles();
      expect(allFiles).toHaveLength(250);
      expect(allFiles[0]!.path).toBe('py/worker_000.py');
      expect(allFiles[249]!.path).toBe('src/mod_219.ts');

      const tsFiles = lore.listFiles({ language: 'typescript' });
      expect(tsFiles).toHaveLength(220);

      const pyFiles = lore.listFiles({ unit: 'python:py' });
      expect(pyFiles).toHaveLength(30);

      const prefixedFiles = lore.listFiles({ pathPrefix: 'src/' });
      expect(prefixedFiles).toHaveLength(220);

      const absPrefixedFiles = lore.listFiles({ pathPrefix: join(dir, 'py') });
      expect(absPrefixedFiles).toHaveLength(30);

      // search(): default limit stays 20; limit: null and high explicit limit exceed 200
      expect(lore.search({ query: '', target: 'both' }).symbols).toHaveLength(20);
      expect(lore.search({ query: '', target: 'both' }).files).toHaveLength(20);

      const unboundedSearch = lore.search({ query: '', target: 'both', limit: null });
      expect(unboundedSearch.symbols).toHaveLength(220);
      expect(unboundedSearch.files).toHaveLength(250);

      const highLimitFts = lore.search({ query: 'handleItem', target: 'symbols', limit: 215 });
      expect(highLimitFts.symbols).toHaveLength(215);

      const unboundedFts = lore.search({ query: 'handleItem', target: 'symbols', limit: null });
      expect(unboundedFts.symbols).toHaveLength(220);

      // relations(): default limit stays 200; limit: null and high explicit limit exceed 1000
      const defaultRel = lore.relations({ symbol: { id: 'ts_sym_000' }, direction: 'outgoing', kinds: ['call'] });
      expect(defaultRel.edges).toHaveLength(200);
      expect(defaultRel.truncated).toBe(true);

      const unboundedSymRel = lore.relations({
        symbol: { id: 'ts_sym_000' },
        direction: 'outgoing',
        kinds: ['call'],
        limit: null,
      });
      expect(unboundedSymRel.edges).toHaveLength(1050);
      expect(unboundedSymRel.truncated).toBe(false);

      const unboundedSymBoth = lore.relations({
        symbol: { id: 'ts_sym_000' },
        direction: 'both',
        kinds: ['call'],
        limit: null,
      });
      expect(unboundedSymBoth.edges).toHaveLength(1050);
      expect(unboundedSymBoth.truncated).toBe(false);

      const highLimitFileEdges = lore.relations({
        file: 'src/mod_000.ts',
        direction: 'outgoing',
        kinds: ['call'],
        limit: 1025,
      });
      expect(highLimitFileEdges.edges).toHaveLength(1025);
      expect(highLimitFileEdges.truncated).toBe(true);

      const unboundedFileEdgesBoth = lore.relations({
        file: 'src/mod_000.ts',
        direction: 'both',
        kinds: ['call'],
        limit: null,
      });
      expect(unboundedFileEdgesBoth.edges).toHaveLength(1050);
      expect(unboundedFileEdgesBoth.truncated).toBe(false);

      const unboundedFileImportsBoth = lore.relations({
        file: 'src/mod_000.ts',
        direction: 'both',
        kinds: ['import'],
        limit: null,
      });
      expect(unboundedFileImportsBoth.edges).toHaveLength(30);
      expect(unboundedFileImportsBoth.truncated).toBe(false);

      // overview(), inspectSymbol(), relations(depth), and trace() honor high library limits without artificial caps
      expect(lore.overview({ maxHubs: 150 }).hubs).toHaveLength(150);
      expect(lore.inspectSymbol({ id: 'ts_sym_000' }, { maxPreview: 120 }).preview.callees).toHaveLength(120);
      const wideTree = lore.trace({ from: { id: 'ts_sym_000' }, maxDepth: 2, maxNodes: 250 });
      expect(wideTree.steps).toHaveLength(220);
      expect(wideTree.truncated).toBe(false);
    } finally {
      lore.close();
    }
  });

  it('supports deep relations() and trace() hops beyond MCP caps in the library API', () => {
    const dir = makeTmpDir();
    const dbPath = join(dir, 'chain.db');
    const db = createFreshDb(dbPath);
    try {
      setMeta(db, 'root_dir', dir);
      setMeta(db, 'indexed_at', '2026-01-01T00:00:00Z');
      db.prepare(`
        INSERT INTO files (path, language, unit_id, hash, mtime_ms, size_bytes, line_count, source, scip_indexed)
        VALUES ('chain.ts', 'typescript', NULL, 'h', 0, 10, 1, 'export {}', 1)
      `).run();
      const insertSymbol = db.prepare(`
        INSERT INTO symbols (
          id, scip_id, file_path, name, qualified_name, tokens, kind, parent_id,
          start_line, start_col, end_line, end_col, selection_line, selection_col,
          signature, documentation, is_exported
        ) VALUES (?, ?, 'chain.ts', ?, ?, ?, 'function', NULL, 1, 1, 1, 10, 1, 1, NULL, NULL, 1)
      `);
      const insertEdge = db.prepare(`
        INSERT INTO edges (kind, source_id, source_file, target_id, target_name, target_scip_id, line, col, roles)
        VALUES ('call', ?, 'chain.ts', ?, ?, NULL, ?, 1, 0)
      `);

      // Linear chain n0 -> n1 -> ... -> n12 (12 hops; exceeds old depth=5 and maxDepth=10 caps)
      db.transaction(() => {
        for (let i = 0; i <= 12; i++) {
          const name = `n${i}`;
          insertSymbol.run(name, `scip ${name}`, name, name, name);
        }
        for (let i = 0; i < 12; i++) {
          insertEdge.run(`n${i}`, `n${i + 1}`, `n${i + 1}`, i + 1);
        }
      })();
    } finally {
      db.close();
    }

    const lore = openLore(dbPath);
    try {
      const deepRel = lore.relations({ symbol: { id: 'n0' }, direction: 'outgoing', kinds: ['call'], depth: 12 });
      expect(deepRel.depthUsed).toBe(12);
      expect(deepRel.edges).toHaveLength(12);

      const deepPath = lore.trace({ from: { id: 'n0' }, to: { id: 'n12' }, maxDepth: 12 });
      expect(deepPath.found).toBe(true);
      expect(deepPath.steps).toHaveLength(13);
    } finally {
      lore.close();
    }
  });

  it('aggregates fileGraph() across scopes, filters, kinds, and external counts, and lists file imports via listFileImports()', () => {
    const dir = fs.realpathSync(makeTmpDir());
    const dbPath = join(dir, 'graph.db');
    const db = createFreshDb(dbPath);
    try {
      setMeta(db, 'root_dir', dir);
      setMeta(db, 'indexed_at', '2026-01-01T00:00:00Z');
      db.prepare(`
        INSERT INTO units (id, root_path, ecosystem, manifest_path, manifest_hash, indexer, status, error)
        VALUES ('js-ts:.', '.', 'js-ts', 'package.json', NULL, 'scip-typescript', 'indexed', NULL),
               ('python:py', 'py', 'python', 'py/pyproject.toml', NULL, 'scip-python', 'indexed', NULL)
      `).run();

      const insertFile = db.prepare(`
        INSERT INTO files (path, language, unit_id, hash, mtime_ms, size_bytes, line_count, source, scip_indexed)
        VALUES (?, ?, ?, 'h', 0, 10, 1, 'export {}', 1)
      `);
      const insertSymbol = db.prepare(`
        INSERT INTO symbols (
          id, scip_id, file_path, name, qualified_name, tokens, kind, parent_id,
          start_line, start_col, end_line, end_col, selection_line, selection_col,
          signature, documentation, is_exported
        ) VALUES (?, ?, ?, ?, ?, ?, 'function', NULL, 1, 1, 1, 10, 1, 1, NULL, NULL, 1)
      `);
      const insertEdge = db.prepare(`
        INSERT INTO edges (kind, source_id, source_file, target_id, target_name, target_scip_id, line, col, roles)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0)
      `);
      const insertImport = db.prepare(`
        INSERT INTO file_imports (source_file, target_file, raw_specifier, external_package, line)
        VALUES (?, ?, ?, ?, ?)
      `);

      db.transaction(() => {
        insertFile.run('src/auth/login.ts', 'typescript', 'js-ts:.');
        insertFile.run('src/auth/token.ts', 'typescript', 'js-ts:.');
        insertFile.run('src/api/routes.ts', 'typescript', 'js-ts:.');
        insertFile.run('src-dash/dash.ts', 'typescript', 'js-ts:.');
        insertFile.run('src.dot/dot.ts', 'typescript', 'js-ts:.');
        insertFile.run('src0/zero.ts', 'typescript', 'js-ts:.');
        insertFile.run('src_other/extra.ts', 'typescript', 'js-ts:.');
        insertFile.run('src/my_pkg/util.ts', 'typescript', 'js-ts:.');
        insertFile.run('src/myXpkg/decoy.ts', 'typescript', 'js-ts:.');
        insertFile.run('py/worker.py', 'python', 'python:py');
        insertFile.run('py/helper.py', 'python', 'python:py');
        insertFile.run('scripts/tool.ts', 'typescript', null);

        insertSymbol.run('s_login', 'scip login', 'src/auth/login.ts', 'login', 'login', 'login');
        insertSymbol.run('s_token', 'scip token', 'src/auth/token.ts', 'verifyToken', 'verifyToken', 'verify token');
        insertSymbol.run('s_routes', 'scip routes', 'src/api/routes.ts', 'routes', 'routes', 'routes');
        insertSymbol.run('s_dash', 'scip dash', 'src-dash/dash.ts', 'dash', 'dash', 'dash');
        insertSymbol.run('s_dot', 'scip dot', 'src.dot/dot.ts', 'dot', 'dot', 'dot');
        insertSymbol.run('s_zero', 'scip zero', 'src0/zero.ts', 'zero', 'zero', 'zero');
        insertSymbol.run('s_extra', 'scip extra', 'src_other/extra.ts', 'extra', 'extra', 'extra');
        insertSymbol.run('s_util', 'scip util', 'src/my_pkg/util.ts', 'util', 'util', 'util');
        insertSymbol.run('s_decoy', 'scip decoy', 'src/myXpkg/decoy.ts', 'decoy', 'decoy', 'decoy');
        insertSymbol.run('s_worker', 'scip worker', 'py/worker.py', 'work', 'work', 'work');
        insertSymbol.run('s_helper', 'scip helper', 'py/helper.py', 'help', 'help', 'help');
        insertSymbol.run('s_tool', 'scip tool', 'scripts/tool.ts', 'tool', 'tool', 'tool');

        // src/auth/login.ts -> src/auth/token.ts: 2 calls + 1 import + 1 type_ref (weight 4)
        insertEdge.run('call', 's_login', 'src/auth/login.ts', 's_token', 'verifyToken', null, 1);
        insertEdge.run('call', 's_login', 'src/auth/login.ts', 's_token', 'verifyToken', null, 2);
        insertEdge.run('import', null, 'src/auth/login.ts', 's_token', 'verifyToken', null, 1);
        insertEdge.run('type_ref', 's_login', 'src/auth/login.ts', 's_token', 'verifyToken', null, 3);
        // Same-file self-edge in src/auth/login.ts and in non-auth file src/api/routes.ts
        insertEdge.run('call', 's_login', 'src/auth/login.ts', 's_login', 'login', null, 4);
        insertEdge.run('call', 's_routes', 'src/api/routes.ts', 's_routes', 'routes', null, 3);
        // Outgoing edge leaving src/auth/ to src/my_pkg/util.ts
        insertEdge.run('call', 's_login', 'src/auth/login.ts', 's_util', 'util', null, 5);
        // External edges from src/auth/login.ts (2 calls)
        insertEdge.run('call', 's_login', 'src/auth/login.ts', 'ext_crypto', 'hmac', 'scip-ts npm node crypto', 6);
        insertEdge.run('call', 's_login', 'src/auth/login.ts', 'ext_zod', 'parse', 'scip-ts npm zod parse', 7);

        // Incoming boundary edge into src/auth/ from src/api/routes.ts
        insertEdge.run('call', 's_routes', 'src/api/routes.ts', 's_login', 'login', null, 1);
        // External edge from src/api/routes.ts (1 reference)
        insertEdge.run('reference', 's_routes', 'src/api/routes.ts', 'ext_http', 'req', 'scip-ts npm http req', 2);

        // Sibling directories near ASCII '/' (0x2F): '-' (0x2D), '.' (0x2E), '0' (0x30), '_' (0x5F)
        insertEdge.run('call', 's_dash', 'src-dash/dash.ts', 's_dot', 'dot', null, 1);
        insertEdge.run('call', 's_zero', 'src0/zero.ts', 's_extra', 'extra', null, 1);
        insertEdge.run('call', 's_extra', 'src_other/extra.ts', 's_decoy', 'decoy', null, 1);

        // Python unit internal + external
        insertEdge.run('call', 's_worker', 'py/worker.py', 's_helper', 'help', null, 1);
        insertEdge.run('reference', 's_worker', 'py/worker.py', 'ext_os', 'getenv', 'scip-py os getenv', 2);

        // Unassigned-unit file (unit_id = NULL) calling into js-ts:. unit, and js-ts:. calling into NULL-unit file
        insertEdge.run('call', 's_tool', 'scripts/tool.ts', 's_login', 'login', null, 1);
        insertEdge.run('reference', 's_routes', 'src/api/routes.ts', 's_tool', 'tool', null, 4);

        // file_imports rows (internal + external)
        insertImport.run('src/auth/login.ts', 'src/auth/token.ts', './token', null, 1);
        insertImport.run('src/auth/login.ts', null, 'node:crypto', 'node', 2);
        insertImport.run('src/api/routes.ts', 'src/auth/login.ts', '../auth/login', null, 1);
        insertImport.run('src_other/extra.ts', 'src/myXpkg/decoy.ts', '../src/myXpkg/decoy', null, 1);
        insertImport.run('py/worker.py', 'py/helper.py', 'helper', null, 1);
        insertImport.run('py/worker.py', null, 'os', 'os', 2);
      })();
    } finally {
      db.close();
    }

    const lore = openLore(dbPath);
    try {
      // 1. Default repo-wide fileGraph(): excludes same-file, aggregates weights/kinds, deterministic order
      const full = lore.fileGraph();
      expect(full.externalEdgeCount).toBe(4);
      expect(full.edges).toEqual([
        { sourceFile: 'py/worker.py', targetFile: 'py/helper.py', weight: 1, kinds: { call: 1 } },
        { sourceFile: 'scripts/tool.ts', targetFile: 'src/auth/login.ts', weight: 1, kinds: { call: 1 } },
        { sourceFile: 'src-dash/dash.ts', targetFile: 'src.dot/dot.ts', weight: 1, kinds: { call: 1 } },
        { sourceFile: 'src/api/routes.ts', targetFile: 'scripts/tool.ts', weight: 1, kinds: { reference: 1 } },
        { sourceFile: 'src/api/routes.ts', targetFile: 'src/auth/login.ts', weight: 1, kinds: { call: 1 } },
        { sourceFile: 'src/auth/login.ts', targetFile: 'src/auth/token.ts', weight: 4, kinds: { call: 2, import: 1, type_ref: 1 } },
        { sourceFile: 'src/auth/login.ts', targetFile: 'src/my_pkg/util.ts', weight: 1, kinds: { call: 1 } },
        { sourceFile: 'src0/zero.ts', targetFile: 'src_other/extra.ts', weight: 1, kinds: { call: 1 } },
        { sourceFile: 'src_other/extra.ts', targetFile: 'src/myXpkg/decoy.ts', weight: 1, kinds: { call: 1 } },
      ]);

      // 2. includeSameFile: true adds self-edges without altering externalEdgeCount
      const withSelf = lore.fileGraph({ includeSameFile: true });
      expect(withSelf.externalEdgeCount).toBe(4);
      expect(withSelf.edges.find((e) => e.sourceFile === 'src/auth/login.ts' && e.targetFile === 'src/auth/login.ts')).toEqual({
        sourceFile: 'src/auth/login.ts',
        targetFile: 'src/auth/login.ts',
        weight: 1,
        kinds: { call: 1 },
      });

      // 3. kinds filter (single, duplicate, empty array, import-only from edges without double-counting)
      const callsOnly = lore.fileGraph({ kinds: ['call', 'call'] });
      expect(callsOnly.externalEdgeCount).toBe(2); // only the 2 external call edges
      expect(callsOnly.edges.find((e) => e.sourceFile === 'src/auth/login.ts' && e.targetFile === 'src/auth/token.ts')).toEqual({
        sourceFile: 'src/auth/login.ts',
        targetFile: 'src/auth/token.ts',
        weight: 2,
        kinds: { call: 2 },
      });

      const importsOnly = lore.fileGraph({ kinds: ['import'] });
      expect(importsOnly.externalEdgeCount).toBe(0);
      expect(importsOnly.edges).toEqual([
        { sourceFile: 'src/auth/login.ts', targetFile: 'src/auth/token.ts', weight: 1, kinds: { import: 1 } },
      ]);

      // Empty kinds array, '.' / rootDir / rootDir+'/' pathPrefix, and unfiltered scope:'touching' behave identically to unfiltered
      expect(lore.fileGraph({ kinds: [], pathPrefix: '.' })).toEqual(full);
      expect(lore.fileGraph({ pathPrefix: dir })).toEqual(full);
      expect(lore.fileGraph({ pathPrefix: `${dir}/` })).toEqual(full);
      expect(lore.fileGraph({ scope: 'touching' })).toEqual(full);
      expect(lore.listFiles({ pathPrefix: dir })).toHaveLength(12);
      expect(lore.listFileImports({ pathPrefix: dir })).toHaveLength(6);

      // 4. pathPrefix scopes: outgoing (default) vs internal vs touching (including Windows backslash prefix)
      const authOutgoing = lore.fileGraph({ pathPrefix: 'src/auth/' });
      expect(authOutgoing.externalEdgeCount).toBe(2);
      expect(authOutgoing.edges).toEqual([
        { sourceFile: 'src/auth/login.ts', targetFile: 'src/auth/token.ts', weight: 4, kinds: { call: 2, import: 1, type_ref: 1 } },
        { sourceFile: 'src/auth/login.ts', targetFile: 'src/my_pkg/util.ts', weight: 1, kinds: { call: 1 } },
      ]);
      expect(lore.fileGraph({ pathPrefix: 'src\\auth\\' })).toEqual(authOutgoing);

      const authInternal = lore.fileGraph({ pathPrefix: join(dir, 'src/auth'), scope: 'internal' });
      expect(authInternal.externalEdgeCount).toBe(2);
      expect(authInternal.edges).toEqual([
        { sourceFile: 'src/auth/login.ts', targetFile: 'src/auth/token.ts', weight: 4, kinds: { call: 2, import: 1, type_ref: 1 } },
      ]);

      const authTouching = lore.fileGraph({ pathPrefix: 'src/auth/', scope: 'touching' });
      expect(authTouching.externalEdgeCount).toBe(2); // only external edges from src/auth/
      expect(authTouching.edges).toEqual([
        { sourceFile: 'scripts/tool.ts', targetFile: 'src/auth/login.ts', weight: 1, kinds: { call: 1 } },
        { sourceFile: 'src/api/routes.ts', targetFile: 'src/auth/login.ts', weight: 1, kinds: { call: 1 } },
        { sourceFile: 'src/auth/login.ts', targetFile: 'src/auth/token.ts', weight: 4, kinds: { call: 2, import: 1, type_ref: 1 } },
        { sourceFile: 'src/auth/login.ts', targetFile: 'src/my_pkg/util.ts', weight: 1, kinds: { call: 1 } },
      ]);

      // scope:'touching' with includeSameFile: true includes self-edges ONLY for matching files (not routes.ts)
      const authTouchingSelf = lore.fileGraph({ pathPrefix: 'src/auth/', scope: 'touching', includeSameFile: true });
      expect(authTouchingSelf.externalEdgeCount).toBe(2);
      expect(authTouchingSelf.edges).toEqual([
        { sourceFile: 'scripts/tool.ts', targetFile: 'src/auth/login.ts', weight: 1, kinds: { call: 1 } },
        { sourceFile: 'src/api/routes.ts', targetFile: 'src/auth/login.ts', weight: 1, kinds: { call: 1 } },
        { sourceFile: 'src/auth/login.ts', targetFile: 'src/auth/login.ts', weight: 1, kinds: { call: 1 } },
        { sourceFile: 'src/auth/login.ts', targetFile: 'src/auth/token.ts', weight: 4, kinds: { call: 2, import: 1, type_ref: 1 } },
        { sourceFile: 'src/auth/login.ts', targetFile: 'src/my_pkg/util.ts', weight: 1, kinds: { call: 1 } },
      ]);

      // Exact single-file pathPrefix (without trailing slash)
      const singleFile = lore.fileGraph({ pathPrefix: 'src/auth/login.ts', scope: 'outgoing' });
      expect(singleFile).toEqual(authOutgoing);

      // Sibling prefix boundaries around ASCII '/' (0x2F): must exclude 'src-dash/', 'src.dot/', 'src0/', 'src_other/'
      const srcOnly = lore.fileGraph({ pathPrefix: 'src/' });
      expect(srcOnly.edges.every((e) => e.sourceFile.startsWith('src/'))).toBe(true);
      expect(lore.fileGraph({ pathPrefix: 'src/my_pkg/', scope: 'touching' }).edges).toEqual([
        { sourceFile: 'src/auth/login.ts', targetFile: 'src/my_pkg/util.ts', weight: 1, kinds: { call: 1 } },
      ]);

      // 5. unit & language filters across scopes (including SQL three-valued NULL on unit_id = NULL)
      const pyGraph = lore.fileGraph({ language: 'python' });
      expect(pyGraph.externalEdgeCount).toBe(1);
      expect(pyGraph.edges).toEqual([
        { sourceFile: 'py/worker.py', targetFile: 'py/helper.py', weight: 1, kinds: { call: 1 } },
      ]);

      const jsUnitInternal = lore.fileGraph({ unit: 'js-ts:.', scope: 'internal' });
      expect(jsUnitInternal.externalEdgeCount).toBe(3);
      // Both incoming from NULL-unit (scripts/tool.ts -> login.ts) and outgoing to NULL-unit (routes.ts -> scripts/tool.ts) are excluded
      expect(jsUnitInternal.edges.some((e) => e.sourceFile === 'scripts/tool.ts' || e.targetFile === 'scripts/tool.ts')).toBe(false);

      const jsUnitTouching = lore.fileGraph({ unit: 'js-ts:.', scope: 'touching' });
      expect(jsUnitTouching.externalEdgeCount).toBe(3);
      expect(jsUnitTouching.edges.some((e) => e.sourceFile === 'scripts/tool.ts' && e.targetFile === 'src/auth/login.ts')).toBe(true);
      expect(jsUnitTouching.edges.some((e) => e.sourceFile === 'src/api/routes.ts' && e.targetFile === 'scripts/tool.ts')).toBe(true);

      // Combined language + unit + pathPrefix + kinds in touching scope
      const combinedTouching = lore.fileGraph({
        language: 'typescript',
        unit: 'js-ts:.',
        pathPrefix: 'src/auth/',
        kinds: ['call'],
        scope: 'touching',
      });
      expect(combinedTouching.externalEdgeCount).toBe(2);
      expect(combinedTouching.edges).toEqual([
        { sourceFile: 'scripts/tool.ts', targetFile: 'src/auth/login.ts', weight: 1, kinds: { call: 1 } },
        { sourceFile: 'src/api/routes.ts', targetFile: 'src/auth/login.ts', weight: 1, kinds: { call: 1 } },
        { sourceFile: 'src/auth/login.ts', targetFile: 'src/auth/token.ts', weight: 2, kinds: { call: 2 } },
        { sourceFile: 'src/auth/login.ts', targetFile: 'src/my_pkg/util.ts', weight: 1, kinds: { call: 1 } },
      ]);

      // Empty result when filter matches nothing
      expect(lore.fileGraph({ pathPrefix: 'nonexistent/', scope: 'touching' })).toEqual({ edges: [], externalEdgeCount: 0 });
      expect(lore.listFileImports({ pathPrefix: 'nonexistent/' })).toEqual([]);

      // 6. listFileImports(): bulk deduplicated file_imports access
      const allImports = lore.listFileImports();
      expect(allImports).toHaveLength(lore.status().imports);
      expect(allImports).toHaveLength(6);

      const internalImports = lore.listFileImports({ includeExternal: false });
      expect(internalImports).toHaveLength(4);
      expect(internalImports.every((imp) => imp.targetFile !== null)).toBe(true);

      const pyImports = lore.listFileImports({ unit: 'python:py', language: 'python' });
      expect(pyImports.map((imp) => ({ src: imp.sourceFile, tgt: imp.targetFile, ext: imp.externalPackage }))).toEqual([
        { src: 'py/worker.py', tgt: null, ext: 'os' },
        { src: 'py/worker.py', tgt: 'py/helper.py', ext: null },
      ]);

      const srcAuthImports = lore.listFileImports({ pathPrefix: 'src/auth/', includeExternal: false });
      expect(srcAuthImports).toHaveLength(1);
      expect(srcAuthImports[0]?.targetFile).toBe('src/auth/token.ts');
    } finally {
      lore.close();
    }

    // Closed DB rejects queries cleanly
    expect(() => lore.fileGraph()).toThrow();
    expect(() => lore.listFileImports()).toThrow();
  });

  it('avoids loading files.source in relations({ file }), inspectFile(), fileGraph(), and listFileImports(), uses B-tree index range scans, and handles atomic DB swaps', () => {
    const dir = fs.realpathSync(makeTmpDir());
    const dbPath = join(dir, 'perf.db');
    const buildDb = (targetPath: string, includeSecondEdge: boolean): void => {
      const db = createFreshDb(targetPath);
      try {
        setMeta(db, 'root_dir', dir);
        setMeta(db, 'indexed_at', '2026-01-01T00:00:00Z');
        db.prepare(`
          INSERT INTO units (id, root_path, ecosystem, manifest_path, manifest_hash, indexer, status, error)
          VALUES ('js-ts:src', 'src', 'js-ts', 'package.json', NULL, 'scip-typescript', 'indexed', NULL),
                 ('python:py', 'py', 'python', 'py/pyproject.toml', NULL, 'scip-python', 'indexed', NULL)
        `).run();
        const insertFile = db.prepare(`
          INSERT INTO files (path, language, unit_id, hash, mtime_ms, size_bytes, line_count, source, scip_indexed)
          VALUES (?, ?, ?, ?, 0, 100, 1, ?, 1)
        `);
        const insertSym = db.prepare(`
          INSERT INTO symbols (
            id, scip_id, file_path, name, qualified_name, tokens, kind, parent_id,
            start_line, start_col, end_line, end_col, selection_line, selection_col,
            signature, documentation, is_exported
          ) VALUES (?, ?, ?, ?, ?, ?, 'function', NULL, 1, 1, 1, 10, 1, 1, NULL, NULL, 1)
        `);
        const insertEdge = db.prepare(`
          INSERT INTO edges (kind, source_id, source_file, target_id, target_name, target_scip_id, line, col, roles)
          VALUES (?, ?, ?, ?, ?, NULL, 1, 1, 0)
        `);
        const insertImp = db.prepare(`
          INSERT INTO file_imports (source_file, target_file, raw_specifier, external_package, line)
          VALUES (?, ?, ?, NULL, 1)
        `);
        db.transaction(() => {
          insertFile.run('src/a.ts', 'typescript', 'js-ts:src', 'h1', 'export const a = 1;');
          insertFile.run('src/b.ts', 'typescript', 'js-ts:src', 'h2', 'export const b = 2;');
          insertSym.run('sa', 'scip a', 'src/a.ts', 'a', 'a', 'a');
          insertSym.run('sb', 'scip b', 'src/b.ts', 'b', 'b', 'b');
          insertEdge.run('call', 'sa', 'src/a.ts', 'sb', 'b');
          if (includeSecondEdge) {
            insertEdge.run('reference', 'sb', 'src/b.ts', 'sa', 'a');
          }
          insertImp.run('src/a.ts', 'src/b.ts', './b');
          if (includeSecondEdge) {
            insertImp.run('src/b.ts', 'src/a.ts', './a');
          }
          // Populate background files/edges in another unit so ANALYZE reflects selective prefix/unit queries
          for (let i = 0; i < 30; i++) {
            const p = `py/mod_${String(i).padStart(2, '0')}.py`;
            insertFile.run(p, 'python', 'python:py', `hp${i}`, `def f${i}(): pass`);
            insertSym.run(`sp${i}`, `scip p${i}`, p, `f${i}`, `f${i}`, `f${i}`);
            if (i > 0) {
              insertEdge.run('call', `sp${i}`, p, `sp${i - 1}`, `f${i - 1}`);
              insertImp.run(p, `py/mod_${String(i - 1).padStart(2, '0')}.py`, `./mod_${i - 1}`);
            }
          }
        })();
        db.exec('ANALYZE');
      } finally {
        db.close();
      }
    };

    buildDb(dbPath, false);

    // 1. Spy on SQLite prepare() to confirm files.source is never selected and inspect real query plans
    const rawDb = openReadOnlyDb(dbPath);
    const preparedQueries: Array<{ sql: string; plan: string[] }> = [];
    const origPrepare = rawDb.prepare.bind(rawDb);
    rawDb.prepare = ((sql: string) => {
      const stmt = origPrepare(sql);
      const explainStmt = origPrepare(`EXPLAIN QUERY PLAN ${sql}`);
      const origAll = stmt.all.bind(stmt);
      const origGet = stmt.get.bind(stmt);
      const origIterate = stmt.iterate.bind(stmt);
      stmt.all = ((...args: unknown[]) => {
        preparedQueries.push({
          sql,
          plan: (explainStmt.all(...args) as Array<{ detail: string }>).map((r) => r.detail),
        });
        return origAll(...args);
      }) as typeof stmt.all;
      stmt.get = ((...args: unknown[]) => {
        preparedQueries.push({
          sql,
          plan: (explainStmt.all(...args) as Array<{ detail: string }>).map((r) => r.detail),
        });
        return origGet(...args);
      }) as typeof stmt.get;
      stmt.iterate = ((...args: unknown[]) => {
        preparedQueries.push({
          sql,
          plan: (explainStmt.all(...args) as Array<{ detail: string }>).map((r) => r.detail),
        });
        return origIterate(...args);
      }) as typeof stmt.iterate;
      return stmt;
    }) as typeof rawDb.prepare;

    const spyIndex = new LoreIndex(rawDb);
    try {
      expect(spyIndex.inspectFile('src/a.ts').file.path).toBe('src/a.ts');
      expect(spyIndex.relations({ file: 'src/a.ts', direction: 'outgoing', kinds: ['call'] }).edges).toHaveLength(1);
      expect(spyIndex.fileGraph({ pathPrefix: 'src/' }).edges).toHaveLength(1);
      expect(spyIndex.listFileImports({ pathPrefix: 'src/' })).toHaveLength(1);

      expect(() => spyIndex.inspectFile('src/missing.ts')).toThrow(FileNotFoundError);
      expect(() => spyIndex.relations({ file: 'src/missing.ts', direction: 'outgoing' })).toThrow(FileNotFoundError);

      for (const { sql } of preparedQueries) {
        expect(sql).not.toMatch(/\bsource\b/u);
      }

      // 2. Verify actual emitted SQL uses indexed SEARCH (never full table SCAN) for filtered fileGraph & listFileImports
      const assertNoFullScan = (fn: () => unknown): string[] => {
        preparedQueries.length = 0;
        fn();
        expect(preparedQueries).toHaveLength(1);
        const plan = preparedQueries[0]!.plan;
        expect(plan.some((line) => /^SCAN\b/u.test(line))).toBe(false);
        expect(plan.some((line) => /\bSEARCH\b/u.test(line))).toBe(true);
        return plan;
      };

      assertNoFullScan(() => spyIndex.listFiles({ pathPrefix: 'src/' }));
      assertNoFullScan(() => spyIndex.listFiles({ pathPrefix: 'src' }));
      assertNoFullScan(() => spyIndex.listFileImports({ pathPrefix: 'src/' }));
      assertNoFullScan(() => spyIndex.listFileImports({ unit: 'js-ts:src' }));
      assertNoFullScan(() => spyIndex.fileGraph({ pathPrefix: 'src/', scope: 'outgoing' }));
      assertNoFullScan(() => spyIndex.fileGraph({ pathPrefix: 'src', scope: 'outgoing' }));
      assertNoFullScan(() => spyIndex.fileGraph({ pathPrefix: 'src/', scope: 'internal' }));
      const touchingPathPlan = assertNoFullScan(() => spyIndex.fileGraph({ pathPrefix: 'src/', scope: 'touching' }));
      expect(touchingPathPlan.some((line) => line.includes('UNION ALL'))).toBe(true);
      const touchingUnitPlan = assertNoFullScan(() => spyIndex.fileGraph({ unit: 'js-ts:src', scope: 'touching' }));
      expect(touchingUnitPlan.some((line) => line.includes('UNION ALL'))).toBe(true);
    } finally {
      spyIndex.close();
    }

    // 3. Atomic DB swap detection via ensureFreshDb() on fileGraph() and listFileImports() (POSIX only;
    //    Windows prevents renaming over open SQLite file handles).
    if (process.platform !== 'win32') {
      const lore = openLore(dbPath);
      try {
        expect(lore.fileGraph({ pathPrefix: 'src/' }).edges).toHaveLength(1);
        expect(lore.listFileImports({ pathPrefix: 'src/' })).toHaveLength(1);

        const staged = makeStagingDbPath(dbPath);
        buildDb(staged, true);
        const swappedDb = new Database(staged);
        finalizeAtomicDb(swappedDb, staged, dbPath);

        expect(lore.fileGraph({ pathPrefix: 'src/' }).edges).toHaveLength(2);
        expect(lore.listFileImports({ pathPrefix: 'src/' })).toHaveLength(2);
      } finally {
        lore.close();
      }
    }
  });

  it('clamps inverted enclosingRange bounds and skips synthetic module symbols in 0-byte Python __init__.py while preserving imports', async () => {
    const root = fs.realpathSync(makeTmpDir());
    fs.mkdirSync(join(root, 'pkg'), { recursive: true });
    fs.mkdirSync(join(root, 'src'), { recursive: true });
    fs.writeFileSync(join(root, 'tsconfig.json'), '{}');
    fs.writeFileSync(join(root, 'pyproject.toml'), '[project]\nname = "demo"\n');
    fs.writeFileSync(join(root, 'pkg', '__init__.py'), '');
    fs.writeFileSync(join(root, 'pkg', 'main.py'), 'import pkg\n\ndef run() -> int:\n    return 1\n');
    fs.writeFileSync(
      join(root, 'src', 'schemas.ts'),
      [
        'export const stringbool =',
        '  (v: string): boolean => {',
        '    return v === "true";',
        '  };',
        '',
      ].join('\n'),
    );

    const scipBytes = buildScipBuffer(
      [
        {
          relativePath: 'src/schemas.ts',
          language: 'typescript',
          symbols: [
            {
              symbol: 'scip-typescript npm demo 1.0.0 src/`schemas.ts`/stringbool.',
              displayName: 'stringbool',
              documentation: ['```ts\nconst stringbool: (v: string) => boolean\n```'],
            },
          ],
          occurrences: [
            {
              // Reproduces scip-typescript emitting enclosingRange starting on line 1 while range is on line 0
              range: [0, 13, 23],
              enclosingRange: [1, 2, 3, 3],
              symbol: 'scip-typescript npm demo 1.0.0 src/`schemas.ts`/stringbool.',
              symbolRoles: SymbolRole.Definition,
            },
          ],
        },
        {
          relativePath: 'pkg/__init__.py',
          language: 'python',
          symbols: [
            {
              symbol: 'scip-python python demo 0.1.0 pkg/__init__:',
              documentation: ['(module) pkg'],
            },
          ],
          occurrences: [
            {
              range: [0, 0, 0],
              symbol: 'scip-python python demo 0.1.0 pkg/__init__:',
              symbolRoles: SymbolRole.Definition,
            },
          ],
        },
        {
          relativePath: 'pkg/main.py',
          language: 'python',
          symbols: [
            {
              symbol: 'scip-python python demo 0.1.0 `pkg.main`/run().',
              displayName: 'run',
              documentation: ['```python\ndef run() -> int\n```'],
            },
          ],
          occurrences: [
            {
              range: [0, 7, 10],
              symbol: 'scip-python python demo 0.1.0 pkg/__init__:',
              symbolRoles: SymbolRole.Import,
            },
            {
              range: [2, 4, 7],
              enclosingRange: [2, 0, 3, 12],
              symbol: 'scip-python python demo 0.1.0 `pkg.main`/run().',
              symbolRoles: SymbolRole.Definition,
            },
          ],
        },
      ],
      { projectRoot: pathToFileURL(root).href },
    );

    const scipPath = join(makeTmpDir(), 'bounds.scip');
    fs.writeFileSync(scipPath, scipBytes);
    const dbPath = join(makeTmpDir(), 'bounds.db');

    const summary = await indexCodebase({
      rootDir: root,
      dbPath,
      scipFiles: [scipPath],
      runIndexers: false,
    });

    expect(summary.scipIndexedFiles).toBe(3);

    const lore = openLore(dbPath);
    try {
      assertIndexInvariants(dbPath, lore);

      const sb = lore.inspectSymbol({ name: 'stringbool', path: 'src/schemas.ts' });
      expect(sb.symbol.startLine).toBe(1);
      expect(sb.symbol.selectionLine).toBe(1);
      expect(sb.symbol.endLine).toBe(4);

      // 0-byte __init__.py has no phantom symbol, while `import pkg` still resolves internal file_imports
      const initFile = lore.inspectFile('pkg/__init__.py');
      expect(initFile.symbols).toEqual([]);
      const mainFile = lore.inspectFile('pkg/main.py');
      expect(mainFile.imports.some((i) => i.targetFile === 'pkg/__init__.py')).toBe(true);
    } finally {
      lore.close();
    }
  });
});
