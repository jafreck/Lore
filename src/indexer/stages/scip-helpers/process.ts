/**
 * @module indexer/stages/scip-helpers/process
 *
 * SCIP binary invocation, subprocess management, and index file handling.
 */

import * as fs from 'node:fs';
import * as crypto from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  DEFAULT_SCIP_INDEXER_REGISTRY,
  SCIP_SUPPORTED_LANGUAGES,
  collectHoistedBinDirs,
  resolveScipIndexerRegistry,
  type ResolvedScipIndexerCommand,
} from '../../../scip/registry.js';
import {
  DEFAULT_SCIP_C_FAMILY_TIMEOUT_MS,
  DEFAULT_SCIP_CONCURRENCY,
  type EffectiveScipSettings,
} from '../../../scip/config.js';
import { resolveApprovedCommandCwd } from '../../../execution-policy.js';
import { getLogger } from '../../../logger.js';
import { getSpecsForLanguage, installScipIndexer, type ScipInstallSpec } from '../../../scip/installer.js';
import {
  ensureCompilationDatabase,
  loadCompilationDatabase,
  type CompdbCandidateDiagnostic,
  type LoadedCompilationDatabase,
  type ResponseFileLimits,
} from '../../../scip/compdb.js';
import { detectLanguageForPath, type FileEntry } from '../../../discovery/walker.js';
import type { ProjectUnit } from '../../../discovery/units.js';
import {
  filterCompilationDatabase,
  type FilteredCompilationDatabaseIdentity,
  type ResolvedScipScope,
} from '../../../scip/scope.js';
import {
  hasCompilerErrors,
  isScipClangCommand,
  parseCompilerDiagnostics,
  type CompilerDiagnosticEvidence,
  type ScipProcessOutput,
} from '../../../scip/diagnostics.js';

export const MAX_SCIP_PROCESS_OUTPUT_BYTES = 8 * 1024 * 1024;

// ─── IO interface ───────────────────────────────────────────────────────────

/** Injectable I/O seam for testing `loadScipIndexes`. */
export interface ScipCompilationDatabaseResult {
  path: string | null;
  buildSystem?: string;
  preExisting?: boolean;
  database?: LoadedCompilationDatabase | null;
  candidateDiagnostics?: CompdbCandidateDiagnostic[];
  generationAttempted?: boolean;
  failure?: string;
  filtered?: FilteredCompilationDatabaseIdentity;
}

export interface ScipUnitCompilationDatabaseDiagnostic {
  compilationDatabase: ScipCompilationDatabaseResult;
  indexerCommand: string;
  unitRoot: string;
}

export interface ScipIndexLoadDiagnostics {
  detectedLanguages?: string[];
  indexers?: ScipIndexerLoadDiagnostic[];
  cCpp?: {
    compilationDatabase: ScipCompilationDatabaseResult;
    indexerCommand: string;
  };
  cCppByUnit?: Record<string, ScipUnitCompilationDatabaseDiagnostic>;
}

export interface ScipIndexerLoadDiagnostic {
  source: 'precomputed' | 'command';
  indexer: string;
  languages: string[];
  unitKey?: string;
  unitRoot?: string;
  status: 'succeeded' | 'failed' | 'unavailable' | 'skipped';
  attempted: boolean;
  startedAt?: number;
  completedAt?: number;
  outputPath?: string;
  outputBytes?: number;
  outputSha256?: string;
  arguments?: string[];
  /** Position of this indexer's bytes in the returned buffer array. */
  bufferIndex?: number;
  message?: string;
  compilerDiagnostics?: CompilerDiagnosticEvidence;
}

export interface ScipProcessIO {
  existsSync(path: string): boolean;
  realpathSync(path: string): string;
  readFileSync(path: string): Uint8Array;
  unlinkSync(path: string): void;
  execFile(cmd: string, args: string[], opts: { cwd: string; timeout: number; signal?: AbortSignal }): Promise<ScipProcessOutput>;
  installScipIndexer(spec: ScipInstallSpec): Promise<{ installed: boolean; path?: string | null; error?: string }>;
  ensureCompilationDatabase(
    rootDir: string,
    timeoutMs: number,
    allowBuildExecution: boolean,
    signal?: AbortSignal,
    approvedExternalRoots?: readonly string[],
    responseFileLimits?: Partial<ResponseFileLimits>,
    selectedFiles?: readonly string[],
  ): Promise<ScipCompilationDatabaseResult>;
}

export function createDefaultScipProcessIO(): ScipProcessIO {
  const execFileAsync = promisify(execFile);
  return {
    existsSync: (p) => existsSync(p),
    realpathSync: (p) => fs.realpathSync.native(p),
    readFileSync: (p) => readFileSync(p),
    unlinkSync: (p) => { try { fs.unlinkSync(p); } catch { /* best effort */ } },
    execFile: (cmd, args, opts) => {
      const hoistedBins = collectHoistedBinDirs();
      const currentPath = process.env.PATH ?? '';
      const pathEntries = currentPath.split(delimiter).filter(Boolean);
      const mergedPath = [...new Set([...hoistedBins, ...pathEntries])].join(delimiter);
      return execFileAsync(cmd, args, {
        ...opts,
        env: { ...process.env, PATH: mergedPath },
        encoding: 'utf8',
        maxBuffer: MAX_SCIP_PROCESS_OUTPUT_BYTES,
      });
    },
    installScipIndexer: (spec) => installScipIndexer(spec),
    ensureCompilationDatabase: (
      rootDir,
      timeoutMs,
      allowBuildExecution,
      signal,
      approvedExternalRoots,
      responseFileLimits,
      selectedFiles,
    ) => ensureCompilationDatabase(rootDir, timeoutMs, undefined, {
      allowBuildExecution,
      ...(signal && { signal }),
      ...(approvedExternalRoots && { approvedExternalRoots }),
      ...(responseFileLimits && { responseFileLimits }),
      ...(selectedFiles && { selectedFiles }),
    }),
  };
}

