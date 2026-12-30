import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { discoverUnits, findCompilationDatabase } from '../../src/discovery/units.js';
import { walkWorkspacePaths } from '../../src/discovery/walker.js';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(join(tmpdir(), 'lore-layout-test-'));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, entries: Record<string, string>): void {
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

describe('real-world workspace layout discovery', () => {
  it('discovers npm/pnpm workspace monorepo units with root and nested tsconfig.json / package.json', () => {
    const root = makeTmpDir();
    writeFiles(root, {
      'package.json': JSON.stringify({ name: 'monorepo-root', private: true, workspaces: ['packages/*', 'apps/*'] }),
      'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n  - "apps/*"\n',
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
      'scripts/release.ts': 'export function release() {}\n',
      'packages/core/package.json': JSON.stringify({ name: '@repo/core', version: '1.0.0' }),
      'packages/core/tsconfig.json': JSON.stringify({ extends: '../../tsconfig.json' }),
      'packages/core/src/index.ts': 'export const core = 1;\n',
      'packages/core/src/util.ts': 'export const util = 2;\n',
      'packages/cli/package.json': JSON.stringify({ name: '@repo/cli', version: '1.0.0' }),
      'packages/cli/bin/cli.mjs': 'export function main() {}\n',
      'apps/web/package.json': JSON.stringify({ name: '@repo/web', version: '1.0.0' }),
      'apps/web/tsconfig.json': JSON.stringify({ compilerOptions: { jsx: 'react-jsx' } }),
      'apps/web/src/App.tsx': 'export function App() { return null; }\n',
      'apps/web/.next/types/generated.ts': 'export const ignored = true;\n',
      'node_modules/left-pad/index.js': 'module.exports = function() {};\n',
      '.turbo/cache/cached.js': 'export const cached = 1;\n',
    });

    const walk = walkWorkspacePaths(root);
    expect(walk.files.map((f) => f.path)).toEqual([
      'apps/web/src/App.tsx',
      'packages/cli/bin/cli.mjs',
      'packages/core/src/index.ts',
      'packages/core/src/util.ts',
      'scripts/release.ts',
    ]);

    const { units, fileToUnitId } = discoverUnits(walk.canonicalRoot, walk.files);
    const byId = new Map(units.map((u) => [u.id, u]));

    expect(units.map((u) => u.id)).toEqual([
      'js-ts:.',
      'js-ts:apps/web',
      'js-ts:packages/cli',
      'js-ts:packages/core',
    ]);

    expect(byId.get('js-ts:.')?.manifestPath).toBe('tsconfig.json');
    expect(byId.get('js-ts:packages/core')?.manifestPath).toBe('packages/core/tsconfig.json');
    expect(byId.get('js-ts:packages/core')?.files).toEqual([
      'packages/core/src/index.ts',
      'packages/core/src/util.ts',
    ]);
    // JS package without tsconfig.json anchors to its nearest package.json (not root tsconfig.json)
    expect(byId.get('js-ts:packages/cli')?.manifestPath).toBe('packages/cli/package.json');
    expect(byId.get('js-ts:packages/cli')?.languages).toEqual(['javascript']);
    expect(byId.get('js-ts:apps/web')?.manifestPath).toBe('apps/web/tsconfig.json');
    expect(fileToUnitId.get('scripts/release.ts')).toBe('js-ts:.');
  });

  it('consolidates multi-crate Cargo [workspace] roots while keeping independent standalone crates separate', () => {
    const root = makeTmpDir();
    writeFiles(root, {
      '.gitignore': 'target/\n',
      'workspace-a/Cargo.toml': '[workspace]\nmembers = ["crates/core", "crates/cli"]\nresolver = "2"\n',
      'workspace-a/crates/core/Cargo.toml': '[package]\nname = "core"\nversion = "0.1.0"\n',
      'workspace-a/crates/core/src/lib.rs': 'pub fn core() {}\n',
      'workspace-a/crates/cli/Cargo.toml': '[package]\nname = "cli"\nversion = "0.1.0"\n',
      'workspace-a/crates/cli/src/main.rs': 'fn main() {}\n',
      'workspace-a/target/debug/build/out.rs': 'pub fn generated() {}\n',
      'workspace-b/Cargo.toml': '[workspace.dependencies]\nserde = "1"\n',
      'workspace-b/sub/Cargo.toml': '[package]\nname = "sub"\nversion = "0.1.0"\n',
      'workspace-b/sub/src/lib.rs': 'pub fn sub() {}\n',
      'standalone-one/Cargo.toml': '[package]\nname = "one"\nversion = "0.1.0"\n',
      'standalone-one/src/lib.rs': 'pub fn one() {}\n',
      'standalone-two/Cargo.toml': '[package]\nname = "two"\nversion = "0.1.0"\n',
      'standalone-two/src/lib.rs': 'pub fn two() {}\n',
    });

    const walk = walkWorkspacePaths(root);
    expect(walk.files.map((f) => f.path)).not.toContain('workspace-a/target/debug/build/out.rs');

    const { units, fileToUnitId } = discoverUnits(walk.canonicalRoot, walk.files);
    const byId = new Map(units.map((u) => [u.id, u]));

    expect(units.map((u) => u.id)).toEqual([
      'rust:standalone-one',
      'rust:standalone-two',
      'rust:workspace-a',
      'rust:workspace-b',
    ]);
    expect(byId.get('rust:workspace-a')?.manifestPath).toBe('workspace-a/Cargo.toml');
    expect(byId.get('rust:workspace-a')?.files).toEqual([
      'workspace-a/crates/cli/src/main.rs',
      'workspace-a/crates/core/src/lib.rs',
    ]);
    expect(fileToUnitId.get('workspace-a/crates/core/src/lib.rs')).toBe('rust:workspace-a');
    expect(fileToUnitId.get('workspace-b/sub/src/lib.rs')).toBe('rust:workspace-b');
    expect(byId.get('rust:standalone-one')?.manifestPath).toBe('standalone-one/Cargo.toml');
    expect(byId.get('rust:standalone-two')?.manifestPath).toBe('standalone-two/Cargo.toml');
  });

  it('consolidates multi-module Maven (<modules>) roots but separates independent nested pom.xml projects', () => {
    const root = makeTmpDir();
    writeFiles(root, {
      // Multi-module Maven aggregator
      'platform/pom.xml': [
        '<project>',
        '  <modules>',
        '    <module>api</module>',
        '    <module>impl</module>',
        '  </modules>',
        '</project>',
      ].join('\n'),
      'platform/api/pom.xml': '<project><artifactId>api</artifactId></project>\n',
      'platform/api/src/main/java/Api.java': 'public interface Api {}\n',
      'platform/impl/pom.xml': '<project><artifactId>impl</artifactId></project>\n',
      'platform/impl/src/main/java/Impl.java': 'public class Impl implements Api {}\n',
      // Independent Maven projects under a plain parent directory (no <modules>)
      'services/pom.xml': '<project><artifactId>services-bom</artifactId></project>\n',
      'services/billing/pom.xml': '<project><artifactId>billing</artifactId></project>\n',
      'services/billing/src/main/java/Billing.java': 'public class Billing {}\n',
      'services/auth/pom.xml': '<project><artifactId>auth</artifactId></project>\n',
      'services/auth/src/main/java/Auth.java': 'public class Auth {}\n',
    });

    const walk = walkWorkspacePaths(root);
    const { units, fileToUnitId } = discoverUnits(walk.canonicalRoot, walk.files);
    const byId = new Map(units.map((u) => [u.id, u]));

    expect(units.map((u) => u.id)).toEqual([
      'jvm:platform',
      'jvm:services/auth',
      'jvm:services/billing',
    ]);
    expect(byId.get('jvm:platform')?.manifestPath).toBe('platform/pom.xml');
    expect(byId.get('jvm:platform')?.files).toEqual([
      'platform/api/src/main/java/Api.java',
      'platform/impl/src/main/java/Impl.java',
    ]);
    expect(fileToUnitId.get('platform/api/src/main/java/Api.java')).toBe('jvm:platform');
    expect(fileToUnitId.get('platform/impl/src/main/java/Impl.java')).toBe('jvm:platform');

    expect(byId.get('jvm:services/billing')?.manifestPath).toBe('services/billing/pom.xml');
    expect(byId.get('jvm:services/auth')?.manifestPath).toBe('services/auth/pom.xml');
  });

  it('consolidates Gradle multi-project builds via settings.gradle.kts and settings.gradle across JVM languages', () => {
    const root = makeTmpDir();
    writeFiles(root, {
      'kts-repo/settings.gradle.kts': 'rootProject.name = "kts-repo"\ninclude(":core", ":app")\n',
      'kts-repo/core/build.gradle.kts': 'plugins { java }\n',
      'kts-repo/core/src/main/java/Core.java': 'public class Core {}\n',
      'kts-repo/app/build.gradle.kts': 'plugins { kotlin("jvm") }\n',
      'kts-repo/app/src/main/kotlin/App.kt': 'fun main() {}\n',
      'groovy-repo/settings.gradle': 'rootProject.name = "groovy-repo"\ninclude ":lib"\n',
      'groovy-repo/lib/build.gradle': 'plugins { id "scala" }\n',
      'groovy-repo/lib/src/main/scala/Lib.scala': 'object Lib\n',
    });

    const walk = walkWorkspacePaths(root);
    const { units } = discoverUnits(walk.canonicalRoot, walk.files);
    const byId = new Map(units.map((u) => [u.id, u]));

    expect(units.map((u) => u.id)).toEqual(['jvm:groovy-repo', 'jvm:kts-repo']);
    expect(byId.get('jvm:kts-repo')?.manifestPath).toBe('kts-repo/settings.gradle.kts');
    expect(byId.get('jvm:kts-repo')?.languages).toEqual(['java', 'kotlin']);
    expect(byId.get('jvm:kts-repo')?.files).toContain('kts-repo/core/src/main/java/Core.java');
    expect(byId.get('jvm:kts-repo')?.files).toContain('kts-repo/app/src/main/kotlin/App.kt');

    expect(byId.get('jvm:groovy-repo')?.manifestPath).toBe('groovy-repo/settings.gradle');
    expect(byId.get('jvm:groovy-repo')?.languages).toEqual(['scala']);
  });

  it('discovers CMake and Meson out-of-tree compile_commands.json (build/ and builddir/) and CMake fallback', () => {
    const root = makeTmpDir();
    writeFiles(root, {
      '.gitignore': 'build/\nbuilddir/\n',
      // CMake with build/compile_commands.json
      'cmake-proj/CMakeLists.txt': 'cmake_minimum_required(VERSION 3.20)\nproject(demo)\n',
      'cmake-proj/build/compile_commands.json': '[]\n',
      'cmake-proj/build/generated.c': 'int ignored_build_artifact(void) { return 0; }\n',
      'cmake-proj/src/main.c': 'int main(void) { return 0; }\n',
      // Meson with builddir/compile_commands.json
      'meson-proj/meson.build': "project('demo', 'cpp')\n",
      'meson-proj/builddir/compile_commands.json': '[]\n',
      'meson-proj/builddir/generated.cpp': 'int ignored_meson_artifact() { return 0; }\n',
      'meson-proj/src/lib.cpp': 'int lib() { return 1; }\n',
      // CMake without a prebuilt compile_commands.json falls back to CMakeLists.txt
      'unbuilt-cmake/CMakeLists.txt': 'project(unbuilt)\n',
      'unbuilt-cmake/src/util.c': 'int util(void) { return 2; }\n',
    });

    const walk = walkWorkspacePaths(root);
    expect(walk.files.map((f) => f.path)).toEqual([
      'cmake-proj/src/main.c',
      'meson-proj/src/lib.cpp',
      'unbuilt-cmake/src/util.c',
    ]);

    const { units } = discoverUnits(walk.canonicalRoot, walk.files);
    const byId = new Map(units.map((u) => [u.id, u]));

    expect(units.map((u) => u.id)).toEqual([
      'c-family:cmake-proj',
      'c-family:meson-proj',
      'c-family:unbuilt-cmake',
    ]);
    expect(byId.get('c-family:cmake-proj')?.manifestPath).toBe('cmake-proj/build/compile_commands.json');
    expect(byId.get('c-family:meson-proj')?.manifestPath).toBe('meson-proj/builddir/compile_commands.json');
    expect(byId.get('c-family:unbuilt-cmake')?.manifestPath).toBe('unbuilt-cmake/CMakeLists.txt');

    expect(findCompilationDatabase(join(walk.canonicalRoot, 'cmake-proj'))).toBe(
      join(walk.canonicalRoot, 'cmake-proj', 'build', 'compile_commands.json'),
    );
    expect(findCompilationDatabase(join(walk.canonicalRoot, 'meson-proj'))).toBe(
      join(walk.canonicalRoot, 'meson-proj', 'builddir', 'compile_commands.json'),
    );
    expect(findCompilationDatabase(join(walk.canonicalRoot, 'unbuilt-cmake'))).toBeNull();
  });

  it('partitions a polyglot repository (Go + TS + Python + Rust + C++) into canonical ecosystem units', () => {
    const root = makeTmpDir();
    writeFiles(root, {
      'backend/go.mod': 'module example.com/backend\n\ngo 1.22\n',
      'backend/cmd/server/main.go': 'package main\nfunc main() {}\n',
      'backend/internal/auth/auth.go': 'package auth\nfunc Verify() bool { return true }\n',
      'frontend/tsconfig.json': '{}',
      'frontend/src/index.ts': 'export const ok = true;\n',
      'ml/pyproject.toml': '[project]\nname = "ml"\n',
      'ml/src/model.py': 'def predict(x): return x\n',
      'engine/Cargo.toml': '[package]\nname = "engine"\nversion = "0.1.0"\n',
      'engine/src/lib.rs': 'pub fn run() {}\n',
      'native/CMakeLists.txt': 'project(native)\n',
      'native/build/compile_commands.json': '[]',
      'native/include/api.hpp': 'int api();\n',
      'native/src/api.cpp': '#include "api.hpp"\nint api() { return 0; }\n',
    });

    const walk = walkWorkspacePaths(root);
    const { units, fileToUnitId } = discoverUnits(walk.canonicalRoot, walk.files);
    const byId = new Map(units.map((u) => [u.id, u]));

    expect(units.map((u) => u.id)).toEqual([
      'go:backend',
      'rust:engine',
      'js-ts:frontend',
      'python:ml',
      'c-family:native',
    ]);
    expect(byId.get('go:backend')?.files).toEqual([
      'backend/cmd/server/main.go',
      'backend/internal/auth/auth.go',
    ]);
    expect(byId.get('go:backend')?.manifestPath).toBe('backend/go.mod');
    expect(byId.get('js-ts:frontend')?.manifestPath).toBe('frontend/tsconfig.json');
    expect(byId.get('python:ml')?.manifestPath).toBe('ml/pyproject.toml');
    expect(byId.get('rust:engine')?.manifestPath).toBe('engine/Cargo.toml');
    expect(byId.get('c-family:native')?.manifestPath).toBe('native/build/compile_commands.json');
    for (const unit of units) {
      expect(unit.manifestHash).toHaveLength(64);
    }
    expect(fileToUnitId.get('backend/internal/auth/auth.go')).toBe('go:backend');
    expect(fileToUnitId.get('native/include/api.hpp')).toBe('c-family:native');
  });

  it('discovers Go multi-module workspaces, Python multi-package monorepos, .NET solutions, Ruby gems, and rejects escaping symlinks', () => {
    const root = makeTmpDir();
    const outsideDir = makeTmpDir();
    fs.writeFileSync(join(outsideDir, 'secret.ts'), 'export const leaked = true;\n');

    writeFiles(root, {
      // Go multi-module workspace with independent sub-modules
      'go-mono/go.work': 'go 1.22\n\nuse (\n\t./svc-a\n\t./svc-b\n)\n',
      'go-mono/svc-a/go.mod': 'module example.com/svc-a\n\ngo 1.22\n',
      'go-mono/svc-a/main.go': 'package main\nfunc main() {}\n',
      'go-mono/svc-b/go.mod': 'module example.com/svc-b\n\ngo 1.22\n',
      'go-mono/svc-b/lib.go': 'package svcb\nfunc Run() {}\n',
      // Python multi-package monorepo
      'py-mono/services/api/pyproject.toml': '[project]\nname = "api"\n',
      'py-mono/services/api/app.py': 'def serve(): pass\n',
      'py-mono/libs/common/setup.py': 'from setuptools import setup\n',
      'py-mono/libs/common/util.py': 'def helper(): pass\n',
      // .NET multi-project .slnx solution
      'dotnet-app/App.slnx': '<Solution />\n',
      'dotnet-app/src/Core/Core.csproj': '<Project Sdk="Microsoft.NET.Sdk" />\n',
      'dotnet-app/src/Core/Auth.cs': 'namespace Core; public class Auth {}\n',
      'dotnet-app/src/Web/Web.csproj': '<Project Sdk="Microsoft.NET.Sdk" />\n',
      'dotnet-app/src/Web/Server.cs': 'namespace Web; public class Server {}\n',
      // Ruby gem without Gemfile
      'ruby-gem/my_lib.gemspec': 'Gem::Specification.new { |s| s.name = "my_lib" }\n',
      'ruby-gem/lib/my_lib.rb': 'module MyLib; end\n',
    });

    if (process.platform !== 'win32') {
      fs.symlinkSync(join(outsideDir, 'secret.ts'), join(root, 'escape.ts'));
      fs.symlinkSync(outsideDir, join(root, 'escape-dir'));
    }

    const walk = walkWorkspacePaths(root);
    const walkedPaths = walk.files.map((f) => f.path);
    expect(walkedPaths).not.toContain('escape.ts');
    expect(walkedPaths.some((p) => p.startsWith('escape-dir/'))).toBe(false);

    const { units } = discoverUnits(walk.canonicalRoot, walk.files);
    const byId = new Map(units.map((u) => [u.id, u]));

    expect(byId.get('go:go-mono/svc-a')?.manifestPath).toBe('go-mono/svc-a/go.mod');
    expect(byId.get('go:go-mono/svc-b')?.manifestPath).toBe('go-mono/svc-b/go.mod');
    expect(byId.get('python:py-mono/services/api')?.manifestPath).toBe('py-mono/services/api/pyproject.toml');
    expect(byId.get('python:py-mono/libs/common')?.manifestPath).toBe('py-mono/libs/common/setup.py');
    expect(byId.get('dotnet:dotnet-app')?.manifestPath).toBe('dotnet-app/App.slnx');
    expect(byId.get('dotnet:dotnet-app')?.files).toEqual([
      'dotnet-app/src/Core/Auth.cs',
      'dotnet-app/src/Web/Server.cs',
    ]);
    expect(byId.get('ruby:ruby-gem')?.manifestPath).toBe('ruby-gem/my_lib.gemspec');
  });

  it('honors nested .gitignore rules, ! negation patterns, and build/vendor exclusions consistently in walk and isExcluded', () => {
    const root = makeTmpDir();
    writeFiles(root, {
      '.gitignore': [
        '# Root ignore rules',
        'dist/',
        'vendor/',
        '*.generated.ts',
        '!src/keep.generated.ts',
        '',
      ].join('\n'),
      'src/app.ts': 'export const app = 1;\n',
      'src/drop.generated.ts': 'export const drop = 1;\n',
      'src/keep.generated.ts': 'export const keep = 1;\n',
      'dist/bundle.js': 'console.log(1);\n',
      'vendor/lib/dep.php': '<?php class Dep {}\n',
      'packages/a/.gitignore': '*.local.ts\n!allowed.local.ts\ntmp/\n',
      'packages/a/ignored.local.ts': 'export const a = 1;\n',
      'packages/a/allowed.local.ts': 'export const b = 2;\n',
      'packages/a/tmp/scratch.ts': 'export const c = 3;\n',
      'packages/b/sibling.local.ts': 'export const d = 4;\n',
      '__pycache__/mod.py': 'x = 1\n',
      '.venv/lib/site.py': 'y = 2\n',
      'coverage/report.js': 'z = 3;\n',
    });

    const walk = walkWorkspacePaths(root);
    const walkedPaths = walk.files.map((f) => f.path);
    expect(walkedPaths).toEqual([
      'packages/a/allowed.local.ts',
      'packages/b/sibling.local.ts',
      'src/app.ts',
      'src/keep.generated.ts',
    ]);

    for (const included of walkedPaths) {
      expect(walk.isExcluded(included), `expected included: ${included}`).toBe(false);
    }
    for (const excluded of [
      'src/drop.generated.ts',
      'dist/bundle.js',
      'vendor/lib/dep.php',
      'packages/a/ignored.local.ts',
      'packages/a/tmp/scratch.ts',
      '__pycache__/mod.py',
      '.venv/lib/site.py',
      'coverage/report.js',
    ]) {
      expect(walk.isExcluded(excluded), `expected excluded: ${excluded}`).toBe(true);
    }

    // Opting out of .gitignore reveals gitignored paths but still enforces ALWAYS_IGNORED_DIRS
    const noGitignore = walkWorkspacePaths(root, { respectGitignore: false });
    const noGiPaths = noGitignore.files.map((f) => f.path);
    expect(noGiPaths).toContain('dist/bundle.js');
    expect(noGiPaths).toContain('vendor/lib/dep.php');
    expect(noGiPaths).toContain('packages/a/ignored.local.ts');
    expect(noGiPaths).not.toContain('__pycache__/mod.py');
    expect(noGiPaths).not.toContain('.venv/lib/site.py');
    expect(noGiPaths).not.toContain('coverage/report.js');
  });
});
