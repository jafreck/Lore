import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Database } from '../../src/db/schema.js';
import { openPromotedTestDb as openDb } from '../helpers/promotedDb.js';
import {
  getIndexRootDir,
  inferCommonRootFromPaths,
  resolveDirectorySegment,
  resolveIndexedFile,
  toIndexedPathPrefix,
  toRepoRelativePath,
} from '../../src/server/path-resolution.js';
import { handler as cohesionHandler } from '../../src/server/tools/cohesion.js';
import { handler as structureHandler } from '../../src/server/tools/structure.js';
import { handler as lookupHandler } from '../../src/server/tools/lookup.js';
import { handler as snippetHandler } from '../../src/server/tools/snippet.js';
import { handler as searchHandler } from '../../src/server/tools/search.js';
import { handler as dependentsHandler } from '../../src/server/tools/dependents.js';
import { handler as diffHandler } from '../../src/server/tools/diff.js';
import { handler as historyHandler } from '../../src/server/tools/history.js';

const ROOT = '/Users/dev/workspaces/my-repo';

function seedAbsolutePathRepo(db: Database.Database): void {
  db.prepare(
    `INSERT INTO index_runs (id, mode, root_dir, branch, layer, generation, status)
     VALUES ('run-1', 'build', ?, 'main', 'baseline', 0, 'completed')`,
  ).run(ROOT);

  db.prepare(
    `INSERT INTO files (id, path, branch, language, source) VALUES
       (1, ?, 'main', 'typescript', 'export function handle() {\n  return query();\n}\n'),
       (2, ?, 'main', 'typescript', 'export function route() {\n  return handle();\n}\n'),
       (3, ?, 'main', 'typescript', 'export function query() {\n  return 1;\n}\n'),
       (4, ?, 'main', 'typescript', 'export function schema() {\n  return 2;\n}\n'),
       (5, ?, 'main', 'typescript', 'export function cli() {\n  return handle();\n}\n'),
       (6, ?, 'feature', 'typescript', 'export function handle(x: number) {\n  return x;\n}\n')`,
  ).run(
    `${ROOT}/src/server/handler.ts`,
    `${ROOT}/src/server/router.ts`,
    `${ROOT}/src/db/queries.ts`,
    `${ROOT}/src/db/schema.ts`,
    `${ROOT}/src/cli.ts`,
    `${ROOT}/src/server/handler.ts`,
  );

  db.prepare(
    `INSERT INTO symbols (id, file_id, name, kind, start_line, end_line, signature, doc_comment, is_exported) VALUES
       (1, 1, 'handle', 'function', 0, 2, '(): number', 'Handle request', 1),
       (2, 2, 'route', 'function', 0, 2, '(): number', NULL, 1),
       (3, 3, 'query', 'function', 0, 2, '(): number', NULL, 1),
       (4, 4, 'schema', 'function', 0, 2, '(): number', NULL, 1),
       (5, 5, 'cli', 'function', 0, 2, '(): number', NULL, 1),
       (6, 6, 'handle', 'function', 0, 2, '(x: number): number', NULL, 1)`,
  ).run();

  db.prepare(
    `INSERT INTO symbols_fts (rowid, name, signature, kind) VALUES
       (1, 'handle', '(): number', 'function'),
       (2, 'route', '(): number', 'function'),
       (3, 'query', '(): number', 'function'),
       (4, 'schema', '(): number', 'function'),
       (5, 'cli', '(): number', 'function')`,
  ).run();

  // Calls: router -> handler (internal src/server), handler -> query (src/server -> src/db),
  // queries -> schema (internal src/db), cli -> handler (src -> src/server)
  db.prepare(
    `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, resolution_method) VALUES
       (2, 2, 1, 'handle', 1, 'scip_definition'),
       (1, 1, 3, 'query', 1, 'scip_definition'),
       (3, 3, 4, 'schema', 1, 'scip_definition'),
       (5, 5, 1, 'handle', 1, 'scip_definition')`,
  ).run();

  // Imports creating cycle between src/server and src/db, plus weak link from src -> src/server
  db.prepare(
    `INSERT INTO file_imports (file_id, raw_import, resolved_id) VALUES
       (1, '../db/queries', 3),
       (2, '../db/schema', 4),
       (3, '../server/handler', 1),
       (4, '../server/router', 2),
       (1, '../db/schema', 4),
       (5, './server/handler', 1)`,
  ).run();

  // Git history stores repo-relative file_path
  db.prepare(
    `INSERT INTO commits (sha, author, author_email, timestamp, message)
     VALUES ('aaa111', 'Alice', 'alice@example.com', 1700000000, 'feat: add handler')`,
  ).run();
  db.prepare(
    `INSERT INTO commit_files (commit_sha, file_path, change_type, insertions, deletions)
     VALUES ('aaa111', 'src/server/handler.ts', 'added', 10, 0)`,
  ).run();
}

