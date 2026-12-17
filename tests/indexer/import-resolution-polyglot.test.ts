import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { testPipelineContext } from '../helpers/pipeline-context.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { openDb, type Database } from '../../src/db/schema.js';
import { discoverProjectUnits, persistProjectUnits } from '../../src/discovery/units.js';
import { ImportResolutionStage } from '../../src/indexer/stages/import-resolution.js';
import type { PipelineContext } from '../../src/indexer/pipeline.js';
import { initLogger, LogLevel, resetLogger } from '../../src/logger.js';
import { discoverCompilationDatabase } from '../../src/scip/compdb.js';

function writeFile(root: string, relPath: string, content: string): string {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

describe('ImportResolutionStage polyglot unit-rooted resolution', () => {
  let rootDir: string;
  let db: Database.Database;

  beforeEach(() => {
    resetLogger();
    rootDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lore-import-polyglot-')));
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

  it('resolves unit-rooted TS aliases and Go module imports using indexedFiles while ignoring unindexed dist/ files', async () => {
    // TS unit under web/ with alias @/* -> src/* plus unindexed dist/util.js on disk
    writeFile(rootDir, 'web/package.json', JSON.stringify({ name: '@acme/web' }));
    writeFile(rootDir, 'web/tsconfig.json', JSON.stringify({
      compilerOptions: {
        baseUrl: '.',
        paths: {
          '@/*': ['src/*'],
          '@dist/*': ['dist/*'],
        },
      },
    }));
    const webApp = writeFile(rootDir, 'web/src/app.ts', 'import "@/util";\nimport "@dist/generated";\n');
    const webUtil = writeFile(rootDir, 'web/src/util.ts', 'export const u = 1;\n');
    // Unindexed build artifact exists on disk, NOT in DB `files`
    writeFile(rootDir, 'web/dist/generated.js', 'export const g = 2;\n');

    // Go unit under services/api/
    writeFile(rootDir, 'services/api/go.mod', 'module example.com/api\n');
    const apiMain = writeFile(rootDir, 'services/api/main.go', 'package main\n');
    const apiAuth = writeFile(rootDir, 'services/api/pkg/auth/auth.go', 'package auth\n');

    const indexed = [
      { path: webApp, language: 'typescript', source: 'import "@/util";\nimport "@dist/generated";\n' },
      { path: webUtil, language: 'typescript', source: 'export const u = 1;\n' },
      { path: apiMain, language: 'go', source: 'package main\n' },
      { path: apiAuth, language: 'go', source: 'package auth\n' },
    ];
    const projectUnits = discoverProjectUnits(rootDir, indexed);
    const unitRowIds = persistProjectUnits(db, 'main', 1, projectUnits.units);

    const insertFile = db.prepare(
      `INSERT INTO files (path, language, branch, source, layer, generation, unit_id)
       VALUES (?, ?, 'main', ?, 'baseline', 1, ?)`,
    );
    const fileIds = new Map<string, number>();
    for (const file of indexed) {
      const unit = projectUnits.fileToUnit.get(file.path);
      const info = insertFile.run(
        file.path,
        file.language,
        file.source,
        unit ? (unitRowIds.get(unit.id) ?? null) : null,
      ) as { lastInsertRowid: number | bigint };
      fileIds.set(file.path, Number(info.lastInsertRowid));
    }

    const insertImport = db.prepare(
      `INSERT INTO file_imports (file_id, raw_import, resolution_method, layer, generation)
       VALUES (?, ?, 'unresolved', 'baseline', 1)`,
    );
    insertImport.run(fileIds.get(webApp)!, '@/util');
    insertImport.run(fileIds.get(webApp)!, '@dist/generated');
    insertImport.run(fileIds.get(apiMain)!, 'example.com/api/pkg/auth');

    const context: PipelineContext = testPipelineContext({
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
      projectUnits,
      unitRowIds,
    });

    await new ImportResolutionStage().execute(context, 'build');

    const rows = db.prepare(
      `SELECT src.path AS from_path, fi.raw_import, dst.path AS to_path, fi.resolution_method
       FROM file_imports fi
       JOIN files src ON src.id = fi.file_id
       LEFT JOIN files dst ON dst.id = fi.resolved_id
       ORDER BY fi.id`,
    ).all() as Array<{
      from_path: string;
      raw_import: string;
      to_path: string | null;
      resolution_method: string;
    }>;

    expect(rows).toEqual([
      {
        from_path: webApp,
        raw_import: '@/util',
        to_path: webUtil,
        resolution_method: 'filesystem_exact',
      },
      {
        // Unindexed web/dist/generated.js must NOT be resolved via filesystem stat
        from_path: webApp,
        raw_import: '@dist/generated',
        to_path: null,
        resolution_method: 'external_dependency',
      },
      {
        from_path: apiMain,
        raw_import: 'example.com/api/pkg/auth',
        to_path: apiAuth,
        resolution_method: 'filesystem_exact',
      },
    ]);
  });

  it('resolves C/C++ includes using per-unit compilationDatabasesByUnit with repo fallback', async () => {
    writeFile(rootDir, 'native/alpha/Makefile', 'all:\n');
    const alphaMain = writeFile(rootDir, 'native/alpha/src/main.c', '#include "config.h"\n');
    const alphaHeader = writeFile(rootDir, 'native/alpha/inc/config.h', '#define ALPHA 1\n');

    writeFile(rootDir, 'native/beta/Makefile', 'all:\n');
    const betaMain = writeFile(rootDir, 'native/beta/src/main.c', '#include "config.h"\n');
    const betaHeader = writeFile(rootDir, 'native/beta/inc/config.h', '#define BETA 1\n');

    writeFile(
      rootDir,
      'native/alpha/compile_commands.json',
      JSON.stringify([{
        directory: path.join(rootDir, 'native/alpha'),
        file: alphaMain,
        arguments: ['clang', `-I${path.dirname(alphaHeader)}`, '-c', alphaMain],
      }]),
    );
    writeFile(
      rootDir,
      'native/beta/compile_commands.json',
      JSON.stringify([{
        directory: path.join(rootDir, 'native/beta'),
        file: betaMain,
        arguments: ['clang', `-I${path.dirname(betaHeader)}`, '-c', betaMain],
      }]),
    );

    const indexed = [
      { path: alphaMain, language: 'c', source: '#include "config.h"\n' },
      { path: alphaHeader, language: 'c', source: '#define ALPHA 1\n' },
      { path: betaMain, language: 'c', source: '#include "config.h"\n' },
      { path: betaHeader, language: 'c', source: '#define BETA 1\n' },
    ];
    const projectUnits = discoverProjectUnits(rootDir, indexed);
    const unitRowIds = persistProjectUnits(db, 'main', 1, projectUnits.units);

    const insertFile = db.prepare(
      `INSERT INTO files (path, language, branch, source, layer, generation, unit_id)
       VALUES (?, ?, 'main', ?, 'baseline', 1, ?)`,
    );
    for (const file of indexed) {
      const unit = projectUnits.fileToUnit.get(file.path);
      insertFile.run(
        file.path,
        file.language,
        file.source,
        unit ? (unitRowIds.get(unit.id) ?? null) : null,
      );
    }

    const alphaCompdb = discoverCompilationDatabase(path.join(rootDir, 'native/alpha'), undefined, {
      approvedExternalRoots: [rootDir],
    });
    const betaCompdb = discoverCompilationDatabase(path.join(rootDir, 'native/beta'), undefined, {
      approvedExternalRoots: [rootDir],
    });

    const context: PipelineContext = testPipelineContext({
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
      projectUnits,
      unitRowIds,
      compilationDatabasesByUnit: new Map([
        ['c-family:native/alpha', alphaCompdb],
        ['c-family:native/beta', betaCompdb],
      ]),
    });

    await new ImportResolutionStage().execute(context, 'build');

    const resolved = db.prepare(
      `SELECT src.path AS from_path, dst.path AS to_path, fi.resolution_method
       FROM file_imports fi
       JOIN files src ON src.id = fi.file_id
       JOIN files dst ON dst.id = fi.resolved_id
       WHERE fi.raw_import = 'config.h'
       ORDER BY src.path`,
    ).all() as Array<{ from_path: string; to_path: string; resolution_method: string }>;

    expect(resolved).toEqual([
      { from_path: alphaMain, to_path: alphaHeader, resolution_method: 'compilation_database' },
      { from_path: betaMain, to_path: betaHeader, resolution_method: 'compilation_database' },
    ]);
  });
});
