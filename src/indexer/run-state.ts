import type { ResolvedProjectUnits } from '../discovery/units.js';
import type { FileKey, SymbolKey } from '../services/contracts.js';

interface RunContext { run: IndexRun; }

/** Legacy stages may still supply bare paths; discovery adds the logical fields when available. */
export interface IndexScopeFile {
  path: string;
  language: string;
  key?: FileKey;
  absolutePath?: string;
  unit?: string;
}

export interface IndexScope {
  readonly files: IndexScopeFile[];
  readonly selectedFiles?: readonly IndexScopeFile[];
  units?: ResolvedProjectUnits;
  unitRowIds?: ReadonlyMap<string, number>;
}

export interface ProviderCoverage {
  readonly sourcedFiles: ReadonlySet<string>;
  sourcedFilesKnown: boolean;
  readonly coveredLanguages: ReadonlySet<string>;
  readonly enrichedFiles: ReadonlySet<string>;
  sourceFiles(files: Iterable<string>): void;
  coverLanguages(languages: Iterable<string>): void;
  enrichFiles(files: Iterable<string>): void;
}

/** Mutation boundary shared by discovery and all overlay-derived stages. */
export class OverlayDelta {
  private readonly changedSet = new Set<string>();
  private readonly affectedSet = new Set<string>();
  private readonly staleIds = new Set<number>();
  private readonly staleKeys = new Map<string, SymbolKey>();
  get changedPaths(): ReadonlySet<string> { return this.changedSet; }
  get affectedPaths(): ReadonlySet<string> { return this.affectedSet; }
  get staleSymbolIds(): ReadonlySet<number> { return this.staleIds; }
  get staleSymbols(): readonly SymbolKey[] { return [...this.staleKeys.values()]; }

  constructor(readonly requestedPaths: readonly string[] = []) {}

  changed(path: string): void {
    this.changedSet.add(path);
    this.affectedSet.add(path);
  }

  affected(path: string): void {
    this.affectedSet.add(path);
  }

  stale(ids: Iterable<number>): void {
    for (const id of ids) if (Number.isSafeInteger(id) && id > 0) this.staleIds.add(id);
  }

  staleSymbol(id: number, key: SymbolKey): void {
    this.stale([id]);
    const token = symbolToken(key);
    if (!this.staleKeys.has(token)) this.staleKeys.set(token, key);
  }
}

function symbolToken(key: SymbolKey): string {
  if (key.kind === 'provider') return JSON.stringify(['provider', key.provider, key.id, key.file ? [key.file.branch, key.file.path] : null]);
  return JSON.stringify(['local', key.file.branch, key.file.path, key.name, key.symbolKind,
    key.selection.line, key.selection.character, key.parent ? symbolToken(key.parent) : null]);
}

export type IndexRun =
  | { kind: 'baseline'; branch: string; generation: number; scope: IndexScope; coverage: ProviderCoverage }
  | { kind: 'overlay'; branch: string; generation: 0; scope: IndexScope; coverage: ProviderCoverage; delta: OverlayDelta };

export function createIndexRun(
  branch: string,
  mode: { kind: 'baseline'; generation: number } | { kind: 'overlay'; changedFiles: readonly string[] },
  scope: IndexScope = { files: [] },
): IndexRun {
  const sourcedFiles = new Set<string>();
  const coveredLanguages = new Set<string>();
  const enrichedFiles = new Set<string>();
  const coverage: ProviderCoverage = {
    sourcedFiles, coveredLanguages, enrichedFiles, sourcedFilesKnown: false,
    sourceFiles(files) { for (const file of files) sourcedFiles.add(file); this.sourcedFilesKnown = true; },
    coverLanguages(languages) { for (const language of languages) coveredLanguages.add(language); },
    enrichFiles(files) { for (const file of files) enrichedFiles.add(file); },
  };
  return mode.kind === 'baseline'
    ? { kind: 'baseline', branch, generation: mode.generation, scope, coverage }
    : { kind: 'overlay', branch, generation: 0, scope, coverage, delta: new OverlayDelta(mode.changedFiles) };
}

export function getIndexRun(context: RunContext): IndexRun {
  return context.run;
}

export function getOverlayDelta(context: RunContext): OverlayDelta {
  const run = getIndexRun(context);
  if (run.kind === 'overlay') return run.delta;
  throw new Error('Overlay delta is only available for an overlay run');
}

export function setIndexUnits(context: RunContext, units: ResolvedProjectUnits, unitRowIds?: Map<string, number>): void {
  const scope = getIndexRun(context).scope;
  scope.units = units;
  if (unitRowIds) scope.unitRowIds = unitRowIds;
}

export function setScipCoverage(context: RunContext, files: ReadonlySet<string>, languages: ReadonlySet<string>): void {
  const coverage = getIndexRun(context).coverage;
  coverage.sourcedFilesKnown = true;
  coverage.sourceFiles(files);
  coverage.coverLanguages(languages);
}