describe('path-resolution helpers', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = openDb(':memory:');
    seedAbsolutePathRepo(db);
  });

  afterEach(() => {
    db.close();
  });

  it('reads index root_dir from index_runs', () => {
    expect(getIndexRootDir(db, 'main')).toBe(ROOT);
    expect(getIndexRootDir(db)).toBe(ROOT);
  });

  it('infers common root from absolute paths when index_runs is absent', () => {
    expect(
      inferCommonRootFromPaths([
        '/Users/alice/proj/src/server/a.ts',
        '/Users/alice/proj/src/db/b.ts',
      ]),
    ).toBe('/Users/alice/proj/src');
    expect(inferCommonRootFromPaths(['src/a.ts', 'src/b.ts'])).toBeUndefined();
  });

  it('normalizes absolute paths to repo-relative and strips filenames in directory segments', () => {
    expect(toRepoRelativePath(`${ROOT}/src/server/handler.ts`, ROOT)).toBe('src/server/handler.ts');
    expect(resolveDirectorySegment(`${ROOT}/src/server/handler.ts`, 2, ROOT)).toBe('src/server');
    expect(resolveDirectorySegment(`${ROOT}/src/cli.ts`, 2, ROOT)).toBe('src');
    expect(resolveDirectorySegment(`${ROOT}/README.md`, 2, ROOT)).toBe('.');
  });

  it('resolves repo-relative and absolute file paths and prefixes', () => {
    expect(resolveIndexedFile(db, 'src/server/handler.ts', 'main')?.id).toBe(1);
    expect(resolveIndexedFile(db, `${ROOT}/src/server/handler.ts`, 'main')?.id).toBe(1);
    expect(toIndexedPathPrefix(db, 'src/server/', 'main')).toBe(`${ROOT}/src/server/`);
  });
});

