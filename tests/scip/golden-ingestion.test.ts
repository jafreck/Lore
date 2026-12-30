import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SCIP_INDEXERS,
  indexCodebase,
  openLore,
  type IndexResult,
  type LoreIndex,
} from '../../src/index.js';
import { assertDeterministicReindex, assertIndexInvariants } from '../helpers/index-invariants.js';

const FIXTURES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'golden');
const MANIFEST_PATH = join(FIXTURES_DIR, 'manifest.json');

interface GoldenFixtureManifestEntry {
  languages: string[];
  indexer: string;
  generator: 'real' | 'synthetic';
  indexerVersion: string;
  scipFiles: string[];
  notes?: string;
}

interface GoldenManifest {
  schemaVersion: number;
  fixtures: Record<string, GoldenFixtureManifestEntry>;
}

const MANIFEST = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as GoldenManifest;
const FIXTURE_NAMES = Object.keys(MANIFEST.fixtures).sort();

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(join(tmpdir(), 'lore-golden-'));
  tempDirs.push(dir);
  return dir;
}

function fixturePaths(name: string): { fixtureDir: string; scipFiles: string[] } {
  const entry = MANIFEST.fixtures[name];
  if (!entry) {
    throw new Error(`Golden fixture "${name}" missing from manifest.json`);
  }
  const fixtureDir = join(FIXTURES_DIR, name);
  return {
    fixtureDir,
    scipFiles: entry.scipFiles.map((rel) => join(fixtureDir, rel)),
  };
}

interface GoldenContext {
  fixtureDir: string;
  dbPath: string;
  summary: IndexResult;
  lore: LoreIndex;
}

