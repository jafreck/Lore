import * as fs from 'node:fs';
import * as path from 'node:path';
import type { UnitsSettingsOverrides } from '../config/units-config.js';
import type { WalkerConfig } from '../discovery/walker.js';
import type { ResolvedIndexExecutionPolicy } from '../execution-policy.js';
import type { LoreLogger } from '../logger.js';
import type { EffectiveLspSettings } from '../lsp/config.js';
import type { CompdbDiscoveryResult, ResponseFileLimits } from '../scip/compdb.js';
import type { EffectiveScipSettings } from '../scip/config.js';
import type { ResolvedScipScope } from '../scip/scope.js';
import type { FileKey, RepoPath, RunControl, StageContext, WorkspaceFile } from '../services/contracts.js';
import type { IndexRun } from './run-state.js';
import type { LspStructuralReader } from './providers/lsp-state.js';
import { lookupFileUnit } from './providers/lsp-pooling.js';
import type { IndexWriter } from './fact-writer.js';

/** Legacy fields required by stage adapters; typed stages never receive this bag. */
export interface PipelineContext {
  run: IndexRun;
  runMode?: 'build' | 'update' | 'rebuild';
  db: ConstructorParameters<typeof IndexWriter>[0];
  runId?: string;
  walkerConfig: WalkerConfig;
  lsp: EffectiveLspSettings | null;
  scip: EffectiveScipSettings | null;
  scipScope?: ResolvedScipScope;
  approvedExternalBuildRoots?: readonly string[];
  responseFileLimits?: Partial<ResponseFileLimits>;
  unitsConfig?: UnitsSettingsOverrides;
  compilationDatabasesByUnit?: Map<string, CompdbDiscoveryResult>;
  sourceCache: Map<string, string>;
  control?: RunControl;
  transaction?: <T>(work: () => T) => T;
  signal?: AbortSignal;
  deadlineAt?: number;
  assertWriterLease?: () => void;
  stagedMetadata?: Map<string, string | null>;
  execution?: ResolvedIndexExecutionPolicy;
  stagePorts?: Partial<Pick<StageContext, 'workspace' | 'sources' | 'facts' | 'provenance'>> & { lspReader?: LspStructuralReader };
  log: LoreLogger;
}

export function legacyRepoPath(root: string, input: string): RepoPath {
  const lexicalRoot = path.resolve(root);
  let canonicalRoot = lexicalRoot;
  try { canonicalRoot = fs.realpathSync(canonicalRoot); } catch { /* synthetic legacy path */ }
  let absolute = path.isAbsolute(input) ? path.resolve(input) : path.resolve(canonicalRoot, input);
  const inside = (base: string): boolean => {
    const rel = path.relative(base, absolute);
    return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
  };
  if (path.isAbsolute(input) && !inside(lexicalRoot) && !inside(canonicalRoot)) return absolute as RepoPath;
  try { absolute = fs.realpathSync(absolute); } catch { /* deleted or synthetic path */ }
  const relative = path.relative(canonicalRoot, absolute).split(path.sep).join('/');
  if (!relative || (relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative))) {
    return (relative || '.') as RepoPath;
  }
  return absolute as RepoPath;
}

export function legacyAbsolutePath(root: string, key: FileKey): string {
  return path.isAbsolute(key.path) ? key.path : path.resolve(root, key.path);
}

export function legacyFileKey(context: PipelineContext, file: string): FileKey {
  return { branch: context.run.branch, path: legacyRepoPath(context.walkerConfig.rootDir, file) };
}

export function legacyWorkspaceFile(context: PipelineContext, file: { path: string; language: string }): WorkspaceFile {
  const absolutePath = path.isAbsolute(file.path) ? file.path : path.resolve(context.walkerConfig.rootDir, file.path);
  const unit = lookupFileUnit(context.run.scope.units?.fileToUnit, absolutePath);
  return { ...file, path: absolutePath, absolutePath, key: legacyFileKey(context, absolutePath), ...(unit && { unit: unit.id }) };
}
