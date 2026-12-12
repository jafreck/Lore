import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LspEnrichmentCoordinator, hasResolvedTypeMetadata } from '../../src/lsp/enrichment.js';
import type { EffectiveLspSettings } from '../../src/lsp/config.js';
import { getDefaultLspServerRegistry } from '../../src/lsp/registry.js';

const RUN_LSP_SMOKE = process.env.LORE_RUN_LSP_SMOKE === '1';

function commandExists(command: string): boolean {
  const checker = process.platform === 'win32' ? 'where' : 'which';
  const result = spawnSync(checker, [command], { stdio: 'ignore' });
  return result.status === 0;
}

interface SmokeFixture {
  rootDir: string;
  filePath: string;
  language: string;
  source: string;
  definitionPath: string;
  target: { line: number; character: number };
}

interface SmokeCase {
  name: string;
  command: string;
  settings: EffectiveLspSettings;
  createFixture: () => SmokeFixture;
  assertMetadata: (metadata: NonNullable<Awaited<ReturnType<LspEnrichmentCoordinator['enrich']>>[number]>, fixture: SmokeFixture) => void;
}

function createTypeScriptFixture(language: 'typescript' | 'javascript'): SmokeFixture {
  const rootDir = mkdtempSync(join(tmpdir(), 'lore-lsp-smoke-ts-'));
  const extension = language === 'typescript' ? 'ts' : 'js';
  const definitionPath = join(rootDir, `defs.${extension}`);
  const filePath = join(rootDir, `main.${extension}`);
  writeFileSync(join(rootDir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { module: 'ESNext', moduleResolution: 'Bundler', allowJs: true },
    include: ['*.ts', '*.js'],
  }));
  writeFileSync(
    definitionPath,
    [
      '/** @param {string} name @returns {string} */',
      language === 'typescript'
        ? 'export function greet(name: string): string {'
        : 'export function greet(name) {',
      '  return `hello ${name}`;',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  const source = [
    "import { greet } from './defs';",
    '',
    'export function run() {',
    '  return greet("world");',
    '}',
    '',
  ].join('\n');
  writeFileSync(filePath, source, 'utf8');
  return {
    rootDir,
    filePath,
    language,
    source,
    definitionPath,
    target: { line: 3, character: 10 },
  };
}

function createPythonFixture(): SmokeFixture {
  const rootDir = mkdtempSync(join(tmpdir(), 'lore-lsp-smoke-py-'));
  const definitionPath = join(rootDir, 'defs.py');
  const filePath = join(rootDir, 'main.py');
  writeFileSync(
    definitionPath,
    [
      'def greet(name: str) -> str:',
      '    return f"hello {name}"',
      '',
    ].join('\n'),
    'utf8',
  );
  const source = [
    'from defs import greet',
    '',
    'value = greet("world")',
    '',
  ].join('\n');
  writeFileSync(filePath, source, 'utf8');
  return {
    rootDir,
    filePath,
    language: 'python',
    source,
    definitionPath,
    target: { line: 2, character: 10 },
  };
}

const smokeCases: SmokeCase[] = [
  ...(['typescript', 'javascript'] as const).map((language): SmokeCase => ({
    name: `native TypeScript 7 language server for ${language}`,
    command: process.execPath,
    settings: {
      enabled: true,
      requestTimeoutMs: 3000,
      maxConcurrentServers: 2,
      allowServerExecution: true,
      allowedCwdRoots: [],
      servers: getDefaultLspServerRegistry(),
      supplementation: { maxFiles: 500, fileConcurrency: 4, strict: false },
    },
    createFixture: () => createTypeScriptFixture(language),
    assertMetadata: (metadata, fixture) => {
      expect(metadata.definitionPath).toBe(fixture.definitionPath);
      expect(metadata.definitionUri?.startsWith('file://')).toBe(true);
      expect(metadata.resolvedTypeSignature).toContain('greet');
      expect(metadata.resolvedReturnType).toBe('string');
    },
  })),
  {
    name: 'Pyright language server',
    command: 'pyright-langserver',
    settings: {
      enabled: true,
      requestTimeoutMs: 3000,
      maxConcurrentServers: 2,
      allowServerExecution: true,
      allowedCwdRoots: [],
      servers: {
        python: { command: 'pyright-langserver', args: ['--stdio'] },
      },
      supplementation: { maxFiles: 500, fileConcurrency: 4, strict: false },
    },
    createFixture: createPythonFixture,
    assertMetadata: (metadata, fixture) => {
      expect(metadata.definitionPath).toBe(fixture.definitionPath);
      expect(metadata.definitionUri?.startsWith('file://')).toBe(true);
      expect(metadata.resolvedTypeSignature?.includes('greet')).toBe(true);
      expect(metadata.resolvedReturnType).toBe('str');
    },
  },
];

describe.runIf(RUN_LSP_SMOKE)('LSP smoke tests', () => {
  for (const smokeCase of smokeCases) {
    it.skipIf(!commandExists(smokeCase.command))(
      `starts ${smokeCase.name} and resolves hover/definition metadata`,
      async () => {
        const fixture = smokeCase.createFixture();
        const nativeTypeScript = fixture.language !== 'python';
        const coordinator = new LspEnrichmentCoordinator(
          smokeCase.settings,
          fixture.rootDir,
          undefined,
          nativeTypeScript ? { ...process.env, PATH: '' } : process.env,
        );

        try {
          await coordinator.start([fixture.language]);
          const [metadata] = await coordinator.enrich({
            filePath: fixture.filePath,
            language: fixture.language,
            source: fixture.source,
            targets: [fixture.target],
          });

          expect(metadata).not.toBeNull();
          expect(hasResolvedTypeMetadata(metadata!)).toBe(true);
          smokeCase.assertMetadata(metadata!, fixture);

          if (nativeTypeScript) {
            const symbols = await coordinator.documentSymbol(
              fixture.filePath, fixture.language, fixture.source,
            );
            expect(symbols.some((symbol) => symbol.name === 'run')).toBe(true);

            const calls = await coordinator.outgoingCalls(
              fixture.filePath, fixture.language, fixture.source, { line: 2, character: 17 },
            );
            expect(calls.some((call) =>
              call.to.name === 'greet' && fileURLToPath(call.to.uri) === fixture.definitionPath,
            )).toBe(true);

            const tokens = await coordinator.semanticTokens(
              fixture.filePath, fixture.language, fixture.source,
            );
            expect(tokens?.data.length).toBeGreaterThan(0);
          }
        } finally {
          await coordinator.dispose();
          rmSync(fixture.rootDir, { recursive: true, force: true });
        }
      },
    );
  }
});