import type { ResolvedProjectUnits } from '../discovery/units.js';

interface RunContext {
  run?: IndexRun;
  branch: string;
  layer: 'baseline' | 'overlay';
  generation: number;
  files: Array<{ path: string; language: string }>;
  walkedFiles?: Array<{ path: string; language: string }>;
  projectUnits?: ResolvedProjectUnits;
  unitRowIds?: Map<string, number>;
  scipSourcedFiles?: ReadonlySet<string>;
  scipCoveredLanguages?: ReadonlySet<string>;
  scipSourcedLanguages?: ReadonlySet<string>;
  lspEnrichedFiles?: Set<string>;
  changedFiles?: string[];
  changedSourcePaths: string[];
  affectedFilePaths?: string[];
  staleSymbolIds: number[];
}

export interface IndexScope {
  readonly files: Array<{ path: string; language: string }>;
  readonly selectedFiles?: ReadonlyArray<{ path: string; language: string }>;
  units?: ResolvedProjectUnits;
  unitRowIds?: Map<string, number>;
}

export interface ProviderCoverage {
  readonly sourcedFiles: Set<string>;
  sourcedFilesKnown: boolean;
  readonly coveredLanguages: Set<string>;
  readonly enrichedFiles: Set<string>;
}

/** Mutation boundary shared by discovery and all overlay-derived stages. */
export class OverlayDelta {
  readonly changedPaths = new Set<string>();
  readonly affectedPaths = new Set<string>();
  readonly staleSymbolIds = new Set<number>();

  constructor(readonly requestedPaths: readonly string[] = []) {}

  changed(path: string): void {
    this.changedPaths.add(path);
    this.affectedPaths.add(path);
  }

  affected(path: string): void {
    this.affectedPaths.add(path);
  }

  stale(ids: Iterable<number>): void {
    for (const id of ids) if (Number.isSafeInteger(id) && id > 0) this.staleSymbolIds.add(id);
  }
}

export type IndexRun =
  | { kind: 'baseline'; branch: string; generation: number; scope: IndexScope; coverage: ProviderCoverage }
  | { kind: 'overlay'; branch: string; generation: 0; scope: IndexScope; coverage: ProviderCoverage; delta: OverlayDelta };

export function createIndexRun(
  branch: string,
  mode: { kind: 'baseline'; generation: number } | { kind: 'overlay'; changedFiles: readonly string[] },
  scope: IndexScope = { files: [] },
): IndexRun {
  const coverage: ProviderCoverage = { sourcedFiles: new Set(), sourcedFilesKnown: false, coveredLanguages: new Set(), enrichedFiles: new Set() };
  return mode.kind === 'baseline'
    ? { kind: 'baseline', branch, generation: mode.generation, scope, coverage }
    : { kind: 'overlay', branch, generation: 0, scope, coverage, delta: new OverlayDelta(mode.changedFiles) };
}

/** Compatibility for programmatic custom stages that construct a context directly. */
export function getIndexRun(context: RunContext): IndexRun {
  if (context.run) return context.run;
  const scope: IndexScope = {
    files: context.files, selectedFiles: context.walkedFiles,
    units: context.projectUnits, unitRowIds: context.unitRowIds,
  };
  const run = createIndexRun(context.branch, context.layer === 'overlay'
    ? { kind: 'overlay', changedFiles: context.changedFiles ?? [] }
    : { kind: 'baseline', generation: context.generation }, scope);
  if (context.scipSourcedFiles) {
    run.coverage.sourcedFilesKnown = true;
    for (const path of context.scipSourcedFiles) run.coverage.sourcedFiles.add(path);
  }
  for (const language of context.scipCoveredLanguages ?? context.scipSourcedLanguages ?? []) run.coverage.coveredLanguages.add(language);
  if (context.lspEnrichedFiles) for (const path of context.lspEnrichedFiles) run.coverage.enrichedFiles.add(path);
  if (run.kind === 'overlay') {
    for (const path of context.changedSourcePaths) run.delta.changed(path);
    for (const path of context.affectedFilePaths ?? []) run.delta.affected(path);
    run.delta.stale(context.staleSymbolIds);
  }
  context.run = run;
  return run;
}

export function getOverlayDelta(context: RunContext, mode?: 'build' | 'update'): OverlayDelta {
  const run = getIndexRun(context);
  if (run.kind === 'overlay') return run.delta;
  if (mode === 'update') {
    const delta = new OverlayDelta(context.changedFiles);
    for (const path of context.changedSourcePaths) delta.changed(path);
    for (const path of context.affectedFilePaths ?? []) delta.affected(path);
    delta.stale(context.staleSymbolIds);
    return delta;
  }
  throw new Error('Overlay delta is only available for an overlay run');
}

export function setIndexUnits(context: RunContext, units: ResolvedProjectUnits, unitRowIds?: Map<string, number>): void {
  const scope = getIndexRun(context).scope;
  context.projectUnits = scope.units = units;
  if (unitRowIds) context.unitRowIds = scope.unitRowIds = unitRowIds;
}

export function setScipCoverage(context: RunContext, files: ReadonlySet<string>, languages: ReadonlySet<string>): void {
  const coverage = getIndexRun(context).coverage;
  coverage.sourcedFilesKnown = true;
  for (const path of files) coverage.sourcedFiles.add(path);
  for (const language of languages) coverage.coveredLanguages.add(language);
  context.scipSourcedFiles = coverage.sourcedFiles;
  context.scipSourcedLanguages = context.scipCoveredLanguages = coverage.coveredLanguages;
}
