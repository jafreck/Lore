import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli.js';
import type {
  FileInspection,
  OverviewResult,
  RelationsResult,
  SearchResult,
  SourceResult,
  SymbolInspection,
  TraceResult,
} from '../src/types.js';
import { SymbolRole, buildScipBuffer } from './helpers/scip-fixture.js';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(join(tmpdir(), 'lore-cli-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createQueryFixture(): { root: string; dbPath: string } {
  const root = fs.realpathSync(makeTmpDir());
  const write = (rel: string, content: string): void => {
    const full = join(root, rel);
    fs.mkdirSync(join(full, '..'), { recursive: true });
    fs.writeFileSync(full, content);
  };

  write('src/auth.ts', [
    'export interface AuthProvider {',
    '  verify(token: string): boolean;',
    '}',
    '',
    'export class JwtAuth implements AuthProvider {',
    '  verify(token: string): boolean {',
    '    return validateFormat(token);',
    '  }',
    '}',
    '',
    'function validateFormat(token: string): boolean {',
    '  return token.length > 0;',
    '}',
    '',
  ].join('\n'));

  write('src/handler.ts', [
    'import { JwtAuth } from "./auth";',
    '',
    'export function handleRequest(auth: JwtAuth, token: string): boolean {',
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

  write('empty.ts', '');

  const P = 'scip-typescript npm demo 1.0.0';
  const SYM = {
    AuthProvider: `${P} src/\`auth.ts\`/AuthProvider#`,
    AuthProviderVerify: `${P} src/\`auth.ts\`/AuthProvider#verify().`,
    JwtAuth: `${P} src/\`auth.ts\`/JwtAuth#`,
    JwtAuthVerify: `${P} src/\`auth.ts\`/JwtAuth#verify().`,
    validateFormat: `${P} src/\`auth.ts\`/validateFormat().`,
    handleRequest: `${P} src/\`handler.ts\`/handleRequest().`,
    handlerVerify: `${P} src/\`handler.ts\`/verify().`,
    main: `${P} src/\`entry.ts\`/main().`,
    extLog: 'scip-typescript npm typescript 5.0 lib/Console#log().',
  };

  const scipPath = join(root, 'query.scip');
  fs.writeFileSync(scipPath, buildScipBuffer([
    {
      relativePath: 'src/auth.ts',
      language: 'typescript',
      symbols: [
        { symbol: SYM.AuthProvider, displayName: 'AuthProvider', kind: 21, documentation: ['```ts\ninterface AuthProvider\n```', 'Auth contract'] },
        { symbol: SYM.AuthProviderVerify, displayName: 'verify', kind: 26, documentation: ['```ts\nverify(token: string): boolean\n```'] },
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
        { range: [4, 13, 20], enclosingRange: [4, 0, 8, 1], symbol: SYM.JwtAuth, symbolRoles: SymbolRole.Definition },
        { range: [5, 2, 8], enclosingRange: [5, 2, 7, 3], symbol: SYM.JwtAuthVerify, symbolRoles: SymbolRole.Definition },
        { range: [6, 11, 25], symbol: SYM.validateFormat, symbolRoles: 0 },
        { range: [10, 9, 23], enclosingRange: [10, 0, 12, 1], symbol: SYM.validateFormat, symbolRoles: SymbolRole.Definition },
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
        { range: [2, 16, 29], enclosingRange: [2, 0, 4, 1], symbol: SYM.handleRequest, symbolRoles: SymbolRole.Definition },
        { range: [2, 36, 43], symbol: SYM.JwtAuth, symbolRoles: 0 },
        { range: [3, 14, 20], symbol: SYM.JwtAuthVerify, symbolRoles: 0 },
        { range: [3, 20, 23], symbol: SYM.extLog, symbolRoles: 0 },
        { range: [6, 16, 22], enclosingRange: [6, 0, 8, 1], symbol: SYM.handlerVerify, symbolRoles: SymbolRole.Definition },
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
  ], { projectRoot: pathToFileURL(root).toString() }));

  const dbPath = join(root, 'query.db');
  return { root, dbPath };
}

describe('CLI commands', () => {
  it('prints help, rejects unknown commands and bad args, indexes, inspects status, and lists SCIP indexers', async () => {
    const logs: string[] = [];
    const errs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => { logs.push(a.join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...a) => { errs.push(a.join(' ')); });

    expect(await runCli([])).toBe(0);
    expect(await runCli(['--help'])).toBe(0);
    expect(await runCli(['index', '--help'])).toBe(0);
    expect(await runCli(['mcp', '--help'])).toBe(0);
    expect(await runCli(['status', '--help'])).toBe(0);
    expect(await runCli(['overview', '--help'])).toBe(0);
    expect(await runCli(['search', '--help'])).toBe(0);
    expect(await runCli(['inspect', '--help'])).toBe(0);
    expect(await runCli(['relations', '--help'])).toBe(0);
    expect(await runCli(['trace', '--help'])).toBe(0);
    expect(await runCli(['source', '--help'])).toBe(0);
    expect(await runCli(['install-scip', '--help'])).toBe(0);
    expect(logs.join('\n')).toContain('lore index');
    expect(logs.join('\n')).toContain('lore overview');
    expect(logs.join('\n')).toContain('lore search');
    expect(logs.join('\n')).toContain('lore inspect');
    expect(logs.join('\n')).toContain('lore relations');
    expect(logs.join('\n')).toContain('lore trace');
    expect(logs.join('\n')).toContain('lore source');

    expect(await runCli(['bogus'])).toBe(1);
    expect(errs.join('\n')).toContain('Unknown command');

    const root = fs.realpathSync(makeTmpDir());
    fs.writeFileSync(join(root, 'index.ts'), 'export function greet() { return 1; }\n');
    const scipPath = join(root, 'pre.scip');
    fs.writeFileSync(scipPath, buildScipBuffer([{
      relativePath: 'index.ts',
      language: 'typescript',
      symbols: [{ symbol: 'scip-typescript npm p 1 index/greet().', displayName: 'greet', kind: 17 }],
      occurrences: [{ range: [0, 16, 21], enclosingRange: [0, 0, 0, 37], symbol: 'scip-typescript npm p 1 index/greet().', symbolRoles: SymbolRole.Definition }],
    }], { projectRoot: pathToFileURL(root).toString() }));

    const dbPath = join(root, 'out.db');

    // Invalid numeric flags
    await expect(runCli(['index', root, '--concurrency', '0'])).rejects.toThrow('--concurrency');
    await expect(runCli(['index', root, '--timeout', 'abc'])).rejects.toThrow('--timeout');
    await expect(runCli(['mcp', '--root', root, '--db', dbPath, '--http', '--port', '99999', '--no-run-indexers'])).rejects.toThrow('--port');

    // lore index --json
    logs.length = 0;
    expect(await runCli(['index', root, '--db', dbPath, '--scip', scipPath, '--no-run-indexers', '--concurrency', '2', '--timeout', '5000', '--json'])).toBe(0);
    const idxOut = JSON.parse(logs.join('\n')) as { files: number; symbols: number };
    expect(idxOut.files).toBe(1);
    expect(idxOut.symbols).toBe(1);

    // lore index (human summary)
    logs.length = 0;
    expect(await runCli(['index', '--root', root, '--db', dbPath, '--scip', scipPath, '--no-run-indexers'])).toBe(0);
    expect(logs.join('\n')).toContain('Symbols: 1');

    // lore status (human & json)
    logs.length = 0;
    expect(await runCli(['status', '--db', dbPath])).toBe(0);
    expect(logs.join('\n')).toContain('Symbols:    1');

    logs.length = 0;
    expect(await runCli(['status', '--db', dbPath, '--json'])).toBe(0);
    const statusJson = JSON.parse(logs.join('\n')) as { symbols: number; coveragePercent: number };
    expect(statusJson.symbols).toBe(1);
    expect(statusJson.coveragePercent).toBe(100);

    // lore mcp without DB or --root -> error exit 1
    errs.length = 0;
    expect(await runCli(['mcp', '--db', join(root, 'missing.db')])).toBe(1);
    expect(errs.join('\n')).toContain('Lore database not found');

    // lore mcp --http auto-indexes when DB does not exist yet and shuts down cleanly on SIGINT
    const autoDb = join(root, 'auto.db');
    logs.length = 0;
    const mcpPromise = runCli(['mcp', '--root', root, '--db', autoDb, '--scip', scipPath, '--no-run-indexers', '--http', '--port', '0']);
    // Wait until URL is logged then send SIGINT
    for (let i = 0; i < 50 && !logs.some((l) => l.includes('http://127.0.0.1:')); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const urlLine = logs.find((l) => l.includes('http://127.0.0.1:'));
    expect(urlLine).toBeDefined();
    process.emit('SIGINT');
    expect(await mcpPromise).toBe(0);
    expect(fs.existsSync(autoDb)).toBe(true);

    // lore install-scip --list & manual-only language install
    logs.length = 0;
    expect(await runCli(['install-scip', '--list'])).toBe(0);
    expect(logs.join('\n')).toContain('scip-typescript');
    expect(logs.join('\n')).toContain('scip-go');

    logs.length = 0;
    const phpCode = await runCli(['install-scip', 'php']);
    expect([0, 1]).toContain(phpCode);
    expect(logs.join('\n')).toContain('scip-php');
  });

  it('supports all 6 read-only query commands in JSON and human modes with typed error handling', async () => {
    const logs: string[] = [];
    const errs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => { logs.push(a.join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...a) => { errs.push(a.join(' ')); });

    const { root, dbPath } = createQueryFixture();
    const scipPath = join(root, 'query.scip');
    expect(await runCli(['index', root, '--db', dbPath, '--scip', scipPath, '--no-run-indexers', '--json'])).toBe(0);

    // Validation errors for query flags
    await expect(runCli(['search', '--db', dbPath])).rejects.toThrow('<query>');
    await expect(runCli(['search', 'verify', '--db', dbPath, '--target', 'invalid'])).rejects.toThrow('--target');
    await expect(runCli(['relations', '--db', dbPath, '--direction', 'sideways'])).rejects.toThrow('--direction');
    await expect(runCli(['relations', '--db', dbPath, '--kinds', 'call,bogus'])).rejects.toThrow('--kinds');
    await expect(runCli(['inspect', 'JwtAuth', '--db', dbPath, '--max-preview', '-1'])).rejects.toThrow('--max-preview');

    // 1. lore overview (JSON & human)
    logs.length = 0;
    expect(await runCli(['overview', '--db', dbPath, '--language', 'typescript', '--max-hubs', '5', '--max-directories', '5', '--json'])).toBe(0);
    const overview = JSON.parse(logs.join('\n')) as OverviewResult;
    expect(overview.files).toBe(4);
    expect(overview.hubs.length).toBeGreaterThan(0);

    logs.length = 0;
    expect(await runCli(['overview', '--db', dbPath])).toBe(0);
    const overviewText = logs.join('\n');
    expect(overviewText).toContain('Lore Overview:');
    expect(overviewText).toContain('Languages:');
    expect(overviewText).toContain('Directories:');
    expect(overviewText).toContain('Hubs:');

    // 2. lore search (JSON, human, no matches)
    logs.length = 0;
    expect(await runCli(['search', 'handle', '--db', dbPath, '--target', 'both', '--language', 'typescript', '--path-prefix', 'src/', '--limit', '10', '--json'])).toBe(0);
    const searchRes = JSON.parse(logs.join('\n')) as SearchResult;
    expect(searchRes.symbols.some((s) => s.name === 'handleRequest')).toBe(true);
    expect(searchRes.files.some((f) => f.path === 'src/handler.ts')).toBe(true);

    logs.length = 0;
    expect(await runCli(['search', 'handle', '--db', dbPath, '--target', 'both'])).toBe(0);
    const searchText = logs.join('\n');
    expect(searchText).toContain('Symbols (');
    expect(searchText).toContain('handleRequest');
    expect(searchText).toContain('Files (');
    expect(searchText).toContain('src/handler.ts');

    logs.length = 0;
    expect(await runCli(['search', 'zzz_no_such_symbol', '--db', dbPath])).toBe(0);
    expect(logs.join('\n')).toContain('No matches found.');

    // 3. lore inspect (symbol by --name, by --symbol-id, by positional, file by --path, file by positional, empty args)
    logs.length = 0;
    expect(await runCli(['inspect', '--db', dbPath, '--name', 'JwtAuth', '--include-source', '--max-preview', '5', '--json'])).toBe(0);
    const jwtInspect = JSON.parse(logs.join('\n')) as SymbolInspection;
    expect(jwtInspect.symbol.name).toBe('JwtAuth');
    expect(jwtInspect.source?.content).toContain('class JwtAuth');
    const jwtId = jwtInspect.symbol.id;

    logs.length = 0;
    expect(await runCli(['inspect', '--db', dbPath, '--symbol-id', jwtId, '--include-source'])).toBe(0);
    const jwtText = logs.join('\n');
    expect(jwtText).toContain('class JwtAuth');
    expect(jwtText).toContain('Children (');
    expect(jwtText).toContain('Supertypes (');
    expect(jwtText).toContain('Source (');

    // Positional symbol name and positional with --kind
    logs.length = 0;
    expect(await runCli(['inspect', 'JwtAuth', '--db', dbPath, '--json'])).toBe(0);
    expect((JSON.parse(logs.join('\n')) as SymbolInspection).symbol.id).toBe(jwtId);

    logs.length = 0;
    expect(await runCli(['inspect', 'verify', '--db', dbPath, '--kind', 'function', '--json'])).toBe(0);
    expect((JSON.parse(logs.join('\n')) as SymbolInspection).symbol.filePath).toBe('src/handler.ts');

    // File inspection by --path, positional with slash, and positional without slash (empty.ts)
    logs.length = 0;
    expect(await runCli(['inspect', '--db', dbPath, '--path', 'src/auth.ts', '--json'])).toBe(0);
    const fileInspect = JSON.parse(logs.join('\n')) as FileInspection;
    expect(fileInspect.file.path).toBe('src/auth.ts');
    expect(fileInspect.importers.length).toBeGreaterThan(0);

    logs.length = 0;
    expect(await runCli(['inspect', 'src/handler.ts', '--db', dbPath])).toBe(0);
    const fileText = logs.join('\n');
    expect(fileText).toContain('File: src/handler.ts');
    expect(fileText).toContain('Imports (');
    expect(fileText).toContain('Importers (');
    expect(fileText).toContain('Symbols (');

    logs.length = 0;
    expect(await runCli(['inspect', 'empty.ts', '--db', dbPath, '--json'])).toBe(0);
    expect((JSON.parse(logs.join('\n')) as FileInspection).file.path).toBe('empty.ts');

    // Inspect with no target -> SymbolNotFoundError exit 1
    errs.length = 0;
    expect(await runCli(['inspect', '--db', dbPath])).toBe(1);
    expect(errs.join('\n')).toContain('Provide a symbol name');

    // 4. lore relations (symbol JSON/human, external, file anchor, empty edges)
    logs.length = 0;
    expect(await runCli(['relations', '--db', dbPath, '--name', 'handleRequest', '--direction', 'both', '--kinds', 'call', '--depth', '2', '--include-external', '--limit', '50', '--json'])).toBe(0);
    const relJson = JSON.parse(logs.join('\n')) as RelationsResult;
    expect(relJson.anchor.type).toBe('symbol');
    expect(relJson.edges.some((e) => e.targetIsExternal)).toBe(true);

    logs.length = 0;
    expect(await runCli(['relations', '--db', dbPath, '--name', 'handleRequest', '--direction', 'outgoing', '--include-external'])).toBe(0);
    const relText = logs.join('\n');
    expect(relText).toContain('Relations (outgoing');
    expect(relText).toContain('[external]');

    logs.length = 0;
    expect(await runCli(['relations', '--db', dbPath, '--path', 'src/entry.ts', '--direction', 'outgoing'])).toBe(0);
    expect(logs.join('\n')).toContain('Anchor: file src/entry.ts');

    logs.length = 0;
    expect(await runCli(['relations', '--db', dbPath, '--name', 'validateFormat', '--direction', 'outgoing'])).toBe(0);
    expect(logs.join('\n')).toContain('(none)');

    // 5. lore trace (shortest_path found/not found, call_tree with source, missing --from)
    logs.length = 0;
    expect(await runCli(['trace', '--db', dbPath, '--from-name', 'main', '--to-name', 'validateFormat', '--max-depth', '5', '--include-source', '--max-source-lines', '20', '--json'])).toBe(0);
    const traceFound = JSON.parse(logs.join('\n')) as TraceResult;
    expect(traceFound.mode).toBe('shortest_path');
    expect(traceFound.found).toBe(true);
    expect(traceFound.steps.length).toBeGreaterThanOrEqual(3);

    logs.length = 0;
    expect(await runCli(['trace', '--db', dbPath, '--from-name', 'main', '--to-name', 'validateFormat', '--include-source'])).toBe(0);
    const traceText = logs.join('\n');
    expect(traceText).toContain('Trace (shortest_path, found');
    expect(traceText).toContain(' | ');

    logs.length = 0;
    expect(await runCli(['trace', '--db', dbPath, '--from-name', 'validateFormat', '--to-name', 'main'])).toBe(0);
    expect(logs.join('\n')).toContain('not found');

    logs.length = 0;
    expect(await runCli(['trace', '--db', dbPath, '--from-name', 'main', '--max-depth', '3', '--max-nodes', '10', '--include-source'])).toBe(0);
    expect(logs.join('\n')).toContain('Trace (call_tree');

    logs.length = 0;
    expect(await runCli(['trace', '--db', dbPath, '--json'])).toBe(1);
    expect((JSON.parse(logs.join('\n')) as { error: string }).error).toBe('SYMBOL_NOT_FOUND');

    // 6. lore source (by --symbol-id, by --path + range + context, empty file)
    logs.length = 0;
    expect(await runCli(['source', '--db', dbPath, '--symbol-id', jwtId, '--context-lines', '1', '--json'])).toBe(0);
    const srcJson = JSON.parse(logs.join('\n')) as SourceResult;
    expect(srcJson.path).toBe('src/auth.ts');
    expect(srcJson.symbol?.name).toBe('JwtAuth');

    logs.length = 0;
    expect(await runCli(['source', '--db', dbPath, '--path', 'src/handler.ts', '--start-line', '3', '--end-line', '5'])).toBe(0);
    const srcText = logs.join('\n');
    expect(srcText).toContain('src/handler.ts:3-5');
    expect(srcText).toContain('handleRequest');

    logs.length = 0;
    expect(await runCli(['source', '--db', dbPath, '--path', 'empty.ts'])).toBe(0);
    expect(logs.join('\n')).toContain('(empty file)');

    // AmbiguousSymbolError (JSON & human)
    logs.length = 0;
    expect(await runCli(['inspect', '--db', dbPath, '--name', 'verify', '--json'])).toBe(1);
    const ambigJson = JSON.parse(logs.join('\n')) as { ambiguous: boolean; message: string; candidates: Array<{ id: string }> };
    expect(ambigJson.ambiguous).toBe(true);
    expect(ambigJson.candidates.length).toBeGreaterThanOrEqual(2);

    errs.length = 0;
    expect(await runCli(['inspect', 'verify', '--db', dbPath])).toBe(1);
    expect(errs.join('\n')).toContain('Ambiguous symbol');
    expect(errs.join('\n')).toContain('src/auth.ts');
    expect(errs.join('\n')).toContain('src/handler.ts');

    // SymbolNotFoundError & FileNotFoundError (JSON & human)
    logs.length = 0;
    expect(await runCli(['inspect', '--db', dbPath, '--name', 'doesNotExist', '--json'])).toBe(1);
    expect((JSON.parse(logs.join('\n')) as { error: string }).error).toBe('SYMBOL_NOT_FOUND');

    errs.length = 0;
    expect(await runCli(['inspect', 'doesNotExist', '--db', dbPath])).toBe(1);
    expect(errs.join('\n')).toContain('No symbol found');

    logs.length = 0;
    expect(await runCli(['source', '--db', dbPath, '--path', 'src/nope.ts', '--json'])).toBe(1);
    expect((JSON.parse(logs.join('\n')) as { error: string }).error).toBe('FILE_NOT_FOUND');

    errs.length = 0;
    expect(await runCli(['source', '--db', dbPath, '--path', 'src/nope.ts'])).toBe(1);
    expect(errs.join('\n')).toContain('File not found');
  });
});
