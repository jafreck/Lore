import type { PipelineContext, PipelineStage } from '../pipeline.js';
import { throwIfPipelineCancelled } from '../pipeline.js';
import { getIndexRun, getOverlayDelta } from '../run-state.js';
import { IndexWriter } from '../fact-writer.js';
import { WriteResolutionService } from '../../resolution/call-graph.js';
import type { ResolverUnitContext } from '../../resolution/resolver.js';
import {
  compilationIncludePathsForFile,
  discoverCompilationDatabase,
  type CompilationIncludePaths,
} from '../../scip/compdb.js';

export { extractCIncludes, IncludePathIndex, IMPORT_RESOLUTION_BATCH_LIMITS } from '../../resolution/write-resolution.js';
export type { ImportResolutionBatchLimits, IncludeFallbackMatch } from '../../resolution/write-resolution.js';

export class ImportResolutionStage implements PipelineStage {
  readonly name = 'import-resolution';

  async execute(context: PipelineContext, _mode: 'build' | 'update'): Promise<void> {
    const { db, walkerConfig } = context;
    const run = getIndexRun(context);
    const writer = new IndexWriter(db, run.kind, run.generation);
    let compdbLogged = false;
    const getCompilationIncludePaths = (unit?: ResolverUnitContext): CompilationIncludePaths[] => {
      if (!context.compilationDatabasesByUnit) {
        const discovery = discoverCompilationDatabase(walkerConfig.rootDir, undefined, {
          approvedExternalRoots: context.approvedExternalBuildRoots ?? context.scip?.allowedCwdRoots ?? [],
          responseFileLimits: context.responseFileLimits,
        });
        context.compilationDatabasesByUnit = new Map([['c-family:.', discovery]]);
      }
      if (!compdbLogged) {
        for (const discovery of context.compilationDatabasesByUnit.values()) {
          for (const candidate of discovery.candidates) {
            if (candidate.path === discovery.database?.path) continue;
            context.log.indexing('compdb: import resolution ignored unusable candidate', {
              path: candidate.path,
              ...candidate.validation,
            });
          }
        }
        compdbLogged = true;
      }
      const ordered: CompilationIncludePaths[] = [];
      const seen = new Set<CompilationIncludePaths>();
      const push = (paths: CompilationIncludePaths | undefined): void => {
        if (paths && !seen.has(paths)) {
          seen.add(paths);
          ordered.push(paths);
        }
      };
      if (unit) push(context.compilationDatabasesByUnit.get(unit.id)?.database?.includePaths);
      push(context.compilationDatabasesByUnit.get('c-family:.')?.database?.includePaths);
      for (const discovery of context.compilationDatabasesByUnit.values()) push(discovery.database?.includePaths);
      return ordered;
    };

    new WriteResolutionService(db).resolveImports({
      branch: run.branch,
      layer: run.kind,
      generation: run.generation,
      rootDir: walkerConfig.rootDir,
      paths: run.kind === 'overlay'
        ? [...new Set([...run.scope.files.map((file) => file.path), ...getOverlayDelta(context).changedPaths])]
        : run.scope.files.map((file) => file.path),
      units: run.scope.units,
      getCompilationIncludePaths,
      includePathsForFile: compilationIncludePathsForFile,
      writeImport: (fileId, raw) => { writer.import(fileId, { raw }); },
      checkpoint: () => throwIfPipelineCancelled(context),
      log: (stats) => context.log.indexing('imports resolved', stats),
    });
  }
}