describe('MCP tools on realistic absolute-path indexes', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = openDb(':memory:');
    seedAbsolutePathRepo(db);
  });

  afterEach(() => {
    db.close();
  });

  it('lore_cohesion groups by repo-relative directories instead of collapsing into /Users', () => {
    const result = cohesionHandler(db, { depth: 2, branch: 'main' });
    const dirNames = result.directories.map((d) => d.directory);
    expect(dirNames).not.toContain('/Users');
    expect(dirNames).toContain('src/server');
    expect(dirNames).toContain('src/db');
    // src/cli.ts must group under "src", never as a "directory" named "src/cli.ts"
    expect(dirNames).toContain('src');
    expect(dirNames).not.toContain('src/cli.ts');
  });

  it('lore_cohesion filters by path_prefix and branch', () => {
    const scoped = cohesionHandler(db, { depth: 2, branch: 'main', path_prefix: 'src/db' });
    const dirNames = scoped.directories.map((d) => d.directory);
    expect(dirNames).toContain('src/db');
    expect(dirNames).not.toContain('src');
  });

  it('lore_structure detects cycles, layer violations, and tenuous outliers on absolute-path indexes', () => {
    const result = structureHandler(db, { depth: 2, branch: 'main', analysis: 'all' });
    expect(result.cycles).toBeDefined();
    expect(result.cycles!.some((c) => c.directories.includes('src/db') && c.directories.includes('src/server'))).toBe(true);
    expect(result.layer_violations!.length).toBeGreaterThanOrEqual(1);
    // src -> src/server has count=1 while src/server -> src/db has count=3 and src/db -> src/server has count=2 (mean=2)
    expect(result.outliers!.some((o) => o.from_dir === 'src' && o.to_dir === 'src/server')).toBe(true);
    // sample_files should be readable repo-relative paths
    expect(result.outliers![0]!.sample_files[0]).toContain('src/cli.ts');
  });

  it('lore_lookup accepts repo-relative file queries, path_prefix, file filtering, and symbol limit/offset', async () => {
    const byRelPath = await lookupHandler(db, { kind: 'file', query: 'src/server/handler.ts', branch: 'main' });
    expect(byRelPath.results).toHaveLength(1);
    expect((byRelPath.results[0] as { id: number }).id).toBe(1);

    const listedFiles = await lookupHandler(db, {
      kind: 'file',
      query: '',
      branch: 'main',
      path_prefix: 'src/db/',
      language: 'typescript',
      limit: 1,
      offset: 0,
    });
    expect(listedFiles.results).toHaveLength(1);
    expect((listedFiles.results[0] as { path: string }).path).toBe(`${ROOT}/src/db/queries.ts`);

    const symsInServer = await lookupHandler(db, {
      kind: 'symbol',
      query: 'handle',
      branch: 'main',
      path_prefix: 'src/server',
    });
    expect(symsInServer.results).toHaveLength(1);

    const pagedSyms = await lookupHandler(db, {
      kind: 'symbol',
      query: 'e',
      match_mode: 'contains',
      branch: 'main',
      limit: 1,
      offset: 1,
    });
    expect(pagedSyms.results).toHaveLength(1);
  });

  it('lore_snippet accepts repo-relative paths and direct symbol_id lookups', () => {
    const byRel = snippetHandler(db, { path: 'src/server/handler.ts', symbol: 'handle', branch: 'main' });
    expect(byRel.text).toContain('export function handle()');
    expect(byRel.containing_symbol?.id).toBe(1);
    expect(byRel.containing_symbol?.doc_comment).toBe('Handle request');

    const byId = snippetHandler(db, { symbol_id: 1 });
    expect(byId.path).toBe(`${ROOT}/src/server/handler.ts`);
    expect(byId.text).toContain('export function handle()');
    expect(byId.containing_symbol?.name).toBe('handle');
  });

  it('lore_search and lore_diff resolve repo-relative path_prefix on absolute-path indexes', async () => {
    const searched = await searchHandler(db, { query: 'handle', path_prefix: 'src/server', branch: 'main' });
    expect(searched.results).toHaveLength(1);
    expect(searched.results[0]!.name).toBe('handle');

    const diffed = diffHandler(db, { old_branch: 'main', new_branch: 'feature', path_prefix: 'src/server/' });
    expect(diffed.changed.map((c) => c.name)).toContain('handle');
    expect(diffed.removed.map((r) => r.name)).not.toContain('query');
  });

  it('lore_dependents resolves repo-relative file paths on absolute-path indexes', () => {
    const deps = dependentsHandler(db, { kind: 'file', query: 'src/db/queries.ts', branch: 'main' });
    expect(deps.target.id).toBe(3);
    expect(deps.dependents.importers.length).toBeGreaterThanOrEqual(1);
  });

  it('lore_history normalizes absolute file paths to repo-relative and reports semantic fallback mode_used', async () => {
    const byAbs = await historyHandler(db, { mode: 'file', query: `${ROOT}/src/server/handler.ts` });
    expect(byAbs.results).toHaveLength(1);
    expect(byAbs.results[0]!.sha).toBe('aaa111');

    const sem = await historyHandler(db, { mode: 'semantic', query: 'handler' });
    expect(sem.mode).toBe('semantic');
    expect(sem.mode_used).toContain('fallback');
  });
});
