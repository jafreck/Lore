import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  ImportResolver,
  type ResolverUnitContext,
} from '../../src/resolution/resolver.js';

function mkTmpDir(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lore-polyglot-resolver-')));
}

function writeFile(dir: string, relPath: string, content = ''): string {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

describe('ImportResolver (polyglot & unit-rooted)', () => {
  let resolver: ImportResolver;
  let tmpDir: string;

  beforeEach(() => {
    resolver = new ImportResolver();
    tmpDir = mkTmpDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('TypeScript unit-rooted paths & workspace packages', () => {
    it('resolves tsconfig.json JSONC paths scoped to unit root', () => {
      writeFile(
        tmpDir,
        'apps/web/tsconfig.json',
        `{
          // JSONC comment
          "compilerOptions": {
            "baseUrl": ".",
            "paths": {
              "@/*": ["src/*"],
            },
          },
        }`,
      );
      const fromFile = writeFile(tmpDir, 'apps/web/src/page.ts');
      const target = writeFile(tmpDir, 'apps/web/src/components/Button.tsx');

      const webUnit: ResolverUnitContext = {
        id: 'js-ts:apps/web',
        rootPath: 'apps/web',
        absRootPath: path.join(tmpDir, 'apps/web'),
        ecosystem: 'js-ts',
      };

      const res = resolver.resolve(
        { source: '@/components/Button', importedNames: ['Button'] },
        fromFile,
        tmpDir,
        'typescript',
        { unit: webUnit, allUnits: [webUnit], indexedFiles: new Set([fromFile, target]) },
      );

      expect(res.isExternal).toBe(false);
      expect(res.resolvedPath).toBe(target);
    });

    it('resolves workspace package imports and skips unindexed dist/ artifacts via indexedFiles', () => {
      writeFile(tmpDir, 'packages/shared/package.json', JSON.stringify({ name: '@acme/shared' }));
      const sharedSrc = writeFile(tmpDir, 'packages/shared/src/index.ts');
      const sharedSub = writeFile(tmpDir, 'packages/shared/src/format.ts');
      // Built dist/ file exists on disk but is NOT in indexedFiles
      writeFile(tmpDir, 'packages/shared/dist/index.js', 'module.exports = {};');

      writeFile(tmpDir, 'apps/web/package.json', JSON.stringify({ name: '@acme/web' }));
      const fromFile = writeFile(tmpDir, 'apps/web/src/app.ts');

      const sharedUnit: ResolverUnitContext = {
        id: 'js-ts:packages/shared',
        rootPath: 'packages/shared',
        absRootPath: path.join(tmpDir, 'packages/shared'),
        ecosystem: 'js-ts',
      };
      const webUnit: ResolverUnitContext = {
        id: 'js-ts:apps/web',
        rootPath: 'apps/web',
        absRootPath: path.join(tmpDir, 'apps/web'),
        ecosystem: 'js-ts',
      };
      const indexedFiles = new Set([fromFile, sharedSrc, sharedSub]);
      const allUnits = [sharedUnit, webUnit];

      const rootImport = resolver.resolve(
        { source: '@acme/shared', importedNames: ['foo'] },
        fromFile,
        tmpDir,
        'typescript',
        { unit: webUnit, allUnits, indexedFiles },
      );
      expect(rootImport.isExternal).toBe(false);
      expect(rootImport.resolvedPath).toBe(sharedSrc);

      const subImport = resolver.resolve(
        { source: '@acme/shared/format', importedNames: ['fmt'] },
        fromFile,
        tmpDir,
        'typescript',
        { unit: webUnit, allUnits, indexedFiles },
      );
      expect(subImport.isExternal).toBe(false);
      expect(subImport.resolvedPath).toBe(sharedSub);

      // Direct import pointing to unindexed dist/ should NOT resolve via indexedFiles
      const distImport = resolver.resolve(
        { source: '../../packages/shared/dist/index.js', importedNames: [] },
        fromFile,
        tmpDir,
        'typescript',
        { unit: webUnit, allUnits, indexedFiles },
      );
      expect(distImport.isExternal).toBe(false);
      expect(distImport.resolvedPath).toBeUndefined();
    });
  });

  describe('Go multi-module resolution', () => {
    it('resolves internal and sibling Go module imports using indexedFiles', () => {
      writeFile(tmpDir, 'services/auth/go.mod', 'module github.com/acme/repo/services/auth\n');
      writeFile(tmpDir, 'libs/common/go.mod', 'module github.com/acme/repo/libs/common\n');

      const authMain = writeFile(tmpDir, 'services/auth/cmd/main.go', 'package main');
      const authPkg = writeFile(tmpDir, 'services/auth/internal/token/token.go', 'package token');
      const commonLog = writeFile(tmpDir, 'libs/common/log/log.go', 'package log');
      const commonTest = writeFile(tmpDir, 'libs/common/log/a_test.go', 'package log');

      const authUnit: ResolverUnitContext = {
        id: 'go:services/auth',
        rootPath: 'services/auth',
        absRootPath: path.join(tmpDir, 'services/auth'),
        ecosystem: 'go',
      };
      const commonUnit: ResolverUnitContext = {
        id: 'go:libs/common',
        rootPath: 'libs/common',
        absRootPath: path.join(tmpDir, 'libs/common'),
        ecosystem: 'go',
      };
      const allUnits = [authUnit, commonUnit];
      const indexedFiles = new Set([authMain, authPkg, commonLog, commonTest]);

      const ownRes = resolver.resolve(
        { source: 'github.com/acme/repo/services/auth/internal/token', importedNames: [] },
        authMain,
        tmpDir,
        'go',
        { unit: authUnit, allUnits, indexedFiles },
      );
      expect(ownRes.isExternal).toBe(false);
      expect(ownRes.resolvedPath).toBe(authPkg);

      const siblingRes = resolver.resolve(
        { source: 'github.com/acme/repo/libs/common/log', importedNames: [] },
        authMain,
        tmpDir,
        'go',
        { unit: authUnit, allUnits, indexedFiles },
      );
      expect(siblingRes.isExternal).toBe(false);
      expect(siblingRes.resolvedPath).toBe(commonLog);
    });
  });

  describe('Rust workspace crates', () => {
    it('resolves workspace member crates to src/lib.rs', () => {
      writeFile(
        tmpDir,
        'Cargo.toml',
        `[workspace]
members = ["crates/core-lib", "crates/cli-app"]
`,
      );
      writeFile(tmpDir, 'crates/core-lib/Cargo.toml', '[package]\nname = "core-lib"\n');
      writeFile(tmpDir, 'crates/cli-app/Cargo.toml', '[package]\nname = "cli-app"\n');
      const coreLib = writeFile(tmpDir, 'crates/core-lib/src/lib.rs', 'pub fn run() {}');
      const cliMain = writeFile(tmpDir, 'crates/cli-app/src/main.rs', 'fn main() {}');

      const wsUnit: ResolverUnitContext = {
        id: 'rust:.',
        rootPath: '.',
        absRootPath: tmpDir,
        ecosystem: 'rust',
      };
      const indexedFiles = new Set([coreLib, cliMain]);

      const res = resolver.resolve(
        { source: 'core_lib::run', importedNames: ['run'] },
        cliMain,
        tmpDir,
        'rust',
        { unit: wsUnit, allUnits: [wsUnit], indexedFiles },
      );
      expect(res.isExternal).toBe(false);
      expect(res.resolvedPath).toBe(coreLib);

      const ext = resolver.resolve(
        { source: 'serde::Serialize', importedNames: ['Serialize'] },
        cliMain,
        tmpDir,
        'rust',
        { unit: wsUnit, allUnits: [wsUnit], indexedFiles },
      );
      expect(ext.isExternal).toBe(true);
    });
  });

  describe('Python src/ layout', () => {
    it('resolves imports from unit src/ directory', () => {
      const fromFile = writeFile(tmpDir, 'services/ml/src/trainer/run.py');
      const target = writeFile(tmpDir, 'services/ml/src/trainer/metrics.py');

      const pyUnit: ResolverUnitContext = {
        id: 'python:services/ml',
        rootPath: 'services/ml',
        absRootPath: path.join(tmpDir, 'services/ml'),
        ecosystem: 'python',
      };
      const indexedFiles = new Set([fromFile, target]);

      const res = resolver.resolve(
        { source: 'trainer.metrics', importedNames: ['compute'] },
        fromFile,
        tmpDir,
        'python',
        { unit: pyUnit, allUnits: [pyUnit], indexedFiles },
      );
      expect(res.isExternal).toBe(false);
      expect(res.resolvedPath).toBe(target);
    });
  });

  describe('JVM multi-module resolution', () => {
    it('resolves Java and Kotlin imports across sibling JVM units', () => {
      const coreClass = writeFile(tmpDir, 'core/src/main/java/com/acme/Model.java');
      const ktService = writeFile(tmpDir, 'app/src/main/kotlin/com/acme/Service.kt');

      const coreUnit: ResolverUnitContext = {
        id: 'jvm:core',
        rootPath: 'core',
        absRootPath: path.join(tmpDir, 'core'),
        ecosystem: 'jvm',
      };
      const appUnit: ResolverUnitContext = {
        id: 'jvm:app',
        rootPath: 'app',
        absRootPath: path.join(tmpDir, 'app'),
        ecosystem: 'jvm',
      };
      const indexedFiles = new Set([coreClass, ktService]);
      const allUnits = [coreUnit, appUnit];

      const res = resolver.resolve(
        { source: 'com.acme.Model', importedNames: ['Model'] },
        ktService,
        tmpDir,
        'kotlin',
        { unit: appUnit, allUnits, indexedFiles },
      );
      expect(res.isExternal).toBe(false);
      expect(res.resolvedPath).toBe(coreClass);
    });
  });

  describe('C/C++/ObjC unit-rooted includes', () => {
    it('resolves quoted includes against unitRoot before rootDir', () => {
      const unitHeader = writeFile(tmpDir, 'native/include/api.h');
      const srcFile = writeFile(tmpDir, 'native/src/impl.cpp');

      const cUnit: ResolverUnitContext = {
        id: 'c-family:native',
        rootPath: 'native',
        absRootPath: path.join(tmpDir, 'native'),
        ecosystem: 'c-family',
      };
      const indexedFiles = new Set([unitHeader, srcFile]);

      const res = resolver.resolve(
        { source: 'include/api.h', importedNames: [] },
        srcFile,
        tmpDir,
        'cpp',
        { unit: cUnit, allUnits: [cUnit], indexedFiles },
      );
      expect(res.isExternal).toBe(false);
      expect(res.resolvedPath).toBe(unitHeader);
    });
  });
});