async function withGoldenIndex(
  name: string,
  expected: { files: number; languages: readonly string[] },
  verify: (ctx: GoldenContext) => void,
): Promise<void> {
  const { fixtureDir, scipFiles } = fixturePaths(name);
  const dbPath = join(makeTmpDir(), `${name}.db`);

  const summary = await indexCodebase({
    rootDir: fixtureDir,
    dbPath,
    scipFiles,
    runIndexers: false,
  });

  expect(summary.files).toBe(expected.files);
  expect(summary.scipIndexedFiles).toBe(expected.files);

  const lore = openLore(dbPath);
  try {
    assertIndexInvariants(dbPath, lore);

    const ov = lore.overview();
    expect(ov.coveragePercent).toBe(100);
    expect(ov.languages.map((l) => l.language).sort()).toEqual([...expected.languages].sort());

    verify({ fixtureDir, dbPath, summary, lore });
  } finally {
    lore.close();
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('golden corpus manifest integrity', () => {
  it('covers all built-in SCIP languages plus polyglot with valid on-disk .scip files', () => {
    const dirNames = fs
      .readdirSync(FIXTURES_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();

    expect(FIXTURE_NAMES).toEqual(dirNames);

    const coveredLanguages = new Set<string>();
    for (const [name, entry] of Object.entries(MANIFEST.fixtures)) {
      expect(entry.languages.length, `${name} languages`).toBeGreaterThan(0);
      expect(entry.indexer.length, `${name} indexer`).toBeGreaterThan(0);
      expect(entry.generator, `${name} generator`).toBe('real');
      expect(entry.indexerVersion.length, `${name} indexerVersion`).toBeGreaterThan(0);
      expect(entry.scipFiles.length, `${name} scipFiles`).toBeGreaterThan(0);
      for (const rel of entry.scipFiles) {
        const full = join(FIXTURES_DIR, name, rel);
        expect(fs.existsSync(full), `missing SCIP file ${full}`).toBe(true);
        expect(fs.statSync(full).size, `empty SCIP file ${full}`).toBeGreaterThan(0);
      }
      for (const lang of entry.languages) coveredLanguages.add(lang);
    }

    const expectedBuiltInLanguages = [
      ...new Set(DEFAULT_SCIP_INDEXERS.flatMap((spec) => spec.languages)),
    ].sort();
    expect([...coveredLanguages].sort()).toEqual(expectedBuiltInLanguages);
    expect(MANIFEST.fixtures['polyglot-demo']?.scipFiles.length).toBeGreaterThan(1);
  });
});

describe('golden real-SCIP ingestion', () => {
  it('ingests a real scip-typescript index with relocated projectRoot and answers all queries accurately', async () => {
    await withGoldenIndex('ts-demo', { files: 2, languages: ['typescript'] }, ({ summary, lore }) => {
      expect(summary.symbols).toBeGreaterThanOrEqual(7);
      expect(summary.imports).toBeGreaterThanOrEqual(1);

      const jwt = lore.inspectSymbol({ name: 'JwtAuth' }, { includeSource: true });
      expect(jwt.symbol.kind).toBe('class');
      expect(jwt.symbol.filePath).toBe('src/auth.ts');
      expect(jwt.symbol.isExported).toBe(true);
      expect(jwt.symbol.startLine).toBe(7);
      expect(jwt.symbol.endLine).toBe(11);
      expect(jwt.children.map((c) => c.name)).toContain('verify');
      expect(jwt.source?.content).toContain('export class JwtAuth implements AuthProvider');

      const impls = lore.relations({
        symbol: { name: 'AuthProvider' },
        direction: 'incoming',
        kinds: ['implements'],
      });
      expect(impls.edges.map((e) => e.sourceName)).toContain('JwtAuth');

      // Qualified lookup works with both `.` and `::` separators
      const verifyDot = lore.inspectSymbol({ name: 'JwtAuth.verify' });
      const verifyColon = lore.inspectSymbol({ name: 'JwtAuth::verify' });
      expect(verifyColon.symbol.id).toBe(verifyDot.symbol.id);

      expect(lore.inspectFile('src/main.ts').imports.some((i) => i.targetFile === 'src/auth.ts')).toBe(true);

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
    });
  });

  it('ingests a real scip-typescript JavaScript index (ESM + CommonJS) with export detection and call trace', async () => {
    await withGoldenIndex('js-demo', { files: 3, languages: ['javascript'] }, ({ lore }) => {
      expect(lore.inspectSymbol({ name: 'JwtAuth' }).symbol.isExported).toBe(true);
      expect(lore.inspectSymbol({ name: 'MAX_RETRIES' }).symbol.isExported).toBe(true);
      expect(lore.inspectSymbol({ name: 'internalCheck' }).symbol.isExported).toBe(false);

      expect(lore.inspectSymbol({ name: 'normalizeToken', path: 'src/legacy.cjs' }).symbol.isExported).toBe(true);
      expect(lore.inspectSymbol({ name: 'privatePad', path: 'src/legacy.cjs' }).symbol.isExported).toBe(false);

      expect(lore.inspectFile('src/main.js').imports.some((i) => i.targetFile === 'src/auth.js')).toBe(true);

      const trace = lore.trace({ from: { name: 'run' }, to: { name: 'validateFormat' } });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.qualifiedName)).toEqual([
        'run',
        'handleRequest',
        'JwtAuth.verify',
        'validateFormat',
      ]);
    });
  });

  it('ingests a real rust-analyzer SCIP index and resolves traits, impls, :: lookups, and call paths', async () => {
    await withGoldenIndex('rust-demo', { files: 2, languages: ['rust'] }, ({ summary, lore }) => {
      expect(summary.symbols).toBeGreaterThanOrEqual(6);

      const traitSym = lore.inspectSymbol({ name: 'AuthProvider' });
      expect(traitSym.symbol.kind).toBe('interface');
      expect(traitSym.symbol.isExported).toBe(true);

      const structSym = lore.inspectSymbol({ name: 'JwtAuth' });
      expect(structSym.symbol.kind).toBe('struct');
      expect(structSym.symbol.isExported).toBe(true);

      const traitMethod = lore.inspectSymbol({ name: 'AuthProvider::verify' });
      expect(traitMethod.symbol.qualifiedName).toBe('AuthProvider.verify');

      expect(lore.inspectFile('src/lib.rs').imports.some((i) => i.targetFile === 'src/auth.rs')).toBe(true);

      const trace = lore.trace({ from: { name: 'run' }, to: { name: 'validate_format' } });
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
    });
  });

  it('ingests a real scip-go index with interface/struct, visibility, brace spans, and cross-file trace', async () => {
    await withGoldenIndex('go-demo', { files: 2, languages: ['go'] }, ({ lore }) => {
      const verifySym = lore.inspectSymbol({ name: 'JwtAuth.Verify' });
      expect(verifySym.symbol.kind).toBe('method');
      expect(verifySym.symbol.isExported).toBe(true);
      expect(verifySym.symbol.endLine).toBeGreaterThan(verifySym.symbol.startLine);

      const helperSym = lore.inspectSymbol({ name: 'validateFormat' });
      expect(helperSym.symbol.kind).toBe('function');
      expect(helperSym.symbol.isExported).toBe(false);

      const impls = lore.relations({
        symbol: { name: 'AuthProvider' },
        direction: 'incoming',
        kinds: ['implements'],
      });
      expect(impls.edges.map((e) => e.sourceName)).toContain('JwtAuth');

      expect(lore.inspectFile('main.go').imports.some((i) => i.targetFile === 'auth.go')).toBe(true);

      const trace = lore.trace({ from: { name: 'Run' }, to: { name: 'validateFormat' } });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.qualifiedName)).toEqual([
        'Run',
        'HandleRequest',
        'JwtAuth.Verify',
        'validateFormat',
      ]);
    });
  });

  it('ingests a real scip-python index with __all__ exports, decorators, multi-line defs, and imports', async () => {
    await withGoldenIndex('py-demo', { files: 3, languages: ['python'] }, ({ lore }) => {
      const jwt = lore.inspectSymbol({ name: 'JwtAuth' });
      expect(jwt.symbol.kind).toBe('class');
      expect(jwt.symbol.isExported).toBe(true);
      expect(jwt.symbol.endLine).toBeGreaterThan(jwt.symbol.startLine);

      const validate = lore.inspectSymbol({ name: 'validate_format' });
      expect(validate.symbol.isExported).toBe(true);
      expect(validate.symbol.startLine).toBe(8);
      expect(validate.symbol.endLine).toBe(12);

      expect(lore.inspectSymbol({ name: '_private_check' }).symbol.isExported).toBe(false);

      const staticMethod = lore.inspectSymbol({ name: 'JwtAuth.is_non_empty' });
      expect(staticMethod.symbol.kind).toBe('method');
      expect(staticMethod.symbol.endLine).toBeGreaterThan(staticMethod.symbol.startLine);

      expect(lore.inspectFile('app/main.py').imports.some((i) => i.targetFile === 'app/auth.py')).toBe(true);

      const trace = lore.trace({ from: { name: 'run' }, to: { name: 'validate_format' } });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.qualifiedName)).toEqual([
        'run',
        'handle_request',
        'JwtAuth.verify',
        'validate_format',
      ]);
    });
  });

  it('ingests a real scip-clang C index with UTF-8 offset normalization and .c over .h definition priority', async () => {
    await withGoldenIndex('c-demo', { files: 3, languages: ['c'] }, ({ fixtureDir, lore }) => {
      const verify = lore.inspectSymbol({ name: 'verify_token' });
      expect(verify.symbol.filePath).toBe('src/auth.c');
      expect(verify.symbol.isExported).toBe(true);
      expect(verify.symbol.endLine).toBeGreaterThan(verify.symbol.startLine);

      const incoming = lore.relations({ symbol: { name: 'verify_token' }, direction: 'incoming' });
      expect(incoming.edges.some((e) => e.sourceFile === 'src/auth.h')).toBe(true);

      // Non-ASCII UTF-8 comment `/* café — résumé */ int validate_format(...)`
      const validate = lore.inspectSymbol({ name: 'validate_format' }, { includeSource: true });
      expect(validate.symbol.filePath).toBe('src/auth.c');
      const authLines = fs.readFileSync(join(fixtureDir, 'src/auth.c'), 'utf8').split(/\r?\n/u);
      const declLine = authLines[validate.symbol.selectionLine - 1] ?? '';
      expect(validate.symbol.selectionCol).toBe(declLine.indexOf('validate_format') + 1);
      expect(validate.source?.content).toContain('/* café — résumé */ int validate_format');

      expect(lore.inspectSymbol({ name: 'internal_len' }).symbol.isExported).toBe(false);
      expect(lore.inspectFile('src/main.c').imports.some((i) => i.targetFile === 'src/auth.c')).toBe(true);

      const trace = lore.trace({ from: { name: 'run' }, to: { name: 'validate_format' } });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.qualifiedName)).toEqual([
        'run',
        'handle_request',
        'verify_token',
        'validate_format',
      ]);
    });
  });

  it('ingests a real scip-clang C++ index with namespaces, inheritance, .cpp definition priority, and trace', async () => {
    await withGoldenIndex('cpp-demo', { files: 3, languages: ['cpp'] }, ({ lore }) => {
      const jwt = lore.inspectSymbol({ name: 'JwtAuth' });
      expect(jwt.symbol.kind).toBe('class');
      expect(jwt.symbol.filePath).toBe('src/auth.hpp');
      expect(jwt.symbol.isExported).toBe(true);

      const verify = lore.inspectSymbol({ name: 'JwtAuth.verify' });
      expect(verify.symbol.filePath).toBe('src/auth.cpp');
      expect(verify.symbol.endLine).toBeGreaterThan(verify.symbol.startLine);

      const baseRels = lore.relations({
        symbol: { name: 'AuthProvider' },
        direction: 'incoming',
        kinds: ['extends', 'implements'],
      });
      expect(baseRels.edges.map((e) => e.sourceName)).toContain('JwtAuth');

      expect(lore.inspectFile('src/main.cpp').imports.some((i) => i.targetFile === 'src/auth.cpp')).toBe(true);

      const trace = lore.trace({ from: { name: 'run' }, to: { name: 'validate_format' } });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.qualifiedName)).toEqual([
        'run',
        'handle_request',
        'JwtAuth.verify',
        'validate_format',
      ]);
    });
  });

  it('ingests a real scip-java Java index with interface implementation, overrides, visibility, and trace', async () => {
    await withGoldenIndex('java-demo', { files: 3, languages: ['java'] }, ({ lore }) => {
      expect(lore.inspectSymbol({ name: 'AuthProvider' }).symbol.kind).toBe('interface');
      expect(lore.inspectSymbol({ name: 'JwtAuth' }).symbol.kind).toBe('class');
      expect(lore.inspectSymbol({ name: 'JwtAuth.verify' }).symbol.isExported).toBe(true);
      expect(lore.inspectSymbol({ name: 'JwtAuth.validateFormat' }).symbol.isExported).toBe(false);

      const impls = lore.relations({
        symbol: { name: 'AuthProvider' },
        direction: 'incoming',
        kinds: ['implements'],
      });
      expect(impls.edges.map((e) => e.sourceName)).toContain('JwtAuth');

      const overrides = lore.relations({
        symbol: { name: 'AuthProvider.verify' },
        direction: 'incoming',
        kinds: ['overrides'],
      });
      expect(overrides.edges.map((e) => e.sourceName)).toContain('JwtAuth.verify');

      expect(
        lore.inspectFile('src/main/java/com/example/golden/Main.java').imports.some(
          (i) => i.targetFile === 'src/main/java/com/example/golden/JwtAuth.java',
        ),
      ).toBe(true);

      const trace = lore.trace({ from: { name: 'run' }, to: { name: 'validateFormat' } });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.qualifiedName)).toEqual([
        'Main.run',
        'Main.handleRequest',
        'JwtAuth.verify',
        'JwtAuth.validateFormat',
      ]);
    });
  });

  it('ingests a real scip-java Kotlin index with interface implementation, overrides, and cross-file trace', async () => {
    await withGoldenIndex('kotlin-demo', { files: 2, languages: ['kotlin'] }, ({ lore }) => {
      expect(lore.inspectSymbol({ name: 'AuthProvider' }).symbol.kind).toBe('interface');
      expect(lore.inspectSymbol({ name: 'JwtAuth', kind: 'class' }).symbol.kind).toBe('class');
      expect(lore.inspectSymbol({ name: 'run' }).symbol.isExported).toBe(true);
      expect(lore.inspectSymbol({ name: 'JwtAuth.validateFormat' }).symbol.isExported).toBe(false);

      const impls = lore.relations({
        symbol: { name: 'AuthProvider' },
        direction: 'incoming',
        kinds: ['implements'],
      });
      expect(impls.edges.map((e) => e.sourceName)).toContain('JwtAuth');

      expect(
        lore.inspectFile('src/main/kotlin/com/example/golden/Main.kt').imports.some(
          (i) => i.targetFile === 'src/main/kotlin/com/example/golden/Auth.kt',
        ),
      ).toBe(true);

      const trace = lore.trace({ from: { name: 'run' }, to: { name: 'validateFormat' } });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.qualifiedName)).toEqual([
        'run',
        'handleRequest',
        'JwtAuth.verify',
        'JwtAuth.validateFormat',
      ]);
    });
  });

  it('ingests a real scip-java Scala index with trait, class, overrides, and cross-file trace', async () => {
    await withGoldenIndex('scala-demo', { files: 2, languages: ['scala'] }, ({ lore }) => {
      expect(lore.inspectSymbol({ name: 'AuthProvider' }).symbol.kind).toBe('interface');
      expect(lore.inspectSymbol({ name: 'AuthProvider' }).symbol.isExported).toBe(true);
      expect(lore.inspectSymbol({ name: 'JwtAuth' }).symbol.kind).toBe('class');
      expect(lore.inspectSymbol({ name: 'JwtAuth.validateFormat' }).symbol.isExported).toBe(false);

      const overrides = lore.relations({
        symbol: { name: 'AuthProvider.verify' },
        direction: 'incoming',
        kinds: ['overrides'],
      });
      expect(overrides.edges.map((e) => e.sourceName)).toContain('JwtAuth.verify');

      expect(
        lore.inspectFile('src/main/scala/com/example/golden/Main.scala').imports.some(
          (i) => i.targetFile === 'src/main/scala/com/example/golden/Auth.scala',
        ),
      ).toBe(true);

      const trace = lore.trace({ from: { name: 'run' }, to: { name: 'validateFormat' } });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.qualifiedName)).toEqual([
        'Main.run',
        'Main.handleRequest',
        'JwtAuth.verify',
        'JwtAuth.validateFormat',
      ]);
    });
  });

  it('ingests a real scip-dotnet C# index with interface, implements/overrides, visibility, and trace', async () => {
    await withGoldenIndex('csharp-demo', { files: 2, languages: ['csharp'] }, ({ lore }) => {
      expect(lore.inspectSymbol({ name: 'IAuthProvider' }).symbol.kind).toBe('interface');
      expect(lore.inspectSymbol({ name: 'JwtAuth' }).symbol.kind).toBe('class');
      expect(lore.inspectSymbol({ name: 'JwtAuth.Verify' }).symbol.isExported).toBe(true);
      expect(lore.inspectSymbol({ name: 'JwtAuth.ValidateFormat' }).symbol.isExported).toBe(false);

      const impls = lore.relations({
        symbol: { name: 'IAuthProvider' },
        direction: 'incoming',
        kinds: ['implements'],
      });
      expect(impls.edges.map((e) => e.sourceName)).toContain('JwtAuth');

      const overrides = lore.relations({
        symbol: { name: 'IAuthProvider.Verify' },
        direction: 'incoming',
        kinds: ['overrides'],
      });
      expect(overrides.edges.map((e) => e.sourceName)).toContain('JwtAuth.Verify');

      expect(lore.inspectFile('Entry.cs').imports.some((i) => i.targetFile === 'Auth.cs')).toBe(true);

      const trace = lore.trace({ from: { name: 'Run' }, to: { name: 'ValidateFormat' } });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.qualifiedName)).toEqual([
        'Entry.Run',
        'Entry.HandleRequest',
        'JwtAuth.Verify',
        'JwtAuth.ValidateFormat',
      ]);
    });
  });

  it('ingests a real scip-ruby index with require_relative imports, do..end span recovery, and trace', async () => {
    await withGoldenIndex('ruby-demo', { files: 2, languages: ['ruby'] }, ({ lore }) => {
      expect(lore.inspectSymbol({ name: 'JwtAuth' }).symbol.kind).toBe('class');

      const verify = lore.inspectSymbol({ name: 'verify' }, { includeSource: true });
      expect(verify.symbol.startLine).toBe(2);
      expect(verify.symbol.endLine).toBe(8);
      expect(verify.source?.content).toContain('validate_format(token)');

      expect(lore.inspectFile('main.rb').imports.some((i) => i.targetFile === 'auth.rb')).toBe(true);

      const trace = lore.trace({ from: { name: 'run' }, to: { name: 'validate_format' } });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.name)).toEqual([
        'run',
        'handle_request',
        'verify',
        'validate_format',
      ]);
    });
  });

  it('ingests a real scip-php index with PSR-4 namespaces, visibility, imports, and trace', async () => {
    await withGoldenIndex('php-demo', { files: 3, languages: ['php'] }, ({ lore }) => {
      expect(lore.inspectSymbol({ name: 'AuthProvider' }).symbol.kind).toBe('interface');
      expect(lore.inspectSymbol({ name: 'JwtAuth' }).symbol.kind).toBe('class');
      expect(lore.inspectSymbol({ name: 'JwtAuth.verify' }).symbol.isExported).toBe(true);
      expect(lore.inspectSymbol({ name: 'JwtAuth.validateFormat' }).symbol.isExported).toBe(false);

      expect(lore.inspectFile('src/Main.php').imports.some((i) => i.targetFile === 'src/JwtAuth.php')).toBe(true);

      const trace = lore.trace({ from: { name: 'run' }, to: { name: 'validateFormat' } });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.qualifiedName)).toEqual([
        'Main.run',
        'Main.handleRequest',
        'JwtAuth.verify',
        'JwtAuth.validateFormat',
      ]);
    });
  });

  it('ingests a real scip-dart index with inheritance, overrides, imports, and cross-file trace', async () => {
    await withGoldenIndex('dart-demo', { files: 2, languages: ['dart'] }, ({ summary, lore }) => {
      expect(summary.symbols).toBeGreaterThanOrEqual(6);
      expect(summary.imports).toBeGreaterThanOrEqual(1);

      const authProvider = lore.inspectSymbol({ name: 'AuthProvider' });
      expect(authProvider.symbol.kind).toBe('class');
      expect(authProvider.symbol.isExported).toBe(true);

      const jwt = lore.inspectSymbol({ name: 'JwtAuth' }, { includeSource: true });
      expect(jwt.symbol.kind).toBe('class');
      expect(jwt.symbol.filePath).toBe('lib/auth.dart');
      expect(jwt.symbol.isExported).toBe(true);
      expect(jwt.symbol.endLine).toBeGreaterThan(jwt.symbol.startLine);
      expect(jwt.children.map((c) => c.name)).toContain('verify');
      expect(jwt.source?.content).toContain('class JwtAuth implements AuthProvider');

      const baseRels = lore.relations({
        symbol: { name: 'AuthProvider' },
        direction: 'incoming',
        kinds: ['extends', 'implements'],
      });
      expect(baseRels.edges.map((e) => e.sourceName)).toContain('JwtAuth');

      const overrides = lore.relations({
        symbol: { name: 'AuthProvider.verify' },
        direction: 'incoming',
        kinds: ['overrides'],
      });
      expect(overrides.edges.map((e) => e.sourceName)).toContain('JwtAuth.verify');

      expect(lore.inspectFile('lib/main.dart').imports.some((i) => i.targetFile === 'lib/auth.dart')).toBe(true);

      const trace = lore.trace({ from: { name: 'run' }, to: { name: 'JwtAuth.verify' } });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.qualifiedName)).toEqual([
        'run',
        'handleRequest',
        'JwtAuth.verify',
      ]);
    });
  });

  it('ingests a real scip_ada Ada index with .adb over .ads priority, visibility, span recovery, and cross-file trace', async () => {
    await withGoldenIndex('ada-demo', { files: 3, languages: ['ada'] }, ({ summary, lore }) => {
      expect(summary.symbols).toBeGreaterThanOrEqual(8);
      expect(summary.imports).toBeGreaterThanOrEqual(2);

      const verify = lore.inspectSymbol({ name: 'Verify' }, { includeSource: true });
      expect(verify.symbol.kind).toBe('function');
      expect(verify.symbol.filePath).toBe('src/auth.adb');
      expect(verify.symbol.isExported).toBe(true);
      expect(verify.symbol.startLine).toBe(7);
      expect(verify.symbol.endLine).toBe(13);
      expect(verify.symbol.signature).toContain('function Verify');
      expect(verify.source?.content).toContain('Validate_Format (Token, Config.Min_Length)');

      // Public spec declaration in .ads is preserved as an incoming reference edge
      const incomingVerify = lore.relations({ symbol: { name: 'Verify' }, direction: 'incoming' });
      expect(incomingVerify.edges.some((e) => e.sourceFile === 'src/auth.ads')).toBe(true);

      // Private body-only helper and private-section spec constant are not exported
      const validate = lore.inspectSymbol({ name: 'Validate_Format' });
      expect(validate.symbol.filePath).toBe('src/auth.adb');
      expect(validate.symbol.isExported).toBe(false);
      expect(validate.symbol.endLine).toBeGreaterThan(validate.symbol.startLine);

      expect(lore.inspectSymbol({ name: 'Internal_Salt' }).symbol.isExported).toBe(false);

      const cfg = lore.inspectSymbol({ name: 'Auth_Config' });
      expect(cfg.symbol.kind).toBe('struct');
      expect(cfg.symbol.filePath).toBe('src/auth.ads');
      expect(cfg.symbol.isExported).toBe(true);
      expect(cfg.symbol.endLine).toBeGreaterThan(cfg.symbol.startLine);
      expect(cfg.children.map((c) => c.name)).toContain('Min_Length');

      expect(lore.inspectSymbol({ name: 'Token_Status' }).symbol.kind).toBe('enum');
      expect(lore.inspectFile('src/main.adb').imports.some((i) => i.targetFile === 'src/auth.adb')).toBe(true);

      const trace = lore.trace({ from: { name: 'Main' }, to: { name: 'Validate_Format' } });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.qualifiedName)).toEqual([
        'Main',
        'Verify',
        'Validate_Format',
      ]);
    });
  });

  it('ingests a real scip-erlang Erlang index with -export/-export_type visibility, .hrl imports, and cross-file trace', async () => {
    await withGoldenIndex('erlang-demo', { files: 3, languages: ['erlang'] }, ({ summary, lore }) => {
      expect(summary.symbols).toBeGreaterThanOrEqual(8);
      expect(summary.imports).toBeGreaterThanOrEqual(2);

      const verify = lore.inspectSymbol({ name: 'verify' }, { includeSource: true });
      expect(verify.symbol.kind).toBe('function');
      expect(verify.symbol.filePath).toBe('src/auth.erl');
      expect(verify.symbol.isExported).toBe(true);
      expect(verify.symbol.endLine).toBeGreaterThan(verify.symbol.startLine);
      expect(verify.symbol.signature).toContain('-spec verify');
      expect(verify.source?.content).toContain('validate_format(Token, MinLen)');

      const validate = lore.inspectSymbol({ name: 'validate_format' });
      expect(validate.symbol.filePath).toBe('src/auth.erl');
      expect(validate.symbol.isExported).toBe(false);
      expect(validate.symbol.startLine).toBe(20);
      expect(validate.symbol.endLine).toBe(23);

      expect(lore.inspectSymbol({ name: 'token' }).symbol.isExported).toBe(true);
      expect(lore.inspectSymbol({ name: 'MIN_TOKEN_LEN' }).symbol.kind).toBe('macro');
      expect(lore.inspectSymbol({ name: 'MIN_TOKEN_LEN' }).symbol.isExported).toBe(true);

      const cfg = lore.inspectSymbol({ name: 'auth_config' });
      expect(cfg.symbol.kind).toBe('struct');
      expect(cfg.symbol.filePath).toBe('include/auth.hrl');
      expect(cfg.symbol.isExported).toBe(true);
      expect(cfg.children.map((c) => c.name)).toContain('min_length');

      expect(lore.inspectFile('src/auth.erl').imports.some((i) => i.targetFile === 'include/auth.hrl')).toBe(true);
      expect(lore.inspectFile('src/main.erl').imports.some((i) => i.targetFile === 'src/auth.erl')).toBe(true);
      expect(lore.inspectFile('src/main.erl').imports.some((i) => i.targetFile === 'include/auth.hrl')).toBe(true);

      const trace = lore.trace({ from: { name: 'run' }, to: { name: 'validate_format' } });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.qualifiedName)).toEqual([
        'run',
        'handle_request',
        'verify',
        'validate_format',
      ]);
    });
  });

  it('rebases and merges multiple real SCIP indexes in a polyglot workspace (TypeScript + Go)', async () => {
    await withGoldenIndex('polyglot-demo', { files: 2, languages: ['go', 'typescript'] }, ({ summary, lore }) => {
      expect(summary.units.map((u) => [u.id, u.status])).toEqual([
        ['go:go', 'indexed'],
        ['js-ts:ts', 'indexed'],
      ]);

      const tsTrace = lore.trace({ from: { name: 'buildPayload' }, to: { name: 'formatHeader' } });
      expect(tsTrace.found).toBe(true);
      expect(tsTrace.steps.map((s) => s.symbol.qualifiedName)).toEqual(['buildPayload', 'formatHeader']);

      const goTrace = lore.trace({ from: { name: 'Serve' }, to: { name: 'checkToken' } });
      expect(goTrace.found).toBe(true);
      expect(goTrace.steps.map((s) => s.symbol.qualifiedName)).toEqual(['Serve', 'checkToken']);
    });
  });

  it.each(FIXTURE_NAMES)(
    'produces deterministic symbol IDs, edges, and imports across repeated runs for %s',
    async (name) => {
      const { fixtureDir, scipFiles } = fixturePaths(name);
      await assertDeterministicReindex(
        {
          rootDir: fixtureDir,
          scipFiles,
          runIndexers: false,
        },
        makeTmpDir(),
      );
    },
  );
});
