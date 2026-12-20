/**
 * Architectural boundary & verifiability contract tests.
 *
 * Complements `biome.json` by checking resolved canonical module imports so
 * relative-path indirection cannot violate Lore's layering, read-only serving
 * boundary, or cycle-freedom invariants.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const srcRoot = path.resolve(repoRoot, 'src');

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (entry.name.endsWith('.ts') && !full.endsWith('scip_pb.ts')) {
      out.push(full);
    }
  }
  return out.sort();
}

function relSrc(absPath: string): string {
  return path.relative(repoRoot, absPath).split(path.sep).join('/');
}

function layerOf(relPath: string): string {
  const parts = relPath.split('/');
  return parts.length === 2 ? 'root' : parts[1]!;
}

function extractRelativeImports(filePath: string): string[] {
  const content = fs.readFileSync(filePath, 'utf8');
  const matches = [
    ...content.matchAll(
      /^(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?from\s+)?['"](\.[^'"]+)['"]/gmu,
    ),
    ...content.matchAll(/\bimport\(\s*['"](\.[^'"]+)['"]\s*\)/gu),
  ];
  const resolved: string[] = [];
  for (const m of matches) {
    const spec = m[1]!;
    let target = path.normalize(path.join(path.dirname(filePath), spec)).replace(/\.js$/u, '.ts');
    if (!fs.existsSync(target) && fs.existsSync(target.replace(/\.ts$/u, '/index.ts'))) {
      target = target.replace(/\.ts$/u, '/index.ts');
    }
    resolved.push(relSrc(target));
  }
  return resolved;
}

/**
 * Allowed cross-layer dependency edges (source layer -> permitted target layers).
 * Any cross-layer import outside this matrix fails CI to prevent architectural drift.
 */
const ALLOWED_CROSS_LAYER_DEPS: Readonly<Record<string, ReadonlySet<string>>> = {
  // Foundational layers
  languages: new Set([]),
  config: new Set(['root', 'languages']),
  db: new Set(['root', 'languages']),
  embeddings: new Set(['root', 'languages']),
  git: new Set(['root', 'db', 'languages']),
  resolution: new Set(['root', 'db', 'languages']),
  queries: new Set(['root', 'db', 'embeddings', 'git', 'languages', 'resolution', 'services']),
  // Extraction & validation layers
  lsp: new Set(['root', 'config', 'languages']),
  scip: new Set(['root', 'config', 'discovery', 'languages']),
  validation: new Set(['root', 'config', 'db', 'discovery', 'languages', 'resolution', 'scip']),
  discovery: new Set(['root', 'db', 'embeddings', 'indexer', 'languages', 'lsp', 'scip']),
  indexer: new Set(['root', 'config', 'db', 'discovery', 'embeddings', 'git', 'languages', 'lsp', 'resolution', 'scip', 'services', 'validation']),
  services: new Set(['root', 'config', 'db', 'discovery', 'embeddings', 'git', 'indexer', 'languages', 'lsp', 'queries', 'resolution', 'scip', 'validation']),
  // Read-only serving layer (must NEVER depend on writers, indexers, LSP, SCIP, discovery, CLI)
  server: new Set(['root', 'db', 'embeddings', 'git', 'languages', 'queries', 'resolution', 'services', 'validation']),
  // Outer composition layers
  cli: new Set(['root', 'config', 'db', 'discovery', 'embeddings', 'git', 'indexer', 'languages', 'lsp', 'queries', 'resolution', 'scip', 'server', 'services', 'validation']),
  root: new Set(['cli', 'config', 'db', 'discovery', 'embeddings', 'git', 'indexer', 'languages', 'lsp', 'queries', 'resolution', 'scip', 'services', 'validation']),
};