// ─── tsconfig generation ────────────────────────────────────────────────────

/** Fields that only affect build output, not type-checking or SCIP indexing. */
const TSCONFIG_BUILD_ONLY_FIELDS = [
  'outDir', 'rootDir', 'declaration', 'declarationMap', 'declarationDir',
  'sourceMap', 'inlineSourceMap', 'inlineSources', 'composite',
  'tsBuildInfoFile', 'emitDeclarationOnly',
] as const;

function parseJsonc(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    const stripped = text
      .replace(
        /"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//gu,
        (match) => (match.startsWith('"') ? match : ''),
      )
      .replace(/,\s*([}\]])/gu, '$1');
    return JSON.parse(stripped);
  }
}

function resolveRelativeTsconfigExtends(fromDir: string, spec: string): string | null {
  if (!spec.startsWith('./') && !spec.startsWith('../') && spec !== '.' && spec !== '..') {
    return null;
  }
  const direct = resolve(fromDir, spec);
  if (existsSync(direct) && fs.statSync(direct).isFile()) return direct;
  if (!direct.endsWith('.json')) {
    const withJson = `${direct}.json`;
    if (existsSync(withJson) && fs.statSync(withJson).isFile()) return withJson;
  }
  const asDir = join(direct, 'tsconfig.json');
  if (existsSync(asDir) && fs.statSync(asDir).isFile()) return asDir;
  return null;
}

function resolveTsconfigConfig(
  tsconfigPath: string,
  visited: Set<string> = new Set(),
  depth = 0,
): { compilerOptions: Record<string, unknown>; exclude?: string[] } {
  const absPath = resolve(tsconfigPath);
  if (depth > 10 || visited.has(absPath)) return { compilerOptions: {} };
  visited.add(absPath);

  const raw = parseJsonc(readFileSync(absPath, 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('tsconfig root must be a JSON object');
  }
  const record = raw as Record<string, unknown>;
  const mergedOptions: Record<string, unknown> = {};

  const rawExtends = record['extends'];
  const extendSpecs = typeof rawExtends === 'string'
    ? [rawExtends]
    : Array.isArray(rawExtends)
      ? rawExtends.filter((entry): entry is string => typeof entry === 'string')
      : [];

  for (const spec of extendSpecs) {
    const basePath = resolveRelativeTsconfigExtends(dirname(absPath), spec);
    if (!basePath) continue;
    try {
      const base = resolveTsconfigConfig(basePath, visited, depth + 1);
      Object.assign(mergedOptions, base.compilerOptions);
    } catch {
      // Ignore unreadable or non-JSON base configs so child options still apply.
    }
  }

  const ownOptions = record['compilerOptions'];
  if (ownOptions && typeof ownOptions === 'object' && !Array.isArray(ownOptions)) {
    Object.assign(mergedOptions, ownOptions as Record<string, unknown>);
  }

  const rawExclude = record['exclude'];
  const exclude = Array.isArray(rawExclude)
    ? rawExclude.filter((entry): entry is string => typeof entry === 'string')
    : undefined;

  return { compilerOptions: mergedOptions, exclude };
}

/**
 * Generate a temporary tsconfig that includes **all** `.ts`/`.tsx` files
 * in `unitRootDir`, so `scip-typescript` indexes tests and other files
 * excluded by the project's production tsconfig.
 *
 * The file is written to `os.tmpdir()` so the indexed repo is never mutated.
 * Include/exclude globs use absolute paths rooted at `unitRootDir` so
 * `scip-typescript` resolves source files correctly even though the
 * tsconfig lives elsewhere.
 *
 * Resolves relative `extends` chains cleanly, merges `compilerOptions`, and
 * strips build-only compiler options (`outDir`, `rootDir`, `declaration`,
 * etc.) that would conflict with the broad `include` and are irrelevant
 * for SCIP analysis. Preserves all type-checking options (`strict`,
 * `paths`, `baseUrl`, etc.) so SCIP still resolves types correctly.
 *
 * Returns the path to the temp file, or `null` if no tsconfig exists.
 */
export function createLoreScipTsconfig(unitRootDir: string): string | null {
  const log = getLogger();
  const tsconfigPath = join(unitRootDir, 'tsconfig.json');
  if (!existsSync(tsconfigPath)) return null;

  try {
    const { compilerOptions, exclude } = resolveTsconfigConfig(tsconfigPath);

    // Strip build-only fields
    for (const field of TSCONFIG_BUILD_ONLY_FIELDS) {
      delete compilerOptions[field];
    }

    // Use absolute paths so the tsconfig works from tmpdir
    const absRoot = resolve(unitRootDir);
    const loreTsconfig = {
      compilerOptions,
      include: [join(absRoot, '**/*.ts'), join(absRoot, '**/*.tsx')],
      exclude: (exclude ?? ['node_modules']).map((entry) => join(absRoot, entry)),
    };

    const outPath = join(tmpdir(), `lore-scip-${crypto.randomUUID()}.json`);
    fs.writeFileSync(outPath, JSON.stringify(loreTsconfig, null, 2));
    log.debug('scip', `generated broad tsconfig for SCIP: ${outPath}`);
    return outPath;
  } catch {
    return null;
  }
}

// ─── Project language detection ─────────────────────────────────────────────

/**
 * Quick scan of the project root to detect which SCIP-supported languages
 * are present.  Checks for telltale file extensions and build files.
 * Only scans top-level + one directory deep to stay fast.
 */
export function detectProjectLanguages(
  rootDir: string,
  supportedLanguages: ReadonlySet<string> = SCIP_SUPPORTED_LANGUAGES,
): Set<string> {
  const found = new Set<string>();
  const langIndicators: Record<string, string[]> = {
    typescript: ['tsconfig.json', 'package.json'],
    python: ['setup.py', 'pyproject.toml', 'requirements.txt'],
    java:   ['pom.xml', 'build.gradle', 'build.gradle.kts'],
    rust:   ['Cargo.toml'],
    c:      ['Makefile', 'CMakeLists.txt', 'meson.build', 'configure', 'configure.ac'],
    cpp:    ['CMakeLists.txt', 'meson.build'],
    csharp: ['.csproj', '.sln'],
    ruby:   ['Gemfile'],
    go:     ['go.mod'],
    php:    ['composer.json'],
    dart:   ['pubspec.yaml'],
  };

  // Check for language indicator files at the root
  for (const [lang, indicators] of Object.entries(langIndicators)) {
    if (!supportedLanguages.has(lang)) continue;
    for (const indicator of indicators) {
      if (existsSync(join(rootDir, indicator))) {
        found.add(lang);
        break;
      }
    }
  }

  // Quick extension scan: read first-level directory entries
  try {
    const entries = fs.readdirSync(rootDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile()) {
        const lang = detectLanguageForPath(entry.name);
        if (lang && supportedLanguages.has(lang)) found.add(lang);
      } else if (entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.')) {
        // One level deep
        try {
          const subEntries = fs.readdirSync(join(rootDir, entry.name), { withFileTypes: true });
          for (const sub of subEntries.slice(0, 50)) { // Limit to avoid scanning huge dirs
            if (sub.isFile()) {
              const lang = detectLanguageForPath(sub.name);
              if (lang && supportedLanguages.has(lang)) found.add(lang);
            }
          }
        } catch { /* ignore permission errors */ }
      }
    }
  } catch { /* ignore */ }

  return found;
}

