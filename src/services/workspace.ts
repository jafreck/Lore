import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { discoverProjectUnits, type ResolvedProjectUnits } from '../discovery/units.js';
import { walkFiles, type FileEntry, type WalkerConfig } from '../discovery/walker.js';
import type { IndexExecutionOptions } from '../execution-policy.js';
import {
  discoverCompilationDatabase,
  ensureCompilationDatabase,
  isCompilationDatabaseUsableForScip,
  type CompdbDiscoveryResult,
  type LoadedCompilationDatabase,
  type ResponseFileLimits,
} from '../scip/compdb.js';
import { resolveScipScope } from '../scip/scope.js';
import type { IndexRunOptions, RepoPath, WorkspaceFile, WorkspaceOptions, WorkspaceService, WorkspaceSnapshot } from './contracts.js';
import type { ResolvedIndexBuilderConfiguration } from '../indexer/configuration.js';
import { fileKey, repoPath } from './keys.js';

/** Filesystem ownership for a configured checkout. Construction performs no I/O. */
export function createWorkspaceService(
  options: WorkspaceOptions,
  execution: IndexExecutionOptions = {},
  responseFileLimits?: Partial<ResponseFileLimits>,
  resolveConfiguration?: () => Promise<ResolvedIndexBuilderConfiguration>,
): WorkspaceService {
  return new Workspace(options, execution, responseFileLimits, resolveConfiguration);
}

export function discoverWorkspaceUnits(
  rootDir: string,
  files: readonly { path: string; language: string }[],
  config?: Parameters<typeof discoverProjectUnits>[2],
): ResolvedProjectUnits {
  return discoverProjectUnits(rootDir, files, config);
}

export function canonicalWorkspaceRoot(rootDir: string): string {
  try { return realpathSync(rootDir); } catch { return resolve(rootDir); }
}

/** Physical walk shared by the snapshot and legacy stages with preloaded compilation data. */
export async function walkWorkspaceFiles(
  config: WalkerConfig,
  compilation?: LoadedCompilationDatabase | null,
): Promise<FileEntry[]> {
  const rootDir = realpathSync(config.rootDir);
  const database = compilation === undefined
    ? discoverCompilationDatabase(rootDir).database
    : compilation;
  return walkFiles({ ...config, rootDir }, { rootDir, compilationDatabase: database });
}

class Workspace implements WorkspaceService {
  constructor(
    private readonly options: WorkspaceOptions,
    private readonly execution: IndexExecutionOptions,
    private readonly responseFileLimits?: Partial<ResponseFileLimits>,
    private readonly resolveConfiguration?: () => Promise<ResolvedIndexBuilderConfiguration>,
  ) {}

  get rootDir(): string { return this.options.rootDir; }

  repoPath(input: string): RepoPath {
    return repoPath(this.rootDir, input);
  }

  async snapshot(options?: IndexRunOptions): Promise<WorkspaceSnapshot> {
    options?.signal?.throwIfAborted();
    const configuration = await this.resolveConfiguration?.();
    options?.signal?.throwIfAborted();
    const rootDir = realpathSync(this.rootDir);
    const branch = resolveBranch(this.options);
    const walker: WalkerConfig = { ...this.options, rootDir };
    const compilation = discoverCompilationDatabase(rootDir, undefined, this.compdbPolicy());
    options?.signal?.throwIfAborted();
    const walked = await walkWorkspaceFiles(walker, compilation.database);
    options?.signal?.throwIfAborted();
    const units = discoverWorkspaceUnits(rootDir, walked, {
      config: configuration?.units ?? this.options.units,
    });
    const files: WorkspaceFile[] = walked.map((file) => ({
      ...file,
      key: fileKey(branch, this.repoPath(file.path)),
      absolutePath: file.path,
      ...(units.fileToUnit.has(file.path) && { unit: units.fileToUnit.get(file.path)!.id }),
    }));
    const requestedScope = configuration ? configuration.scipScope : this.options.scipScope;
    const scipScope = requestedScope
      ? resolveScipScope(walker, requestedScope, walked, units)
      : undefined;
    options?.signal?.throwIfAborted();
    return { rootDir, branch, files, units, ...(scipScope && { scipScope }) };
  }

  async compilationDatabase(
    unit?: string,
    options?: { ensure?: boolean; signal?: AbortSignal },
  ): Promise<CompdbDiscoveryResult> {
    options?.signal?.throwIfAborted();
    const rootDir = await this.unitRoot(unit, options?.signal);
    const policy = this.compdbPolicy();
    const discovery = discoverCompilationDatabase(rootDir, undefined, policy);
    if (options?.ensure === true && !isCompilationDatabaseUsableForScip(discovery.database)) {
      if (this.execution.allowBuildExecution !== true) {
        throw new Error('Compilation database generation requires an explicit host build grant');
      }
      const result = await ensureCompilationDatabase(rootDir, undefined, undefined, {
        allowBuildExecution: true,
        approvedExternalRoots: policy.approvedExternalRoots,
        responseFileLimits: policy.responseFileLimits,
        signal: options.signal,
      });
      return { database: result.database, candidates: result.candidateDiagnostics };
    }
    options?.signal?.throwIfAborted();
    return discovery;
  }

  private async unitRoot(unit?: string, signal?: AbortSignal): Promise<string> {
    const root = realpathSync(this.rootDir);
    if (unit === undefined) return root;
    if (!unit.trim()) throw new Error(`Project unit must not be empty: ${unit}`);
    const normalized = unit.trim();
    if (normalized === 'c-family') return root;
    const colon = normalized.indexOf(':');
    const ecosystem = colon >= 0 ? normalized.slice(0, colon) : undefined;
    const selector = colon >= 0 ? normalized.slice(colon + 1) : normalized;
    if (ecosystem === '') throw new Error(`Project unit ecosystem must not be empty: ${unit}`);
    if (!selector.trim()) throw new Error(`Project unit must not be empty: ${unit}`);
    const relativePath = this.repoPath(selector);
    if (relativePath === '.' && (ecosystem === undefined || ecosystem === 'c-family')) return root;
    signal?.throwIfAborted();
    const configuration = await this.resolveConfiguration?.();
    const files = await walkWorkspaceFiles({ ...this.options, rootDir: root }, null);
    signal?.throwIfAborted();
    const units = discoverWorkspaceUnits(root, files, {
      config: configuration?.units ?? this.options.units,
    });
    if (ecosystem !== undefined) {
      const match = units.unitById.get(`${ecosystem}:${relativePath}`);
      if (match) return match.absRootPath;
    } else {
      const matches = units.units.filter((candidate) => candidate.rootPath === relativePath);
      if (matches.length === 1) return matches[0]!.absRootPath;
      if (matches.length > 1) throw new Error(`Ambiguous project unit: ${unit}`);
    }
    throw new Error(`Unknown project unit: ${unit}`);
  }

  private compdbPolicy(): { approvedExternalRoots: readonly string[]; responseFileLimits?: Partial<ResponseFileLimits> } {
    return {
      approvedExternalRoots: this.execution.allowedCwdRoots ?? [],
      ...(this.responseFileLimits && { responseFileLimits: this.responseFileLimits }),
    };
  }
}

function resolveBranch(config: WalkerConfig): string {
  if (config.branch) return config.branch;
  try {
    return execFileSync(
      'git', ['-C', config.rootDir, 'rev-parse', '--abbrev-ref', 'HEAD'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim() || 'HEAD';
  } catch {
    return 'HEAD';
  }
}
