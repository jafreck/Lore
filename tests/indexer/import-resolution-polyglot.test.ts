import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { openDb, type Database } from '../../src/db/schema.js';
import {
  extractSourceImports,
  ImportResolutionStage,
} from '../../src/indexer/stages/import-resolution.js';
import type { PipelineContext } from '../../src/indexer/pipeline.js';
import type { ProjectUnit, ResolvedProjectUnits } from '../../src/discovery/units.js';
import { initLogger, LogLevel, resetLogger } from '../../src/logger.js';
import { discoverCompilationDatabase, type CompdbDiscoveryResult } from '../../src/scip/compdb.js';

function writeFile(dir: string, relPath: string, content = ''): string {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

function makeProjectUnit(
  rootDir: string,
  id: string,
  rootPath: string,
  ecosystem: string,
  languages: readonly string[],
): ProjectUnit {
  return {
    id,
    rootPath,
    absRootPath: rootPath === '.' ? rootDir : path.join(rootDir, rootPath),
    ecosystem,
    languages,
    manifestPath: null,
    workspaceUnitId: null,
    source: 'auto',
    tier: 'required',
    files: [],
  };
}

function buildResolvedProjectUnits(
  units: readonly ProjectUnit[],
  fileToUnit: ReadonlyMap<string, ProjectUnit>,
): ResolvedProjectUnits {
  return {
    units,
    fileToUnit,
    unitById: new Map(units.map(u => [u.id, u])),
  };
}

function makeContext(
  db: Database.Database,
  rootDir: string,
  overrides?: Partial<PipelineContext>,
): PipelineContext {
  return {
    db,
    dbPath: ':memory:',
    walkerConfig: { rootDir } as PipelineContext['walkerConfig'],
    branch: 'main',
    lsp: null,
    scip: null,
    embedder: null,
    log: initLogger({ level: LogLevel.SILENT }),
    files: [],
    history: false,
    staleSymbolIds: [],
    changedSourcePaths: [],
    sourceCache: new Map(),
    layer: 'baseline',
    generation: 1,
    ...overrides,
  };
}

describe('extractSourceImports', () => {
  it('extracts TS/JS static, side-effect, re-export, require, and dynamic imports while ignoring comments', () => {
    const source = `
      // import { commented } from './ignored-line';
      /*
        import fake from './ignored-block';
        require('./ignored-require');
      */
      import React, { useState } from 'react';
      import type {
        Config,
        Options,
      } from '@/types/config';
      import './polyfills.js';
      export { fmt } from './utils/fmt';
      export * as ns from '@org/shared';
      const fs = require('node:fs');
      const lazy = () => import('./lazy-chunk');
    `;

    expect(extractSourceImports(source, 'typescript')).toEqual([
      'react',
      '@/types/config',
      './polyfills.js',
      './utils/fmt',
      '@org/shared',
      'node:fs',
      './lazy-chunk',
    ]);
  });

  it('extracts Python imports while ignoring # comments and triple-quoted strings', () => {
    const source = `
"""
Example usage:
import fake_docstring_mod
from fake_pkg import something
"""
'''
import also_ignored
'''
# import commented_out
import os, sys as system
import features.scale as scaler
from .rel import helper
from . import sibling_a, sibling_b as sb
from a.b import c
`;

    expect(extractSourceImports(source, 'python')).toEqual([
      '.rel',
      '.sibling_a',
      '.sibling_b',
      'a.b',
      'os',
      'sys',
      'features.scale',
    ]);
  });

  it('extracts Go single and grouped imports while ignoring comments', () => {
    const source = `
package main

// import "ignored/line"
/* import "ignored/block" */
import "fmt"
import alias "example.com/ws/api/handler"

import (
  // "ignored/in/group"
  "net/http"
  _ "example.com/ws/shared/auth"
  cfg "example.com/ws/shared/config"
)
`;

    expect(extractSourceImports(source, 'go')).toEqual([
      'net/http',
      'example.com/ws/shared/auth',
      'example.com/ws/shared/config',
      'fmt',
      'example.com/ws/api/handler',
    ]);
  });

  it('extracts Rust use and mod statements while ignoring comments and inline mods', () => {
    const source = `
// use ignored::line;
/* /* nested comment */ use ignored::nested; */
use core_lib::Engine;
pub use my_crate::{types::Config, util as u};
use std::collections::HashMap;
mod helper;
pub mod submod;
mod inline_tests {
  fn it_works() {}
}
`;

    expect(extractSourceImports(source, 'rust')).toEqual([
      'core_lib::Engine',
      'my_crate::types::Config',
      'my_crate::util',
      'std::collections::HashMap',
      'self::helper',
      'self::submod',
    ]);
  });

  it('extracts Java, Kotlin, and Scala imports, handles wildcards cleanly, and ignores comments', () => {
    const javaSrc = `
// import com.ignored.Line;
/* import com.ignored.Block; */
import java.util.*;
import com.example.core.Model;
import static com.example.core.Util.helper;
import static com.example.core.Constants.*;
`;
    expect(extractSourceImports(javaSrc, 'java')).toEqual([
      'com.example.core.Model',
      'com.example.core.Util.helper',
      'com.example.core.Constants',
    ]);

    const kotlinSrc = `
// import com.ignored.Kt
import com.example.core.Service as CoreService
import com.example.core.*
`;
    expect(extractSourceImports(kotlinSrc, 'kotlin')).toEqual([
      'com.example.core.Service',
    ]);

    const scalaSrc = `
import scala.collection._
import scala.math.{PI, sqrt}
import com.example.analytics.{Helper => H, _}
`;
    expect(extractSourceImports(scalaSrc, 'scala')).toEqual([
      'scala.math.PI',
      'scala.math.sqrt',
      'com.example.analytics.Helper',
    ]);
  });
});

describe('ImportResolutionStage polyglot end-to-end', () => {
  let rootDir: string;
  let db: Database.Database;

  beforeEach(() => {
    resetLogger();
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lore-import-polyglot-'));
    db = openDb(':memory:');
    db.prepare(
      "INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)",
    ).run();
  });

  afterEach(() => {
    db.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
    resetLogger();
  });

  it('extracts and resolves LSP-only polyglot imports without duplicating SCIP-provided imports', async () => {
    // ── TS web + workspace shared package ──
    writeFile(
      rootDir,
      'web/tsconfig.json',
      JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } },
      }),
    );
    writeFile(
      rootDir,
      'web/package.json',
      JSON.stringify({ name: '@org/web', dependencies: { '@org/shared': 'workspace:*' } }),
    );
    writeFile(rootDir, 'packages/shared/package.json', JSON.stringify({ name: '@org/shared' }));

    const webAppSrc = `import { fmt } from '@/utils/fmt';\nimport { greet } from '@org/shared';\n`;
    const webAppPath = writeFile(rootDir, 'web/src/app.ts', webAppSrc);
    const webFmtPath = writeFile(rootDir, 'web/src/utils/fmt.ts', 'export const fmt = (s: string) => s;\n');
    const sharedIdxPath = writeFile(rootDir, 'packages/shared/src/index.ts', 'export const greet = () => "hi";\n');

    // SCIP-sourced TS file (already has a row in file_imports)
    const scipFileSrc = `import { fmt } from './utils/fmt';\nimport { greet } from '@org/shared';\n`;
    const scipFilePath = writeFile(rootDir, 'web/src/scip-entry.ts', scipFileSrc);

    // ── Go workspace ──
    writeFile(rootDir, 'go.work', 'go 1.22\nuse (\n ./services/api\n ./pkg/go-shared\n)\n');
    writeFile(rootDir, 'services/api/go.mod', 'module example.com/api\n');
    writeFile(rootDir, 'pkg/go-shared/go.mod', 'module example.com/goshared\n');
    const goMainSrc = 'package main\nimport (\n "fmt"\n "example.com/goshared/auth"\n)\n';
    const goMainPath = writeFile(rootDir, 'services/api/main.go', goMainSrc);
    const goAuthPath = writeFile(rootDir, 'pkg/go-shared/auth/auth.go', 'package auth\n');

    // ── Rust workspace ──
    writeFile(rootDir, 'rust/Cargo.toml', '[workspace]\nmembers = ["crates/*"]\n');
    writeFile(rootDir, 'rust/crates/core/Cargo.toml', '[package]\nname = "core-lib"\nversion = "0.1.0"\n');
    writeFile(rootDir, 'rust/crates/app/Cargo.toml', '[package]\nname = "app"\nversion = "0.1.0"\n');
    const rustAppSrc = 'use core_lib::Engine;\n';
    const rustAppPath = writeFile(rootDir, 'rust/crates/app/src/main.rs', rustAppSrc);
    const rustCorePath = writeFile(rootDir, 'rust/crates/core/src/lib.rs', 'pub struct Engine;\n');

    // ── Python unit ──
    const pyMainSrc = 'from features.scale import normalize\n';
    const pyMainPath = writeFile(rootDir, 'ml/main.py', pyMainSrc);
    const pyScalePath = writeFile(rootDir, 'ml/src/features/scale.py', 'def normalize(x): return x\n');

    // ── JVM multi-module ──
    const ktAppSrc = 'import com.example.core.Model\n';
    const ktAppPath = writeFile(rootDir, 'jvm/app/src/main/kotlin/com/example/app/App.kt', ktAppSrc);
    const javaModelPath = writeFile(rootDir, 'jvm/core/src/main/java/com/example/core/Model.java', 'class Model {}\n');

    // Seed project_units table + files table
    const insertUnit = db.prepare(
      `INSERT INTO project_units (unit_key, branch, root_path, ecosystem, layer, generation)
       VALUES (?, 'main', ?, ?, 'baseline', 1)`,
    );
    const units: ProjectUnit[] = [
      makeProjectUnit(rootDir, 'js-ts:web', 'web', 'js-ts', ['typescript']),
      makeProjectUnit(rootDir, 'js-ts:packages/shared', 'packages/shared', 'js-ts', ['typescript']),
      makeProjectUnit(rootDir, 'go:services/api', 'services/api', 'go', ['go']),
      makeProjectUnit(rootDir, 'go:pkg/go-shared', 'pkg/go-shared', 'go', ['go']),
      makeProjectUnit(rootDir, 'rust:rust/crates/app', 'rust/crates/app', 'rust', ['rust']),
      makeProjectUnit(rootDir, 'rust:rust/crates/core', 'rust/crates/core', 'rust', ['rust']),
      makeProjectUnit(rootDir, 'python:ml', 'ml', 'python', ['python']),
      makeProjectUnit(rootDir, 'jvm:jvm/app', 'jvm/app', 'jvm', ['kotlin']),
      makeProjectUnit(rootDir, 'jvm:jvm/core', 'jvm/core', 'jvm', ['java']),
    ];
    const unitDbIds = new Map<string, number>();
    for (const u of units) {
      const res = insertUnit.run(u.id, u.rootPath, u.ecosystem);
      unitDbIds.set(u.id, Number(res.lastInsertRowid));
    }

    const insertFile = db.prepare(
      `INSERT INTO files (path, language, branch, source, unit_id, layer, generation)
       VALUES (?, ?, 'main', ?, ?, 'baseline', 1)`,
    );
    const fileToUnit = new Map<string, ProjectUnit>();
    const addFile = (filePath: string, language: string, source: string, unitId: string): number => {
      const unit = units.find(u => u.id === unitId)!;
      fileToUnit.set(filePath, unit);
      const res = insertFile.run(filePath, language, source, unitDbIds.get(unitId)!);
      return Number(res.lastInsertRowid);
    };

    addFile(webAppPath, 'typescript', webAppSrc, 'js-ts:web');
    addFile(webFmtPath, 'typescript', 'export const fmt = (s: string) => s;\n', 'js-ts:web');
    addFile(sharedIdxPath, 'typescript', 'export const greet = () => "hi";\n', 'js-ts:packages/shared');
    const scipFileId = addFile(scipFilePath, 'typescript', scipFileSrc, 'js-ts:web');
    addFile(goMainPath, 'go', goMainSrc, 'go:services/api');
    addFile(goAuthPath, 'go', 'package auth\n', 'go:pkg/go-shared');
    addFile(rustAppPath, 'rust', rustAppSrc, 'rust:rust/crates/app');
    addFile(rustCorePath, 'rust', 'pub struct Engine;\n', 'rust:rust/crates/core');
    addFile(pyMainPath, 'python', pyMainSrc, 'python:ml');
    addFile(pyScalePath, 'python', 'def normalize(x): return x\n', 'python:ml');
    addFile(ktAppPath, 'kotlin', ktAppSrc, 'jvm:jvm/app');
    addFile(javaModelPath, 'java', 'class Model {}\n', 'jvm:jvm/core');

    // Pre-populate a SCIP-provided import row on scipFileId.
    db.prepare(
      "INSERT INTO file_imports (file_id, raw_import, layer, generation) VALUES (?, './utils/fmt', 'baseline', 1)",
    ).run(scipFileId);

    const context = makeContext(db, rootDir, {
      projectUnits: buildResolvedProjectUnits(units, fileToUnit),
    });
    await new ImportResolutionStage().execute(context, 'build');

    const resolvedTarget = (sourcePath: string, rawImport: string): string | undefined => {
      const row = db.prepare(
        `SELECT target.path
         FROM effective_file_imports fi
         JOIN effective_files src ON src.id = fi.file_id
         JOIN effective_files target ON target.id = fi.resolved_id
         WHERE src.path = ? AND fi.raw_import = ?`,
      ).get(sourcePath, rawImport) as { path: string } | undefined;
      return row?.path;
    };

    expect(resolvedTarget(webAppPath, '@/utils/fmt')).toBe(webFmtPath);
    expect(resolvedTarget(webAppPath, '@org/shared')).toBe(sharedIdxPath);
    expect(resolvedTarget(goMainPath, 'example.com/goshared/auth')).toBe(goAuthPath);
    expect(resolvedTarget(rustAppPath, 'core_lib::Engine')).toBe(rustCorePath);
    expect(resolvedTarget(pyMainPath, 'features.scale')).toBe(pyScalePath);
    expect(resolvedTarget(ktAppPath, 'com.example.core.Model')).toBe(javaModelPath);

    // Verify SCIP-sourced file did NOT get duplicate or extra source-extracted rows
    const scipImports = db.prepare(
      'SELECT raw_import, resolved_id FROM effective_file_imports WHERE file_id = ?',
    ).all(scipFileId) as Array<{ raw_import: string; resolved_id: number | null }>;
    expect(scipImports).toHaveLength(1);
    expect(scipImports[0]!.raw_import).toBe('./utils/fmt');
    expect(scipImports[0]!.resolved_id).not.toBeNull();
  });

  it('extracts and resolves source imports for changed non-SCIP overlay files', async () => {
    const pyTargetPath = writeFile(rootDir, 'ml/src/features/norm.py', 'def norm(x): return x\n');
    const pyOverlaySrc = 'from features.norm import norm\n';
    const pyOverlayPath = writeFile(rootDir, 'ml/app.py', pyOverlaySrc);

    db.prepare(
      "INSERT INTO files (path, language, branch, source, layer, generation) VALUES (?, 'python', 'main', ?, 'baseline', 1)",
    ).run(pyTargetPath, 'def norm(x): return x\n');
    db.prepare(
      "INSERT INTO dirty_files (path, branch) VALUES (?, 'main')",
    ).run(pyOverlayPath);
    db.prepare(
      "INSERT INTO files (path, language, branch, source, layer, generation) VALUES (?, 'python', 'main', ?, 'overlay', 0)",
    ).run(pyOverlayPath, pyOverlaySrc);

    const mlUnit = makeProjectUnit(rootDir, 'python:ml', 'ml', 'python', ['python']);
    const fileToUnit = new Map<string, ProjectUnit>([
      [pyTargetPath, mlUnit],
      [pyOverlayPath, mlUnit],
    ]);

    const context = makeContext(db, rootDir, {
      layer: 'overlay',
      generation: 0,
      files: [{ path: pyOverlayPath, language: 'python' }],
      projectUnits: buildResolvedProjectUnits([mlUnit], fileToUnit),
    });

    await new ImportResolutionStage().execute(context, 'update');

    const resolved = db.prepare(
      `SELECT target.path
       FROM effective_file_imports fi
       JOIN effective_files src ON src.id = fi.file_id
       JOIN effective_files target ON target.id = fi.resolved_id
       WHERE src.path = ? AND fi.raw_import = 'features.norm'`,
    ).get(pyOverlayPath) as { path: string } | undefined;
    expect(resolved?.path).toBe(pyTargetPath);
  });

  it('prefers per-unit compilationDatabasesByUnit over repo-level compdb for C/C++ includes', async () => {
    const unitADir = path.join(rootDir, 'native', 'unit-a');
    const unitBDir = path.join(rootDir, 'native', 'unit-b');
    const srcA = writeFile(rootDir, 'native/unit-a/src/a.c', '#include "cfg.h"\n');
    const hdrA = writeFile(rootDir, 'native/unit-a/inc/cfg.h', '#define UNIT_A 1\n');
    const srcB = writeFile(rootDir, 'native/unit-b/src/b.c', '#include "cfg.h"\n');
    const hdrB = writeFile(rootDir, 'native/unit-b/inc/cfg.h', '#define UNIT_B 1\n');

    writeFile(
      rootDir,
      'native/unit-a/compile_commands.json',
      JSON.stringify([{ directory: unitADir, file: srcA, arguments: ['clang', '-Iinc', '-c', srcA] }]),
    );
    writeFile(
      rootDir,
      'native/unit-b/compile_commands.json',
      JSON.stringify([{ directory: unitBDir, file: srcB, arguments: ['clang', '-Iinc', '-c', srcB] }]),
    );

    const compdbA = discoverCompilationDatabase(unitADir);
    const compdbB = discoverCompilationDatabase(unitBDir);
    expect(compdbA.database).not.toBeNull();
    expect(compdbB.database).not.toBeNull();

    const unitA = makeProjectUnit(rootDir, 'c-family:native/unit-a', 'native/unit-a', 'c-family', ['c']);
    const unitB = makeProjectUnit(rootDir, 'c-family:native/unit-b', 'native/unit-b', 'c-family', ['c']);

    for (const [filePath, source] of [
      [srcA, '#include "cfg.h"\n'],
      [hdrA, '#define UNIT_A 1\n'],
      [srcB, '#include "cfg.h"\n'],
      [hdrB, '#define UNIT_B 1\n'],
    ]) {
      db.prepare(
        "INSERT INTO files (path, language, branch, source, layer, generation) VALUES (?, 'c', 'main', ?, 'baseline', 1)",
      ).run(filePath, source);
    }

    const fileToUnit = new Map<string, ProjectUnit>([
      [srcA, unitA],
      [hdrA, unitA],
      [srcB, unitB],
      [hdrB, unitB],
    ]);
    const compilationDatabasesByUnit = new Map<string, CompdbDiscoveryResult>([
      [unitA.id, compdbA],
      [unitB.id, compdbB],
    ]);

    const context = makeContext(db, rootDir, {
      projectUnits: buildResolvedProjectUnits([unitA, unitB], fileToUnit),
      compilationDatabasesByUnit,
    });

    await new ImportResolutionStage().execute(context, 'build');

    const getResolved = (sourcePath: string) =>
      db.prepare(
        `SELECT target.path, fi.resolution_method
         FROM effective_file_imports fi
         JOIN effective_files src ON src.id = fi.file_id
         JOIN effective_files target ON target.id = fi.resolved_id
         WHERE src.path = ? AND fi.raw_import = 'cfg.h'`,
      ).get(sourcePath) as { path: string; resolution_method: string } | undefined;

    expect(getResolved(srcA)).toEqual({ path: hdrA, resolution_method: 'compilation_database' });
    expect(getResolved(srcB)).toEqual({ path: hdrB, resolution_method: 'compilation_database' });
  });
});
