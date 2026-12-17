import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { openDb } from '../../src/db/schema.js';
import type { Database } from '../../src/db/schema.js';
import {
  discoverProjectUnits,
  persistProjectUnits,
} from '../../src/discovery/units.js';
import {
  loadUnitsSettingsFromLoreConfig,
  mergeUnitsSettings,
} from '../../src/config/units-config.js';

function mkTmpDir(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lore-units-test-')));
}

function writeFile(dir: string, relPath: string, content = ''): string {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

describe('discoverProjectUnits', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkTmpDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('consolidates Rust Cargo [workspace] members into a single workspace unit', () => {
    writeFile(tmpDir, 'Cargo.toml', '[workspace]\nmembers = ["crates/core", "crates/cli"]\n');
    writeFile(tmpDir, 'crates/core/Cargo.toml', '[package]\nname = "core"\n');
    writeFile(tmpDir, 'crates/cli/Cargo.toml', '[package]\nname = "cli"\n');
    const f1 = writeFile(tmpDir, 'crates/core/src/lib.rs', 'pub fn core_fn() {}');
    const f2 = writeFile(tmpDir, 'crates/cli/src/main.rs', 'fn main() {}');

    const res = discoverProjectUnits(tmpDir, [
      { path: f1, language: 'rust' },
      { path: f2, language: 'rust' },
    ]);

    expect(res.units).toHaveLength(1);
    const unit = res.units[0]!;
    expect(unit.id).toBe('rust:.');
    expect(unit.rootPath).toBe('.');
    expect(unit.manifestPath).toBe('Cargo.toml');
    expect(unit.files).toEqual([f2, f1].sort());
    expect(res.fileToUnit.get(f1)).toBe(unit);
    expect(res.fileToUnit.get(f2)).toBe(unit);
  });

  it('consolidates Gradle settings and Maven parent <modules> into one JVM workspace unit', () => {
    // Gradle multi-project under gradle-ws/
    writeFile(tmpDir, 'gradle-ws/settings.gradle.kts', 'include(":core", ":app")\n');
    writeFile(tmpDir, 'gradle-ws/core/build.gradle.kts', '');
    writeFile(tmpDir, 'gradle-ws/app/build.gradle.kts', '');
    const gf1 = writeFile(tmpDir, 'gradle-ws/core/src/main/java/Core.java');
    const gf2 = writeFile(tmpDir, 'gradle-ws/app/src/main/kotlin/App.kt');

    // Maven multi-module under maven-ws/
    writeFile(
      tmpDir,
      'maven-ws/pom.xml',
      '<project><modules><module>api</module><module>impl</module></modules></project>',
    );
    writeFile(tmpDir, 'maven-ws/api/pom.xml', '<project></project>');
    writeFile(tmpDir, 'maven-ws/impl/pom.xml', '<project></project>');
    const mf1 = writeFile(tmpDir, 'maven-ws/api/src/main/java/Api.java');
    const mf2 = writeFile(tmpDir, 'maven-ws/impl/src/main/java/Impl.java');

    const res = discoverProjectUnits(tmpDir, [
      { path: gf1, language: 'java' },
      { path: gf2, language: 'kotlin' },
      { path: mf1, language: 'java' },
      { path: mf2, language: 'java' },
    ]);

    expect(res.units.map((u) => u.id)).toEqual(['jvm:gradle-ws', 'jvm:maven-ws']);
    const gradleUnit = res.unitById.get('jvm:gradle-ws')!;
    expect(gradleUnit.manifestPath).toBe('gradle-ws/settings.gradle.kts');
    expect(gradleUnit.languages).toEqual(['java', 'kotlin']);
    expect(gradleUnit.files).toEqual([gf1, gf2].sort());

    const mavenUnit = res.unitById.get('jvm:maven-ws')!;
    expect(mavenUnit.manifestPath).toBe('maven-ws/pom.xml');
    expect(mavenUnit.files).toEqual([mf1, mf2].sort());
  });

  it('never retains empty container units for JS/TS monorepos', () => {
    writeFile(tmpDir, 'package.json', JSON.stringify({ private: true, workspaces: ['packages/*'] }));
    writeFile(tmpDir, 'packages/a/package.json', JSON.stringify({ name: '@repo/a' }));
    writeFile(tmpDir, 'packages/b/package.json', JSON.stringify({ name: '@repo/b' }));
    const fa = writeFile(tmpDir, 'packages/a/src/index.ts');
    const fb = writeFile(tmpDir, 'packages/b/src/index.js');

    const res = discoverProjectUnits(tmpDir, [
      { path: fa, language: 'typescript' },
      { path: fb, language: 'javascript' },
    ]);

    expect(res.units.map((u) => u.id)).toEqual(['js-ts:packages/a', 'js-ts:packages/b']);
    expect(res.unitById.has('js-ts:.')).toBe(false);
  });

  it('does not split CMake/Meson C-family units on child Makefiles, but splits on child compile_commands.json', () => {
    writeFile(tmpDir, 'CMakeLists.txt', 'cmake_minimum_required(VERSION 3.20)\n');
    writeFile(tmpDir, 'lib/Makefile', 'all:\n');
    writeFile(tmpDir, 'standalone/build/compile_commands.json', '[]');

    const rootC = writeFile(tmpDir, 'src/main.c');
    const libC = writeFile(tmpDir, 'lib/helper.cpp');
    const standaloneC = writeFile(tmpDir, 'standalone/tool.c');

    const res = discoverProjectUnits(tmpDir, [
      { path: rootC, language: 'c' },
      { path: libC, language: 'cpp' },
      { path: standaloneC, language: 'c' },
    ]);

    expect(res.units.map((u) => u.id)).toEqual(['c-family:.', 'c-family:standalone']);
    const rootUnit = res.unitById.get('c-family:.')!;
    expect(rootUnit.manifestPath).toBe('CMakeLists.txt');
    expect(rootUnit.files).toEqual([rootC, libC].sort());
    expect(rootUnit.languages).toEqual(['c', 'cpp']);

    const standaloneUnit = res.unitById.get('c-family:standalone')!;
    expect(standaloneUnit.manifestPath).toBe('standalone/build/compile_commands.json');
    expect(standaloneUnit.files).toEqual([standaloneC]);
  });

  it('assigns nearest-enclosing manifest (including .csproj suffix) and falls back to <ecosystem>:. when unmanifested', () => {
    writeFile(tmpDir, 'services/api/go.mod', 'module example.com/api\n');
    writeFile(tmpDir, 'dotnet/App.csproj', '<Project />');
    const goFile = writeFile(tmpDir, 'services/api/main.go');
    const csFile = writeFile(tmpDir, 'dotnet/Program.cs');
    const pyFile = writeFile(tmpDir, 'scripts/deploy.py');

    const res = discoverProjectUnits(tmpDir, [
      { path: goFile, language: 'go' },
      { path: csFile, language: 'csharp' },
      { path: pyFile, language: 'python' },
    ]);

    expect(res.unitById.get('go:services/api')?.manifestPath).toBe('services/api/go.mod');
    expect(res.unitById.get('dotnet:dotnet')?.manifestPath).toBe('dotnet/App.csproj');
    const pyUnit = res.unitById.get('python:.')!;
    expect(pyUnit.manifestPath).toBeNull();
    expect(pyUnit.rootPath).toBe('.');
    expect(pyUnit.files).toEqual([pyFile]);
  });

  it('applies config.exclude to skip manifest boundaries and resolves tier precedence', () => {
    writeFile(tmpDir, 'examples/demo/package.json', '{}');
    writeFile(tmpDir, 'packages/web/package.json', '{}');
    writeFile(tmpDir, 'services/ml/pyproject.toml', '');
    writeFile(tmpDir, 'services/worker/go.mod', 'module example.com/worker\n');

    const demoTs = writeFile(tmpDir, 'examples/demo/index.ts');
    const webTs = writeFile(tmpDir, 'packages/web/src/app.ts');
    const mlPy = writeFile(tmpDir, 'services/ml/main.py');
    const workerGo = writeFile(tmpDir, 'services/worker/main.go');

    const res = discoverProjectUnits(
      tmpDir,
      [
        { path: demoTs, language: 'typescript' },
        { path: webTs, language: 'typescript' },
        { path: mlPy, language: 'python' },
        { path: workerGo, language: 'go' },
      ],
      {
        config: {
          exclude: ['examples/**'],
          tiers: {
            'js-ts:packages/web': 'best-effort',
            python: 'best-effort',
            go: 'required',
          },
        },
      },
    );

    // examples/demo/package.json was excluded as a manifest boundary -> falls back to js-ts:.
    expect(res.unitById.has('js-ts:examples/demo')).toBe(false);
    expect(res.fileToUnit.get(demoTs)?.id).toBe('js-ts:.');
    expect(res.unitById.get('js-ts:.')?.tier).toBe('required');
    expect(res.unitById.get('js-ts:packages/web')?.tier).toBe('best-effort');
    expect(res.unitById.get('python:services/ml')?.tier).toBe('best-effort');
    expect(res.unitById.get('go:services/worker')?.tier).toBe('required');
  });
});

