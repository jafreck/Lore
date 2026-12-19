/**
 * Opt-in real-binary polyglot integration test.
 *
 * Exercises real SCIP indexers, real pooled LSP servers, `.lore.config`
 * unit tiers/excludes, `--scip-scope-unit`, live multi-unit overlay refresh,
 * and MCP tool queries against a synthetic multi-language monorepo.
 *
 * Enable with `LORE_POLYGLOT_INTEGRATION=1` (e.g.
 * `LORE_POLYGLOT_INTEGRATION=1 npm run test:polyglot:integration`).
 * Skipped by default so CI remains fast and independent of local toolchains.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { openDb } from '../../src/db/schema.js';
import { createIndexService } from '../../src/indexer/service.js';
import { initLogger, LogLevel, resetLogger } from '../../src/logger.js';
import { DEFAULT_SCIP_INDEXER_REGISTRY, resolveScipIndexerRegistry } from '../../src/scip/registry.js';
import { getDefaultLspServerRegistry, resolveLspServerRegistry } from '../../src/lsp/registry.js';
import { validateIndex } from '../../src/validation/index-health.js';
import { handler as architectureHandler, type ArchitectureOverviewResult } from '../../src/server/tools/architecture.js';
import { handler as dependentsHandler } from '../../src/server/tools/dependents.js';
import { handler as graphHandler } from '../../src/server/tools/graph.js';
import { handler as lookupHandler } from '../../src/server/tools/lookup.js';
import { handler as metricsHandler } from '../../src/server/tools/metrics.js';
import { handler as searchHandler } from '../../src/server/tools/search.js';

const ENABLED = process.env['LORE_POLYGLOT_INTEGRATION'] === '1';

function writeFile(root: string, relPath: string, content: string): string {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

describe.runIf(ENABLED)('real-binary polyglot integration', () => {
  const scipRegistry = ENABLED ? resolveScipIndexerRegistry(DEFAULT_SCIP_INDEXER_REGISTRY) : {};
  const lspRegistry = ENABLED ? resolveLspServerRegistry(getDefaultLspServerRegistry()) : {};
  const hasTsScip = Boolean(scipRegistry['typescript']?.available);
  const hasPyScip = Boolean(scipRegistry['python']?.available);
  const hasGoScip = Boolean(scipRegistry['go']?.available);
  const hasRustScip = Boolean(scipRegistry['rust']?.available);
  const hasPyLsp = Boolean(lspRegistry['python']?.available);
  const activeEcosystemCount = [hasTsScip, hasPyScip, hasGoScip, hasRustScip].filter(Boolean).length;

  let workDir: string;
  let dbPath: string;
  let scopedDbPath: string;
  let baselineBuilt = false;
  const activeRequiredUnits: string[] = [];

  async function ensureBaselineBuilt(): Promise<void> {
    if (baselineBuilt) return;
    const builder = createIndexService(
      dbPath,
      { rootDir: workDir, branch: 'main' },
      undefined,
      {
        scip: true,
        lsp: true,
        embeddings: false,
        execution: { allowSubprocessExecution: true },
        validation: 'strict',
      },
    );
    await builder.build();
    baselineBuilt = true;
  }

  beforeAll(() => {
    resetLogger();
    initLogger({ level: LogLevel.SILENT });
    workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lore-polyglot-int-')));
    dbPath = path.join(workDir, 'lore.db');
    scopedDbPath = path.join(workDir, 'lore-scoped.db');

    const tiers: Record<string, 'required' | 'best-effort'> = {
      bash: 'best-effort',
    };

    if (hasTsScip) {
      activeRequiredUnits.push('js-ts:packages/web', 'js-ts:scripts/browser');
      tiers['js-ts:packages/web'] = 'required';
      tiers['js-ts:scripts/browser'] = 'required';

      writeFile(workDir, 'packages/web/package.json', '{"name":"@demo/web","type":"module"}\n');
      writeFile(
        workDir,
        'packages/web/tsconfig.json',
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
            allowJs: true,
            baseUrl: '.',
            paths: { '@core/*': ['src/core/*'] },
          },
          include: ['src/**/*.ts', 'src/**/*.js'],
        }, null, 2),
      );
      writeFile(
        workDir,
        'packages/web/src/core/config.ts',
        [
          'export interface Config { endpoint: string; retries: number; }',
          'export function loadConfig(endpoint: string): Config { return { endpoint, retries: 3 }; }',
          'export function formatResponse(payload: string, cfg: Config): string {',
          '  return cfg.retries > 0 ? `${cfg.endpoint}:${payload}` : payload;',
          '}',
          '',
        ].join('\n'),
      );
      writeFile(
        workDir,
        'packages/web/src/ui/legacy.js',
        'export function sanitizeInput(value) { return value.trim(); }\n',
      );
      writeFile(
        workDir,
        'packages/web/src/ui/handler.ts',
        [
          "import { loadConfig, formatResponse, type Config } from '@core/config';",
          "import { sanitizeInput } from './legacy.js';",
          'export function handleRequest(raw: string): string {',
          "  const cfg: Config = loadConfig('/web');",
          '  return formatResponse(sanitizeInput(raw), cfg);',
          '}',
          'export function renderView(raw: string): string {',
          "  return raw ? handleRequest(raw) : 'empty';",
          '}',
          '',
        ].join('\n'),
      );

      // Pure JS unit without tsconfig.json containing a broken symlink to test --infer-tsconfig fallback
      writeFile(workDir, 'scripts/browser/package.json', '{"name":"browser-tests"}\n');
      writeFile(
        workDir,
        'scripts/browser/browser-tests.js',
        'export function runBrowserCheck(x) { return x > 0 ? 1 : 0; }\n',
      );
      fs.symlinkSync(
        '../../nonexistent/missing.wasm',
        path.join(workDir, 'scripts/browser/broken.wasm'),
      );

      // Excluded manifest boundary
      writeFile(workDir, 'scratch/ignored/package.json', '{"name":"ignored"}\n');
      writeFile(workDir, 'scratch/ignored/junk.ts', 'export function scratchOnly(): number { return 1; }\n');
    }

    if (hasPyScip) {
      activeRequiredUnits.push('python:services/api');
      tiers['python:services/api'] = 'required';
      writeFile(workDir, 'services/api/pyproject.toml', '[project]\nname = "demo-api"\nversion = "0.1.0"\n');
      writeFile(workDir, 'services/api/models/__init__.py', '');
      writeFile(
        workDir,
        'services/api/models/config.py',
        [
          'class Config:',
          '    def __init__(self, endpoint: str, retries: int = 3) -> None:',
          '        self.endpoint = endpoint',
          '        self.retries = retries',
          '',
          'def load_config(endpoint: str) -> Config:',
          '    return Config(endpoint=endpoint, retries=3)',
          '',
          'def format_payload(raw: str, cfg: Config) -> str:',
          '    return f"{cfg.endpoint}:{raw}" if cfg.retries > 0 else raw',
          '',
        ].join('\n'),
      );
      writeFile(workDir, 'services/api/routes/__init__.py', '');
      writeFile(
        workDir,
        'services/api/routes/handler.py',
        [
          'from models.config import Config, format_payload, load_config',
          '',
          'def handleRequest(raw: str) -> str:',
          '    cfg: Config = load_config("/py")',
          '    return format_payload(raw.strip(), cfg) if raw else "empty"',
          '',
          'def dispatch_api(raw: str) -> str:',
          '    return handleRequest(raw)',
          '',
        ].join('\n'),
      );
    }

    if (hasGoScip) {
      activeRequiredUnits.push('go:services/worker');
      tiers['go:services/worker'] = 'required';
      writeFile(workDir, 'services/worker/go.mod', 'module example.com/demo/worker\n\ngo 1.22\n');
      writeFile(
        workDir,
        'services/worker/internal/config.go',
        [
          'package internal',
          'type Config struct { Endpoint string; Retries int }',
          'func LoadConfig(endpoint string) Config { return Config{Endpoint: endpoint, Retries: 3} }',
          'func FormatJob(raw string, cfg Config) string {',
          '\tif cfg.Retries > 0 { return cfg.Endpoint + ":" + raw }',
          '\treturn raw',
          '}',
          '',
        ].join('\n'),
      );
      writeFile(
        workDir,
        'services/worker/main.go',
        [
          'package main',
          'import "example.com/demo/worker/internal"',
          'func handleRequest(raw string) string {',
          '\tcfg := internal.LoadConfig("/go")',
          '\treturn internal.FormatJob(raw, cfg)',
          '}',
          'func runWorker(job string) string { return handleRequest(job) }',
          'func main() { _ = runWorker("ping") }',
          '',
        ].join('\n'),
      );
    }

    if (hasRustScip) {
      activeRequiredUnits.push('rust:crates/core');
      tiers['rust:crates/core'] = 'required';
      writeFile(workDir, 'crates/core/Cargo.toml', '[workspace]\nmembers = ["engine"]\nresolver = "2"\n');
      writeFile(
        workDir,
        'crates/core/engine/Cargo.toml',
        '[package]\nname = "demo-engine"\nversion = "0.1.0"\nedition = "2021"\n',
      );
      writeFile(
        workDir,
        'crates/core/engine/src/config.rs',
        [
          'pub struct Config { pub endpoint: String, pub retries: u32 }',
          'pub fn load_config(endpoint: &str) -> Config {',
          '    Config { endpoint: endpoint.to_string(), retries: 3 }',
          '}',
          '',
        ].join('\n'),
      );
      writeFile(
        workDir,
        'crates/core/engine/src/lib.rs',
        [
          'pub mod config;',
          'use config::{load_config, Config};',
          'pub fn handleRequest(raw: &str) -> String {',
          '    let cfg: Config = load_config("/rust");',
          '    if cfg.retries > 0 { format!("{}:{}", cfg.endpoint, raw) } else { raw.to_string() }',
          '}',
          'pub fn execute_core(raw: &str) -> String { handleRequest(raw) }',
          '',
        ].join('\n'),
      );
    }

    // Best-effort unit without a SCIP indexer
    writeFile(workDir, 'scripts/ops/deploy.sh', '#!/usr/bin/env bash\ndeploy_all() { echo ok; }\n');

    writeFile(
      workDir,
      '.lore.config',
      JSON.stringify({ units: { exclude: ['scratch/**'], tiers } }, null, 2),
    );
  });

  afterAll(() => {
    resetLogger();
    if (workDir) {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('indexes multiple real-binary units under strict validation with zero cross-unit call leakage', async () => {
    expect(activeEcosystemCount).toBeGreaterThanOrEqual(2);
    await ensureBaselineBuilt();

    const db = openDb(dbPath);
    try {
      const report = validateIndex(db, { rootDir: workDir, branch: 'main', profile: 'strict' });
      expect(report.ok).toBe(true);
      expect(report.errors).toEqual([]);

      // Excluded scratch manifest must not form its own unit
      expect(report.coverage.byUnit['js-ts:scratch/ignored']).toBeUndefined();
      // Best-effort bash unit stays warning-only
      expect(report.coverage.byUnit['bash:.']?.tier).toBe('best-effort');

      for (const unitKey of activeRequiredUnits) {
        const cov = report.coverage.byUnit[unitKey];
        expect(cov, `missing coverage for ${unitKey}`).toBeDefined();
        expect(cov!.symbols).toBeGreaterThan(0);
        expect(cov!.symbolCoverage).toBe(1);
      }

      // Go SCIP span recovery must produce resolved Go call edges
      if (hasGoScip) {
        expect(report.coverage.byUnit['go:services/worker']!.calls.resolved).toBeGreaterThanOrEqual(3);
      }

      // Zero cross-unit resolved symbol_refs between colliding `handleRequest` / `Config` definitions
      const crossUnitRefs = db.prepare(`
        SELECT sr.callee_name, cu.unit_key AS caller_unit, tu.unit_key AS callee_unit
          FROM effective_symbol_refs sr
          JOIN effective_files cf ON cf.id = sr.file_id
          LEFT JOIN effective_project_units cu ON cu.id = cf.unit_id
          JOIN effective_symbols ts ON ts.id = sr.callee_id
          JOIN effective_files tf ON tf.id = ts.file_id
          LEFT JOIN effective_project_units tu ON tu.id = tf.unit_id
         WHERE cu.unit_key IS NOT tu.unit_key
      `).all();
      expect(crossUnitRefs).toEqual([]);

      // MCP tools surface units and disambiguate colliding `handleRequest` by unit
      const arch = architectureHandler(db, { mode: 'overview', branch: 'main' }) as ArchitectureOverviewResult;
      const archUnitIds = (arch.units ?? []).map((u) => u.id);
      for (const unitKey of activeRequiredUnits) {
        expect(archUnitIds).toContain(unitKey);
      }

      if (hasTsScip) {
        const webSearch = await searchHandler(db, { query: 'handleRequest', branch: 'main', unit: 'js-ts:packages/web' });
        expect(webSearch.results).toHaveLength(1);
        expect(webSearch.results[0]!.file_path).toContain('packages/web/src/ui/handler.ts');

        const webDeps = dependentsHandler(db, { kind: 'symbol', query: 'handleRequest', branch: 'main', unit: 'js-ts:packages/web', compact: true });
        expect(webDeps.dependents.callers.map((c) => c.caller_name)).toEqual(['renderView']);

        const webGraph = await graphHandler(db, { kind: 'call', source_name: 'handleRequest', branch: 'main', unit: 'js-ts:packages/web', depth: 1, compact: true });
        expect(webGraph.edges.map((e) => e.target_name)).toEqual(expect.arrayContaining(['loadConfig', 'formatResponse', 'sanitizeInput']));
      }

      if (hasPyScip) {
        const pyDeps = dependentsHandler(db, { kind: 'symbol', query: 'handleRequest', branch: 'main', unit: 'python:services/api', compact: true });
        expect(pyDeps.dependents.callers.map((c) => c.caller_name)).toEqual(['dispatch_api']);

        const pyMetrics = metricsHandler(db, { branch: 'main', unit: 'python:services/api' });
        expect(pyMetrics.symbols.length).toBeGreaterThan(0);
        expect(pyMetrics.symbols.every((s) => s.file_path.includes('services/api/'))).toBe(true);
      }

      if (hasRustScip) {
        const rustConfig = await lookupHandler(db, { kind: 'symbol', query: 'Config', branch: 'main', language: 'rust' });
        expect(rustConfig.results).toHaveLength(1);
      }
    } finally {
      db.close();
    }
  }, 180_000);

  it.runIf(hasTsScip)('supports host-scoped --scip-scope-unit indexing', async () => {
    const builder = createIndexService(
      scopedDbPath,
      { rootDir: workDir, branch: 'main' },
      undefined,
      {
        scip: true,
        scipScope: { units: ['js-ts:packages/web'] },
        lsp: false,
        embeddings: false,
        execution: { allowSubprocessExecution: true },
        validation: 'strict',
      },
    );
    await builder.build();

    const db = openDb(scopedDbPath);
    try {
      const report = validateIndex(db, {
        rootDir: workDir,
        branch: 'main',
        profile: 'strict',
        scipScope: { units: ['js-ts:packages/web'] },
      });
      expect(report.ok).toBe(true);
      expect(Object.keys(report.coverage.byUnit)).toEqual(['js-ts:packages/web']);
    } finally {
      db.close();
    }
  }, 120_000);

  it.runIf(hasTsScip)('applies live multi-unit overlay refresh using real pooled LSP servers', async () => {
    await ensureBaselineBuilt();

    fs.appendFileSync(
      path.join(workDir, 'packages/web/src/ui/handler.ts'),
      '\nexport function liveOverlayWeb(raw: string): string { return handleRequest(raw); }\n',
    );
    if (hasPyScip && hasPyLsp) {
      fs.appendFileSync(
        path.join(workDir, 'services/api/routes/handler.py'),
        '\ndef live_overlay_py(raw: str) -> str:\n    return handleRequest(raw)\n',
      );
    }

    const builder = createIndexService(
      dbPath,
      { rootDir: workDir, branch: 'main' },
      undefined,
      {
        scip: true,
        lsp: true,
        embeddings: false,
        execution: { allowSubprocessExecution: true },
      },
    );
    await builder.refresh();

    const db = openDb(dbPath);
    try {
      const webDeps = dependentsHandler(db, {
        kind: 'symbol',
        query: 'handleRequest',
        branch: 'main',
        unit: 'js-ts:packages/web',
        compact: true,
      });
      expect(webDeps.dependents.callers.map((c) => c.caller_name)).toEqual(
        expect.arrayContaining(['renderView', 'liveOverlayWeb']),
      );

      if (hasPyScip && hasPyLsp) {
        const pyDeps = dependentsHandler(db, {
          kind: 'symbol',
          query: 'handleRequest',
          branch: 'main',
          unit: 'python:services/api',
          compact: true,
        });
        expect(pyDeps.dependents.callers.map((c) => c.caller_name)).toEqual(
          expect.arrayContaining(['dispatch_api', 'live_overlay_py']),
        );
      }
    } finally {
      db.close();
    }
  }, 120_000);
});
