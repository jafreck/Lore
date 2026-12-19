import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  parseCliArgs,
  type CliSubcommand,
} from '../src/cli/args.js';
import { buildToolModules } from '../src/server/tool-registry.js';
import { CURRENT_LORE_SCHEMA_VERSION } from '../src/db/schema-info.js';
import type {
  CatalogService, GitIngestionService, GitService, HealthService, IndexPublication,
  IndexService, Lore, LoreOptions, ReadIndex, ReadIndexOptions, RefreshResult, RuntimeService,
  WorkspaceService,
} from '../src/index.js';
import type {
  DerivedIndexService, FactStore, IndexPlan, IndexStage, LspProvider, RunCoordinator,
  ScipProvider, StageContext,
} from '../src/indexing.js';
import type { Lore as PackageLore } from '@jafreck/lore';
import type { ReadIndex as PackageReadIndex } from '@jafreck/lore/queries';
import type { IndexStage as PackageIndexStage } from '@jafreck/lore/indexing';

const rootDir = fileURLToPath(new URL('../', import.meta.url));
const readmePath = resolve(rootDir, 'README.md');
const claudePath = resolve(rootDir, 'CLAUDE.md');
const architecturePath = resolve(rootDir, 'docs/architecture.md');
const executionTrustPath = resolve(rootDir, 'docs/execution-trust.md');
const fixturesDocPath = resolve(rootDir, 'tests/FIXTURES.md');
const readme = readFileSync(readmePath, 'utf8');
const claude = readFileSync(claudePath, 'utf8');
const architecture = readFileSync(architecturePath, 'utf8');
const executionTrust = readFileSync(executionTrustPath, 'utf8');
const fixturesDoc = readFileSync(fixturesDocPath, 'utf8');
const source = (path: string): string => readFileSync(resolve(rootDir, path), 'utf8');
const packageJson = JSON.parse(source('package.json')) as { exports: Record<string, unknown> };
const CLI_COMMANDS: ReadonlyArray<{
  command: CliSubcommand;
  requiredArgs: string[];
}> = [
  { command: 'index', requiredArgs: ['--root', '/repo', '--db', '/tmp/lore.db'] },
  { command: 'refresh', requiredArgs: ['--root', '/repo', '--db', '/tmp/lore.db'] },
  { command: 'mcp', requiredArgs: ['--db', '/tmp/lore.db'] },
  { command: 'doctor', requiredArgs: ['--db', '/tmp/lore.db'] },
  { command: 'validate', requiredArgs: ['--db', '/tmp/lore.db'] },
  { command: 'hooks', requiredArgs: ['--root', '/repo', '--db', '/tmp/lore.db'] },
  { command: 'analyze', requiredArgs: ['--db', '/tmp/lore.db'] },
  { command: 'install-scip', requiredArgs: [] },
];