describe('units-config', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkTmpDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('loads valid units section from .lore.config and merges overrides', () => {
    writeFile(
      tmpDir,
      '.lore.config',
      JSON.stringify({
        units: {
          exclude: ['examples/**'],
          tiers: { python: 'best-effort', 'js-ts:web': 'best-effort' },
        },
      }),
    );

    const loaded = loadUnitsSettingsFromLoreConfig(tmpDir);
    expect(loaded).toEqual({
      exclude: ['examples/**'],
      tiers: { python: 'best-effort', 'js-ts:web': 'best-effort' },
    });

    const merged = mergeUnitsSettings(loaded, {
      exclude: ['examples/**', 'vendor/**'],
      tiers: { 'js-ts:web': 'required', go: 'best-effort' },
    });
    expect(merged).toEqual({
      exclude: ['examples/**', 'vendor/**'],
      tiers: { python: 'best-effort', 'js-ts:web': 'required', go: 'best-effort' },
    });
  });

  it('rejects path traversal, leading slash, backslashes, and unknown keys', () => {
    expect(() =>
      loadUnitsSettingsFromLoreConfig(tmpDir, { units: { exclude: ['../escape'] } }),
    ).toThrow(/Invalid \.lore\.config units settings/);

    expect(() =>
      loadUnitsSettingsFromLoreConfig(tmpDir, { units: { exclude: ['/abs/path'] } }),
    ).toThrow(/Invalid \.lore\.config units settings/);

    expect(() =>
      loadUnitsSettingsFromLoreConfig(tmpDir, { units: { exclude: ['a\\b'] } }),
    ).toThrow(/Invalid \.lore\.config units settings/);

    expect(() =>
      loadUnitsSettingsFromLoreConfig(tmpDir, { units: { include: [{ root: '.' }] } }),
    ).toThrow(/Invalid \.lore\.config units settings/);
  });
});