// ─── SCIP index loading ─────────────────────────────────────────────────────

function isContainedPath(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function resolvePrecomputedIndexRoot(
  rootDir: string,
  indexDir: string,
  approvedExternalRoots: readonly string[],
): {
  approvedRoots: string[];
  indexRoot: string;
} {
  const projectRoot = resolve(rootDir);
  const indexRoot = resolve(projectRoot, indexDir);
  const approvedRoots = [projectRoot, ...approvedExternalRoots.map((root) => resolve(root))];
  if (!approvedRoots.some((root) => isContainedPath(root, indexRoot))) {
    throw new Error(
      `Precomputed SCIP indexDir must remain inside the project root or a host-approved root: ${indexDir}`,
    );
  }
  return { approvedRoots, indexRoot };
}

function resolveContainedPrecomputedFile(
  approvedRoots: readonly string[],
  candidate: string,
  io: ScipProcessIO,
): string | null {
  if (!io.existsSync(candidate)) return null;
  const canonicalRoots = approvedRoots.map((root) => io.realpathSync(root));
  const canonicalCandidate = io.realpathSync(candidate);
  if (!canonicalRoots.some((root) => isContainedPath(root, canonicalCandidate))) {
    throw new Error(
      `Precomputed SCIP file resolves outside the project root and host-approved roots: ${candidate}`,
    );
  }
  return canonicalCandidate;
}

function resolveContainedPrecomputedCandidate(
  indexRoot: string,
  approvedRoots: readonly string[],
  relativeCandidate: string,
  io: ScipProcessIO,
): string | null {
  const candidatePath = resolve(indexRoot, relativeCandidate);
  if (!isContainedPath(indexRoot, candidatePath)) {
    throw new Error(
      `Precomputed SCIP file escapes indexDir: ${relativeCandidate}`,
    );
  }
  return resolveContainedPrecomputedFile(approvedRoots, candidatePath, io);
}

function formatUnitScipSlug(unitId: string): string {
  return unitId.replace(/[/:\\]+/gu, '-').replace(/^-+|-+$/gu, '');
}

function isScipTypescriptCommand(command: string): boolean {
  return /^scip-typescript(?:$|\.(?:cmd|exe|bat|sh)$)/iu.test(basename(command));
}

const HEAVY_SCIP_INDEXER_NAMES = new Set([
  'scip-clang',
  'rust-analyzer',
  'scip-java',
  'scip-dotnet',
]);

function isHeavyScipIndexer(command: string): boolean {
  const base = basename(command).toLowerCase().replace(/\.(?:exe|cmd|bat|sh)$/u, '');
  if (HEAVY_SCIP_INDEXER_NAMES.has(base)) return true;
  for (const heavy of HEAVY_SCIP_INDEXER_NAMES) {
    if (base.startsWith(`${heavy}-`) || base.startsWith(`${heavy}.`)) return true;
  }
  return false;
}

function normalizeDedupCwd(rootDir: string, requestedCwd: string | undefined): string {
  const absolute = requestedCwd === undefined || requestedCwd.trim() === ''
    ? resolve(rootDir)
    : isAbsolute(requestedCwd)
      ? resolve(requestedCwd)
      : resolve(rootDir, requestedCwd);
  try {
    return fs.realpathSync(absolute);
  } catch {
    return absolute;
  }
}

interface PlannedScipTask {
  order: number;
  indexer: ResolvedScipIndexerCommand;
  languages: string[];
  unitKey?: string;
  unitRoot?: string;
  unitAbsRootPath?: string;
  unitCompdbPath?: string | null;
  unitSource?: ProjectUnit['source'];
  heavy: boolean;
}

interface ExecutedScipTaskResult {
  buffer?: Uint8Array;
  diagnostic: ScipIndexerLoadDiagnostic;
  cCppResult?: {
    unitId?: string;
    unitRoot: string;
    compilationDatabase: ScipCompilationDatabaseResult;
    indexerCommand: string;
  };
}

async function runPlannedTasksWithConcurrency<TResult>(
  tasks: readonly PlannedScipTask[],
  maxConcurrency: number,
  signal: AbortSignal | undefined,
  runner: (task: PlannedScipTask) => Promise<TResult>,
): Promise<TResult[]> {
  if (tasks.length === 0) return [];
  const results = new Array<TResult>(tasks.length);
  const pending = [...tasks];
  const limit = Math.max(1, maxConcurrency);
  let runningTotal = 0;
  let runningHeavy = 0;
  let firstUnexpectedError: unknown;
  let hasUnexpectedError = false;

  await new Promise<void>((resolveAll) => {
    const dispatch = (): void => {
      if (pending.length === 0 && runningTotal === 0) {
        resolveAll();
        return;
      }
      if (signal?.aborted || hasUnexpectedError) {
        if (runningTotal === 0) resolveAll();
        return;
      }

      while (runningTotal < limit && pending.length > 0) {
        const nextIndex = pending.findIndex((candidate) => !candidate.heavy || runningHeavy < 1);
        if (nextIndex === -1) break;
        const [task] = pending.splice(nextIndex, 1);
        if (!task) break;
        runningTotal++;
        if (task.heavy) runningHeavy++;

        void runner(task).then(
          (result) => {
            results[task.order] = result;
          },
          (error: unknown) => {
            if (!hasUnexpectedError) {
              hasUnexpectedError = true;
              firstUnexpectedError = error;
            }
          },
        ).finally(() => {
          runningTotal--;
          if (task.heavy) runningHeavy--;
          dispatch();
        });
      }
    };

    dispatch();
  });

  if (hasUnexpectedError) throw firstUnexpectedError;
  signal?.throwIfAborted();
  return results;
}

function canonicalizeOrResolve(
  targetPath: string,
  realpath: (p: string) => string = (p) => fs.realpathSync(p),
): string {
  const resolved = resolve(targetPath);
  try {
    return realpath(resolved);
  } catch {
    return resolved;
  }
}

async function resolveUnitCompilationDatabase(
  rootDir: string,
  task: PlannedScipTask,
  indexerTimeout: number,
  settings: EffectiveScipSettings,
  io: ScipProcessIO,
  signal: AbortSignal | undefined,
  responseFileLimits: Partial<ResponseFileLimits> | undefined,
  selection: { files: readonly FileEntry[]; scope?: ResolvedScipScope; units?: readonly ProjectUnit[] } | undefined,
): Promise<ScipCompilationDatabaseResult> {
  const repoRootAbs = canonicalizeOrResolve(rootDir, io.realpathSync);
  const unitRootAbs = task.unitAbsRootPath
    ? canonicalizeOrResolve(task.unitAbsRootPath, io.realpathSync)
    : repoRootAbs;
  const unitScopedFiles = selection?.scope
    ? selection.files
        .filter((file) => !task.unitAbsRootPath || isContainedPath(unitRootAbs, canonicalizeOrResolve(file.path, io.realpathSync)))
        .map((file) => file.path)
    : undefined;

  if (task.unitCompdbPath) {
    const approvedRoots = [...new Set([
      resolve(rootDir),
      repoRootAbs,
      ...settings.allowedCwdRoots.flatMap((root) => [
        resolve(root),
        canonicalizeOrResolve(root, io.realpathSync),
      ]),
    ])];
    let candidatePath: string;
    if (isAbsolute(task.unitCompdbPath)) {
      candidatePath = resolve(task.unitCompdbPath);
    } else {
      const fromUnit = resolve(unitRootAbs, task.unitCompdbPath);
      const fromRepo = resolve(repoRootAbs, task.unitCompdbPath);
      candidatePath = io.existsSync(fromUnit) ? fromUnit : fromRepo;
    }

    const canonicalCandidate = canonicalizeOrResolve(candidatePath, io.realpathSync);
    if (!approvedRoots.some((root) => isContainedPath(root, candidatePath) || isContainedPath(root, canonicalCandidate))) {
      throw new Error(
        `Configured compilation database escapes approved roots: ${task.unitCompdbPath}`,
      );
    }

    let compdbFile = candidatePath;
    try {
      if (fs.existsSync(compdbFile) && fs.statSync(compdbFile).isDirectory()) {
        compdbFile = join(compdbFile, 'compile_commands.json');
      }
    } catch {
      // Leave compdbFile as-is; loadCompilationDatabase will report unreadable status.
    }

    if (io.existsSync(compdbFile)) {
      const canonicalRoots = [...new Set([
        repoRootAbs,
        ...settings.allowedCwdRoots.map((root) => canonicalizeOrResolve(root, io.realpathSync)),
      ])];
      const canonicalCompdb = io.realpathSync(compdbFile);
      if (!canonicalRoots.some((root) => isContainedPath(root, canonicalCompdb))) {
        throw new Error(
          `Configured compilation database resolves outside approved roots: ${task.unitCompdbPath}`,
        );
      }
      compdbFile = canonicalCompdb;
    }

    const loaded = loadCompilationDatabase(compdbFile, undefined, unitRootAbs, {
      approvedExternalRoots: settings.allowedCwdRoots,
      responseFileLimits,
      ...(unitScopedFiles && { selectedFiles: unitScopedFiles }),
    });
    if (loaded.database && loaded.validation.valid) {
      return {
        path: loaded.database.path,
        buildSystem: task.unitSource === 'auto' ? 'preexisting' : 'configured',
        preExisting: true,
        database: loaded.database,
        candidateDiagnostics: [{ path: compdbFile, validation: loaded.validation }],
        generationAttempted: false,
      };
    }
    if (task.unitSource !== 'auto') {
      return {
        path: null,
        buildSystem: 'configured',
        preExisting: true,
        database: loaded.database,
        candidateDiagnostics: [{ path: compdbFile, validation: loaded.validation }],
        generationAttempted: false,
        failure: loaded.validation.reason
          ?? `configured compilation database is ${loaded.validation.status}`,
      };
    }
  }

  const primary = await io.ensureCompilationDatabase(
    unitRootAbs,
    indexerTimeout,
    settings.allowBuildExecution === true,
    signal,
    settings.allowedCwdRoots,
    responseFileLimits,
    unitScopedFiles,
  );
  if (!primary.path && unitRootAbs !== repoRootAbs) {
    const fallback = await io.ensureCompilationDatabase(
      rootDir,
      indexerTimeout,
      settings.allowBuildExecution === true,
      signal,
      settings.allowedCwdRoots,
      responseFileLimits,
      unitScopedFiles,
    );
    return {
      ...fallback,
      candidateDiagnostics: [
        ...(primary.candidateDiagnostics ?? []),
        ...(fallback.candidateDiagnostics ?? []),
      ],
      generationAttempted: Boolean(primary.generationAttempted || fallback.generationAttempted),
    };
  }
  return primary;
}

/**
 * Load SCIP index buffers by running indexers or reading pre-computed files.
 */
export async function loadScipIndexes(
  settings: EffectiveScipSettings,
  rootDir: string,
  io: ScipProcessIO = createDefaultScipProcessIO(),
  diagnostics?: ScipIndexLoadDiagnostics,
  signal?: AbortSignal,
  responseFileLimits?: Partial<ResponseFileLimits>,
  selection?: { files: readonly FileEntry[]; scope?: ResolvedScipScope; units?: readonly ProjectUnit[] },
): Promise<Uint8Array[]> {
  signal?.throwIfAborted();
  const indexerDiagnostics = diagnostics
    ? (diagnostics.indexers ??= [])
    : undefined;
  const selectedLanguages = selection
    ? new Set(selection.files.map((file) => file.language))
    : undefined;
  if (selectedLanguages?.size === 0) {
    if (diagnostics) diagnostics.detectedLanguages = [];
    return [];
  }
  const units = selection?.units && selection.units.length > 0 ? selection.units : undefined;

  // Try pre-computed index directory first
  if (settings.indexDir) {
    const precomputed: Uint8Array[] = [];
    const seenCanonicalPaths = new Set<string>();
    const { approvedRoots, indexRoot } = resolvePrecomputedIndexRoot(
      rootDir,
      settings.indexDir,
      settings.allowedCwdRoots,
    );
    const loadPrecomputedCandidate = (
      relativeCandidate: string,
      languages: string[],
      unit?: ProjectUnit,
    ): void => {
      const candidate = resolveContainedPrecomputedCandidate(
        indexRoot,
        approvedRoots,
        relativeCandidate,
        io,
      );
      if (!candidate || seenCanonicalPaths.has(candidate)) return;
      seenCanonicalPaths.add(candidate);
      const data = io.readFileSync(candidate);
      const bufferIndex = precomputed.push(data) - 1;
      indexerDiagnostics?.push({
        source: 'precomputed',
        indexer: basename(candidate),
        languages,
        ...(unit && { unitKey: unit.id, unitRoot: unit.rootPath }),
        status: 'succeeded',
        attempted: false,
        outputPath: candidate,
        outputBytes: data.byteLength,
        outputSha256: crypto.createHash('sha256').update(data).digest('hex'),
        bufferIndex,
      });
    };

    if (units) {
      for (const unit of units) {
        if (unit.scipEnabled === false) continue;
        const unitLanguages = [...new Set(unit.languages)]
          .filter((lang) => !selectedLanguages || selectedLanguages.has(lang))
          .sort();
        if (unitLanguages.length === 0) continue;

        const slug = formatUnitScipSlug(unit.id);
        if (slug) {
          loadPrecomputedCandidate(`${slug}.scip`, unitLanguages, unit);
        }
        if (unit.rootPath !== '.') {
          loadPrecomputedCandidate(`${unit.rootPath}/index.scip`, unitLanguages, unit);
          for (const lang of unitLanguages) {
            loadPrecomputedCandidate(`${unit.rootPath}/${lang}.scip`, [lang], unit);
          }
        }
      }
    }

    if (selectedLanguages) {
      for (const lang of [...selectedLanguages].sort()) {
        loadPrecomputedCandidate(`${lang}.scip`, [lang]);
      }
    }
    if (precomputed.length === 0) {
      const precomputedLanguages = selectedLanguages ?? new Set([
        ...SCIP_SUPPORTED_LANGUAGES,
        ...Object.keys(settings.indexers),
      ]);
      const candidates = [
        'index.scip',
        ...[...precomputedLanguages].sort().map(
          lang => `${lang}.scip`,
        ),
      ];
      for (const file of candidates) {
        const language = file === 'index.scip' ? [] : [file.slice(0, -'.scip'.length)];
        loadPrecomputedCandidate(file, language);
      }
    }
    if (precomputed.length > 0) return precomputed;
  }

  // Try running an indexer. Detection is based on the effective registry so
  // an authorized custom language is not silently discarded by static defaults.
  let resolvedIndexers = resolveScipIndexerRegistry(settings.indexers);
  const log = getLogger();
  const configuredLanguages = new Set(Object.keys(settings.indexers));

  // Determine which SCIP-supported languages actually exist in the project
  // so we don't waste time running irrelevant indexers (e.g., scip-go on a C project).
  const projectLanguages = selectedLanguages
    ?? detectProjectLanguages(resolve(rootDir), configuredLanguages);
  if (diagnostics) diagnostics.detectedLanguages = [...projectLanguages].sort();

  const workspaceContainerIds = units
    ? new Set(units.map((unit) => unit.workspaceUnitId).filter((id): id is string => Boolean(id)))
    : new Set<string>();
  const eligibleUnits = units
    ? units.filter((unit) => {
        if (unit.scipEnabled === false) return false;
        if (
          unit.ecosystem === 'js-ts'
          && unit.source === 'auto'
          && unit.files.length === 0
          && workspaceContainerIds.has(unit.id)
          && !existsSync(join(unit.absRootPath, 'tsconfig.json'))
        ) {
          return false;
        }
        return true;
      })
    : undefined;

  if (settings.allowIndexerExecution !== true) {
    if (eligibleUnits) {
      for (const unit of eligibleUnits) {
        const unitLanguages = [...new Set(unit.languages)]
          .filter((lang) => projectLanguages.has(lang))
          .sort();
        for (const language of unitLanguages) {
          const indexer = resolvedIndexers[language];
          indexerDiagnostics?.push({
            source: 'command',
            indexer: indexer?.command ?? '(not configured)',
            languages: [language],
            unitKey: unit.id,
            unitRoot: unit.rootPath,
            status: 'skipped',
            attempted: false,
            message: 'SCIP indexer execution is disabled by host policy',
          });
        }
      }
    } else {
      for (const language of [...projectLanguages].sort()) {
        const indexer = resolvedIndexers[language];
        indexerDiagnostics?.push({
          source: 'command',
          indexer: indexer?.command ?? '(not configured)',
          languages: [language],
          status: 'skipped',
          attempted: false,
          message: 'SCIP indexer execution is disabled by host policy',
        });
      }
    }
    return [];
  }

  const activeLanguages = eligibleUnits
    ? new Set(
        eligibleUnits.flatMap((unit) =>
          unit.languages.filter((lang) => projectLanguages.has(lang)),
        ),
      )
    : projectLanguages;

  // Auto-install missing indexers only for languages present in the project.
  const missingLanguages = [...activeLanguages].filter(
    (lang) => {
      const indexer = resolvedIndexers[lang];
      const defaultIndexer = DEFAULT_SCIP_INDEXER_REGISTRY[lang];
      return settings.allowAutoInstall === true
        && indexer !== undefined
        && !indexer.available
        && indexer.command === defaultIndexer?.command;
    },
  );
  if (missingLanguages.length > 0) {
    const attempted = new Set<string>();
    for (const lang of missingLanguages) {
      signal?.throwIfAborted();
      for (const spec of getSpecsForLanguage(lang)) {
        if (attempted.has(spec.command)) continue;
        attempted.add(spec.command);
        log.indexing(`scip-indexer: auto-installing ${spec.command} for ${lang}...`);
        const result = await io.installScipIndexer(spec);
        if (result.installed) {
          log.indexing(`scip-indexer: installed ${spec.command} at ${result.path}`);
        } else {
          log.indexing(`scip-indexer: could not install ${spec.command}: ${result.error ?? 'unknown'}`);
        }
      }
    }
    // Re-resolve after installation
    resolvedIndexers = resolveScipIndexerRegistry(settings.indexers);
  }

  const plannedTasks: PlannedScipTask[] = [];
  const tasksByKey = new Map<string, PlannedScipTask>();

  if (eligibleUnits) {
    for (const unit of eligibleUnits) {
      const unitLanguages = [...new Set(unit.languages)]
        .filter((lang) => projectLanguages.has(lang))
        .sort();
      for (const language of unitLanguages) {
        const indexer = resolvedIndexers[language];
        if (!indexer) {
          indexerDiagnostics?.push({
            source: 'command',
            indexer: '(not configured)',
            languages: [language],
            unitKey: unit.id,
            unitRoot: unit.rootPath,
            status: 'unavailable',
            attempted: false,
            message: 'no SCIP indexer is configured for this language',
          });
          continue;
        }
        if (!indexer.available) {
          indexerDiagnostics?.push({
            source: 'command',
            indexer: indexer.command,
            languages: [language],
            unitKey: unit.id,
            unitRoot: unit.rootPath,
            status: 'unavailable',
            attempted: false,
            message: 'indexer executable is unavailable after installation attempts',
          });
          continue;
        }

        const dedupCwd = normalizeDedupCwd(rootDir, indexer.cwd ?? unit.absRootPath);
        const key = indexerInvocationKey({
          command: indexer.command,
          args: indexer.args,
          cwd: dedupCwd,
        });
        const existing = tasksByKey.get(key);
        if (existing) {
          if (!existing.languages.includes(language)) {
            existing.languages.push(language);
            existing.languages.sort();
          }
          continue;
        }
        const task: PlannedScipTask = {
          order: plannedTasks.length,
          indexer,
          languages: [language],
          unitKey: unit.id,
          unitRoot: unit.rootPath,
          unitAbsRootPath: unit.absRootPath,
          unitCompdbPath: unit.compdbPath,
          unitSource: unit.source,
          heavy: isHeavyScipIndexer(indexer.command),
        };
        tasksByKey.set(key, task);
        plannedTasks.push(task);
      }
    }
  } else {
    for (const language of [...projectLanguages].sort()) {
      const indexer = resolvedIndexers[language];
      if (!indexer) {
        indexerDiagnostics?.push({
          source: 'command',
          indexer: '(not configured)',
          languages: [language],
          status: 'unavailable',
          attempted: false,
          message: 'no SCIP indexer is configured for this language',
        });
      } else if (!indexer.available) {
        indexerDiagnostics?.push({
          source: 'command',
          indexer: indexer.command,
          languages: [language],
          status: 'unavailable',
          attempted: false,
          message: 'indexer executable is unavailable after installation attempts',
        });
      }
    }

    for (const [lang, indexer] of Object.entries(resolvedIndexers)) {
      if (!indexer.available) continue;
      if (!projectLanguages.has(lang)) continue;
      const invocationKey = indexerInvocationKey(indexer);
      if (tasksByKey.has(invocationKey)) continue;
      const commandLanguages = Object.entries(resolvedIndexers)
        .filter(([candidateLanguage, candidate]) =>
          projectLanguages.has(candidateLanguage)
          && indexerInvocationKey(candidate) === invocationKey)
        .map(([candidateLanguage]) => candidateLanguage)
        .sort();
      const task: PlannedScipTask = {
        order: plannedTasks.length,
        indexer,
        languages: commandLanguages,
        heavy: isHeavyScipIndexer(indexer.command),
      };
      tasksByKey.set(invocationKey, task);
      plannedTasks.push(task);
    }
  }

  const executeTask = async (task: PlannedScipTask): Promise<ExecutedScipTaskResult> => {
    const { indexer, languages: commandLanguages } = task;
    const primaryLang = commandLanguages[0] ?? 'unknown';
    const unitMeta = task.unitKey !== undefined
      ? { unitKey: task.unitKey, unitRoot: task.unitRoot }
      : {};
    const startedAt = Math.floor(Date.now() / 1000);
    let outputDirectory: string | null = null;
    let indexerAttempted = false;
    let compilerDiagnostics: CompilerDiagnosticEvidence | undefined;
    let cCppResult: ExecutedScipTaskResult['cCppResult'];

    const cFamilyInvocation = commandLanguages.some(language => language === 'c' || language === 'cpp');
    const jsTsInvocation = commandLanguages.some(language => language === 'typescript' || language === 'javascript');
    const nativeClang = cFamilyInvocation && isScipClangCommand(indexer.command);
    const commandArguments = nativeClang
      ? [...indexer.args.filter(argument => !/^--show-compiler-diagnostics(?:=|$)/u.test(argument)), '--show-compiler-diagnostics']
      : [...indexer.args];
    const diagnosticsRequested = commandArguments.includes('--show-compiler-diagnostics');

    try {
      if (!indexer.args.some(argument => argument.includes('{output}'))) {
        throw new Error(
          `SCIP indexer ${indexer.command} must declare a {output} argument; checkout output fallbacks are disabled`,
        );
      }
      outputDirectory = createPrivateScipOutputDirectory();
      const outputPath = join(outputDirectory, `${crypto.randomUUID()}.scip`);
      let args = commandArguments.map(a => a.replace(/\{output\}/g, outputPath));
      const cwd = indexer.cwd
        ? resolveApprovedCommandCwd(rootDir, indexer.cwd, settings.allowedCwdRoots)
        : resolveApprovedCommandCwd(rootDir, task.unitAbsRootPath, settings.allowedCwdRoots);
      const indexerTimeout = cFamilyInvocation && settings.timeoutMsExplicit === false
        ? DEFAULT_SCIP_C_FAMILY_TIMEOUT_MS
        : settings.timeoutMs;
      if (cFamilyInvocation && selection?.scope && !args.some(argument => argument.includes('{compdb}'))) {
        throw new Error('Scoped C/C++ indexers must declare a {compdb} argument');
      }

      // For C/C++: ensure a compile_commands.json exists and pass it to scip-clang
      if (cFamilyInvocation && args.some(a => a.includes('{compdb}'))) {
        const compdb = await resolveUnitCompilationDatabase(
          rootDir,
          task,
          indexerTimeout,
          settings,
          io,
          signal,
          responseFileLimits,
          selection,
        );
        cCppResult = {
          unitId: task.unitKey,
          unitRoot: task.unitRoot ?? '.',
          compilationDatabase: compdb,
          indexerCommand: indexer.command,
        };
        if (!compdb.path) {
          const compdbReason = compdb.failure
            ?? compdb.database?.validation.reason
            ?? 'no usable compilation database was available';
          log.indexing(`scip-indexer: ${compdbReason} for ${primaryLang}, skipping`);
          return {
            cCppResult,
            diagnostic: {
              source: 'command',
              indexer: indexer.command,
              languages: commandLanguages,
              ...unitMeta,
              status: 'failed',
              attempted: false,
              startedAt,
              completedAt: Math.floor(Date.now() / 1000),
              message: compdbReason,
              arguments: [...indexer.args],
            },
          };
        }
        if (selection?.scope) {
          const unitRootAbs = task.unitAbsRootPath ? resolve(task.unitAbsRootPath) : resolve(rootDir);
          const unitScopedFiles = selection.files
            .filter((file) => !task.unitAbsRootPath || isContainedPath(unitRootAbs, resolve(file.path)))
            .map((file) => file.path);
          const database = compdb.database ?? loadCompilationDatabase(compdb.path, undefined, unitRootAbs, {
            approvedExternalRoots: settings.allowedCwdRoots,
            responseFileLimits,
            selectedFiles: unitScopedFiles,
          }).database;
          if (!database) throw new Error('Cannot filter an invalid compilation database');
          const filtered = filterCompilationDatabase(database, selection.scope);
          const filteredPath = join(outputDirectory, 'compile_commands.json');
          fs.writeFileSync(filteredPath, filtered.content, { mode: 0o600, flag: 'wx' });
          const loaded = loadCompilationDatabase(filteredPath, undefined, unitRootAbs, {
            approvedExternalRoots: settings.allowedCwdRoots,
            responseFileLimits,
          });
          if (!loaded.database || !loaded.validation.valid) {
            throw new Error(`Invalid scoped compilation database: ${loaded.validation.reason ?? loaded.validation.status}`);
          }
          compdb.path = filteredPath;
          compdb.database = loaded.database;
          compdb.filtered = filtered.identity;
        }
        args = args.map(a => a.replace(/\{compdb\}/g, compdb.path!));
      }

      // For JS/TS: generate a broad unit-rooted tsconfig when tsconfig.json exists,
      // or pass --infer-tsconfig to scip-typescript for pure JS units without one.
      let tempTsconfigPath: string | null = null;
      if (jsTsInvocation) {
        tempTsconfigPath = createLoreScipTsconfig(cwd);
        if (tempTsconfigPath) {
          args.push(tempTsconfigPath);
        } else if (
          !existsSync(join(cwd, 'tsconfig.json'))
          && isScipTypescriptCommand(indexer.command)
          && !args.includes('--infer-tsconfig')
        ) {
          args.push('--infer-tsconfig');
        }
      }

      const executablePath = indexer.resolvedPath ?? indexer.command;
      try {
        indexerAttempted = true;
        const output = await io.execFile(executablePath, args, {
          cwd,
          timeout: indexerTimeout,
          signal,
        });
        if (cFamilyInvocation) {
          compilerDiagnostics = {
            requested: diagnosticsRequested,
            complete: true,
            summary: parseCompilerDiagnostics(output),
          };
          if (hasCompilerErrors(compilerDiagnostics.summary)) {
            const summary = compilerDiagnostics.summary;
            throw new Error(`Compiler diagnostics rejected SCIP output: ${summary.errors} error(s), ${summary.failedTranslationUnits} failed and ${summary.skippedTranslationUnits} skipped translation unit(s)`);
          }
        }
      } finally {
        if (tempTsconfigPath) {
          io.unlinkSync(tempTsconfigPath);
        }
      }

      if (fs.existsSync(outputPath)) {
        const data = readGeneratedScipOutput(outputPath);
        return {
          buffer: data,
          cCppResult,
          diagnostic: {
            source: 'command',
            indexer: indexer.command,
            languages: commandLanguages,
            ...unitMeta,
            status: 'succeeded',
            attempted: true,
            startedAt,
            completedAt: Math.floor(Date.now() / 1000),
            outputPath,
            outputBytes: data.byteLength,
            outputSha256: crypto.createHash('sha256').update(data).digest('hex'),
            arguments: commandArguments,
            compilerDiagnostics,
          },
        };
      }
      return {
        cCppResult,
        diagnostic: {
          source: 'command',
          indexer: indexer.command,
          languages: commandLanguages,
          ...unitMeta,
          status: 'failed',
          attempted: true,
          startedAt,
          completedAt: Math.floor(Date.now() / 1000),
          message: 'indexer exited without producing a SCIP index',
          arguments: commandArguments,
          compilerDiagnostics,
        },
      };
    } catch (error) {
      if (cFamilyInvocation && indexerAttempted && !compilerDiagnostics) {
        compilerDiagnostics = {
          requested: diagnosticsRequested,
          complete: false,
          summary: parseCompilerDiagnostics(processOutputFromError(error)),
        };
      }
      const msg = (error instanceof Error ? error.message : String(error)).slice(0, 4_000);
      log.indexing(`scip-indexer: indexer failed for ${primaryLang}: ${msg}`);
      return {
        cCppResult,
        diagnostic: {
          source: 'command',
          indexer: indexer.command,
          languages: commandLanguages,
          ...unitMeta,
          status: 'failed',
          attempted: indexerAttempted,
          startedAt,
          completedAt: Math.floor(Date.now() / 1000),
          message: msg,
          arguments: commandArguments,
          compilerDiagnostics,
        },
      };
    } finally {
      if (outputDirectory) {
        fs.rmSync(outputDirectory, { recursive: true, force: true });
      }
    }
  };

  const concurrency = settings.concurrency ?? DEFAULT_SCIP_CONCURRENCY;
  const outcomes = await runPlannedTasksWithConcurrency(
    plannedTasks,
    concurrency,
    signal,
    executeTask,
  );

  // Materialize results in deterministic planned task order (never completion order).
  const indexBuffers: Uint8Array[] = [];
  for (const outcome of outcomes) {
    if (!outcome) continue;
    if (outcome.buffer) {
      const bufferIndex = indexBuffers.push(outcome.buffer) - 1;
      outcome.diagnostic.bufferIndex = bufferIndex;
    }
    indexerDiagnostics?.push(outcome.diagnostic);
    if (outcome.cCppResult && diagnostics) {
      if (outcome.cCppResult.unitId) {
        (diagnostics.cCppByUnit ??= {})[outcome.cCppResult.unitId] = {
          compilationDatabase: outcome.cCppResult.compilationDatabase,
          indexerCommand: outcome.cCppResult.indexerCommand,
          unitRoot: outcome.cCppResult.unitRoot,
        };
      }
      if (!diagnostics.cCpp) {
        diagnostics.cCpp = {
          compilationDatabase: outcome.cCppResult.compilationDatabase,
          indexerCommand: outcome.cCppResult.indexerCommand,
        };
      }
    }
  }

  return indexBuffers;
}

function processOutputFromError(error: unknown): ScipProcessOutput {
  const output = error && typeof error === 'object' ? error as Partial<ScipProcessOutput> : {};
  return {
    stdout: typeof output.stdout === 'string' ? output.stdout : '',
    stderr: typeof output.stderr === 'string' ? output.stderr : '',
  };
}

function createPrivateScipOutputDirectory(): string {
  const directory = fs.mkdtempSync(join(tmpdir(), 'lore-scip-output-'));
  try {
    fs.chmodSync(directory, 0o700);
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o700) {
      throw new Error('Could not establish a private SCIP output directory');
    }
    return directory;
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

function readGeneratedScipOutput(outputPath: string): Uint8Array {
  const before = fs.lstatSync(outputPath);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) {
    throw new Error('Generated SCIP output is not a private regular file');
  }

  const noFollow = typeof fs.constants.O_NOFOLLOW === 'number'
    ? fs.constants.O_NOFOLLOW
    : 0;
  const fd = fs.openSync(outputPath, fs.constants.O_RDONLY | noFollow);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile()
      || opened.dev !== before.dev
      || opened.ino !== before.ino
      || opened.nlink !== 1) {
      throw new Error('Generated SCIP output changed during secure open');
    }
    return new Uint8Array(fs.readFileSync(fd));
  } finally {
    fs.closeSync(fd);
  }
}

function indexerInvocationKey(indexer: {
  command: string;
  args: readonly string[];
  cwd?: string;
}): string {
  return JSON.stringify([indexer.command, indexer.args, indexer.cwd ?? '']);
}
