import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { indexCodebase, openLore } from '../../src/index.js';
import { assertDeterministicReindex, assertIndexInvariants } from '../helpers/index-invariants.js';

const FIXTURES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'golden');

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(join(tmpdir(), 'lore-golden-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('golden real-SCIP ingestion', () => {
  it('ingests a real scip-typescript index with relocated projectRoot and answers all queries accurately', async () => {
    const fixtureDir = join(FIXTURES_DIR, 'ts-demo');
    const scipPath = join(fixtureDir, 'index.scip');
    const dbPath = join(makeTmpDir(), 'ts-golden.db');

    const summary = await indexCodebase({
      rootDir: fixtureDir,
      dbPath,
      scipFiles: [scipPath],
      runIndexers: false,
    });

    expect(summary.files).toBe(2);
    expect(summary.scipIndexedFiles).toBe(2);
    expect(summary.symbols).toBeGreaterThanOrEqual(7);
    expect(summary.imports).toBeGreaterThanOrEqual(1);

    const lore = openLore(dbPath);
    try {
      assertIndexInvariants(dbPath, lore);

      const ov = lore.overview();
      expect(ov.coveragePercent).toBe(100);
      expect(ov.languages.map((l) => l.language)).toEqual(['typescript']);

      const jwt = lore.inspectSymbol({ name: 'JwtAuth' }, { includeSource: true });
      expect(jwt.symbol.kind).toBe('class');
      expect(jwt.symbol.filePath).toBe('src/auth.ts');
      expect(jwt.symbol.isExported).toBe(true);
      expect(jwt.symbol.startLine).toBe(7);
      expect(jwt.symbol.endLine).toBe(11);
      expect(jwt.children.map((c) => c.name)).toContain('verify');
      expect(jwt.source?.content).toContain('export class JwtAuth implements AuthProvider');

      // Qualified lookup works with both `.` and `::` separators
      const verifyDot = lore.inspectSymbol({ name: 'JwtAuth.verify' });
      const verifyColon = lore.inspectSymbol({ name: 'JwtAuth::verify' });
      expect(verifyColon.symbol.id).toBe(verifyDot.symbol.id);

      // File imports derived from real scip-typescript cross-file occurrences
      const mainFile = lore.inspectFile('src/main.ts');
      expect(mainFile.imports.some((i) => i.targetFile === 'src/auth.ts')).toBe(true);

      // End-to-end call trace through real scip-typescript edges
      const trace = lore.trace({
        from: { name: 'run' },
        to: { name: 'validateFormat' },
        includeSource: true,
      });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.qualifiedName)).toEqual([
        'run',
        'handleRequest',
        'JwtAuth.verify',
        'validateFormat',
      ]);
      expect(trace.steps[0]?.source).toContain('export function run');
    } finally {
      lore.close();
    }
  });

  it('ingests a real rust-analyzer SCIP index and resolves traits, impls, :: lookups, and call paths', async () => {
    const fixtureDir = join(FIXTURES_DIR, 'rust-demo');
    const scipPath = join(fixtureDir, 'index.scip');
    const dbPath = join(makeTmpDir(), 'rust-golden.db');

    const summary = await indexCodebase({
      rootDir: fixtureDir,
      dbPath,
      scipFiles: [scipPath],
      runIndexers: false,
    });

    expect(summary.files).toBe(2);
    expect(summary.scipIndexedFiles).toBe(2);
    expect(summary.symbols).toBeGreaterThanOrEqual(6);

    const lore = openLore(dbPath);
    try {
      assertIndexInvariants(dbPath, lore);

      const ov = lore.overview();
      expect(ov.coveragePercent).toBe(100);
      expect(ov.languages.map((l) => l.language)).toEqual(['rust']);

      const traitSym = lore.inspectSymbol({ name: 'AuthProvider' });
      expect(traitSym.symbol.kind).toBe('interface');
      expect(traitSym.symbol.isExported).toBe(true);

      const structSym = lore.inspectSymbol({ name: 'JwtAuth' });
      expect(structSym.symbol.kind).toBe('struct');
      expect(structSym.symbol.isExported).toBe(true);

      // Rust `::` qualified symbol lookup resolves `AuthProvider.verify`
      const traitMethod = lore.inspectSymbol({ name: 'AuthProvider::verify' });
      expect(traitMethod.symbol.qualifiedName).toBe('AuthProvider.verify');

      const libFile = lore.inspectFile('src/lib.rs');
      expect(libFile.imports.some((i) => i.targetFile === 'src/auth.rs')).toBe(true);

      const trace = lore.trace({
        from: { name: 'run' },
        to: { name: 'validate_format' },
      });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.name)).toEqual([
        'run',
        'handle_request',
        'verify',
        'validate_format',
      ]);

      const callers = lore.relations({
        symbol: { name: 'validate_format' },
        direction: 'incoming',
        kinds: ['call'],
        depth: 3,
      });
      expect(callers.edges.map((e) => e.sourceName)).toContain('run');
    } finally {
      lore.close();
    }
  });

  it('produces deterministic symbol IDs, edges, and imports across repeated ingestion runs', async () => {
    const tsDir = join(FIXTURES_DIR, 'ts-demo');
    await assertDeterministicReindex(
      {
        rootDir: tsDir,
        scipFiles: [join(tsDir, 'index.scip')],
        runIndexers: false,
      },
      makeTmpDir(),
    );

    const rustDir = join(FIXTURES_DIR, 'rust-demo');
    await assertDeterministicReindex(
      {
        rootDir: rustDir,
        scipFiles: [join(rustDir, 'index.scip')],
        runIndexers: false,
      },
      makeTmpDir(),
    );
  });
});