describe('persistProjectUnits', () => {
  let db: Database.Database;
  let tmpDir: string;

  beforeEach(() => {
    db = openDb(':memory:');
    tmpDir = mkTmpDir();
  });

  afterEach(() => {
    db?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('upserts units and updates metadata on conflict for same (unit_key, branch, generation)', () => {
    writeFile(tmpDir, 'web/package.json', '{}');
    const webFile = writeFile(tmpDir, 'web/src/index.ts');

    const first = discoverProjectUnits(tmpDir, [{ path: webFile, language: 'typescript' }]);
    const ids1 = persistProjectUnits(db, 'main', 1, first.units);
    expect(ids1.size).toBe(1);
    const rowId = ids1.get('js-ts:web');
    expect(rowId).toBeGreaterThan(0);

    const second = discoverProjectUnits(
      tmpDir,
      [{ path: webFile, language: 'typescript' }],
      { config: { tiers: { 'js-ts:web': 'best-effort' } } },
    );
    const ids2 = persistProjectUnits(db, 'main', 1, second.units);
    expect(ids2.get('js-ts:web')).toBe(rowId);

    const stored = db
      .prepare('SELECT unit_key, branch, root_path, ecosystem, manifest_path, tier, generation FROM project_units WHERE id = ?')
      .get(rowId) as Record<string, unknown>;
    expect(stored).toEqual({
      unit_key: 'js-ts:web',
      branch: 'main',
      root_path: 'web',
      ecosystem: 'js-ts',
      manifest_path: 'web/package.json',
      tier: 'best-effort',
      generation: 1,
    });
  });
});
