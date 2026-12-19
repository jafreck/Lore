import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const rootDir = fileURLToPath(new URL('../../', import.meta.url));
const srcDir = resolve(rootDir, 'src');

function walk(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) return walk(full);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') && entry.name !== 'scip_pb.ts'
      ? [relative(rootDir, full).split(sep).join('/')]
      : [];
  }).sort();
}

const files = walk(srcDir);
const source = (file: string): string => readFileSync(resolve(rootDir, file), 'utf8');
const code = (file: string): string => source(file).replace(
  /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu,
  (match, literal: string | undefined) => literal ?? match.replace(/[^\n]/gu, ' '),
);
const serviceFiles = files.filter((file) => file.startsWith('src/services/'));
const stageFiles = files.filter((file) =>
  file.startsWith('src/indexer/stages/') || file.startsWith('src/services/stages/'));
const serviceStageFiles = stageFiles.filter((file) => file.startsWith('src/services/stages/'));
const readFiles = files.filter((file) => file.startsWith('src/queries/'));
const serverFiles = files.filter((file) => file.startsWith('src/server/'));
const stageRegistry = 'src/indexer/run-pipeline.ts';
const coreStageFiles = [
  'src/indexer/stages/scip-indexer.ts',
  'src/indexer/stages/source-index.ts',
  'src/indexer/stages/lsp-extraction.ts',
  'src/indexer/stages/import-resolution.ts',
  'src/indexer/stages/lsp-enrichment.ts',
  'src/indexer/stages/reverse-deps.ts',
  'src/indexer/stages/metrics.ts',
  'src/indexer/stages/embedding.ts',
  'src/indexer/stages/fts-refresh.ts',
];

function isService(file: string, name: string): boolean {
  const pattern = new RegExp(`(?:^|/)${name}(?:-service)?(?:\\.ts|/index\\.ts|/)`, 'u');
  return file.startsWith('src/services/') && pattern.test(file);
}

const readServices = serviceFiles.filter((file) =>
  isService(file, 'read') || isService(file, 'read-index') || isService(file, 'catalog')
  || isService(file, 'graph') || isService(file, 'search') || isService(file, 'architecture')
  || isService(file, 'health') || isService(file, 'git') && !isService(file, 'git-ingestion'));
const providerFiles = files.filter((file) =>
  file.startsWith('src/scip/') || file.startsWith('src/lsp/')
  || /\/providers?\//u.test(file) || /\/[^/]*provider(?:s)?(?:\.ts|\/)/u.test(file)
  || /\bimplements\s+(?:ScipProvider|LspProvider)\b/u.test(code(file)));

function resolveImport(file: string, spec: string): string {
  if (!spec.startsWith('.')) return spec;
  const base = resolve(dirname(resolve(rootDir, file)), spec);
  const target = base.endsWith('.js') ? base.slice(0, -3) + '.ts' : base;
  const resolved = existsSync(target) ? target : existsSync(`${target}.ts`)
    ? `${target}.ts` : existsSync(join(target, 'index.ts')) ? join(target, 'index.ts') : target;
  return relative(rootDir, resolved).split(sep).join('/');
}

