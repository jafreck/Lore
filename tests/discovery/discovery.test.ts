import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LANGUAGES,
  detectLanguage,
  detectLanguages,
  getEcosystem,
  normalizeAllowedLanguages,
  resolveLanguage,
} from '../../src/discovery/languages.js';
import { discoverUnits, findCompilationDatabase } from '../../src/discovery/units.js';
import { readSourceSnapshot, walkWorkspace, walkWorkspacePaths } from '../../src/discovery/walker.js';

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
    expect(detectLanguage('src/main.c')).toBe('c');
    expect(detectLanguage('src/main.C')).toBe('cpp');
    expect(detectLanguage('include/angle.h')).toBe('c');
    expect(detectLanguage('include/angle.H')).toBe('c');
    expect(detectLanguage('include/angle.h', new Set(['cpp']))).toBe('cpp');
    expect(detectLanguage('include/angle.h', new Set(['objc']))).toBe('objc');
    expect(detectLanguage('include/angle.h', new Set(['rust']))).toBeNull();
    expect(detectLanguage('include/inline.inl')).toBe('cpp');
    expect(detectLanguage('include/detail.ipp')).toBe('cpp');
    expect(detectLanguages('include/angle.h')).toEqual(['c', 'cpp', 'objc']);
    expect(detectLanguages('README')).toEqual([]);
    expect(detectLanguage('README')).toBeNull();
    expect(detectLanguage('notes.txt')).toBeNull();

    expect(resolveLanguage('TypeScript', 'a.ts')).toBe('typescript');
    expect(resolveLanguage('c++', 'a.cc')).toBe('cpp');
    expect(resolveLanguage('golang', 'main.go')).toBe('go');
    expect(resolveLanguage('unknown-lang', 'mod.rs')).toBe('rust');
    expect(resolveLanguage('', 'script.py')).toBe('python');
    expect(resolveLanguage('', 'include/generated.h', new Set(['cpp']))).toBe('cpp');
    expect(resolveLanguage('c', 'include/generated.h', new Set(['cpp']))).toBe('cpp');
    expect(resolveLanguage('c++', 'include/generated.h', new Set(['c', 'cpp']))).toBe('cpp');
    expect(resolveLanguage('c', 'src/legacy.c', new Set(['cpp']))).toBeNull();
    expect(normalizeAllowedLanguages()).toBeNull();
    expect(normalizeAllowedLanguages(['', '  '])).toBeNull();
    expect([...(normalizeAllowedLanguages(['CPP', ' objc ']) ?? [])]).toEqual(['cpp', 'objc']);

    expect(getEcosystem('typescript')).toBe('js-ts');
    expect(getEcosystem('unknown')).toBe('unknown');
    expect(LANGUAGES.find((l) => l.id === 'rust')?.ecosystem).toBe('rust');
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

  it('walkWorkspacePaths collects lightweight metadata without reading file contents and matches walkWorkspace with readSourceSnapshot', () => {
    const root = makeTmpDir();
    writeFiles(root, {
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\nexport const c = 3;\n',
      'src/binary.ts': Buffer.from([0x61, 0x00, 0x62]),
      'src/huge.ts': 'x'.repeat(200),
      'src/notes.txt': 'ignored non-code\n',
    });

    const pathRes = walkWorkspacePaths(root, { maxFileBytes: 100 });
    // Lightweight walk filters huge.ts by stat.size, does not read file bodies, and keeps binary.ts until snapshot read
    expect(pathRes.files.map((f) => f.path)).toEqual(['src/a.ts', 'src/b.ts', 'src/binary.ts']);
    for (const meta of pathRes.files) {
      expect('source' in meta).toBe(false);
      expect('hash' in meta).toBe(false);
      expect('lineCount' in meta).toBe(false);
      expect(meta.mtimeMs).toBeGreaterThan(0);
      expect(meta.sizeBytes).toBeGreaterThan(0);
    }

    const snapshots = pathRes.files
      .map((f) => readSourceSnapshot(f, 100))
      .filter((s) => s !== null);
    const fullRes = walkWorkspace(root, { maxFileBytes: 100 });
    expect(snapshots).toEqual(fullRes.files);

    // readSourceSnapshot skips files that exceed maxFileBytes at read time or vanish on disk
    const bMeta = pathRes.files.find((f) => f.path === 'src/b.ts')!;
    expect(readSourceSnapshot(bMeta, 5)).toBeNull();
    expect(readSourceSnapshot({ ...bMeta, absolutePath: join(root, 'src/missing.ts') })).toBeNull();
  });

  it('filters files and isExcluded() by include globs and languages', () => {
    const root = makeTmpDir();
    writeFiles(root, {
      'core/src/App.java': 'class App {}\n',
      'core/src/Helper.scala': 'object Helper {}\n',
      'core/test/AppTest.java': 'class AppTest {}\n',
      'tools/build.py': 'def run(): pass\n',
      'scripts/helper.ts': 'export const x = 1;\n',
      'Root.java': 'class Root {}\n',
    });

    // include glob + exclude precedence
    const subTree = walkWorkspacePaths(root, {
      include: ['core/**'],
      exclude: ['**/test/**'],
    });
    expect(subTree.files.map((f) => f.path)).toEqual(['core/src/App.java', 'core/src/Helper.scala']);
    expect(subTree.isExcluded('core/src/App.java')).toBe(false);
    expect(subTree.isExcluded('core/test/AppTest.java')).toBe(true);
    expect(subTree.isExcluded('tools/build.py')).toBe(true);

    // trailing-slash directory include and root-anchored include
    const dirSlash = walkWorkspacePaths(root, { include: ['./core/'] });
    expect(dirSlash.files.map((f) => f.path)).toEqual([
      'core/src/App.java',
      'core/src/Helper.scala',
      'core/test/AppTest.java',
    ]);
    const rootAnchored = walkWorkspacePaths(root, { include: ['/*.java'] });
    expect(rootAnchored.files.map((f) => f.path)).toEqual(['Root.java']);

    // unanchored extension glob
    const anyJava = walkWorkspacePaths(root, { include: ['*.java'] });
    expect(anyJava.files.map((f) => f.path)).toEqual(['Root.java', 'core/src/App.java', 'core/test/AppTest.java']);

    // languages filter (case-insensitive)
    const jvmOnly = walkWorkspacePaths(root, { languages: ['Java', 'scala'] });
    expect(jvmOnly.files.map((f) => f.path)).toEqual([
      'Root.java',
      'core/src/App.java',
      'core/src/Helper.scala',
      'core/test/AppTest.java',
    ]);
    expect(jvmOnly.isExcluded('core/src/App.java')).toBe(false);
    expect(jvmOnly.isExcluded('tools/build.py')).toBe(true);
    expect(jvmOnly.isExcluded('README.md')).toBe(true);

    // combined include + languages
    const combined = walkWorkspacePaths(root, {
      include: ['core/src/**'],
      languages: ['java'],
    });
    expect(combined.files.map((f) => f.path)).toEqual(['core/src/App.java']);
    expect(combined.isExcluded('core/src/Helper.scala')).toBe(true);
  });

  it('includes shared .h headers and C++ inline headers when filtering by c, cpp, or objc', () => {
    const root = makeTmpDir();
    writeFiles(root, {
      'CMakeLists.txt': 'project(demo)\n',
      'include/api.h': 'int f(void);\n',
      'include/inline.inl': 'inline int g() { return 1; }\n',
      'include/detail.ipp': 'template <typename T> T id(T x) { return x; }\n',
      'src/impl.cpp': '#include "api.h"\nint f() { return 0; }\n',
      'src/legacy.c': 'int c_only(void) { return 0; }\n',
      'src/bridge.m': '#import "api.h"\n',
    });

    const cppOnly = walkWorkspacePaths(root, { languages: ['cpp'] });
    expect(cppOnly.files.map((f) => [f.path, f.language])).toEqual([
      ['include/api.h', 'cpp'],
      ['include/detail.ipp', 'cpp'],
      ['include/inline.inl', 'cpp'],
      ['src/impl.cpp', 'cpp'],
    ]);
    expect(cppOnly.isExcluded('include/api.h')).toBe(false);
    expect(cppOnly.isExcluded('include/inline.inl')).toBe(false);
    expect(cppOnly.isExcluded('include/detail.ipp')).toBe(false);
    expect(cppOnly.isExcluded('src/legacy.c')).toBe(true);
    const cppUnits = discoverUnits(cppOnly.canonicalRoot, cppOnly.files);
    expect(cppUnits.units.map((u) => u.languages)).toEqual([['cpp']]);

    const cOnly = walkWorkspacePaths(root, { languages: ['c'] });
    expect(cOnly.files.map((f) => [f.path, f.language])).toEqual([
      ['include/api.h', 'c'],
      ['src/legacy.c', 'c'],
    ]);
    expect(cOnly.isExcluded('include/api.h')).toBe(false);
    expect(cOnly.isExcluded('src/legacy.c')).toBe(false);
    expect(cOnly.isExcluded('src/impl.cpp')).toBe(true);

    const objcOnly = walkWorkspacePaths(root, { languages: ['objc'] });
    expect(objcOnly.files.map((f) => [f.path, f.language])).toEqual([
      ['include/api.h', 'objc'],
      ['src/bridge.m', 'objc'],
    ]);
    expect(objcOnly.isExcluded('include/api.h')).toBe(false);
    expect(objcOnly.isExcluded('src/legacy.c')).toBe(true);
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