describe('architectural boundaries', () => {
  const srcFiles = walkTsFiles(srcRoot);
  const graph = new Map<string, string[]>(
    srcFiles.map((abs) => [relSrc(abs), extractRelativeImports(abs)]),
  );

  it('has zero circular module imports across src/', () => {
    const visited = new Set<string>();
    const stack = new Set<string>();
    const cycles: string[] = [];

    const dfs = (node: string, trail: string[]): void => {
      visited.add(node);
      stack.add(node);
      for (const next of graph.get(node) ?? []) {
        if (stack.has(next)) {
          cycles.push(trail.slice(trail.indexOf(next)).concat(next).join(' -> '));
        } else if (!visited.has(next) && graph.has(next)) {
          dfs(next, [...trail, next]);
        }
      }
      stack.delete(node);
    };

    for (const node of graph.keys()) {
      if (!visited.has(node)) dfs(node, [node]);
    }
    expect(cycles).toEqual([]);
  });

  it('enforces the directed cross-layer dependency matrix', () => {
    const violations: string[] = [];
    for (const [fromFile, targets] of graph) {
      const fromLayer = layerOf(fromFile);
      const allowed = ALLOWED_CROSS_LAYER_DEPS[fromLayer];
      expect(allowed, `Unregistered layer "${fromLayer}" for ${fromFile}`).toBeDefined();
      for (const toFile of targets) {
        const toLayer = layerOf(toFile);
        if (fromLayer !== toLayer && !allowed!.has(toLayer)) {
          violations.push(`${fromFile} (${fromLayer}) -> ${toFile} (${toLayer})`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('keeps src/server/** strictly read-only (no writable db/schema imports or openDb calls)', () => {
    const serverFiles = srcFiles.filter((f) => relSrc(f).startsWith('src/server/'));
    const violations: string[] = [];
    for (const abs of serverFiles) {
      const rel = relSrc(abs);
      for (const target of graph.get(rel) ?? []) {
        if (target === 'src/db/schema.ts') {
          violations.push(`${rel} imports writable ${target}`);
        }
      }
      const content = fs.readFileSync(abs, 'utf8');
      if (/\bopenDb\s*\(/u.test(content)) {
        violations.push(`${rel} calls openDb() instead of openReadOnly()`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('prevents non-CLI modules from importing src/cli/**', () => {
    const violations: string[] = [];
    for (const [fromFile, targets] of graph) {
      if (fromFile === 'src/cli.ts' || fromFile.startsWith('src/cli/')) continue;
      for (const target of targets) {
        if (target === 'src/cli.ts' || target.startsWith('src/cli/')) {
          violations.push(`${fromFile} -> ${target}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('keeps core queries and the package root independent of MCP and Zod', () => {
    expect(graph.get('src/index.ts')?.filter((target) => target.startsWith('src/server/'))).toEqual([]);
    for (const file of srcFiles.filter((entry) => relSrc(entry).startsWith('src/queries/'))) {
      const content = fs.readFileSync(file, 'utf8');
      expect(content, file).not.toMatch(/from ['"](?:zod|[^'"]*\/server\/)/u);
    }
  });

  it('shares fact persistence, graph queries, and SQL scope primitives', () => {
    const source = (file: string) => fs.readFileSync(path.join(srcRoot, file), 'utf8');
    expect(source('indexer/stages/scip-indexer.ts')).toContain('applyLegacyProviderBatch');
    expect(source('indexer/stages/lsp-extraction.ts')).toContain('applyLegacyProviderBatch');
    expect(source('indexer/stages/scip-indexer.ts')).not.toMatch(/IndexWriter|db\.prepare/u);
    expect(source('indexer/stages/lsp-extraction.ts')).not.toMatch(/IndexWriter|db\.prepare/u);
    expect(source('queries/graph.ts')).toContain('new GraphStore');
    expect(source('queries/trace.ts')).toContain('new GraphStore');
    expect(source('queries/dependents.ts')).toContain('new GraphStore');
    expect(source('queries/search.ts')).toContain('appendFileScope');
    expect(source('queries/architecture.ts')).toContain('batches(');
  });

  it('exposes only typed custom stages and keeps provider interpretation storage-free', () => {
    const source = (file: string) => fs.readFileSync(path.join(srcRoot, file), 'utf8');
    expect(source('index.ts')).not.toMatch(/\b(PipelineContext|PipelineStage|ScipIndexerStage|FileDiscoveryStage|LspEnrichmentStage)\b/u);
    expect(source('index.ts')).not.toMatch(/\b(IndexWriter|FileFact|SymbolFact|CallFact|TypeFact|RelationshipFact|ImportFact)\b/u);
    expect(source('indexer/pipeline.ts')).not.toMatch(/execute\.length|stageApi/u);
    expect(source('indexer/legacy-fact-adapter.ts')).not.toContain('LegacyFactAdapter');
    for (const file of ['indexer/providers/scip.ts', 'indexer/providers/lsp.ts', 'indexer/providers/facts.ts']) {
      expect(source(file), file).not.toMatch(/db\/schema|\.prepare\(|SELECT |INSERT |UPDATE |DELETE /u);
    }
  });

  it('keeps run state sole-owned and dependents free of SQL specifications', () => {
    const source = (file: string) => fs.readFileSync(path.join(srcRoot, file), 'utf8');
    expect(source('indexer/pipeline.ts')).toMatch(/run: IndexRun/u);
    expect(source('indexer/pipeline.ts')).not.toMatch(/(?:changedFiles|scipSourcedFiles|staleSymbolIds|projectUnits)\??:/u);
    expect(source('indexer/stages/source-index.ts')).not.toMatch(/context\.(?:changedFiles|affectedFilePaths|changedSourcePaths|staleSymbolIds)/u);
    expect(source('queries/dependents.ts')).not.toMatch(/(?:SELECT|JOIN|ReverseGraphSpec)/u);
    expect(source('queries/dependents.ts')).toContain('new GraphStore(db).callers');
  });
});
