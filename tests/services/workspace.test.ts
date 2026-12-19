import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceService } from '../../src/services/workspace.js';
import { resolveScipScope } from '../../src/scip/scope.js';

const { discover, ensure } = vi.hoisted(() => ({ discover: vi.fn(), ensure: vi.fn() }));
vi.mock('../../src/scip/compdb.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/scip/compdb.js')>();
  return {
    ...actual,
    discoverCompilationDatabase: (...args: Parameters<typeof actual.discoverCompilationDatabase>) => {
      discover(...args);
      return actual.discoverCompilationDatabase(...args);
    },
    ensureCompilationDatabase: ensure,
  };
});

let dir: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(process.cwd(), '.test-work-workspace-')));
  discover.mockReset();
  ensure.mockReset();
  ensure.mockResolvedValue({ database: null, candidateDiagnostics: [] });
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('WorkspaceService', () => {
  it('is lazy and resolves canonical files, units, and SCIP scope for a symlinked checkout', async () => {
    const missing = join(dir, 'not-created');
    expect(createWorkspaceService({ rootDir: missing }).rootDir).toBe(missing);
    const root = join(dir, 'repo');
    const alias = join(dir, 'alias');
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'package.json'), '{}');
    writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 1;');
    writeFileSync(join(root, 'other.py'), 'a = 1');
    symlinkSync(join(root, 'src'), join(root, 'src-link'), 'dir');
    symlinkSync(root, alias, 'dir');
    const workspace = createWorkspaceService({
      rootDir: alias, branch: 'feature', scipScope: { languages: ['typescript'], includeGlobs: ['src/**'] },
    });
    const snapshot = await workspace.snapshot();

    expect(snapshot.rootDir).toBe(root);
    expect(snapshot.branch).toBe('feature');
    expect(snapshot.files.map((file) => file.key.path).sort()).toEqual(['other.py', 'src/a.ts']);
    expect(snapshot.files.find((file) => file.language === 'typescript')).toMatchObject({
      path: join(root, 'src', 'a.ts'), absolutePath: join(root, 'src', 'a.ts'),
      key: { branch: 'feature', path: 'src/a.ts' }, unit: 'js-ts:.',
    });
    expect(snapshot.units.unitById.get('js-ts:.')?.absRootPath).toBe(root);
    expect(snapshot.scipScope).toMatchObject({ rootDir: root, effectiveFiles: [{ path: 'src/a.ts', language: 'typescript' }] });
    expect(workspace.repoPath(join(alias, 'src-link', 'a.ts'))).toBe('src/a.ts');
    expect(workspace.repoPath('src/missing.ts')).toBe('src/missing.ts');
    expect(() => workspace.repoPath('../outside.ts')).toThrow('escapes repository root');
    const outside = join(dir, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(root, 'escape'), 'dir');
    expect(() => workspace.repoPath('escape/a.ts')).toThrow('symlink escapes repository root');
  });

  it('uses the same unit exclusion policy for snapshot units and SCIP scope counts', async () => {
    const root = join(dir, 'repo');
    const nested = join(root, 'packages', 'nested');
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(root, 'package.json'), '{}');
    writeFileSync(join(root, 'a.ts'), 'export const a = 1;');
    writeFileSync(join(nested, 'package.json'), '{}');
    writeFileSync(join(nested, 'b.ts'), 'export const b = 2;');
    const scipScope = { units: ['js-ts:.', 'js-ts:packages/nested'] };
    const included = await createWorkspaceService({ rootDir: root, branch: 'main', scipScope }).snapshot();
    const excluded = await createWorkspaceService({
      rootDir: root, branch: 'main', scipScope, units: { exclude: ['packages/nested'] },
    }).snapshot();
    expect(included.units.unitById.has('js-ts:packages/nested')).toBe(true);
    expect(included.scipScope?.unitCounts).toEqual({ 'js-ts:.': 1, 'js-ts:packages/nested': 1 });
    expect(excluded.units.unitById.has('js-ts:packages/nested')).toBe(false);
    expect(excluded.units.fileToUnit.get(join(nested, 'b.ts'))?.id).toBe('js-ts:.');
    expect(excluded.scipScope?.unitCounts).toEqual({ 'js-ts:.': 2 });
    expect(excluded.scipScope?.effectiveFiles).toEqual([
      { path: 'a.ts', language: 'typescript' }, { path: 'packages/nested/b.ts', language: 'typescript' },
    ]);
    expect(excluded.scipScope?.scopeHash).not.toBe(included.scipScope?.scopeHash);
    expect(resolveScipScope({ rootDir: root }, scipScope, included.files, {
      unitConfig: { exclude: ['packages/nested'] },
    }).unitCounts).toEqual({ 'js-ts:.': 2 });
  });

  it('discovers unit compilation databases without granting subprocess execution', async () => {
    const root = join(dir, 'repo');
    const unit = join(root, 'libs', 'core');
    mkdirSync(unit, { recursive: true });
    writeFileSync(join(unit, 'main.c'), 'int main(void) { return 0; }');
    const compdb = join(unit, 'compile_commands.json');
    writeFileSync(compdb, JSON.stringify([{ directory: unit, file: 'main.c', arguments: ['cc', '-c', 'main.c'] }]));
    const workspace = createWorkspaceService({ rootDir: root });
    expect(await workspace.compilationDatabase()).toEqual({ database: null, candidates: [] });
    const discovered = await workspace.compilationDatabase('c-family:libs/core');
    expect(discovered.database?.path).toBe(compdb);
    expect(discovered.database?.validation.status).toBe('valid');
    expect(await workspace.compilationDatabase('c-family:libs/core', { ensure: true })).toEqual(discovered);
    expect(ensure).not.toHaveBeenCalled();
    await expect(workspace.compilationDatabase('c-family:../outside')).rejects.toThrow('escapes repository root');
  });

  it('requires both the call opt-in and host build grant to ensure a compilation database', async () => {
    const root = join(dir, 'repo');
    mkdirSync(root);
    const signal = new AbortController().signal;
    const limits = { maxBytesPerFile: 1024 };
    const granted = createWorkspaceService({ rootDir: root }, {
      allowBuildExecution: true, allowedCwdRoots: [dir],
    }, limits);
    await granted.compilationDatabase();
    expect(ensure).not.toHaveBeenCalled();
    await granted.compilationDatabase(undefined, { ensure: true, signal });
    expect(ensure).toHaveBeenCalledOnce();
    expect(ensure).toHaveBeenCalledWith(root, undefined, undefined, {
      allowBuildExecution: true, approvedExternalRoots: [dir], responseFileLimits: limits, signal,
    });
    const aborted = AbortSignal.abort(new Error('stopped'));
    await expect(granted.snapshot({ signal: aborted })).rejects.toThrow('stopped');
    await expect(granted.compilationDatabase(undefined, { signal: aborted })).rejects.toThrow('stopped');
    const denied = createWorkspaceService({ rootDir: root });
    await expect(denied.compilationDatabase(undefined, { ensure: true })).rejects.toThrow('explicit host build grant');
  });

  it('validates explicit units before compilation discovery and permits root fallbacks', async () => {
    const root = join(dir, 'repo');
    const unit = join(root, 'libs', 'core');
    mkdirSync(unit, { recursive: true });
    writeFileSync(join(unit, 'CMakeLists.txt'), 'project(core C)');
    writeFileSync(join(unit, 'main.c'), 'int main(void) { return 0; }');
    const workspace = createWorkspaceService({ rootDir: root }, { allowBuildExecution: true });
    expect((await workspace.compilationDatabase('c-family:libs/core')).database).toBeNull();
    expect(discover).toHaveBeenCalledOnce();
    expect(discover.mock.calls[0]?.[0]).toBe(unit);
    discover.mockClear();
    await expect(workspace.compilationDatabase('c-family:missing', { ensure: true })).rejects.toThrow('Unknown project unit');
    expect(discover).not.toHaveBeenCalled();
    expect(ensure).not.toHaveBeenCalled();
    await expect(workspace.compilationDatabase('c-family:../outside', { ensure: true })).rejects.toThrow('escapes repository root');
    expect(discover).not.toHaveBeenCalled();
    expect(ensure).not.toHaveBeenCalled();

    const empty = join(dir, 'empty');
    mkdirSync(empty);
    const fallback = createWorkspaceService({ rootDir: empty });
    for (const selector of [undefined, '.', 'c-family:.', 'c-family']) {
      expect((await fallback.compilationDatabase(selector)).database).toBeNull();
    }
    expect(discover.mock.calls.map((call) => call[0])).toEqual([empty, empty, empty, empty]);
  });

  it('rejects ambiguous raw unit paths and resolves in-root symlink selectors canonically', async () => {
    const root = join(dir, 'repo');
    const unit = join(root, 'libs', 'core');
    mkdirSync(unit, { recursive: true });
    writeFileSync(join(unit, 'CMakeLists.txt'), 'project(core C)');
    writeFileSync(join(unit, 'go.mod'), 'module example.com/core');
    writeFileSync(join(unit, 'main.c'), 'int main(void) { return 0; }');
    writeFileSync(join(unit, 'main.go'), 'package main');
    symlinkSync(unit, join(root, 'alias'), 'dir');
    const workspace = createWorkspaceService({ rootDir: root });
    await expect(workspace.compilationDatabase('libs/core')).rejects.toThrow('Ambiguous project unit');
    expect(discover).not.toHaveBeenCalled();
    await workspace.compilationDatabase('c-family:alias');
    expect(discover.mock.calls[0]?.[0]).toBe(unit);
  });
});
