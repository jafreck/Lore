import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { create, toBinary } from '@bufbuild/protobuf';
import { BinaryWriter, WireType } from '@bufbuild/protobuf/wire';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AmbiguousSymbolError,
  FileNotFoundError,
  SymbolNotFoundError,
  indexCodebase,
  openLore,
} from '../src/index.js';
import { DocumentSchema, IndexSchema, MetadataSchema, OccurrenceSchema, SymbolInformationSchema } from '../src/scip/scip_pb.js';
import { SymbolRole, buildScipBuffer } from './helpers/scip-fixture.js';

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
      'export function c() { d(); }',
      'export function x() { d(); }',
      'export function d() { d(); }',
      'export function iso() {}',
      'export class Svc { ping() { return 1; } }',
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
        ...['a', 'b', 'c', 'x', 'd', 'iso'].map((n) => ({ symbol: fn(n), displayName: n, kind: 17 })),
        { symbol: svc, displayName: 'Svc', kind: 7 },
        { symbol: ping, displayName: 'ping', kind: 26 },
      ],
      occurrences: [
        // Definitions
        { range: [0, 16, 17], enclosingRange: [0, 0, 0, 33], symbol: fn('a'), symbolRoles: SymbolRole.Definition },
        { range: [1, 16, 17], enclosingRange: [1, 0, 1, 33], symbol: fn('b'), symbolRoles: SymbolRole.Definition },
        { range: [2, 16, 17], enclosingRange: [2, 0, 2, 28], symbol: fn('c'), symbolRoles: SymbolRole.Definition },
        { range: [3, 16, 17], enclosingRange: [3, 0, 3, 28], symbol: fn('x'), symbolRoles: SymbolRole.Definition },
        { range: [4, 16, 17], enclosingRange: [4, 0, 4, 28], symbol: fn('d'), symbolRoles: SymbolRole.Definition },
        { range: [5, 16, 19], enclosingRange: [5, 0, 5, 24], symbol: fn('iso'), symbolRoles: SymbolRole.Definition },
        { range: [6, 13, 16], enclosingRange: [6, 0, 6, 41], symbol: svc, symbolRoles: SymbolRole.Definition },
        { range: [6, 19, 23], enclosingRange: [6, 19, 6, 39], symbol: ping, symbolRoles: SymbolRole.Definition },
        // Calls: a -> b, a -> x; b -> c, b -> a (cycle!); c -> d; x -> d; d -> d (self-recursion)
        { range: [0, 22, 23], symbol: fn('b'), symbolRoles: 0 },
        { range: [0, 27, 28], symbol: fn('x'), symbolRoles: 0 },
        { range: [1, 22, 23], symbol: fn('c'), symbolRoles: 0 },
        { range: [1, 27, 28], symbol: fn('a'), symbolRoles: 0 },
        { range: [2, 22, 23], symbol: fn('d'), symbolRoles: 0 },
        { range: [3, 22, 23], symbol: fn('d'), symbolRoles: 0 },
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
      expect(new Set(tree.steps.map((s) => s.symbol.name))).toEqual(new Set(['a', 'b', 'c', 'x', 'd']));

      // Bidirectional relations budget reclamation: d has 2 incoming (c, x) and 0 non-self outgoing
      const bothD = lore.relations({ symbol: { name: 'd' }, direction: 'both', kinds: ['call'], limit: 2 });
      expect(bothD.edges).toHaveLength(2);
      expect(bothD.truncated).toBe(false);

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

    const encodeLenDelim = (fields: Array<[number, number]>): Uint8Array => {
      const inner = new BinaryWriter();
      for (const [no, val] of fields) inner.tag(no, WireType.Varint).int32(val);
      return new BinaryWriter().bytes(inner.finish()).finish();
    };

    const callerSym = 'scip-go gomod example.com/typed . `example.com/typed`/caller().';
    const calleeSym = 'scip-go gomod example.com/typed . `example.com/typed`/callee().';

    const occCallerDef = create(OccurrenceSchema, { symbol: callerSym, symbolRoles: SymbolRole.Definition });
    occCallerDef.$unknown = [
      { no: 8, wireType: WireType.LengthDelimited, data: encodeLenDelim([[1, 1], [2, 5], [3, 11]]) },
      { no: 11, wireType: WireType.LengthDelimited, data: encodeLenDelim([[1, 1], [2, 0], [3, 3], [4, 1]]) },
    ];
    const occCalleeCall = create(OccurrenceSchema, { symbol: calleeSym, symbolRoles: 8 });
    occCalleeCall.$unknown = [
      { no: 9, wireType: WireType.LengthDelimited, data: encodeLenDelim([[1, 2], [2, 2], [3, 2], [4, 8]]) },
    ];
    const occCalleeDef = create(OccurrenceSchema, { symbol: calleeSym, symbolRoles: SymbolRole.Definition });
    occCalleeDef.$unknown = [
      { no: 8, wireType: WireType.LengthDelimited, data: encodeLenDelim([[1, 4], [2, 5], [3, 11]]) },
      { no: 10, wireType: WireType.LengthDelimited, data: encodeLenDelim([[1, 4], [2, 0], [3, 16]]) },
    ];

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

  it('installs FTS5 triggers on finalized batch DBs and produces deterministic overview, inspectSymbol, and same-file trace results', async () => {
    const { root, scipPath, dbPath } = createFixtureWorkspace();
    // Add a root-level source file to verify '.' directory grouping alongside 'src', 'native', 'scripts'
    fs.writeFileSync(join(root, 'root_helper.sh'), '#!/bin/sh\necho root\n');

    await indexCodebase({
      rootDir: root,
      dbPath,
      scipFiles: [scipPath],
      runIndexers: false,
    });

    // 1. Finalized DB has all 3 FTS5 triggers installed and active
    const rawDb = new Database(dbPath);
    try {
      const triggers = (
        rawDb.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(triggers).toEqual(['symbols_ad', 'symbols_ai', 'symbols_au']);

      // FTS5 index built in bulk passes integrity check and responds to search
      expect(() => rawDb.prepare("INSERT INTO symbols_fts(symbols_fts) VALUES('integrity-check')").run()).not.toThrow();
      const initialHits = (rawDb.prepare(`
        SELECT s.name FROM symbols_fts
        JOIN symbols s ON s.rowid = symbols_fts.rowid
        WHERE symbols_fts MATCH '"validateFormat"*'
      `).all() as Array<{ name: string }>).map((r) => r.name);
      expect(initialHits).toEqual(['validateFormat']);

      // Mutating symbols after finalize stays synchronized via triggers
      rawDb.prepare('UPDATE symbols SET name = ?, tokens = ? WHERE name = ?')
        .run('checkFormat', 'check format', 'validateFormat');
      const afterUpdate = (rawDb.prepare(`
        SELECT s.name FROM symbols_fts
        JOIN symbols s ON s.rowid = symbols_fts.rowid
        WHERE symbols_fts MATCH '"checkFormat"*'
      `).all() as Array<{ name: string }>).map((r) => r.name);
      expect(afterUpdate).toEqual(['checkFormat']);

      rawDb.prepare('DELETE FROM files WHERE path = ?').run('src/auth.ts');
      const afterDelete = rawDb.prepare(`
        SELECT s.name FROM symbols_fts
        JOIN symbols s ON s.rowid = symbols_fts.rowid
        WHERE symbols_fts MATCH '"checkFormat"*'
      `).all();
      expect(afterDelete).toEqual([]);
      expect(() => rawDb.prepare("INSERT INTO symbols_fts(symbols_fts) VALUES('integrity-check')").run()).not.toThrow();
    } finally {
      rawDb.close();
    }

    // Re-index cleanly for LoreIndex query verification
    await indexCodebase({
      rootDir: root,
      dbPath,
      scipFiles: [scipPath],
      runIndexers: false,
    });

    const lore = openLore(dbPath);
    try {
      // 2. overview() with no filter, language filter, unit filter, and combined filters
      const all = lore.overview();
      expect(all.files).toBe(7); // 3 ts + 1 c + 1 cpp + 2 sh
      expect(all.scipIndexedFiles).toBe(5);
      expect(all.symbols).toBe(10);
      expect(all.languages.map((l) => [l.language, l.files, l.scipIndexedFiles, l.symbols])).toEqual([
        ['typescript', 3, 3, 9],
        ['bash', 2, 0, 0],
        ['c', 1, 1, 0],
        ['cpp', 1, 1, 1],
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

      const tsFiltered = lore.overview({ language: 'typescript' });
      expect(tsFiltered.files).toBe(3);
      expect(tsFiltered.scipIndexedFiles).toBe(3);
      expect(tsFiltered.symbols).toBe(9);
      expect(tsFiltered.directories).toEqual([{ directory: 'src', files: 3, symbols: 9 }]);

      const unitFiltered = lore.overview({ unit: 'bash:.' });
      expect(unitFiltered.files).toBe(2);
      expect(unitFiltered.scipIndexedFiles).toBe(0);
      expect(unitFiltered.symbols).toBe(0);
      expect(unitFiltered.directories).toEqual([
        { directory: '.', files: 1, symbols: 0 },
        { directory: 'scripts', files: 1, symbols: 0 },
      ]);

      const combinedFiltered = lore.overview({ language: 'c', unit: 'js-ts:.' });
      expect(combinedFiltered.files).toBe(0);
      expect(combinedFiltered.scipIndexedFiles).toBe(0);
      expect(combinedFiltered.symbols).toBe(0);
      expect(combinedFiltered.coveragePercent).toBe(0);
      expect(combinedFiltered.languages).toEqual([]);
      expect(combinedFiltered.directories).toEqual([]);

      // 3. inspectSymbol() edge counts + includeSource without re-resolving symbol
      const authVerify = lore.inspectSymbol({ name: 'JwtAuth.verify' }, { includeSource: true });
      expect(authVerify.counts).toEqual({
        callers: 1, // handleRequest
        callees: 1, // validateFormat
        references: 0,
        implementations: 0,
        supertypes: 1, // overrides AuthProvider.verify
        typeUsers: 0,
        typeDeps: 0,
      });
      expect(authVerify.source?.symbol?.id).toBe(authVerify.symbol.id);
      expect(authVerify.source?.content).toBe([
        '  verify(token: string): boolean {',
        '    return validateFormat(token) && MAX_RETRIES > 0;',
        '  }',
      ].join('\n'));

      const jwtClass = lore.inspectSymbol({ name: 'JwtAuth' }, { includeSource: true });
      expect(jwtClass.counts.supertypes).toBe(1);
      expect(jwtClass.counts.typeUsers).toBeGreaterThanOrEqual(1);
      expect(jwtClass.source?.symbol?.qualifiedName).toBe('JwtAuth');
    } finally {
      lore.close();
    }

    // 4. Multi-step same-file trace({ includeSource: true }) caches lines accurately per file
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

    const chainLore = openLore(chainDb);
    try {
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

      // maxSourceLines truncation works accurately on cached lines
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
    } finally {
      chainLore.close();
    }
  });
});
