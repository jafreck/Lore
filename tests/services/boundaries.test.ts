import { readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../', import.meta.url));
const source = (file: string): string => readFileSync(resolve(root, file), 'utf8');
const files = (dir: string): string[] => readdirSync(resolve(root, dir), { withFileTypes: true }).flatMap((entry) => {
  const file = `${dir}/${entry.name}`;
  if (entry.isDirectory()) return files(file);
  return entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') && entry.name !== 'scip_pb.ts' ? [file] : [];
}).sort();

const stageFiles = files('src/indexer/stages');
const serviceFiles = files('src/services');
const readFiles = files('src/queries');
const serverFiles = files('src/server');
const providerFiles = files('src/indexer/providers');
const serviceWriters = new Set([
  'src/services/git-ingestion.ts', 'src/services/index-service.ts', 'src/services/workspace-service.ts',
  'src/services/derived-index.ts', 'src/services/derived-index-service.ts', 'src/services/run-coordinator.ts',
  'src/services/fact-store.ts',
]);
const coreStages = [
  'ScipIndexerStage', 'FileDiscoveryStage', 'LspExtractionStage', 'ImportResolutionStage',
  'LspEnrichmentStage', 'ReverseDepsStage', 'MetricsStage', 'EmbeddingStage', 'FtsRefreshStage',
];
const sql = /\b(?:db|database|connection|sqlite|conn|handle)\s*(?:\?\.|\.)\s*(?:prepare|exec|transaction|pragma)\s*\(|['"`]\s*(?:SELECT\s+[\s\S]{1,100}?\bFROM\b|INSERT\s+(?:OR\s+\w+\s+)?INTO\b|UPDATE\s+\w+\s+SET\b|DELETE\s+FROM\b|CREATE\s+(?:TEMP\s+)?(?:TABLE|VIEW|TRIGGER)\b|DROP\s+(?:TABLE|VIEW|TRIGGER)\b)/imu;

function code(file: string): string {
  return source(file).replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu,
    (match, literal: string | undefined) => literal ?? match.replace(/[^\n]/gu, ' '),
  );
}

function imports(file: string): string[] {
  const specs = [...code(file).matchAll(
    /^\s*(?:import|export)\s+(?:type\s+)?(?:[^;'"]*?\s+from\s+)?['"]([^'"]+)['"]/gmu,
  )].map((match) => match[1]!);
  specs.push(...[...code(file).matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/gu)].map((match) => match[1]!));
  return specs.map((spec) => {
    if (!spec.startsWith('.')) return spec;
    const target = resolve(dirname(resolve(root, file)), spec).replace(/\.js$/u, '.ts');
    return relative(root, target).split(sep).join('/');
  });
}

function dependencies(seeds: readonly string[], candidates: readonly string[]): Set<string> {
  const reachable = new Set(seeds);
  for (const file of reachable) {
    for (const target of imports(file)) {
      if (candidates.includes(target)) reachable.add(target);
    }
  }
  return reachable;
}

function noSql(selected: readonly string[]): string[] {
  return selected.filter((file) => sql.test(code(file)));
}

describe('service boundaries', () => {
  it('discovers active core stages and checks their recursive helper graph', () => {
    const registry = source('src/indexer/run-pipeline.ts');
    const implementations = stageFiles.filter((file) => /\bimplements\s+(?:PipelineStage|IndexStage)\b/u.test(code(file)));
    for (const stage of coreStages) {
      expect(registry, stage).toMatch(new RegExp(`\\bnew ${stage}\\s*\\(`, 'u'));
      expect(implementations.some((file) => new RegExp(`\\bclass ${stage}\\b`, 'u').test(code(file))), stage).toBe(true);
    }
    const reached = dependencies(implementations, stageFiles);
    expect(reached).toContain('src/indexer/stages/lsp-helpers.ts');
    expect(stageFiles).toContain('src/indexer/stages/scip-helpers/references.ts');
    expect(noSql([...reached])).toEqual([]);
    expect(noSql(stageFiles)).toEqual([]);
  });

  it('keeps providers and stages independent of writable SQLite', () => {
    const selected = [...providerFiles, ...files('src/scip'), ...files('src/lsp'), ...stageFiles];
    expect(noSql(selected)).toEqual([]);
    const violations = selected.flatMap((file) => imports(file)
      .filter((target) => target === 'src/db/schema.ts' || target === 'src/db/read-only.ts')
      .map((target) => `${file} -> ${target}`));
    expect(violations).toEqual([]);
  });

  it('keeps read services and MCP independent of writers, indexers and LSP', () => {
    const readers = [...readFiles, ...serviceFiles.filter((file) =>
      /\/(?:read-index|catalog|graph|search|architecture|health|git)\.ts$/u.test(file))];
    const forbidden = (target: string): boolean =>
      target.startsWith('src/indexer/') || target.startsWith('src/lsp/') || target.startsWith('src/scip/')
      || target === 'src/db/schema.ts' || serviceWriters.has(target)
      || /^src\/services\/(?:index-service|workspace-service|derived-index(?:-service)?|run-coordinator|fact-store|git-ingestion)(?:\/|\.ts$)/u.test(target);
    const violations = [...readers, ...serverFiles].flatMap((file) => imports(file)
      .filter(forbidden).map((target) => `${file} -> ${target}`));
    expect(violations).toEqual([]);
    expect(forbidden('src/services/git-ingestion.ts')).toBe(true);
    expect(forbidden('src/services/index-service.ts')).toBe(true);
    expect(forbidden('src/services/workspace-service/index.ts')).toBe(true);
    expect(forbidden('src/services/derived-index.ts')).toBe(true);
    expect(readers.flatMap((file) => imports(file).filter((target) =>
      target.startsWith('src/server/') || target.startsWith('@modelcontextprotocol/')))).toEqual([]);
    expect(serverFiles.filter((file) => /\bopenDb\s*\(/u.test(code(file)))).toEqual([]);
    expect(code('src/services/contracts.ts')).not.toMatch(/^\s*import\s+(?!type\b)/mu);
  });

  it('keeps service orchestration out of direct SQL and MCP', () => {
    const orchestration = serviceFiles.filter((file) => !/\/(?:stores?|storage|fact-store|run-coordinator|revisions?)(?:\/|\.ts$)/u.test(file));
    expect(noSql(orchestration)).toEqual([]);
    expect(serviceFiles.flatMap((file) => imports(file).filter((target) =>
      target.startsWith('src/server/') || target.startsWith('@modelcontextprotocol/')))).toEqual([]);
    expect(imports('src/queries/graph-traversal.ts').filter((target) => target.startsWith('src/db/'))).toEqual([]);
  });

  it('keeps the public custom-stage port typed and storage-independent', () => {
    const publicPort = source('src/indexing.ts');
    expect(publicPort).toContain('IndexStage');
    expect(publicPort).toContain('StageContext');
    expect(publicPort).not.toMatch(/\b(?:PipelineStage|PipelineContext)\b/u);
    expect(source('src/services/contracts.ts')).toMatch(/interface IndexStage[\s\S]*?execute\(context: StageContext\)/u);
    const publicEntry = source('src/index.ts');
    if (!publicEntry.includes("from './indexer/run-state.js'")) {
      expect(publicEntry).not.toMatch(/\bexport\s+\{\s*(?:OverlayDelta|createIndexRun)\s*[,}]/u);
    } else {
      expect(publicEntry).toMatch(/\bexport\s+\{\s*OverlayDelta,\s*createIndexRun\s*\}/u);
    }
  });

  it('keeps one concrete implementation of the core engines', () => {
    const selected = [...files('src/indexer'), ...files('src/services'), ...files('src/queries'), ...files('src/db/queries'), 'src/runtime.ts'];
    for (const name of ['GraphStore', 'IndexPipeline', 'LoreRuntime']) {
      const pattern = new RegExp(`\\bclass\\s+${name}(?:\\b|<)`, 'u');
      expect(selected.filter((file) => pattern.test(code(file))), name).toHaveLength(1);
    }
    const publicEntry = source('src/index.ts');
    expect(publicEntry).toContain('createLore');
    expect(publicEntry).toContain('openReadIndex');
    if (publicEntry.includes("from './indexer/index.js'")) {
      expect(publicEntry).toMatch(/\bexport\s+\{\s*IndexBuilder\s*\}/u);
    } else {
      expect(publicEntry).not.toMatch(/\bexport\s+(?:type\s+)?\{[^}]*\bIndexBuilder\b[^}]*\}/u);
    }
  });
});