const IMPORTANT_OPTIONS: ReadonlyArray<{
  command: CliSubcommand;
  option: string;
  value?: string;
}> = [
  { command: 'index', option: '--include', value: 'src/**' },
  { command: 'index', option: '--exclude', value: '**/*.generated.ts' },
  { command: 'index', option: '--language', value: 'typescript' },
  { command: 'index', option: '--embeddings' },
  { command: 'index', option: '--no-embeddings' },
  { command: 'index', option: '--embedding-model', value: 'model' },
  { command: 'index', option: '--history' },
  { command: 'index', option: '--history-depth', value: '100' },
  { command: 'index', option: '--history-all' },
  { command: 'index', option: '--lsp' },
  { command: 'index', option: '--no-lsp' },
  { command: 'index', option: '--scip' },
  { command: 'index', option: '--scip-scope-language', value: 'c' },
  { command: 'index', option: '--scip-scope-unit', value: 'services/api' },
  { command: 'index', option: '--scip-scope-include', value: 'lib/**/*.{c,h}' },
  { command: 'index', option: '--scip-scope-exclude', value: '**/generated/**' },
  { command: 'index', option: '--no-scip' },
  { command: 'index', option: '--allow-subprocess-execution' },
  { command: 'index', option: '--allow-build-execution' },
  { command: 'index', option: '--allow-custom-indexer-commands' },
  { command: 'index', option: '--allow-custom-lsp-commands' },
  { command: 'index', option: '--allow-auto-install' },
  { command: 'index', option: '--allow-command-cwd', value: '/trusted/commands' },
  { command: 'index', option: '--allow-external-build-root', value: '/trusted/build' },
  { command: 'index', option: '--validation-profile', value: 'strict' },
  { command: 'index', option: '--required', value: 'src/core/**' },
  { command: 'refresh', option: '--watch' },
  { command: 'refresh', option: '--poll' },
  { command: 'refresh', option: '--embeddings' },
  { command: 'refresh', option: '--no-embeddings' },
  { command: 'refresh', option: '--embedding-model', value: 'model' },
  { command: 'refresh', option: '--history-depth', value: '100' },
  { command: 'refresh', option: '--history-all' },
  { command: 'hooks', option: '--history' },
  { command: 'hooks', option: '--history-depth', value: '100' },
  { command: 'hooks', option: '--history-all' },
  { command: 'doctor', option: '--json' },
  { command: 'doctor', option: '--min-symbol-coverage', value: '0.9' },
  { command: 'doctor', option: '--max-baseline-age-seconds', value: '60' },
  { command: 'doctor', option: '--max-dirty-files', value: '0' },
  { command: 'analyze', option: '--mode', value: 'summary' },
  { command: 'analyze', option: '--edge-kinds', value: 'both' },
  { command: 'install-scip', option: '--list' },
  { command: 'mcp', option: '--http' },
  { command: 'mcp', option: '--port', value: '4321' },
  { command: 'index', option: '--log-level', value: 'info' },
  { command: 'index', option: '--log-file', value: '/tmp/lore.log' },
];

const MCP_TOOL_NAMES = [
  'lore_architecture',
  'lore_lookup',
  'lore_graph',
  'lore_search',
  'lore_snippet',
  'lore_blame',
  'lore_history',
  'lore_trace',
  'lore_diff',
  'lore_cohesion',
  'lore_structure',
  'lore_dependents',
  'lore_metrics',
] as const;