function imports(file: string): string[] {
  const content = code(file);
  const specs = [
    ...content.matchAll(/^\s*(?:import|export)\s+(?:type\s+)?(?:[^;'"]*?\s+from\s+)?['"]([^'"]+)['"]/gmu),
    ...content.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/gu),
  ].map((match) => match[1]!);
  return specs.map((spec) => resolveImport(file, spec));
}

function namedBindings(file: string, kind: 'import' | 'export'): Map<string, { target: string; name: string }> {
  const bindings = new Map<string, { target: string; name: string }>();
  const pattern = new RegExp(`^\\s*${kind}\\s+(?:type\\s+)?\\{([^}]*)\\}\\s+from\\s+['"]([^'"]+)['"]`, 'gmu');
  for (const match of code(file).matchAll(pattern)) {
    const target = resolveImport(file, match[2]!);
    for (const entry of match[1]!.split(',')) {
      const binding = entry.trim().replace(/^type\s+/u, '');
      if (!binding) continue;
      const [name, alias] = binding.split(/\s+as\s+/u);
      bindings.set(alias ?? name!, { target, name: name! });
    }
  }
  return bindings;
}

function registeredStage(file: string, name: string, seen = new Set<string>()): string | undefined {
  const key = `${file}:${name}`;
  if (seen.has(key)) return undefined;
  seen.add(key);
  const binding = namedBindings(file, 'import').get(name) ?? namedBindings(file, 'export').get(name);
  if (!binding) return undefined;
  if (stageFiles.includes(binding.target) && !binding.target.endsWith('/index.ts')) return binding.target;
  if (binding.target.endsWith('/index.ts') && files.includes(binding.target)) {
    return registeredStage(binding.target, binding.name, seen);
  }
  return undefined;
}

const stageImplementations = stageFiles.filter((file) =>
  !file.endsWith('/index.ts')
  && /\bimplements\s+(?:[\w$]+\s*,\s*)*(?:PipelineStage|IndexStage)\b/u.test(code(file)));
const registeredStages = new Set<string>();
for (const match of code(stageRegistry).matchAll(/\b(?:new\s+)?([A-Za-z_$][\w$]*)\s*\(/gu)) {
  const file = registeredStage(stageRegistry, match[1]!);
  if (file) registeredStages.add(file);
}

function stageDependencies(): string[] {
  const selected = new Set([...serviceStageFiles, ...stageImplementations, ...registeredStages]);
  for (const file of selected) {
    for (const target of imports(file)) {
      if (stageFiles.includes(target) && !target.endsWith('/index.ts')) selected.add(target);
    }
  }
  return [...selected].sort();
}

const sql = /\b(?:db|database|connection|sqlite|conn|handle)\s*(?:\?\.|\.)\s*(?:prepare|exec|transaction|pragma)\s*\(|['"`]\s*(?:SELECT\s+[\s\S]{1,100}?\bFROM\b|INSERT\s+(?:OR\s+\w+\s+)?INTO\b|UPDATE\s+\w+\s+SET\b|DELETE\s+FROM\b|CREATE\s+(?:TEMP\s+)?(?:TABLE|VIEW|TRIGGER)\b|DROP\s+(?:TABLE|VIEW|TRIGGER)\b)/imu;
const sqliteHandle = (target: string): boolean =>
  target === 'src/db/schema.ts' || target === 'src/db/read-only.ts';
const serviceWriter = (target: string): boolean =>
  target.startsWith('src/services/') && /\/(?:index-service|run-coordinator|fact-store|git-ingestion|workspace-service|derived-index)(?:-service)?(?:\/|\.ts$)/u.test(target);
const writerModule = (target: string): boolean =>
  target === 'src/indexer.ts' || target === 'src/indexer/index.ts'
  || target.startsWith('src/indexer/') || target.startsWith('src/lsp/')
  || target.startsWith('src/scip/') || target === 'src/db/schema.ts' || serviceWriter(target);
const mcpModule = (target: string): boolean =>
  target.startsWith('src/server/') || target.startsWith('@modelcontextprotocol/');

function concreteDefinitions(name: string): string[] {
  const pattern = new RegExp(`\\b(?:export\\s+(?:default\\s+)?(?:async\\s+)?(?:function|const|class)|class)\\s+${name}\\b`, 'u');
  return files.filter((file) => pattern.test(code(file)));
}

function concreteClasses(name: string): string[] {
  const pattern = new RegExp(`\\bclass\\s+${name}\\b`, 'u');
  return files.filter((file) => pattern.test(code(file)));
}

describe('service boundaries', () => {
  it('keeps providers and protocol implementations free of SQL and writable SQLite imports', () => {
    const violations: string[] = [];
    for (const file of providerFiles) {
      if (sql.test(code(file))) violations.push(`${file}: SQL`);
      for (const target of imports(file)) {
        if (target === 'src/db/schema.ts' || target === 'src/db/read-only.ts') {
          violations.push(`${file} -> ${target}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('discovers active core stages and recursively includes their stage helpers', () => {
    for (const file of coreStageFiles) {
      expect(stageImplementations, file).toContain(file);
      expect(registeredStages, file).toContain(file);
      expect(stageDependencies(), file).toContain(file);
    }
    expect(stageDependencies()).toContain('src/indexer/stages/lsp-helpers.ts');
    expect(stageDependencies()).toContain('src/indexer/stages/scip-helpers/references.ts');
  });

  it('keeps active stages and all stage helpers free of SQL and writable SQLite', () => {
    const violations: string[] = [];
    for (const file of stageFiles) {
      if (sql.test(code(file))) violations.push(`${file}: SQL`);
      for (const target of imports(file)) {
        if (sqliteHandle(target)) violations.push(`${file} -> ${target}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('keeps compatibility-only stage helpers as thin storage forwarders', () => {
    const lsp = 'src/indexer/stages/lsp-supplementation.ts';
    const scip = 'src/indexer/stages/scip-helpers/ingest.ts';
    expect(imports(lsp)).toContain('src/indexer/legacy-stage-storage.ts');
    expect(imports(scip)).toContain('src/indexer/legacy-stage-storage.ts');
    for (const file of [lsp, scip]) expect(sql.test(code(file)), file).toBe(false);
  });

  it('keeps the read entry, query adapters and MCP transport independent of writers/indexers/LSP', () => {
    const violations: string[] = [];
    for (const file of [...readFiles, ...readServices]) {
      for (const target of imports(file)) {
        if (writerModule(target) || mcpModule(target)) violations.push(`${file} -> ${target}`);
      }
    }
    expect(code('src/services/contracts.ts')).not.toMatch(/^\s*import\s+(?!type\b)/mu);
    for (const file of serverFiles) {
      for (const target of imports(file)) {
        if (writerModule(target)) violations.push(`${file} -> ${target}`);
      }
      if (/\bopenDb\s*\(/u.test(code(file))) violations.push(`${file}: writable openDb()`);
    }
    expect(violations).toEqual([]);
  });

  it('keeps service orchestration out of direct SQL; stores and the run coordinator own persistence', () => {
    const violations: string[] = [];
    for (const file of serviceFiles) {
      if (/(?:^|\/)(?:stores?|storage|(?:[\w-]+-)?fact-store|(?:[\w-]+-)?run-coordinator|(?:[\w-]+-)?revisions?)(?:-service|-store)?(?:\/|\.ts$)/u.test(file)) continue;
      if (file.startsWith('src/services/derived/') && !file.endsWith('/index.ts')) continue;
      if (sql.test(code(file))) violations.push(file);
    }
    expect(violations).toEqual([]);
  });

  it('retains a single concrete engine and a single public factory implementation', () => {
    for (const name of ['GraphStore', 'IndexPipeline', 'IndexWriter', 'IndexBuilder', 'LoreRuntime']) {
      expect(concreteDefinitions(name), name).toHaveLength(1);
    }
    for (const name of [
      'createLore', 'openReadIndex', 'createReadIndex', 'createIndexService', 'createCatalogService',
      'createGraphService', 'createSearchService', 'createArchitectureService', 'createHealthService',
      'createGitService', 'createGitIngestionService', 'createWorkspaceService', 'createDerivedIndexService',
    ]) {
      expect(concreteDefinitions(name).length, name).toBeLessThanOrEqual(1);
    }
    for (const name of ['\\w*RunCoordinator', '\\w*FactStore']) {
      expect(concreteClasses(name).length, name).toBeLessThanOrEqual(1);
    }
    expect(source('src/indexer/index.ts')).toMatch(/\b(?:IndexService|createIndexService|RunCoordinator|runCoordinator)\b/u);
  });

  it('keeps pure graph traversal independent of SQLite and service modules free of MCP', () => {
    const traversal = 'src/queries/graph-traversal.ts';
    if (files.includes(traversal)) {
      expect(imports(traversal).filter((target) => target.startsWith('src/db/'))).toEqual([]);
      expect(sql.test(code(traversal))).toBe(false);
    }
    const violations = serviceFiles.flatMap((file) =>
      imports(file).filter(mcpModule).map((target) => `${file} -> ${target}`));
    expect(violations).toEqual([]);
  });
});
