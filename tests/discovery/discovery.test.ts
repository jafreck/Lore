import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { detectLanguage, getEcosystem, getLanguageDescriptor, resolveLanguage } from '../../src/discovery/languages.js';
import { discoverUnits, findCompilationDatabase } from '../../src/discovery/units.js';
import { walkWorkspace, walkWorkspaceStream, type DiscoveredFile } from '../../src/discovery/walker.js';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(join(tmpdir(), 'lore-disc-test-'));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, entries: Record<string, string | Buffer>): void {
  for (const [rel, content] of Object.entries(entries)) {
    const full = join(root, rel);
    fs.mkdirSync(join(full, '..'), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('discovery/languages', () => {
  it('detects languages from extensions and normalizes SCIP language aliases', () => {
    expect(detectLanguage('src/app.ts')).toBe('typescript');
    expect(detectLanguage('src/main.CPP')).toBe('cpp');
    expect(detectLanguage('README')).toBeNull();
    expect(detectLanguage('notes.txt')).toBeNull();

    expect(resolveLanguage('TypeScript', 'a.ts')).toBe('typescript');
    expect(resolveLanguage('c++', 'a.cc')).toBe('cpp');
    expect(resolveLanguage('golang', 'main.go')).toBe('go');
    expect(resolveLanguage('unknown-lang', 'mod.rs')).toBe('rust');
    expect(resolveLanguage('', 'script.py')).toBe('python');

    expect(getEcosystem('typescript')).toBe('js-ts');
    expect(getEcosystem('unknown')).toBe('unknown');
    expect(getLanguageDescriptor('rust')?.ecosystem).toBe('rust');
  });
});

describe('discovery/walker', () => {
  it('walks source files, respects nested .gitignore with negation, and skips binaries/escapes', () => {
    const root = makeTmpDir();
    const outside = makeTmpDir();
    writeFiles(outside, { 'secret.ts': 'export const secret = 1;\n' });
    writeFiles(root, {
      '.gitignore': 'ignored_dir/\n*.gen.ts\n!keep.gen.ts\n/root-only.ts\n[Bb]uild/\n*.py[cod]\n',
      'root-only.ts': 'export const r = 1;\n',
      'sub/root-only.ts': 'export const s = 2;\n',
      'src/index.ts': 'export function main() {}\n',
      'src/skip.gen.ts': 'export const x = 1;\n',
      'src/keep.gen.ts': 'export const y = 2;\n',
      'src/.gitignore': 'local-ignore.ts\n',
      'src/local-ignore.ts': 'export const z = 3;\n',
      'ignored_dir/a.ts': 'export const a = 1;\n',
      'Build/out.ts': 'export const b = 1;\n',
      'build/out.ts': 'export const b2 = 1;\n',
      '..dotdot.ts': 'export const dd = 1;\n',
      'node_modules/pkg/index.js': 'module.exports = 1;\n',
      'src/binary.ts': Buffer.from([0x61, 0x00, 0x62]),
      'src/huge.ts': 'x'.repeat(200),
      'src/README.md': '# doc\n',
      'pkg/generated/auto.ts': 'export const g = 1;\n',
    });
    fs.symlinkSync(join(outside, 'secret.ts'), join(root, 'src/escape.ts'));
    fs.symlinkSync(join(root, 'src/index.ts'), join(root, 'src/index-link.ts'));

    const res = walkWorkspace(root, { maxFileBytes: 100, exclude: ['**/generated/**'] });
    const paths = res.files.map((f) => f.path);
    expect(paths).toEqual(['..dotdot.ts', 'src/index.ts', 'src/keep.gen.ts', 'sub/root-only.ts']);
    expect(res.files[0]!.lineCount).toBe(1);
    expect(res.files[0]!.hash).toHaveLength(64);
    expect(res.files[0]!.mtimeMs).toBeGreaterThan(0);

    // Opt-out of .gitignore + explicit caller exclude
    const noGi = walkWorkspace(root, { respectGitignore: false, exclude: ['**/local-ignore.ts'], maxFileBytes: 100 });
    const noGiPaths = noGi.files.map((f) => f.path);
    expect(noGiPaths).toContain('root-only.ts');
    expect(noGiPaths).toContain('ignored_dir/a.ts');
    expect(noGiPaths).toContain('src/skip.gen.ts');
    expect(noGiPaths).not.toContain('src/local-ignore.ts');
  });

  it('streams full DiscoveredFile snapshots while returning metadata without source sorted deterministically', () => {
    const root = makeTmpDir();
    writeFiles(root, {
      'z/last.ts': 'export const z = 1;\n',
      'a/first.py': 'x = 1\ny = 2\n',
      'm/middle.rs': 'pub fn m() {}\n',
    });

    const streamed: DiscoveredFile[] = [];
    const streamRes = walkWorkspaceStream(root, {}, (file) => {
      streamed.push(file);
    });
    const batchRes = walkWorkspace(root);

    expect(streamRes.canonicalRoot).toBe(batchRes.canonicalRoot);
    expect(streamRes.files.map((f) => f.path)).toEqual(['a/first.py', 'm/middle.rs', 'z/last.ts']);
    expect(streamed).toHaveLength(3);

    const streamedByPath = new Map(streamed.map((f) => [f.path, f]));
    for (const meta of streamRes.files) {
      expect('source' in meta).toBe(false);
      const full = streamedByPath.get(meta.path)!;
      expect(typeof full.source).toBe('string');
      expect(full.source.length).toBeGreaterThan(0);
      const { source: _source, ...expectedMeta } = full;
      expect(meta).toEqual(expectedMeta);
    }

    expect(streamRes.files).toEqual(
      batchRes.files.map(({ source: _source, ...meta }) => meta),
    );
  });
});

describe('discovery/units', () => {
  it('groups polyglot monorepo files into workspace-aware manifest units', () => {
    const root = makeTmpDir();
    writeFiles(root, {
      'packages/web/tsconfig.json': '{}',
      'packages/web/src/app.ts': 'export const a = 1;\n',
      'services/ml/pyproject.toml': '[project]\nname = "ml"\n',
      'services/ml/train.py': 'def train(): pass\n',
      'rust-ws/Cargo.toml': '[workspace]\nmembers = ["crates/core"]\n',
      'rust-ws/crates/core/Cargo.toml': '[package]\nname = "core"\n',
      'rust-ws/crates/core/src/lib.rs': 'pub fn hi() {}\n',
      'jvm-ws/settings.gradle.kts': 'rootProject.name = "jvm"\n',
      'jvm-ws/sub/build.gradle.kts': '',
      'jvm-ws/sub/App.java': 'class App {}\n',
      'native/CMakeLists.txt': 'project(native)\n',
      'native/build/compile_commands.json': '[]',
      'native/src/lib.c': 'int f() { return 1; }\n',
      'dotnet/App.csproj': '<Project />',
      'dotnet/Program.cs': 'class Program {}\n',
      'scripts/deploy.sh': 'echo hi\n',
    });

    const { canonicalRoot, files } = walkWorkspace(root);
    const { units, fileToUnitId } = discoverUnits(canonicalRoot, files);
    const byId = new Map(units.map((u) => [u.id, u]));

    expect(byId.get('js-ts:packages/web')?.manifestPath).toBe('packages/web/tsconfig.json');
    expect(byId.get('js-ts:packages/web')?.manifestHash).toHaveLength(64);
    expect(byId.get('python:services/ml')?.manifestPath).toBe('services/ml/pyproject.toml');
    expect(byId.get('rust:rust-ws')?.manifestPath).toBe('rust-ws/Cargo.toml');
    expect(byId.get('jvm:jvm-ws')?.manifestPath).toBe('jvm-ws/settings.gradle.kts');
    expect(byId.get('c-family:native')?.manifestPath).toBe('native/build/compile_commands.json');
    expect(byId.get('dotnet:dotnet')?.manifestPath).toBe('dotnet/App.csproj');
    expect(byId.get('bash:.')?.manifestPath).toBeNull();
    expect(byId.get('bash:.')?.manifestHash).toBeNull();
    expect(fileToUnitId.get('rust-ws/crates/core/src/lib.rs')).toBe('rust:rust-ws');

    expect(findCompilationDatabase(join(canonicalRoot, 'native'))).toBe(
      join(canonicalRoot, 'native', 'build', 'compile_commands.json'),
    );
    expect(findCompilationDatabase(join(canonicalRoot, 'packages/web'))).toBeNull();
  });
});
