import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ImportResolver,
  type ImportResolveContext,
  type ResolverUnitContext,
} from '../../src/resolution/resolver.js';

function mkTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lore-polyglot-resolver-'));
}

function writeFile(dir: string, relPath: string, content = ''): string {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

function makeUnit(
  rootDir: string,
  id: string,
  rootPath: string,
  ecosystem: string,
  workspaceUnitId?: string | null,
): ResolverUnitContext {
  return {
    id,
    rootPath,
    absRootPath: rootPath === '.' ? rootDir : path.join(rootDir, rootPath),
    ecosystem,
    workspaceUnitId: workspaceUnitId ?? null,
  };
}

describe('ImportResolver polyglot unit-rooted resolution', () => {
  let resolver: ImportResolver;
  let tmpDir: string;

  beforeEach(() => {
    resolver = new ImportResolver();
    tmpDir = mkTmpDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('JS/TS tsconfig paths, baseUrl, and workspace packages', () => {
    it('resolves nested web/tsconfig.json paths aliases (with JSONC comments & trailing commas)', () => {
      writeFile(
        tmpDir,
        'web/tsconfig.json',
        `{
          // Path aliases for the web app
          "compilerOptions": {
            "baseUrl": ".",
            "paths": {
              "@/*": ["src/*"], /* wildcard alias */
              "@env": ["src/config/env.ts"],
            },
          },
        }`,
      );
      const fromFile = writeFile(tmpDir, 'web/src/app.ts', "import { fmt } from '@/utils/fmt';");
      const fmtFile = writeFile(tmpDir, 'web/src/utils/fmt.ts', 'export const fmt = () => "";');
      const envFile = writeFile(tmpDir, 'web/src/config/env.ts', 'export const ENV = "prod";');
      const baseUrlFile = writeFile(tmpDir, 'web/lib/helpers.mts', 'export const h = 1;');

      const webUnit = makeUnit(tmpDir, 'js-ts:web', 'web', 'js-ts');
      const ctx: ImportResolveContext = { unit: webUnit, allUnits: [webUnit] };

      const aliasResult = resolver.resolve(
        { source: '@/utils/fmt', importedNames: [] },
        fromFile,
        tmpDir,
        'typescript',
        ctx,
      );
      expect(aliasResult.isExternal).toBe(false);
      expect(aliasResult.resolvedPath).toBe(fmtFile);

      const exactResult = resolver.resolve(
        { source: '@env', importedNames: [] },
        fromFile,
        tmpDir,
        'typescript',
        ctx,
      );
      expect(exactResult.isExternal).toBe(false);
      expect(exactResult.resolvedPath).toBe(envFile);

      const baseUrlResult = resolver.resolve(
        { source: 'lib/helpers', importedNames: [] },
        fromFile,
        tmpDir,
        'typescript',
        ctx,
      );
      expect(baseUrlResult.isExternal).toBe(false);
      expect(baseUrlResult.resolvedPath).toBe(baseUrlFile);
    });

    it('resolves monorepo workspace packages and subpaths ahead of package.json dependencies', () => {
      writeFile(
        tmpDir,
        'package.json',
        JSON.stringify({
          name: 'monorepo-root',
          dependencies: { lodash: '^4.17.21' },
        }),
      );
      writeFile(
        tmpDir,
        'apps/web/package.json',
        JSON.stringify({
          name: '@org/web',
          dependencies: { '@org/shared': 'workspace:*' },
        }),
      );
      writeFile(
        tmpDir,
        'packages/shared/package.json',
        JSON.stringify({
          name: '@org/shared',
          main: 'dist/index.js',
        }),
      );
      const webFile = writeFile(tmpDir, 'apps/web/src/main.ts');
      const sharedIndex = writeFile(tmpDir, 'packages/shared/src/index.ts');
      const sharedUtils = writeFile(tmpDir, 'packages/shared/src/utils.ts');

      const wsUnit = makeUnit(tmpDir, 'js-ts:.', '.', 'js-ts');
      const webUnit = makeUnit(tmpDir, 'js-ts:apps/web', 'apps/web', 'js-ts', wsUnit.id);
      const sharedUnit = makeUnit(
        tmpDir,
        'js-ts:packages/shared',
        'packages/shared',
        'js-ts',
        wsUnit.id,
      );
      const ctx: ImportResolveContext = {
        unit: webUnit,
        allUnits: [wsUnit, webUnit, sharedUnit],
      };

      const rootPkg = resolver.resolve(
        { source: '@org/shared', importedNames: [] },
        webFile,
        tmpDir,
        'typescript',
        ctx,
      );
      expect(rootPkg.isExternal).toBe(false);
      expect(rootPkg.resolvedPath).toBe(sharedIndex);

      const subpathPkg = resolver.resolve(
        { source: '@org/shared/utils', importedNames: [] },
        webFile,
        tmpDir,
        'typescript',
        ctx,
      );
      expect(subpathPkg.isExternal).toBe(false);
      expect(subpathPkg.resolvedPath).toBe(sharedUtils);

      // Walks up from apps/web to repo root package.json for lodash
      const externalPkg = resolver.resolve(
        { source: 'lodash', importedNames: [] },
        webFile,
        tmpDir,
        'typescript',
        ctx,
      );
      expect(externalPkg.isExternal).toBe(true);
      expect(externalPkg.externalName).toBe('lodash');
    });

    it('resolves relative .mts and .cts modules', () => {
      const fromFile = writeFile(tmpDir, 'web/src/index.ts');
      const mtsFile = writeFile(tmpDir, 'web/src/esm.mts');
      const ctsFile = writeFile(tmpDir, 'web/src/cjs.cts');

      expect(
        resolver.resolve({ source: './esm', importedNames: [] }, fromFile, tmpDir, 'typescript')
          .resolvedPath,
      ).toBe(mtsFile);
      expect(
        resolver.resolve({ source: './cjs', importedNames: [] }, fromFile, tmpDir, 'typescript')
          .resolvedPath,
      ).toBe(ctsFile);
    });
  });

  describe('Go nested go.mod and go.work workspaces', () => {
    it('resolves nested module imports and cross-module go.work imports', () => {
      writeFile(
        tmpDir,
        'go.work',
        `go 1.22

use (
  ./services/api
  ./pkg/shared // shared library
)
`,
      );
      writeFile(tmpDir, 'services/api/go.mod', 'module example.com/repo/services/api\n');
      writeFile(tmpDir, 'pkg/shared/go.mod', 'module example.com/repo/pkg/shared\n');

      const apiMain = writeFile(tmpDir, 'services/api/cmd/main.go', 'package main');
      const apiHandler = writeFile(tmpDir, 'services/api/internal/handler/handler.go', 'package handler');
      writeFile(tmpDir, 'services/api/internal/handler/handler_test.go', 'package handler');
      const sharedAuth = writeFile(tmpDir, 'pkg/shared/auth/auth.go', 'package auth');

      const apiUnit = makeUnit(tmpDir, 'go:services/api', 'services/api', 'go');
      const sharedUnit = makeUnit(tmpDir, 'go:pkg/shared', 'pkg/shared', 'go');
      const ctx: ImportResolveContext = { unit: apiUnit, allUnits: [apiUnit, sharedUnit] };

      const intraModule = resolver.resolve(
        { source: 'example.com/repo/services/api/internal/handler', importedNames: [] },
        apiMain,
        tmpDir,
        'go',
        ctx,
      );
      expect(intraModule.isExternal).toBe(false);
      expect(intraModule.resolvedPath).toBe(apiHandler);

      const crossModule = resolver.resolve(
        { source: 'example.com/repo/pkg/shared/auth', importedNames: [] },
        apiMain,
        tmpDir,
        'go',
        ctx,
      );
      expect(crossModule.isExternal).toBe(false);
      expect(crossModule.resolvedPath).toBe(sharedAuth);

      const stdlib = resolver.resolve(
        { source: 'net/http', importedNames: [] },
        apiMain,
        tmpDir,
        'go',
        ctx,
      );
      expect(stdlib.isExternal).toBe(true);
    });
  });

  describe('Rust workspaces with glob members and path dependencies', () => {
    it('resolves crates/* workspace members and path deps to src/lib.rs', () => {
      writeFile(
        tmpDir,
        'rust/Cargo.toml',
        `[workspace]
members = [
  "crates/*",
]

[workspace.dependencies]
serde = "1.0"
extra_util = { path = "libs/extra-util" }
`,
      );
      writeFile(
        tmpDir,
        'rust/crates/core/Cargo.toml',
        `[package]
name = "core-lib"
version = "0.1.0"
`,
      );
      const coreLibRs = writeFile(tmpDir, 'rust/crates/core/src/lib.rs', 'pub struct Engine;');

      writeFile(
        tmpDir,
        'rust/crates/cli/Cargo.toml',
        `[package]
name = "cli"
version = "0.1.0"

[dependencies]
core-lib = { path = "../core" }
extra_util = { workspace = true }
serde = { workspace = true }
`,
      );
      const cliMainRs = writeFile(tmpDir, 'rust/crates/cli/src/main.rs', 'fn main() {}');
      const cliHelperRs = writeFile(tmpDir, 'rust/crates/cli/src/helper.rs', 'pub fn run() {}');
      writeFile(
        tmpDir,
        'rust/libs/extra-util/Cargo.toml',
        `[package]
name = "extra-util"
version = "0.1.0"
`,
      );
      const extraLibRs = writeFile(tmpDir, 'rust/libs/extra-util/src/lib.rs', 'pub fn x() {}');

      const wsUnit = makeUnit(tmpDir, 'rust:rust', 'rust', 'rust');
      const cliUnit = makeUnit(tmpDir, 'rust:rust/crates/cli', 'rust/crates/cli', 'rust', wsUnit.id);
      const coreUnit = makeUnit(tmpDir, 'rust:rust/crates/core', 'rust/crates/core', 'rust', wsUnit.id);
      const ctx: ImportResolveContext = {
        unit: cliUnit,
        allUnits: [wsUnit, cliUnit, coreUnit],
      };

      const workspaceMember = resolver.resolve(
        { source: 'core_lib::Engine', importedNames: [] },
        cliMainRs,
        tmpDir,
        'rust',
        ctx,
      );
      expect(workspaceMember.isExternal).toBe(false);
      expect(workspaceMember.resolvedPath).toBe(coreLibRs);

      const workspacePathDep = resolver.resolve(
        { source: 'extra_util::x', importedNames: [] },
        cliMainRs,
        tmpDir,
        'rust',
        ctx,
      );
      expect(workspacePathDep.isExternal).toBe(false);
      expect(workspacePathDep.resolvedPath).toBe(extraLibRs);

      const localMod = resolver.resolve(
        { source: 'self::helper', importedNames: [] },
        cliMainRs,
        tmpDir,
        'rust',
        ctx,
      );
      expect(localMod.isExternal).toBe(false);
      expect(localMod.resolvedPath).toBe(cliHelperRs);

      const externalDep = resolver.resolve(
        { source: 'serde::Serialize', importedNames: [] },
        cliMainRs,
        tmpDir,
        'rust',
        ctx,
      );
      expect(externalDep.isExternal).toBe(true);
      expect(externalDep.externalName).toBe('serde::Serialize');
    });
  });

  describe('Python unit-rooted src/ and sibling units', () => {
    it('resolves nested ml/src absolute imports and unambiguous sibling python units', () => {
      const mlMain = writeFile(tmpDir, 'ml/tests/test_scale.py');
      const mlScale = writeFile(tmpDir, 'ml/src/features/scale.py');
      const commonUtil = writeFile(tmpDir, 'py-common/src/shared_py/util.py');

      // Ambiguous module present in two sibling units
      writeFile(tmpDir, 'py-a/src/dup_mod.py');
      writeFile(tmpDir, 'py-b/src/dup_mod.py');

      const mlUnit = makeUnit(tmpDir, 'python:ml', 'ml', 'python');
      const commonUnit = makeUnit(tmpDir, 'python:py-common', 'py-common', 'python');
      const aUnit = makeUnit(tmpDir, 'python:py-a', 'py-a', 'python');
      const bUnit = makeUnit(tmpDir, 'python:py-b', 'py-b', 'python');
      const ctx: ImportResolveContext = {
        unit: mlUnit,
        allUnits: [mlUnit, commonUnit, aUnit, bUnit],
      };

      const unitSrc = resolver.resolve(
        { source: 'features.scale', importedNames: [] },
        mlMain,
        tmpDir,
        'python',
        ctx,
      );
      expect(unitSrc.isExternal).toBe(false);
      expect(unitSrc.resolvedPath).toBe(mlScale);

      const siblingUnambiguous = resolver.resolve(
        { source: 'shared_py.util', importedNames: [] },
        mlMain,
        tmpDir,
        'python',
        ctx,
      );
      expect(siblingUnambiguous.isExternal).toBe(false);
      expect(siblingUnambiguous.resolvedPath).toBe(commonUtil);

      const siblingAmbiguous = resolver.resolve(
        { source: 'dup_mod', importedNames: [] },
        mlMain,
        tmpDir,
        'python',
        ctx,
      );
      expect(siblingAmbiguous.isExternal).toBe(true);
    });
  });

  describe('Multi-module JVM (Java / Kotlin / Scala)', () => {
    it('resolves Java, Kotlin, and Scala imports across sibling JVM units', () => {
      const appKt = writeFile(tmpDir, 'jvm/app/src/main/kotlin/com/example/app/App.kt');
      const coreJava = writeFile(tmpDir, 'jvm/core/src/main/java/com/example/core/Model.java');
      const coreKt = writeFile(tmpDir, 'jvm/core/src/main/kotlin/com/example/core/Service.kt');
      const scalaHelper = writeFile(tmpDir, 'jvm/analytics/src/main/scala/com/example/analytics/Helper.scala');

      const appUnit = makeUnit(tmpDir, 'jvm:jvm/app', 'jvm/app', 'jvm');
      const coreUnit = makeUnit(tmpDir, 'jvm:jvm/core', 'jvm/core', 'jvm');
      const analyticsUnit = makeUnit(tmpDir, 'jvm:jvm/analytics', 'jvm/analytics', 'jvm');
      const ctx: ImportResolveContext = {
        unit: appUnit,
        allUnits: [appUnit, coreUnit, analyticsUnit],
      };

      const ktToJava = resolver.resolve(
        { source: 'com.example.core.Model', importedNames: [] },
        appKt,
        tmpDir,
        'kotlin',
        ctx,
      );
      expect(ktToJava.isExternal).toBe(false);
      expect(ktToJava.resolvedPath).toBe(coreJava);

      const ktToKt = resolver.resolve(
        { source: 'com.example.core.Service', importedNames: [] },
        appKt,
        tmpDir,
        'kotlin',
        ctx,
      );
      expect(ktToKt.isExternal).toBe(false);
      expect(ktToKt.resolvedPath).toBe(coreKt);

      const toScala = resolver.resolve(
        { source: 'com.example.analytics.Helper', importedNames: [] },
        appKt,
        tmpDir,
        'scala',
        ctx,
      );
      expect(toScala.isExternal).toBe(false);
      expect(toScala.resolvedPath).toBe(scalaHelper);

      const externalJvm = resolver.resolve(
        { source: 'java.util.List', importedNames: [] },
        appKt,
        tmpDir,
        'java',
        ctx,
      );
      expect(externalJvm.isExternal).toBe(true);
    });
  });

  describe('C / C++ unit-rooted includes', () => {
    it('probes relative to fromFile, then unitRoot, then rootDir', () => {
      const fromFile = writeFile(tmpDir, 'native/libfoo/src/foo.c');
      const unitHeader = writeFile(tmpDir, 'native/libfoo/include/foo.h');
      const rootHeader = writeFile(tmpDir, 'common/global.h');

      const cUnit = makeUnit(tmpDir, 'c-family:native/libfoo', 'native/libfoo', 'c-family');
      const ctx: ImportResolveContext = { unit: cUnit, allUnits: [cUnit] };

      const fromUnitRoot = resolver.resolve(
        { source: 'include/foo.h', importedNames: [] },
        fromFile,
        tmpDir,
        'c',
        ctx,
      );
      expect(fromUnitRoot.isExternal).toBe(false);
      expect(fromUnitRoot.resolvedPath).toBe(unitHeader);

      const fromRepoRoot = resolver.resolve(
        { source: 'common/global.h', importedNames: [] },
        fromFile,
        tmpDir,
        'c',
        ctx,
      );
      expect(fromRepoRoot.isExternal).toBe(false);
      expect(fromRepoRoot.resolvedPath).toBe(rootHeader);
    });
  });
});