describe('documentation contracts', () => {
  it('retains only current public docs and excludes historical audit artifacts', () => {
    expect(readdirSync(resolve(rootDir, 'docs')).sort()).toEqual([
      'architecture.md',
      'execution-trust.md',
    ]);

    for (const historicalPath of [
      'docs/benchmark-results.md',
      'docs/benchmark-results',
      'docs/comparative-analysis.md',
      'docs/complex-codebase-questions.md',
      'docs/correctness-audit.md',
      'docs/correctness-fixes.md',
      'docs/incremental-index-design.md',
      'docs/pipeline-simplification.md',
      'docs/restore-q6.1-complexity-question.md',
      'docs/scip-lsp-architecture.md',
    ]) {
      expect(existsSync(resolve(rootDir, historicalPath)), historicalPath).toBe(false);
    }
  });

  it.each([
    ['README.md', readmePath, readme],
    ['CLAUDE.md', claudePath, claude],
    ['docs/architecture.md', architecturePath, architecture],
    ['docs/execution-trust.md', executionTrustPath, executionTrust],
    ['tests/FIXTURES.md', fixturesDocPath, fixturesDoc],
  ])('keeps every local Markdown link in %s valid', (_name, documentPath, content) => {
    const targets = [...content.matchAll(/\[[^\]]*\]\(([^)]+)\)/gu)]
      .map((match) => match[1]!)
      .filter((target) => !target.startsWith('#') && !/^[a-z][a-z0-9+.-]*:/iu.test(target));

    for (const target of targets) {
      const pathOnly = decodeURIComponent(target.split('#', 1)[0]!);
      expect(existsSync(resolve(dirname(documentPath), pathOnly)), target).toBe(true);
    }
  });

  it('keeps README free of version-specific upgrade or release-history sections', () => {
    expect(readme).not.toMatch(/^##\s+Upgrading to\s+/imu);
  });

  it.each(CLI_COMMANDS)('documents the accepted $command command', ({ command, requiredArgs }) => {
    expect(parseCliArgs([command, ...requiredArgs]).command).toBe(command);
    expect(readme).toContain(`| \`lore ${command}\` |`);
  });

  it.each(IMPORTANT_OPTIONS)(
    'documents the accepted $command $option option',
    ({ command, option, value }) => {
      const argv = value === undefined ? [command, option] : [command, option, value];
      expect(() => parseCliArgs(argv)).not.toThrow();
      expect(readme).toContain(option);
    },
  );

  it('keeps the README and architecture aligned with the production MCP registry', () => {
    const registered = buildToolModules().map((module) => module.def.name);

    expect(registered).toHaveLength(MCP_TOOL_NAMES.length);
    expect(new Set(registered)).toEqual(new Set(MCP_TOOL_NAMES));
    for (const name of MCP_TOOL_NAMES) {
      expect(readme).toContain(`| \`${name}\` |`);
      expect(architecture).toContain(`| \`${name}\` |`);
    }
  });

  it('documents the current schema markers', () => {
    expect(CURRENT_LORE_SCHEMA_VERSION).toBe(1);
    for (const content of [readme, architecture]) {
      expect(content).toContain('schema v1');
      expect(content).toContain('`lore_meta.schema_version`');
      expect(content).toContain('`user_version`');
      expect(content).toMatch(/both[\s\S]{0,60}present[\s\S]{0,30}agree/iu);
    }
  });

  it('documents branch revision ownership and global compatibility', () => {
    for (const content of [readme, architecture]) {
      expect(content).toContain('branch_revisions');
      expect(content).toContain('index_runs.head_sha');
      expect(content).toMatch(/generation[\s\S]{0,50}global/iu);
      expect(content).toMatch(/embedding model[\s\S]{0,50}database-global/iu);
    }
    expect(readme).toContain('getFreshness(db, branch?)');
    expect(readme).toContain('`new_branch`');
    expect(architecture).toContain('last_known_head_sha');
    expect(executionTrust).toContain('failed candidates');
  });

  it('keeps key MCP input and limitation docs aligned with tool definitions', () => {
    const modules = buildToolModules();
    const definitions = new Map(modules.map((module) => [module.def.name, module.def]));
    const snippet = definitions.get('lore_snippet')!;
    const lookup = definitions.get('lore_lookup')!;
    const dependents = definitions.get('lore_dependents')!;
    const diff = definitions.get('lore_diff')!;
    const architectureTool = definitions.get('lore_architecture')!;

    expect(snippet.inputSchema).toHaveProperty('path');
    expect(snippet.inputSchema).toHaveProperty('symbol_id');
    expect(Object.keys(lookup.inputSchema)).toEqual(expect.arrayContaining([
      'mode', 'symbol_kind', 'path_prefix', 'language', 'unit',
    ]));
    expect(Object.keys(architectureTool.inputSchema)).toEqual(expect.arrayContaining([
      'language', 'unit',
    ]));
    expect(dependents.description).toMatch(/type references are direct/iu);
    expect(diff.description).toContain('is_exported = 1');
    expect(readme).toMatch(/indexed path \(repo-relative or absolute\) or `symbol_id`/iu);
    expect(readme).toMatch(/direct type references/iu);
    expect(readme).toMatch(/exported_only: false/iu);
    expect(executionTrust).toMatch(/not a universal Git, network, or\s+filesystem-read sandbox/iu);
  });

  it('documents the package boundary and optional baseline LSP', () => {
    expect(readme).toContain('@jafreck/lore/mcp');
    expect(readme).toContain('@jafreck/lore/queries');
    expect(readme).toContain('--no-lsp-supplementation');
    expect(readme).toContain('overlay_symbol_less_files');
    expect(architecture).toContain('src/queries');
    expect(architecture).toContain('lsp.supplementation.enabled');
    expect(architecture).toContain('IndexRun');
    expect(architecture).toContain('IndexWriter');
    expect(architecture).toContain('GraphStore');
    expect(architecture).toContain('sole stage state contract');
    expect(architecture).toContain('DerivedIndexService');
    expect(architecture).toContain('WriteResolutionService');
    expect(readme).toMatch(/old\s+vectors inert/u);
    expect(executionTrust).toContain('DerivedIndexService');
    expect(executionTrust).toContain('@jafreck/lore/mcp');
  });

  it('documents read-service ownership and MCP compatibility composition', () => {
    expect(readme).toContain('openReadIndex');
    expect(readme).toContain('search.clearCache()');
    expect(readme).toContain('checkoutRoot');
    expect(architecture).toContain('src/db/queries/graph.ts');
    expect(architecture).toContain('adaptReadIndex()');
    expect(architecture).toContain('ReadIndex');
    expect(executionTrust).toContain('checkoutRoot');
  });

  it('documents the service entry points and keeps advanced ports out of a duplicate export', () => {
    for (const entry of ['.', './queries', './indexing', './mcp', './db/read-only']) {
      expect(Object.keys(packageJson.exports)).toContain(entry);
    }
    expect(Object.keys(packageJson.exports)).not.toContain('./services');
    for (const content of [readme, architecture]) {
      for (const entry of [
        '@jafreck/lore/queries', '@jafreck/lore/indexing', '@jafreck/lore/mcp',
        '@jafreck/lore/db/read-only',
      ]) expect(content).toContain(entry);
      for (const name of [
        'createLore', 'openReadIndex', 'IndexService', 'WorkspaceService',
        'RunCoordinator', 'FactStore', 'DerivedIndexService', 'CatalogService',
        'GraphService', 'SearchService', 'ArchitectureService', 'HealthService',
        'GitService', 'GitIngestionService', 'RuntimeService',
      ]) expect(content).toContain(name);
    }
    expect(readme).toMatch(/no MCP import/iu);
    expect(architecture).toMatch(/imports no writers, indexers, LSP, or MCP/iu);
    expect(executionTrust).toContain('indexing contracts, not');
  });

  it('publishes working runtime and declaration targets for package consumers', () => {
    const exports = packageJson.exports as Record<string, { types: string; default: string }>;
    for (const entry of ['.', './queries', './indexing', './mcp', './db/read-only']) {
      expect(exports[entry]?.types).toMatch(/^\.\/dist\/.+\.d\.ts$/u);
      expect(exports[entry]?.default).toMatch(/^\.\/dist\/.+\.js$/u);
      expect(existsSync(resolve(rootDir, exports[entry]!.types))).toBe(true);
      expect(existsSync(resolve(rootDir, exports[entry]!.default))).toBe(true);
    }
    const env = { ...process.env };
    delete env.NODE_V8_COVERAGE;
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      const root = await import('@jafreck/lore');
      const queries = await import('@jafreck/lore/queries');
      const mcp = await import('@jafreck/lore/mcp');
      const database = await import('@jafreck/lore/db/read-only');
      await import('@jafreck/lore/indexing');
      assert.equal(typeof root.createLore, 'function');
      assert.equal(typeof root.openReadIndex, 'function');
      assert.equal(queries.openReadIndex, root.openReadIndex);
      assert.equal(typeof mcp.createLoreMcpServer, 'function');
      assert.equal(typeof mcp.LoreHttpServer, 'function');
      assert.equal(typeof database.openReadOnly, 'function');
      assert.equal(typeof database.getFreshness, 'function');
      console.log('ok');
    `], { cwd: rootDir, env, encoding: 'utf8', timeout: 15_000 });
    expect(output.trim()).toBe('ok');
    expectTypeOf<PackageLore>().toHaveProperty('index');
    expectTypeOf<PackageReadIndex>().toHaveProperty('health');
    expectTypeOf<PackageIndexStage>().toHaveProperty('execute');
  }, 15_000);

  it('exposes service ownership without a raw read handle or a duplicate advanced engine', () => {
    expectTypeOf<ReadIndex>().not.toHaveProperty('db');
    expectTypeOf<ReadIndex>().not.toHaveProperty('dbPath');
    expectTypeOf<ReadIndex>().toHaveProperty('catalog').toEqualTypeOf<CatalogService>();
    expectTypeOf<ReadIndex>().toHaveProperty('health').toEqualTypeOf<HealthService>();
    expectTypeOf<ReadIndex>().toHaveProperty('git').toEqualTypeOf<GitService>();
    expectTypeOf<Lore>().toHaveProperty('index').toEqualTypeOf<IndexService>();
    expectTypeOf<Lore>().toHaveProperty('workspace').toEqualTypeOf<WorkspaceService>();
    expectTypeOf<Lore>().toHaveProperty('git').toEqualTypeOf<GitIngestionService>();
    expectTypeOf<Lore>().toHaveProperty('runtime').toEqualTypeOf<RuntimeService>();
    expectTypeOf<IndexPlan>().toHaveProperty('entries');
    expectTypeOf<IndexStage>().toHaveProperty('execute');
    expectTypeOf<StageContext>().toHaveProperty('facts').toEqualTypeOf<FactStore>();
    expectTypeOf<StageContext>().not.toHaveProperty('db');
    expectTypeOf<RunCoordinator>().toHaveProperty('run');
    expectTypeOf<DerivedIndexService>().toHaveProperty('applyOverlay');
    expectTypeOf<ScipProvider>().toHaveProperty('baseline');
    expectTypeOf<LspProvider>().toHaveProperty('extract');
    expectTypeOf<ReturnType<IndexService['build']>>().toEqualTypeOf<Promise<IndexPublication>>();
    expectTypeOf<ReturnType<IndexService['refresh']>>().toEqualTypeOf<Promise<RefreshResult>>();
    expectTypeOf<LoreOptions>().toHaveProperty('execution');
    expectTypeOf<ReadIndexOptions>().toHaveProperty('checkoutRoot');

    for (const content of [readme, architecture, executionTrust]) {
      expect(content).toMatch(/borrowed/iu);
      expect(content).toMatch(/caller[- ]owned/iu);
    }
    expect(readme).toMatch(/legacy `void` and `string\[\]` return shapes/iu);
    expect(readme).toMatch(/publication: null/iu);
    expect(architecture).toMatch(/not a second\s+pipeline engine/iu);
    expect(architecture).toMatch(/not a permanent database primary key/iu);
  });

  it('documents unchanged CLI and MCP behavior alongside the active stage order', () => {
    expect(readme).toMatch(/does not add, rename, or remove CLI commands or flags/iu);
    expect(readme).toMatch(/tool names, inputs, result field\s+names, and coordinate conventions are unchanged/iu);
    const stages = [
      'ScipIndexerStage', 'FileDiscoveryStage', 'LspExtractionStage', 'ImportResolutionStage',
      'LspEnrichmentStage', 'git-history', 'symbol-resolution', 'ReverseDepsStage',
      'MetricsStage', 'EmbeddingStage', 'FtsRefreshStage',
    ];
    for (const content of [readme, architecture]) {
      let offset = -1;
      for (const stage of stages) {
        const next = content.indexOf(stage, offset + 1);
        expect(next, stage).toBeGreaterThan(offset);
        offset = next;
      }
      expect(content.match(/promotion is not a\s+stage|promotion is not an active pipeline stage/iu)?.[0]).toBeDefined();
    }
  });

  it('shares the same public read factory between the root and queries', async () => {
    const root = await import('../src/index.js');
    const queries = await import('../src/queries/index.js');
    const rootFactory = Reflect.get(root, 'openReadIndex') as unknown;
    const queryFactory = Reflect.get(queries, 'openReadIndex') as unknown;
    expect(rootFactory).toBeTypeOf('function');
    expect(queryFactory).toBe(rootFactory);
    expect(Reflect.get(root, 'createLore')).toBeTypeOf('function');
  });

  it('documents alpha v1 branch revision ownership and the rebuild path', () => {
    for (const content of [readme, architecture, executionTrust]) {
      expect(content).toContain('`branch_revisions`');
      expect(content).toContain('`baseline_head_sha`');
      expect(content).toContain('`overlay_head_sha`');
      expect(content).toContain('`pending_generation`');
      expect(content).toContain('`index_runs.head_sha`');
      expect(content).toContain('`last_known_head_sha`');
      expect(content).toMatch(/failed (?:overlays|candidates)/iu);
      expect(content).toMatch(/non-Git/iu);
      expect(content).toMatch(/(?:no in-place migration|no legacy migration|no in-place migrations)/iu);
      expect(content).toMatch(/(?:lore index|`lore index`)[^\n]*--root[^\n]*--db|lore index/iu);
    }
    expect(readme).toMatch(/`baseline_generations` remains\s+the sole owner/iu);
    expect(architecture).toMatch(/promotion updates baseline HEAD and the promotion generation\s+pointer in the same transaction/iu);
    expect(architecture).toMatch(/candidate HEAD from the candidate run/iu);
    expect(architecture).toMatch(/branch's promoted revision/iu);
    expect(architecture).toMatch(/generation sequence stays database-global/iu);
    expect(architecture).toMatch(/`new_branch`/iu);
    expect(executionTrust).toMatch(/not proof that working-tree snapshots match a clean Git commit/iu);
  });

  it('exposes branch revision capabilities in DDL and read-only schema inspection', async () => {
    const schema = source('src/db/schema.ts');
    const capabilities = source('src/db/schema-info.ts');
    const table = (name: string): string => {
      const match = new RegExp(`CREATE TABLE(?: IF NOT EXISTS)? ${name}\\s*\\(([\\s\\S]*?)\\n[ \\t]*\\);`, 'iu').exec(schema);
      expect(match, `DDL for ${name}`).not.toBeNull();
      return match![1]!;
    };
    const revision = table('branch_revisions');
    expect(revision).toMatch(/\bbranch\s+TEXT\s+(?:NOT NULL\s+)?PRIMARY KEY/iu);
    expect(revision).toMatch(/\bbaseline_head_sha\s+TEXT/iu);
    expect(revision).toMatch(/\boverlay_head_sha\s+TEXT/iu);
    expect(revision).toMatch(/\bpending_generation\s+INTEGER/iu);
    expect(table('index_runs')).toMatch(/\bhead_sha\s+TEXT\b(?!\s+NOT\s+NULL)/iu);
    const revisionCapabilities = capabilities.match(/\bbranch_revisions:\s*\[([^\]]*)\]/iu)?.[1] ?? '';
    for (const field of ['branch', 'baseline_head_sha', 'overlay_head_sha', 'pending_generation']) {
      expect(revisionCapabilities).toContain(`'${field}'`);
    }
    expect(capabilities.match(/\bindex_runs:\s*\[([^\]]*)\]/iu)?.[1]).toContain("'head_sha'");

    const { openDb } = await import('../src/db/schema.js');
    const db = openDb(':memory:');
    try {
      const columns = (table: string) => db.pragma(`table_info(${table})`) as Array<{
        name: string; notnull: number; pk: number;
      }>;
      expect(columns('branch_revisions')).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'branch', pk: 1 }),
        expect.objectContaining({ name: 'baseline_head_sha' }),
        expect.objectContaining({ name: 'overlay_head_sha' }),
        expect.objectContaining({ name: 'pending_generation' }),
      ]));
      expect(columns('index_runs')).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'head_sha', notnull: 0 }),
      ]));
      expect(CURRENT_LORE_SCHEMA_VERSION).toBe(1);
    } finally {
      db.close();
    }
  });
});
