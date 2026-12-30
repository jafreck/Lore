import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli.js';
import { indexCodebase } from '../src/indexer/pipeline.js';
import type {
  CommunityGraphResult,
  CommunityResolution,
  FileInspection,
  OverviewResult,
  RelationsResult,
  SearchResult,
  SourceResult,
  SymbolInspection,
  TraceResult,
} from '../src/types.js';
import { buildScipBuffer, SymbolRole } from './helpers/scip-fixture.js';

interface CliCapture {
  code: number;
  stdout: string;
  stderr: string;
}

async function execCli(argv: string[]): Promise<CliCapture> {
  const out: string[] = [];
  const err: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
  const errSpy = vi.spyOn(console, 'error').mockImplementation((...a) => { err.push(a.join(' ')); });
  try {
    const code = await runCli(argv);
    return { code, stdout: out.join('\n'), stderr: err.join('\n') };
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
}

let tmpRoot = '';
let dbPath = '';
let jsUnitId = '';
let pyUnitId = '';
let checkMethodId = '';
let handleRequestId = '';
let isValidId = '';

beforeAll(async () => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'lore-cli-query-')));
  const write = (rel: string, content: string): void => {
    const full = join(tmpRoot, rel);
    fs.mkdirSync(join(full, '..'), { recursive: true });
    fs.writeFileSync(full, content);
  };

  write('tsconfig.json', '{}');
  write('src/auth/service.ts', [
    'export interface Verifier {',
    '  check(token: string): boolean;',
    '}',
    'export class AuthService implements Verifier {',
    '  check(token: string): boolean {',
    '    return isValid(token);',
    '  }',
    '}',
    'function isValid(token: string): boolean {',
    '  return token.length > 0;',
    '}',
    '',
  ].join('\n'));
  write('src/http/handler.ts', [
    'import { AuthService } from "../auth/service";',
    'export function handleRequest(auth: AuthService, token: string): boolean {',
    '  return auth.check(token);',
    '}',
    'export function check(): boolean {',
    '  return true;',
    '}',
    '',
  ].join('\n'));
  write('src/util/empty.ts', '');
  write('scripts/pyproject.toml', '[project]\nname = "scripts"\n');
  write('scripts/tool.py', 'def run_tool():\n    return 1\n');

  const P = 'scip-typescript npm app 1.0.0';
  const S = {
    Verifier: `${P} src/auth/\`service.ts\`/Verifier#`,
    AuthService: `${P} src/auth/\`service.ts\`/AuthService#`,
    AuthCheck: `${P} src/auth/\`service.ts\`/AuthService#check().`,
    isValid: `${P} src/auth/\`service.ts\`/isValid().`,
    handleRequest: `${P} src/http/\`handler.ts\`/handleRequest().`,
    handlerCheck: `${P} src/http/\`handler.ts\`/check().`,
    extLog: 'scip-typescript npm typescript 5.0 lib/Console#log().',
    runTool: 'scip-python python scripts 0.1.0 scripts/tool/run_tool().',
  };

  const scipPath = join(tmpRoot, 'index.scip');
  fs.writeFileSync(scipPath, buildScipBuffer([
    {
      relativePath: 'src/auth/service.ts',
      language: 'typescript',
      symbols: [
        { symbol: S.Verifier, displayName: 'Verifier', kind: 21, documentation: ['```ts\ninterface Verifier\n```', 'Auth contract.'] },
        {
          symbol: S.AuthService,
          displayName: 'AuthService',
          kind: 7,
          documentation: ['```ts\nclass AuthService\n```'],
          relationships: [{ symbol: S.Verifier, isImplementation: true }],
        },
        { symbol: S.AuthCheck, displayName: 'check', kind: 26, documentation: ['```ts\ncheck(token: string): boolean\n```', 'Checks token.'] },
        { symbol: S.isValid, displayName: 'isValid', kind: 17, documentation: ['```ts\nfunction isValid(token: string): boolean\n```'] },
      ],
      occurrences: [
        { range: [0, 17, 25], enclosingRange: [0, 0, 2, 1], symbol: S.Verifier, symbolRoles: SymbolRole.Definition },
        { range: [3, 13, 24], enclosingRange: [3, 0, 7, 1], symbol: S.AuthService, symbolRoles: SymbolRole.Definition },
        { range: [4, 2, 7], enclosingRange: [4, 2, 6, 3], symbol: S.AuthCheck, symbolRoles: SymbolRole.Definition },
        { range: [5, 11, 18], symbol: S.isValid, symbolRoles: 0 },
        { range: [8, 9, 16], enclosingRange: [8, 0, 10, 1], symbol: S.isValid, symbolRoles: SymbolRole.Definition },
      ],
    },
    {
      relativePath: 'src/http/handler.ts',
      language: 'typescript',
      symbols: [
        { symbol: S.handleRequest, displayName: 'handleRequest', kind: 17, documentation: ['```ts\nfunction handleRequest(auth: AuthService, token: string): boolean\n```'] },
        { symbol: S.handlerCheck, displayName: 'check', kind: 17, documentation: ['```ts\nfunction check(): boolean\n```'] },
      ],
      occurrences: [
        { range: [0, 9, 20], symbol: S.AuthService, symbolRoles: SymbolRole.Import },
        { range: [1, 16, 29], enclosingRange: [1, 0, 3, 1], symbol: S.handleRequest, symbolRoles: SymbolRole.Definition },
        { range: [1, 36, 47], symbol: S.AuthService, symbolRoles: 0 },
        { range: [2, 14, 19], symbol: S.AuthCheck, symbolRoles: 0 },
        { range: [2, 19, 22], symbol: S.extLog, symbolRoles: 0 },
        { range: [4, 16, 21], enclosingRange: [4, 0, 6, 1], symbol: S.handlerCheck, symbolRoles: SymbolRole.Definition },
      ],
    },
    {
      relativePath: 'scripts/tool.py',
      language: 'python',
      symbols: [
        { symbol: S.runTool, displayName: 'run_tool', kind: 17, documentation: ['```py\ndef run_tool()\n```'] },
      ],
      occurrences: [
        { range: [0, 4, 12], enclosingRange: [0, 0, 1, 12], symbol: S.runTool, symbolRoles: SymbolRole.Definition },
      ],
    },
  ], { projectRoot: pathToFileURL(tmpRoot).toString() }));

  dbPath = join(tmpRoot, '.lore', 'lore.db');
  const indexed = await indexCodebase({
    rootDir: tmpRoot,
    dbPath,
    scipFiles: [scipPath],
    runIndexers: false,
  });

  jsUnitId = indexed.units.find((u) => u.ecosystem === 'js-ts')!.id;
  pyUnitId = indexed.units.find((u) => u.ecosystem === 'python')!.id;

  const searchRes = await execCli(['search', 'AuthService.check', '--db', dbPath, '--json']);
  checkMethodId = (JSON.parse(searchRes.stdout) as SearchResult).symbols[0]!.id;
  const reqRes = await execCli(['search', 'handleRequest', '--db', dbPath, '--json']);
  handleRequestId = (JSON.parse(reqRes.stdout) as SearchResult).symbols[0]!.id;
  const validRes = await execCli(['search', 'isValid', '--db', dbPath, '--json']);
  isValidId = (JSON.parse(validRes.stdout) as SearchResult).symbols[0]!.id;
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('CLI read-only query commands', () => {
  it('prints query help and rejects invalid flags and unexpected positionals', async () => {
    for (const cmd of ['overview', 'search', 'inspect', 'relations', 'trace', 'source', 'communities']) {
      const res = await execCli([cmd, '--help']);
      expect(res.code).toBe(0);
      expect(res.stdout).toContain(`Usage: lore ${cmd}`);
    }

    const searchHelp = await execCli(['search', '--help']);
    expect(searchHelp.code).toBe(0);
    expect(searchHelp.stdout).toContain('--exported-only');
    expect(searchHelp.stdout).not.toContain('--directory-depth');
    expect(searchHelp.stdout).not.toContain('--max-source-lines');

    await expect(runCli(['overview', '--db', dbPath, '--directory-depth', '0'])).rejects.toThrow('--directory-depth');
    await expect(runCli(['overview', '--db', dbPath, '--directory-depth', '6'])).rejects.toThrow('--directory-depth');
    await expect(runCli(['search', '--db', dbPath])).rejects.toThrow("missing required argument 'query'");
    await expect(runCli(['search', 'check', '--db', dbPath, '--target', 'bogus'])).rejects.toThrow('--target');
    await expect(runCli(['inspect', 'a', 'b', '--db', dbPath])).rejects.toThrow('too many arguments');
    await expect(runCli(['inspect', 'check', '--name', 'check', '--db', dbPath])).rejects.toThrow('Cannot specify both');
    await expect(runCli(['inspect', 'check', '--community-id', 'c-0000000000000000', '--db', dbPath])).rejects.toThrow('Cannot combine --community-id');
    await expect(runCli(['inspect', '--community-id', 'c-0000000000000000', '--kind', 'function', '--db', dbPath])).rejects.toThrow('Cannot combine --community-id');
    await expect(runCli(['inspect', 'check', '--db', dbPath, '--max-preview', '-1'])).rejects.toThrow('--max-preview');
    await expect(runCli(['relations', '--db', dbPath, '--direction', 'sideways'])).rejects.toThrow('--direction');
    await expect(runCli(['relations', '--db', dbPath, '--kinds', ''])).rejects.toThrow('--kinds');
    await expect(runCli(['relations', '--db', dbPath, '--kinds', 'call,'])).rejects.toThrow('--kinds');
    await expect(runCli(['relations', '--db', dbPath, '--kinds', 'nope'])).rejects.toThrow('--kinds');
  });

  it('runs lore overview in JSON and human modes with --directory-depth, --language, and --unit', async () => {
    const d1 = await execCli(['overview', '--db', dbPath, '--directory-depth', '1', '--json']);
    expect(d1.code).toBe(0);
    const d1Data = JSON.parse(d1.stdout) as OverviewResult;
    expect(d1Data.files).toBe(4);
    expect(d1Data.scipIndexedFiles).toBe(3);
    expect(d1Data.symbols).toBe(7);
    expect(d1Data.directories.map((d) => d.directory)).toEqual(['src', 'scripts']);

    const d2 = await execCli(['overview', '--db', dbPath, '--directory-depth', '2', '--json']);
    expect(d2.code).toBe(0);
    const d2Data = JSON.parse(d2.stdout) as OverviewResult;
    expect(d2Data.directories.map((d) => d.directory)).toEqual([
      'src/auth',
      'src/http',
      'scripts',
      'src/util',
    ]);

    const pyOnly = await execCli([
      'overview', '--db', dbPath, '--language', 'python', '--unit', pyUnitId, '--max-hubs', '5', '--max-directories', '5', '--json',
    ]);
    expect(pyOnly.code).toBe(0);
    const pyData = JSON.parse(pyOnly.stdout) as OverviewResult;
    expect(pyData.files).toBe(1);
    expect(pyData.symbols).toBe(1);
    expect(pyData.languages.map((l) => l.language)).toEqual(['python']);
    expect(pyData.units.map((u) => u.id)).toEqual([pyUnitId]);

    const human = await execCli(['overview', '--db', dbPath, '--directory-depth', '2']);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain('Lore Overview:');
    expect(human.stdout).toContain('Files:   4 (3 SCIP-indexed, 75%)');
    expect(human.stdout).toContain('src/auth');
    expect(human.stdout).toContain('AuthService.check');
  });

  it('runs lore search in JSON and human modes with --unit, --exported-only, --target both, and empty results', async () => {
    const both = await execCli([
      'search', 'tool', '--db', dbPath, '--target', 'both', '--unit', pyUnitId, '--json',
    ]);
    expect(both.code).toBe(0);
    const bothData = JSON.parse(both.stdout) as SearchResult;
    expect(bothData.symbols.map((s) => s.qualifiedName)).toEqual(['run_tool']);
    expect(bothData.files.map((f) => f.path)).toEqual(['scripts/tool.py']);

    const exported = await execCli([
      'search', 'isValid', '--db', dbPath, '--unit', jsUnitId, '--exported-only', '--json',
    ]);
    expect(exported.code).toBe(0);
    expect((JSON.parse(exported.stdout) as SearchResult).symbols).toEqual([]);

    const humanBoth = await execCli(['search', 'tool', '--db', dbPath, '--target', 'both']);
    expect(humanBoth.code).toBe(0);
    expect(humanBoth.stdout).toContain('Symbols (1):');
    expect(humanBoth.stdout).toContain('run_tool');
    expect(humanBoth.stdout).toContain('Files (1):');
    expect(humanBoth.stdout).toContain('scripts/tool.py');

    const humanEmpty = await execCli(['search', 'definitely_no_such_symbol', '--db', dbPath]);
    expect(humanEmpty.code).toBe(0);
    expect(humanEmpty.stdout).toBe('No matches found.');
  });

  it('runs lore inspect for symbols (name, id, positional, --kind, --include-source) and files (--path, positional)', async () => {
    const byName = await execCli([
      'inspect', '--db', dbPath, '--name', 'AuthService.check', '--include-source', '--json',
    ]);
    expect(byName.code).toBe(0);
    const symData = JSON.parse(byName.stdout) as SymbolInspection;
    expect(symData.symbol.id).toBe(checkMethodId);
    expect(symData.parent?.qualifiedName).toBe('AuthService');
    expect(symData.counts.callers).toBe(1);
    expect(symData.counts.callees).toBe(1);
    expect(symData.source?.content).toContain('return isValid(token);');

    const byId = await execCli(['inspect', '--db', dbPath, '--symbol-id', checkMethodId, '--max-preview', '0', '--json']);
    expect(byId.code).toBe(0);
    const byIdData = JSON.parse(byId.stdout) as SymbolInspection;
    expect(byIdData.symbol.qualifiedName).toBe('AuthService.check');
    expect(byIdData.preview.callers).toEqual([]);

    const byPositionalKind = await execCli(['inspect', 'check', '--kind', 'function', '--db', dbPath, '--json']);
    expect(byPositionalKind.code).toBe(0);
    expect((JSON.parse(byPositionalKind.stdout) as SymbolInspection).symbol.filePath).toBe('src/http/handler.ts');

    const byPositionalPath = await execCli(['inspect', 'check', '--path', 'src/auth/service.ts', '--db', dbPath, '--json']);
    expect(byPositionalPath.code).toBe(0);
    expect((JSON.parse(byPositionalPath.stdout) as SymbolInspection).symbol.id).toBe(checkMethodId);

    const byPositionalUnique = await execCli(['inspect', 'AuthService', '--db', dbPath, '--include-source']);
    expect(byPositionalUnique.code).toBe(0);
    expect(byPositionalUnique.stdout).toContain('class AuthService');
    expect(byPositionalUnique.stdout).toContain('Children (1):');
    expect(byPositionalUnique.stdout).toContain('Supertypes (1):');
    expect(byPositionalUnique.stdout).toContain('Source (4-8):');

    const fileByFlag = await execCli(['inspect', '--db', dbPath, '--path', 'src/auth/service.ts', '--json']);
    expect(fileByFlag.code).toBe(0);
    const fileData = JSON.parse(fileByFlag.stdout) as FileInspection;
    expect(fileData.file.path).toBe('src/auth/service.ts');
    expect(fileData.importers.map((i) => i.sourceFile)).toEqual(['src/http/handler.ts']);
    expect(fileData.symbols.map((s) => s.qualifiedName)).toEqual([
      'Verifier',
      'AuthService',
      'AuthService.check',
      'isValid',
    ]);

    const fileByPositional = await execCli(['inspect', 'src/http/handler.ts', '--db', dbPath]);
    expect(fileByPositional.code).toBe(0);
    expect(fileByPositional.stdout).toContain('File: src/http/handler.ts');
    expect(fileByPositional.stdout).toContain('Imports (1):');
    expect(fileByPositional.stdout).toContain('Symbols (2):');
  });

  it('runs lore relations for symbol and file anchors with --direction both, --kinds, --include-external, and empty edges', async () => {
    const symBoth = await execCli([
      'relations', '--db', dbPath, '--name', 'AuthService.check', '--direction', 'both', '--kinds', 'call', '--json',
    ]);
    expect(symBoth.code).toBe(0);
    const symData = JSON.parse(symBoth.stdout) as RelationsResult;
    expect(symData.anchor.type).toBe('symbol');
    expect(symData.edges.map((e) => `${e.sourceName}->${e.targetName}`)).toEqual([
      'handleRequest->AuthService.check',
      'AuthService.check->isValid',
    ]);

    const symExt = await execCli([
      'relations', '--db', dbPath, '--symbol-id', handleRequestId, '--direction', 'outgoing', '--include-external',
    ]);
    expect(symExt.code).toBe(0);
    expect(symExt.stdout).toContain('Anchor: function handleRequest');
    expect(symExt.stdout).toContain('[external]');

    const fileRel = await execCli([
      'relations', '--db', dbPath, '--path', 'src/http/handler.ts', '--direction', 'outgoing', '--kinds', 'import', '--json',
    ]);
    expect(fileRel.code).toBe(0);
    const fileData = JSON.parse(fileRel.stdout) as RelationsResult;
    expect(fileData.anchor).toEqual({ type: 'file', path: 'src/http/handler.ts' });
    expect(fileData.edges.map((e) => e.targetFile)).toEqual(['src/auth/service.ts']);

    const emptyRel = await execCli([
      'relations', '--db', dbPath, '--name', 'run_tool', '--direction', 'incoming',
    ]);
    expect(emptyRel.code).toBe(0);
    expect(emptyRel.stdout).toContain('0 edge(s)');
    expect(emptyRel.stdout).toContain('(none)');
  });

  it('runs lore trace for shortest path (found and not found) and call tree with --include-source', async () => {
    const found = await execCli([
      'trace', '--db', dbPath, '--from-name', 'handleRequest', '--to-name', 'isValid', '--json',
    ]);
    expect(found.code).toBe(0);
    const foundData = JSON.parse(found.stdout) as TraceResult;
    expect(foundData.mode).toBe('shortest_path');
    expect(foundData.found).toBe(true);
    expect(foundData.steps.map((s) => s.symbol.qualifiedName)).toEqual([
      'handleRequest',
      'AuthService.check',
      'isValid',
    ]);

    const foundHuman = await execCli([
      'trace', '--db', dbPath, '--from-id', handleRequestId, '--to-id', isValidId, '--include-source', '--max-source-lines', '2',
    ]);
    expect(foundHuman.code).toBe(0);
    expect(foundHuman.stdout).toContain('Trace (shortest_path, found, 3 step(s)):');
    expect(foundHuman.stdout).toContain('|     return isValid(token);');

    const notFound = await execCli([
      'trace', '--db', dbPath, '--from-name', 'isValid', '--to-name', 'handleRequest',
    ]);
    expect(notFound.code).toBe(0);
    expect(notFound.stdout).toBe('Trace (shortest_path, not found): isValid -> handleRequest');

    const tree = await execCli([
      'trace', '--db', dbPath, '--from-name', 'handleRequest', '--max-depth', '3', '--max-nodes', '10', '--include-source',
    ]);
    expect(tree.code).toBe(0);
    expect(tree.stdout).toContain('Trace (call_tree, 3 node(s)):');
    expect(tree.stdout).toContain('AuthService.check');
    expect(tree.stdout).toContain('|   return token.length > 0;');
  });

  it('runs lore source by --symbol-id, --name (+ --path/--kind), file line range (+ --context-lines), and empty file', async () => {
    const byId = await execCli(['source', '--db', dbPath, '--symbol-id', isValidId, '--json']);
    expect(byId.code).toBe(0);
    const idData = JSON.parse(byId.stdout) as SourceResult;
    expect(idData.path).toBe('src/auth/service.ts');
    expect(idData.startLine).toBe(9);
    expect(idData.endLine).toBe(11);
    expect(idData.symbol?.qualifiedName).toBe('isValid');

    const byNamePath = await execCli([
      'source', '--db', dbPath, '--name', 'check', '--path', 'src/auth/service.ts', '--json',
    ]);
    expect(byNamePath.code).toBe(0);
    const namePathData = JSON.parse(byNamePath.stdout) as SourceResult;
    expect(namePathData.symbol?.id).toBe(checkMethodId);
    expect(namePathData.startLine).toBe(5);
    expect(namePathData.endLine).toBe(7);

    const byNameKind = await execCli([
      'source', '--db', dbPath, '--name', 'check', '--kind', 'function', '--json',
    ]);
    expect(byNameKind.code).toBe(0);
    expect((JSON.parse(byNameKind.stdout) as SourceResult).path).toBe('src/http/handler.ts');

    const byRange = await execCli([
      'source', '--db', dbPath, '--path', 'src/auth/service.ts', '--start-line', '5', '--end-line', '5', '--context-lines', '1',
    ]);
    expect(byRange.code).toBe(0);
    expect(byRange.stdout).toContain('src/auth/service.ts:4-6 (typescript, 11 total lines)');
    expect(byRange.stdout).toContain('4 | export class AuthService implements Verifier {');
    expect(byRange.stdout).toContain('6 |     return isValid(token);');

    const empty = await execCli(['source', '--db', dbPath, '--path', 'src/util/empty.ts']);
    expect(empty.code).toBe(0);
    expect(empty.stdout).toContain('src/util/empty.ts:1-0 (typescript, 0 total lines)');
    expect(empty.stdout).toContain('(empty file)');
  });

  it('exits with code 1 and exact structured/human errors for ambiguous symbols and missing targets', async () => {
    const ambJson = await execCli(['inspect', '--db', dbPath, '--name', 'check', '--json']);
    expect(ambJson.code).toBe(1);
    const ambPayload = JSON.parse(ambJson.stdout) as {
      ambiguous: boolean;
      message: string;
      candidates: Array<{ qualifiedName: string; kind: string; filePath: string }>;
    };
    expect(ambPayload.ambiguous).toBe(true);
    expect(ambPayload.candidates.map((c) => `${c.kind}:${c.qualifiedName}:${c.filePath}`)).toEqual([
      'method:AuthService.check:src/auth/service.ts',
      'function:check:src/http/handler.ts',
    ]);

    const ambHuman = await execCli(['source', '--db', dbPath, '--name', 'check']);
    expect(ambHuman.code).toBe(1);
    expect(ambHuman.stderr).toContain('AuthService.check');
    expect(ambHuman.stderr).toContain('src/http/handler.ts');

    const notFoundSymJson = await execCli(['trace', '--db', dbPath, '--json']);
    expect(notFoundSymJson.code).toBe(1);
    expect(JSON.parse(notFoundSymJson.stdout)).toEqual({
      error: 'SYMBOL_NOT_FOUND',
      message: 'Provide --from-id or --from-name to lore trace.',
    });

    const notFoundSymHuman = await execCli(['inspect', '--db', dbPath]);
    expect(notFoundSymHuman.code).toBe(1);
    expect(notFoundSymHuman.stderr).toContain('Provide a symbol name, file path');

    const notFoundFileJson = await execCli(['source', '--db', dbPath, '--path', 'src/missing.ts', '--json']);
    expect(notFoundFileJson.code).toBe(1);
    const fileErr = JSON.parse(notFoundFileJson.stdout) as { error: string; message: string };
    expect(fileErr.error).toBe('FILE_NOT_FOUND');
    expect(fileErr.message).toContain('src/missing.ts');

    const notFoundFileHuman = await execCli(['inspect', '--db', dbPath, '--path', 'src/missing.ts']);
    expect(notFoundFileHuman.code).toBe(1);
    expect(notFoundFileHuman.stderr).toContain('src/missing.ts');

    const notFoundCommJson = await execCli(['inspect', '--db', dbPath, '--community-id', 'c-0000000000000000', '--json']);
    expect(notFoundCommJson.code).toBe(1);
    expect((JSON.parse(notFoundCommJson.stdout) as { error: string }).error).toBe('COMMUNITY_NOT_FOUND');

    const notFoundCommHuman = await execCli(['communities', '--db', dbPath, '--parent-id', 'c-0000000000000000']);
    expect(notFoundCommHuman.code).toBe(1);
    expect(notFoundCommHuman.stderr).toContain('Community not found');
  });

  it('runs lore communities and lore inspect --community-id in JSON and human modes', async () => {
    const rootJson = await execCli(['communities', '--db', dbPath, '--json']);
    expect(rootJson.code).toBe(0);
    const rootGraph = JSON.parse(rootJson.stdout) as CommunityGraphResult;
    expect(rootGraph.nodes.length).toBeGreaterThan(0);
    expect(rootGraph.totals.files).toBe(4);

    const rootHuman = await execCli(['communities', '--db', dbPath]);
    expect(rootHuman.code).toBe(0);
    expect(rootHuman.stdout).toContain('Communities (root,');

    const firstId = rootGraph.nodes[0]!.id;
    const inspectJson = await execCli(['inspect', '--db', dbPath, '--community-id', firstId, '--json']);
    expect(inspectJson.code).toBe(0);
    const resolved = JSON.parse(inspectJson.stdout) as CommunityResolution;
    expect(resolved.id).toBe(firstId);
    expect(resolved.wholeFiles.length + resolved.partialFiles.length).toBe(resolved.fileCount);
    expect(resolved.truncatedSymbols).toBe(false);

    const noSymsJson = await execCli(['inspect', '--db', dbPath, '--community-id', firstId, '--no-symbols', '--json']);
    expect(noSymsJson.code).toBe(0);
    const noSyms = JSON.parse(noSymsJson.stdout) as CommunityResolution;
    expect(noSyms.symbols).toEqual([]);
    expect(noSyms.truncatedSymbols).toBe(false);

    if (resolved.symbols.length > 1) {
      const cappedJson = await execCli(['inspect', '--db', dbPath, '--community-id', firstId, '--max-symbols', '1', '--json']);
      expect(cappedJson.code).toBe(0);
      const capped = JSON.parse(cappedJson.stdout) as CommunityResolution;
      expect(capped.symbols).toHaveLength(1);
      expect(capped.truncatedSymbols).toBe(true);
    }

    const inspectHuman = await execCli(['inspect', '--db', dbPath, '--community-id', firstId]);
    expect(inspectHuman.code).toBe(0);
    expect(inspectHuman.stdout).toContain(`Community: ${resolved.label} [${firstId}]`);

    const leaf = rootGraph.nodes.find((n) => !n.canDrillDown);
    if (leaf) {
      const drillLeafJson = await execCli(['communities', '--db', dbPath, '--parent-id', leaf.id, '--json']);
      expect(drillLeafJson.code).toBe(0);
      expect((JSON.parse(drillLeafJson.stdout) as CommunityResolution).id).toBe(leaf.id);
    }
  });
});
