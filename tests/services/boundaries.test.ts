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

const hasNewStagePort = (file: string): boolean =>
  /\b(?:StageContext|IndexStage)\b/u.test(code(file));
const migratedStages = stageFiles.filter((file) =>
  file.startsWith('src/indexer/stages/') && !file.endsWith('/index.ts') && hasNewStagePort(file));
function imports(file: string): string[] {
  const content = code(file);
  const specs = [
    ...content.matchAll(/^\s*(?:import|export)\s+(?:type\s+)?(?:[^;'"]*?\s+from\s+)?['"]([^'"]+)['"]/gmu),
    ...content.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/gu),
  ].map((match) => match[1]!);
  return specs.flatMap((spec) => {
    if (!spec.startsWith('.')) return [spec];
    const base = resolve(dirname(resolve(rootDir, file)), spec);
    const target = base.endsWith('.js') ? base.slice(0, -3) + '.ts' : base;
    const resolved = existsSync(target) ? target : existsSync(`${target}.ts`)
      ? `${target}.ts` : existsSync(join(target, 'index.ts')) ? join(target, 'index.ts') : target;
    return [relative(rootDir, resolved).split(sep).join('/')];
  });
}

function stageDependencies(): string[] {
  const selected = new Set([...serviceStageFiles, ...migratedStages]);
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

  it.runIf(stageDependencies().length > 0)('keeps new stage ports and their stage helpers free of SQL and writable SQLite', () => {
    const violations: string[] = [];
    for (const file of stageDependencies()) {
      if (sql.test(code(file))) violations.push(`${file}: SQL`);
      for (const target of imports(file)) {
        if (sqliteHandle(target)) violations.push(`${file} -> ${target}`);
      }
    }
    expect(violations).toEqual([]);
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
