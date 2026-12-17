import type { PipelineContext } from '../../src/indexer/pipeline.js';
import { createIndexRun, type IndexRun } from '../../src/indexer/run-state.js';

type Legacy = {
  branch?: string;
  layer?: 'baseline' | 'overlay'; generation?: number; files?: Array<{ path: string; language: string }>;
  changedFiles?: string[]; changedSourcePaths?: string[]; staleSymbolIds?: number[]; affectedFilePaths?: string[];
  walkedFiles?: Array<{ path: string; language: string }>; projectUnits?: NonNullable<IndexRun['scope']['units']>;
  unitRowIds?: Map<string, number>; scipSourcedFiles?: ReadonlySet<string>; scipSourcedLanguages?: ReadonlySet<string>;
  scipCoveredLanguages?: ReadonlySet<string>; lspEnrichedFiles?: Set<string>;
};

export type TestPipelineOverrides = Partial<Omit<PipelineContext, 'run'>> & Legacy;

export function testPipelineContext(
  base: Omit<PipelineContext, 'run'> & Legacy,
  overrides: TestPipelineOverrides = {},
): PipelineContext {
  const input = { ...base, ...overrides };
  const { layer, generation, files, changedFiles, changedSourcePaths, staleSymbolIds, affectedFilePaths, walkedFiles,
    projectUnits, unitRowIds, scipSourcedFiles, scipSourcedLanguages, scipCoveredLanguages, lspEnrichedFiles, ...context } = input;
  const mode = layer ?? (changedFiles !== undefined ? 'overlay' : 'baseline');
  const { branch = 'main', ...rest } = context;
  const run = createIndexRun(branch, mode === 'overlay'
    ? { kind: 'overlay', changedFiles: changedFiles ?? [] } : { kind: 'baseline', generation: generation ?? 1 },
  { files: files ?? [], selectedFiles: walkedFiles, units: projectUnits, unitRowIds });
  if (scipSourcedFiles) {
    run.coverage.sourcedFilesKnown = true;
    run.coverage.sourceFiles(scipSourcedFiles);
  }
  run.coverage.coverLanguages(scipCoveredLanguages ?? scipSourcedLanguages ?? []);
  run.coverage.enrichFiles(lspEnrichedFiles ?? []);
  if (run.kind === 'overlay') {
    for (const file of changedSourcePaths ?? []) run.delta.changed(file);
    for (const file of affectedFilePaths ?? []) run.delta.affected(file);
    for (const file of changedFiles ?? []) if (!run.delta.changedPaths.has(file)) run.delta.affected(file);
    run.delta.stale(staleSymbolIds ?? []);
  }
  return { ...rest, run };
}
