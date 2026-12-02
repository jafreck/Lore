/**
 * @module scip/compdb
 *
 * Discover, load, validate, and (when explicitly permitted) ensure a
 * `compile_commands.json` for C/C++ projects.
 *
 * Parsing and include-path indexing live in `./compdb-parse.ts`; build-system
 * detection and generation live in `./compdb-generate.ts`.
 */

import { realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { getLogger } from '../logger.js';
import {
  buildIncludePathIndex,
  compilationIncludePathsForFile,
  DEFAULT_RESPONSE_FILE_LIMITS,
  emptyCompilationIncludePaths,
  inferCompilationLanguage,
  MAX_COMPDB_BYTES,
  parseCompilationEntry,
  pushWarning,
  readBoundedText,
  resolveResponseFileLimits,
  tokenizeCompilerCommand,
  type CompdbIO,
  type CompdbReadIO,
  type CompilationCommandEntry,
  type CompilationDirectoryIndexNode,
  type CompilationIncludePaths,
  type ResponseFileExpansion,
  type ResponseFileLimits,
} from './compdb-parse.js';
import {
  createDefaultCompdbIO,
  detectBuildSystem,
  generateCompdb,
  type BuildSystem,
  type EnsureCompilationDatabaseOptions,
} from './compdb-generate.js';

export {
  compilationIncludePathsForFile,
  createDefaultCompdbIO,
  DEFAULT_RESPONSE_FILE_LIMITS,
  detectBuildSystem,
  emptyCompilationIncludePaths,
  generateCompdb,
  inferCompilationLanguage,
  MAX_COMPDB_BYTES,
  tokenizeCompilerCommand,
  type BuildSystem,
  type CompdbIO,
  type CompdbReadIO,
  type CompilationCommandEntry,
  type CompilationDirectoryIndexNode,
  type CompilationIncludePaths,
  type EnsureCompilationDatabaseOptions,
  type ResponseFileExpansion,
  type ResponseFileLimits,
};

// ─── Types ────────────────────────────────────────────────────────────────────

export type CompdbValidationStatus =
  | 'valid'
  | 'partial'
  | 'stale'
  | 'empty'
  | 'malformed'
  | 'unreadable'
  | 'relocated';

export interface CompdbValidation {
  valid: boolean;
  status: CompdbValidationStatus;
  totalEntries: number;
  wellFormedEntries: number;
  malformedEntries: number;
  existingFiles: number;
  missingFiles: number;
  existingDirectories: number;
  missingDirectories: number;
  /** Entries for which both the translation unit and working directory exist. */
  viableEntries: number;
  /** Entries whose source translation unit is rooted in this checkout. */
  entriesWithinRoot: number;
  /** Entries whose source and working directory both satisfy the root policy. */
  entriesWithinApprovedRoots: number;
  /** Well-formed entries rejected by the root policy. */
  entriesOutsideApprovedRoots: number;
  /** Entries that retained one or more unexpanded response-file arguments. */
  responseFileDegradedEntries: number;
  approvedRoots: string[];
  warnings: string[];
  reason?: string;
}

export interface LoadedCompilationDatabase {
  path: string;
  sha256: string;
  entries: CompilationCommandEntry[];
  includePaths: CompilationIncludePaths;
  validation: CompdbValidation;
}

export interface CompdbLoadResult {
  database: LoadedCompilationDatabase | null;
  validation: CompdbValidation;
}

export interface CompdbCandidateDiagnostic {
  path: string;
  validation: CompdbValidation;
}

export interface CompdbDiscoveryResult {
  database: LoadedCompilationDatabase | null;
  candidates: CompdbCandidateDiagnostic[];
}

export interface CompdbResult {
  path: string | null;
  buildSystem: BuildSystem;
  preExisting: boolean;
  database: LoadedCompilationDatabase | null;
  candidateDiagnostics: CompdbCandidateDiagnostic[];
  generationAttempted: boolean;
  /** Actionable reason no scip-clang-usable path could be returned. */
  failure?: string;
}

export interface CompdbPathPolicy {
  /** Host-approved out-of-tree build roots containing generated translation units. */
  approvedExternalRoots?: readonly string[];
  /** Resource limits applied independently to every compilation entry. */
  responseFileLimits?: Partial<ResponseFileLimits>;
  selectedFiles?: readonly string[];
}

// ─── Discovery & validation ───────────────────────────────────────────────────

export function compilationDatabaseCandidates(rootDir: string): string[] {
  const root = resolve(rootDir);
  return [
    join(root, 'compile_commands.json'),
    join(root, 'build', 'compile_commands.json'),
    join(root, 'builddir', 'compile_commands.json'),
    join(root, '.lore-compdb', 'compile_commands.json'),
  ];
}

function invalidValidation(
  status: Extract<CompdbValidationStatus, 'empty' | 'malformed' | 'unreadable'>,
  reason: string,
  totalEntries = 0,
  malformedEntries = 0,
  warnings: string[] = [],
): CompdbValidation {
  return {
    valid: false,
    status,
    totalEntries,
    wellFormedEntries: 0,
    malformedEntries,
    existingFiles: 0,
    missingFiles: 0,
    existingDirectories: 0,
    missingDirectories: 0,
    viableEntries: 0,
    entriesWithinRoot: 0,
    entriesWithinApprovedRoots: 0,
    entriesOutsideApprovedRoots: 0,
    responseFileDegradedEntries: 0,
    approvedRoots: [],
    warnings,
    reason,
  };
}

function isWithinRoot(rootDir: string, candidate: string): boolean {
  const rel = relative(rootDir, candidate);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

function isWithinAnyRoot(roots: readonly string[], candidate: string): boolean {
  const canonicalCandidate = canonicalForPolicy(candidate);
  return roots.some((root) => isWithinRoot(root, canonicalCandidate));
}

function canonicalForPolicy(candidate: string): string {
  try { return realpathSync(candidate); } catch { return resolve(candidate); }
}

/** Parse one compilation database and return both data and structured validity diagnostics. */
export function loadCompilationDatabase(
  compdbPath: string,
  io: CompdbReadIO = createDefaultCompdbIO(),
  rootDir = dirname(resolve(compdbPath)),
  policy: CompdbPathPolicy = {},
): CompdbLoadResult {
  const absolutePath = resolve(compdbPath);
  let rawText: string;
  try {
    rawText = readBoundedText(io, absolutePath, MAX_COMPDB_BYTES);
  } catch (error) {
    const reason = `could not read compilation database (${error instanceof Error ? error.message : String(error)})`;
    return { database: null, validation: invalidValidation('unreadable', reason) };
  }

  let rawEntries: unknown;
  try {
    rawEntries = JSON.parse(rawText) as unknown;
  } catch (error) {
    const reason = `invalid JSON (${error instanceof Error ? error.message : String(error)})`;
    return { database: null, validation: invalidValidation('malformed', reason) };
  }
  if (!Array.isArray(rawEntries)) {
    return {
      database: null,
      validation: invalidValidation('malformed', 'compilation database root must be an array'),
    };
  }
  const selectedPaths = policy.selectedFiles
    ? new Set(policy.selectedFiles.map(canonicalForPolicy))
    : null;
  const selectedEntries = selectedPaths
    ? rawEntries.filter((entry: unknown) => compilationEntrySelected(entry, absolutePath, selectedPaths))
    : rawEntries;
  if (selectedEntries.length === 0) {
    return { database: null, validation: invalidValidation('empty', 'database has no entries') };
  }

  const warnings: string[] = [];
  const responseFileLimits = resolveResponseFileLimits(policy.responseFileLimits);
  const entries: CompilationCommandEntry[] = [];
  for (let index = 0; index < selectedEntries.length; index++) {
    const entry = parseCompilationEntry(
      selectedEntries[index],
      index,
      absolutePath,
      io,
      warnings,
      responseFileLimits,
    );
    if (entry) entries.push(entry);
  }

  const malformedEntries = selectedEntries.length - entries.length;
  if (entries.length === 0) {
    return {
      database: null,
      validation: invalidValidation(
        'malformed',
        'database has no well-formed compilation entries',
        selectedEntries.length,
        malformedEntries,
        warnings,
      ),
    };
  }

  const absoluteRoot = canonicalForPolicy(rootDir);
  const approvedRoots = [...new Set([
    absoluteRoot,
    ...(policy.approvedExternalRoots ?? []).map(canonicalForPolicy),
  ])];
  const existingFiles = entries.filter(entry => io.existsSync(entry.filePath)).length;
  const existingDirectories = entries.filter(entry => io.existsSync(entry.workingDirectory)).length;
  const viableEntries = entries.filter(entry =>
    io.existsSync(entry.filePath) && io.existsSync(entry.workingDirectory)).length;
  const entriesWithinRoot = entries.filter(entry =>
    isWithinRoot(absoluteRoot, canonicalForPolicy(entry.filePath))).length;
  const entriesWithinApprovedRoots = entries.filter(entry =>
    isWithinAnyRoot(approvedRoots, entry.filePath)
      && isWithinAnyRoot(approvedRoots, entry.workingDirectory),
  ).length;
  const entriesOutsideApprovedRoots = entries.length - entriesWithinApprovedRoots;
  const responseFileDegradedEntries = entries.filter(
    (entry) => entry.responseFiles.status === 'degraded',
  ).length;
  const missingFiles = entries.length - existingFiles;
  const missingDirectories = entries.length - existingDirectories;

  if (entriesOutsideApprovedRoots > 0) {
    const reason = `database appears wholly relocated or outside the approved roots: ${entriesOutsideApprovedRoots}/${entries.length} well-formed entries select a source file or working directory outside ${approvedRoots.join(', ')}`;
    const validation: CompdbValidation = {
      valid: false,
      status: 'relocated',
      totalEntries: selectedEntries.length,
      wellFormedEntries: entries.length,
      malformedEntries,
      existingFiles,
      missingFiles,
      existingDirectories,
      missingDirectories,
      viableEntries,
      entriesWithinRoot,
      entriesWithinApprovedRoots,
      entriesOutsideApprovedRoots,
      responseFileDegradedEntries,
      approvedRoots,
      warnings,
      reason,
    };
    return { database: null, validation };
  }

  if (malformedEntries > 0) {
    pushWarning(warnings, `${malformedEntries}/${selectedEntries.length} malformed entries were ignored`);
  }
  if (missingFiles > 0) {
    pushWarning(warnings, `${missingFiles}/${entries.length} source files are missing and may be generated during a build`);
  }
  if (missingDirectories > 0) {
    pushWarning(warnings, `${missingDirectories}/${entries.length} working directories are missing`);
  }

  const completelyStale = viableEntries === 0;
  const status: CompdbValidationStatus =
    completelyStale
      ? 'stale'
      : malformedEntries > 0 || missingFiles > 0 || missingDirectories > 0 || warnings.length > 0
      ? 'partial'
      : 'valid';
  const reason = completelyStale
    ? `database has zero viable source and working-directory pairs (${entries.length} well-formed entries); it is diagnostic-only and cannot be passed to scip-clang`
    : undefined;
  const validation: CompdbValidation = {
    valid: !completelyStale,
    status,
    totalEntries: selectedEntries.length,
    wellFormedEntries: entries.length,
    malformedEntries,
    existingFiles,
    missingFiles,
    existingDirectories,
    missingDirectories,
    viableEntries,
    entriesWithinRoot,
    entriesWithinApprovedRoots,
    entriesOutsideApprovedRoots,
    responseFileDegradedEntries,
    approvedRoots,
    warnings,
    ...(reason && { reason }),
  };
  return {
    database: {
      path: absolutePath,
      sha256: createHash('sha256').update(rawText).digest('hex'),
      entries,
      includePaths: buildIncludePathIndex(entries),
      validation,
    },
    validation,
  };
}

function compilationEntrySelected(value: unknown, compdbPath: string, selectedPaths: ReadonlySet<string>): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  if (typeof entry.file !== 'string' || !entry.file.trim()) return false;
  const directory = typeof entry.directory === 'string' && entry.directory.trim()
    ? resolve(dirname(compdbPath), entry.directory)
    : dirname(compdbPath);
  return selectedPaths.has(canonicalForPolicy(resolve(directory, entry.file)));
}

/** Discover and load the first usable compilation database in candidate order. */
export function discoverCompilationDatabase(
  rootDir: string,
  io: CompdbReadIO = createDefaultCompdbIO(),
  policy: CompdbPathPolicy = {},
): CompdbDiscoveryResult {
  const candidates: CompdbCandidateDiagnostic[] = [];
  let viablePartialDatabase: LoadedCompilationDatabase | null = null;
  let diagnosticDatabase: LoadedCompilationDatabase | null = null;
  for (const candidate of compilationDatabaseCandidates(rootDir)) {
    if (!io.existsSync(candidate)) continue;
    const loaded = loadCompilationDatabase(candidate, io, rootDir, policy);
    candidates.push({ path: candidate, validation: loaded.validation });
    if (loaded.database?.validation.status === 'valid') {
      return { database: loaded.database, candidates };
    }
    if (loaded.database && isCompilationDatabaseUsableForScip(loaded.database)) {
      viablePartialDatabase ??= loaded.database;
    } else {
      diagnosticDatabase ??= loaded.database;
    }
  }
  return { database: viablePartialDatabase ?? diagnosticDatabase, candidates };
}

/** Compatibility wrapper returning only the selected compilation database path. */
export function findExistingCompdb(
  rootDir: string,
  io: CompdbReadIO = createDefaultCompdbIO(),
  policy: CompdbPathPolicy = {},
): string | null {
  const discovery = discoverCompilationDatabase(rootDir, io, policy);
  for (const candidate of discovery.candidates) {
    if (candidate.path === discovery.database?.path) continue;
    getLogger().indexing('compdb: ignoring unusable compilation database', {
      path: candidate.path,
      ...candidate.validation,
    });
  }
  return discovery.database && isCompilationDatabaseUsableForScip(discovery.database)
    ? discovery.database.path
    : null;
}

/** True only when scip-clang can consume at least one live compilation pair. */
export function isCompilationDatabaseUsableForScip(
  database: LoadedCompilationDatabase | null | undefined,
): boolean {
  return Boolean(database?.validation.valid && database.validation.viableEntries > 0);
}

export function validateCompilationDatabase(
  compdbPath: string,
  io: CompdbReadIO,
  rootDir = dirname(resolve(compdbPath)),
  policy: CompdbPathPolicy = {},
): CompdbValidation {
  return loadCompilationDatabase(compdbPath, io, rootDir, policy).validation;
}

// ─── Public API ───────────────────────────────────────────────────────────────

export async function ensureCompilationDatabase(
  rootDir: string,
  timeoutMs: number = 300_000,
  io: CompdbIO = createDefaultCompdbIO(),
  options: EnsureCompilationDatabaseOptions = {},
): Promise<CompdbResult> {
  options.signal?.throwIfAborted();
  const log = getLogger();
  const absRoot = resolve(rootDir);

  const pathPolicy: CompdbPathPolicy = {
    approvedExternalRoots: options.approvedExternalRoots,
    responseFileLimits: options.responseFileLimits,
    selectedFiles: options.selectedFiles,
  };
  const discovery = discoverCompilationDatabase(absRoot, io, pathPolicy);
  for (const candidate of discovery.candidates) {
    if (candidate.path === discovery.database?.path) continue;
    log.indexing('compdb: ignoring unusable compilation database', {
      path: candidate.path,
      ...candidate.validation,
    });
  }
  if (discovery.database && isCompilationDatabaseUsableForScip(discovery.database)) {
    log.indexing('compdb: found existing compilation database', {
      path: discovery.database.path,
      sha256: discovery.database.sha256,
      ...discovery.database.validation,
    });
    return {
      path: discovery.database.path,
      buildSystem: detectBuildSystem(absRoot, io),
      preExisting: true,
      database: discovery.database,
      candidateDiagnostics: discovery.candidates,
      generationAttempted: false,
    };
  }
  if (discovery.database) {
    log.indexing('compdb: existing database is diagnostic-only and will not be passed to scip-clang', {
      path: discovery.database.path,
      ...discovery.database.validation,
    });
  }

  const buildSystem = detectBuildSystem(absRoot, io);
  if (buildSystem === 'none') {
    log.indexing('compdb: no supported build system detected');
    return {
      path: null,
      buildSystem: 'none',
      preExisting: false,
      database: discovery.database,
      candidateDiagnostics: discovery.candidates,
      generationAttempted: false,
      failure: discovery.database?.validation.reason
        ?? 'no supported build system was detected for compilation database generation',
    };
  }

  if (options.allowBuildExecution !== true) {
    log.indexing('compdb: generation skipped because repository build execution is disabled', {
      buildSystem,
      allowBuildExecution: false,
    });
    return {
      path: null,
      buildSystem,
      preExisting: false,
      database: discovery.database,
      candidateDiagnostics: discovery.candidates,
      generationAttempted: false,
      failure: discovery.database?.validation.reason
        ?? 'compilation database generation is disabled by host policy',
    };
  }

  log.indexing(`compdb: detected ${buildSystem} build system, generating compile_commands.json...`);

  let generationFailure: string | undefined;
  try {
    const path = await generateCompdb(absRoot, buildSystem, timeoutMs, io, {
      allowBuildExecution: true,
      signal: options.signal,
    });
    if (path) {
      const loaded = loadCompilationDatabase(path, io, absRoot, pathPolicy);
      const candidateDiagnostics = [
        ...discovery.candidates,
        { path, validation: loaded.validation },
      ];
      if (loaded.database && isCompilationDatabaseUsableForScip(loaded.database)) {
        log.indexing('compdb: generated compilation database', {
          path,
          sha256: loaded.database.sha256,
          ...loaded.validation,
        });
        return {
          path,
          buildSystem,
          preExisting: false,
          database: loaded.database,
          candidateDiagnostics,
          generationAttempted: true,
        };
      }
      log.indexing('compdb: generated unusable compilation database', {
        path,
        ...loaded.validation,
      });
      return {
        path: null,
        buildSystem,
        preExisting: false,
        database: loaded.database ?? discovery.database,
        candidateDiagnostics,
        generationAttempted: true,
        failure: loaded.validation.reason ?? 'generated compilation database is unusable by scip-clang',
      };
    }
    log.indexing('compdb: build system configuration produced no compile_commands.json');
    generationFailure = 'build system configuration produced no compile_commands.json';
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const stderr = (error as { stderr?: string }).stderr;
    log.indexing(`compdb: generation failed: ${msg}${stderr ? '\n' + stderr : ''}`);
    generationFailure = `compilation database generation failed: ${msg}`
      + (stderr ? `; ${stderr.trim().slice(-500)}` : '');
  }

  return {
    path: null,
    buildSystem,
    preExisting: false,
    database: discovery.database,
    candidateDiagnostics: discovery.candidates,
    generationAttempted: true,
    failure: generationFailure
      ?? discovery.database?.validation.reason
      ?? 'no usable compilation database was available',
  };
}
