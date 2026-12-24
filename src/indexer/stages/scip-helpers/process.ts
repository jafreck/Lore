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
  type EffectiveScipSettings,
} from '../../../scip/config.js';
import { resolveApprovedCommandCwd } from '../../../execution-policy.js';
import { getLogger } from '../../../logger.js';
import { parseJsonc } from '../../../jsonc.js';
import { discoverProjectUnits, type ProjectUnit } from '../../../discovery/units.js';
import { getSpecsForLanguage, installScipIndexer, type ScipInstallSpec } from '../../../scip/installer.js';
import {
  compilationDatabaseCandidates,
  detectBuildSystem,
  discoverCompilationDatabase,
  ensureCompilationDatabase,
  isCompilationDatabaseUsableForScip,
  loadCompilationDatabase,
  type CompdbCandidateDiagnostic,
  type LoadedCompilationDatabase,
  type ResponseFileLimits,
} from '../../../scip/compdb.js';
import type { FileEntry } from '../../../discovery/walker.js';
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

export interface ScipIndexLoadDiagnostics {
  detectedLanguages?: string[];
  indexers?: ScipIndexerLoadDiagnostic[];
  cCppByUnit?: Record<string, {
    compilationDatabase: ScipCompilationDatabaseResult;
    indexerCommand: string;
    unitRoot: string;
  }>;
}

export interface ScipIndexerLoadDiagnostic {
  source: 'precomputed' | 'command';
  indexer: string;
  languages: string[];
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
  unitKey?: string;
  unitRoot?: string;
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
      const isWinBatch = process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(cmd);
      const quoteCmdArg = (arg: string) => {
        const escaped = arg.replaceAll('"', '""');
        return arg.length === 0 || /[\s&()<>^|"%!]/u.test(escaped) ? `"${escaped}"` : escaped;
      };
      const execCmd = isWinBatch ? (process.env.ComSpec || process.env.COMSPEC || 'cmd.exe') : cmd;
      const execArgs = isWinBatch
        ? ['/d', '/s', '/c', `"${[cmd, ...args].map(quoteCmdArg).join(' ')}"`]
        : args;
      return execFileAsync(execCmd, execArgs, {
        ...opts,
        ...(isWinBatch ? { windowsVerbatimArguments: true } : {}),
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

const JS_INCLUDE_GLOBS = ['**/*.js', '**/*.jsx', '**/*.mjs', '**/*.cjs'] as const;

function safeRealpath(targetPath: string): string {
  const abs = resolve(targetPath);
  try {
    return fs.realpathSync.native(abs);
  } catch {
    return abs;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rebaseTsCompilerOptions(
  rawOptions: Record<string, unknown>,
  configDir: string,
): Record<string, unknown> {
  const rebased: Record<string, unknown> = { ...rawOptions };
  if (typeof rawOptions.baseUrl === 'string') {
    rebased.baseUrl = isAbsolute(rawOptions.baseUrl)
      ? rawOptions.baseUrl
      : resolve(configDir, rawOptions.baseUrl);
  }
  if (isPlainObject(rawOptions.paths)) {
    const anchor = typeof rebased.baseUrl === 'string' ? rebased.baseUrl : configDir;
    const rebasedPaths: Record<string, unknown> = {};
    for (const [pattern, targets] of Object.entries(rawOptions.paths)) {
      if (Array.isArray(targets)) {
        rebasedPaths[pattern] = targets.map((target) =>
          typeof target === 'string' && !isAbsolute(target)
            ? resolve(anchor, target)
            : target,
        );
      } else {
        rebasedPaths[pattern] = targets;
      }
    }
    rebased.paths = rebasedPaths;
  }
  if (Array.isArray(rawOptions.typeRoots)) {
    rebased.typeRoots = rawOptions.typeRoots.map((entry) =>
      typeof entry === 'string' && !isAbsolute(entry)
        ? resolve(configDir, entry)
        : entry,
    );
  }
  if (Array.isArray(rawOptions.rootDirs)) {
    rebased.rootDirs = rawOptions.rootDirs.map((entry) =>
      typeof entry === 'string' && !isAbsolute(entry)
        ? resolve(configDir, entry)
        : entry,
    );
  }
  return rebased;
}

function loadMergedTsconfig(
  configPath: string,
  canonicalRepoRoot: string,
  visited: Set<string>,
): { compilerOptions: Record<string, unknown>; exclude?: string[] } | null {
  const canonicalConfig = safeRealpath(configPath);
  if (!isContainedPath(canonicalRepoRoot, canonicalConfig) || visited.has(canonicalConfig)) {
    return null;
  }
  visited.add(canonicalConfig);

  const raw = parseJsonc(readFileSync(canonicalConfig, 'utf8'));
  if (!isPlainObject(raw)) {
    throw new Error('tsconfig root must be a JSON object');
  }

  const configDir = dirname(canonicalConfig);
  const mergedOptions: Record<string, unknown> = {};
  let mergedExclude: string[] | undefined;

  const extendsValue = raw.extends;
  const extendsList = typeof extendsValue === 'string'
    ? [extendsValue]
    : Array.isArray(extendsValue)
      ? extendsValue.filter((entry): entry is string => typeof entry === 'string')
      : [];

  for (const ext of extendsList) {
    if (!ext.startsWith('./') && !ext.startsWith('../') && ext !== '.' && ext !== '..') {
      continue;
    }
    let candidate = resolve(configDir, ext);
    if (!existsSync(candidate) && !candidate.endsWith('.json')) {
      candidate = `${candidate}.json`;
    }
    if (!existsSync(candidate)) continue;
    const canonicalParent = safeRealpath(candidate);
    if (!isContainedPath(canonicalRepoRoot, canonicalParent)) {
      getLogger().debug('scip', `ignoring tsconfig extends outside repo root: ${ext}`);
      continue;
    }
    const parent = loadMergedTsconfig(canonicalParent, canonicalRepoRoot, visited);
    if (parent) {
      Object.assign(mergedOptions, parent.compilerOptions);
      if (parent.exclude !== undefined) mergedExclude = parent.exclude;
    }
  }

  if (isPlainObject(raw.compilerOptions)) {
    Object.assign(mergedOptions, rebaseTsCompilerOptions(raw.compilerOptions, configDir));
  }
  if (Array.isArray(raw.exclude)) {
    mergedExclude = raw.exclude
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => (isAbsolute(entry) ? entry : join(configDir, entry)));
  }

  return { compilerOptions: mergedOptions, exclude: mergedExclude };
}

/**
 * Generate a temporary tsconfig inside `outputDirectory` that includes all
 * TypeScript (and optionally JavaScript) files in `unitRootDir`.
 *
 * Follows relative `extends` chains strictly inside `repoRootDir`, rebases
 * relative `baseUrl`/`paths`/`typeRoots`/`rootDirs` to absolute paths anchored
 * at each declaring config's directory, and strips build-only emit fields.
 */
export function createLoreScipTsconfig(
  unitRootDir: string,
  repoRootDir: string,
  outputDirectory: string,
  includeJs: boolean,
): string | null {
  const log = getLogger();
  const tsconfigPath = join(unitRootDir, 'tsconfig.json');
  if (!existsSync(tsconfigPath)) return null;

  try {
    const canonicalRepoRoot = safeRealpath(repoRootDir);
    const merged = loadMergedTsconfig(tsconfigPath, canonicalRepoRoot, new Set());
    if (!merged) return null;

    const compilerOptions = { ...merged.compilerOptions };
    for (const field of TSCONFIG_BUILD_ONLY_FIELDS) {
      delete compilerOptions[field];
    }

    if (includeJs) {
      compilerOptions.allowJs = true;
    }

    const absUnitRoot = safeRealpath(unitRootDir);
    const includeGlobs: string[] = ['**/*.ts', '**/*.tsx'];
    if (includeJs || compilerOptions.allowJs === true) {
      includeGlobs.push(...JS_INCLUDE_GLOBS);
    }

    const loreTsconfig = {
      compilerOptions,
      include: includeGlobs.map((glob) => join(absUnitRoot, glob)),
      exclude: merged.exclude ?? [join(absUnitRoot, 'node_modules')],
    };

    const outPath = join(outputDirectory, `lore-tsconfig-${crypto.randomUUID()}.json`);
    fs.writeFileSync(outPath, JSON.stringify(loreTsconfig, null, 2), { mode: 0o600, flag: 'wx' });
    log.debug('scip', `generated broad tsconfig for SCIP: ${outPath}`);
    return outPath;
  } catch {
    return null;
  }
}

// ─── SCIP index loading ─────────────────────────────────────────────────────

function createFallbackScipTsconfig(
  unitFiles: readonly string[],
  canonicalRepoRoot: string,
  outputDirectory: string,
): string | null {
  const jsTsFiles = [...new Set(
    unitFiles
      .filter((filePath) => /\.[cm]?[jt]sx?$/iu.test(filePath))
      .map((filePath) => safeRealpath(filePath))
      .filter((canonicalPath) => isContainedPath(canonicalRepoRoot, canonicalPath)),
  )];
  if (jsTsFiles.length === 0) return null;
  const outPath = join(outputDirectory, `lore-tsconfig-fallback-${crypto.randomUUID()}.json`);
  const fallbackConfig = {
    compilerOptions: {
      allowJs: true,
      checkJs: false,
      target: 'ESNext',
      module: 'ESNext',
      moduleResolution: 'Node',
    },
    files: jsTsFiles,
  };
  fs.writeFileSync(outPath, JSON.stringify(fallbackConfig, null, 2), { mode: 0o600, flag: 'wx' });
  return outPath;
}

function isInferTsconfigBrokenSymlinkError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const stderr = processOutputFromError(error).stderr;
  const combined = `${message}\n${stderr}`;
  return /\b(?:ENOENT|ELOOP)\b/u.test(combined) && combined.includes('inferTsconfig');
}

function isContainedPath(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function isScipTypescriptCommand(command: string): boolean {
  return /^scip-typescript(?:$|[.-])/iu.test(basename(command));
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

async function resolveUnitCompilationDatabase(
  unit: ProjectUnit,
  canonicalRepoRoot: string,
  settings: EffectiveScipSettings,
  io: ScipProcessIO,
  indexerTimeout: number,
  signal: AbortSignal | undefined,
  responseFileLimits: Partial<ResponseFileLimits> | undefined,
  unitSelectedFiles: readonly string[] | undefined,
): Promise<ScipCompilationDatabaseResult> {
  const repoApprovedRoots = [...new Set([canonicalRepoRoot, ...settings.allowedCwdRoots])];
  const hasUnitCandidate = compilationDatabaseCandidates(unit.absRootPath)
    .some((candidate) => fs.existsSync(candidate));

  let repoCandidates: CompdbCandidateDiagnostic[] = [];
  if (!hasUnitCandidate && unit.rootPath !== '.') {
    const repoDiscovery = discoverCompilationDatabase(canonicalRepoRoot, undefined, {
      approvedExternalRoots: repoApprovedRoots,
      responseFileLimits,
      selectedFiles: unitSelectedFiles,
    });
    repoCandidates = repoDiscovery.candidates;
    if (repoDiscovery.database && isCompilationDatabaseUsableForScip(repoDiscovery.database)) {
      return {
        path: repoDiscovery.database.path,
        buildSystem: detectBuildSystem(canonicalRepoRoot),
        preExisting: true,
        database: repoDiscovery.database,
        candidateDiagnostics: repoDiscovery.candidates,
        generationAttempted: false,
      };
    }
  }

  const ensured = await io.ensureCompilationDatabase(
    unit.absRootPath,
    indexerTimeout,
    settings.allowBuildExecution === true,
    signal,
    repoApprovedRoots,
    responseFileLimits,
    unitSelectedFiles,
  );
  if (repoCandidates.length > 0) {
    return {
      ...ensured,
      candidateDiagnostics: [...(ensured.candidateDiagnostics ?? []), ...repoCandidates],
    };
  }
  return ensured;
}

interface PlannedUnitTask {
  unit: ProjectUnit;
  indexer: ResolvedScipIndexerCommand;
  commandLanguages: string[];
}

interface PlannedTaskResult {
  buffer?: Uint8Array;
  diagnostic: ScipIndexerLoadDiagnostic;
  cCppEntry?: {
    unitKey: string;
    compilationDatabase: ScipCompilationDatabaseResult;
    indexerCommand: string;
    unitRoot: string;
  };
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const current = nextIndex++;
        results[current] = await worker(items[current]!, current);
      }
    }),
  );
  return results;
}

/**
 * Load SCIP index buffers by running unit-scoped indexers or reading
 * pre-computed files.
 */
export async function loadScipIndexes(
  settings: EffectiveScipSettings,
  rootDir: string,
  io: ScipProcessIO = createDefaultScipProcessIO(),
  diagnostics?: ScipIndexLoadDiagnostics,
  signal?: AbortSignal,
  responseFileLimits?: Partial<ResponseFileLimits>,
  selection?: {
    files: readonly FileEntry[];
    scope?: ResolvedScipScope;
    units?: readonly ProjectUnit[];
  },
): Promise<Uint8Array[]> {
  signal?.throwIfAborted();
  const indexerDiagnostics = diagnostics
    ? (diagnostics.indexers ??= [])
    : undefined;

  // Single unit-always path: synthesize units once when caller omits selection/units.
  const units: readonly ProjectUnit[] = selection?.units
    ?? discoverProjectUnits(rootDir, selection?.files ?? []).units;

  // Try pre-computed index directory first using canonical <unitRoot>/<lang>.scip
  // and <unitRoot>/index.scip layout.
  if (settings.indexDir) {
    const precomputed: Uint8Array[] = [];
    const { approvedRoots, indexRoot } = resolvePrecomputedIndexRoot(
      rootDir,
      settings.indexDir,
      settings.allowedCwdRoots,
    );
    const seenCanonicalPaths = new Set<string>();
    const probeTargets: ReadonlyArray<{
      unitKey?: string;
      unitRoot: string;
      languages: readonly string[];
    }> = units.length > 0
      ? units.map((unit) => ({
          unitKey: unit.id,
          unitRoot: unit.rootPath,
          languages: [...unit.languages].sort(),
        }))
      : !selection
        ? [{
            unitRoot: '.',
            languages: [...new Set([
              ...SCIP_SUPPORTED_LANGUAGES,
              ...Object.keys(settings.indexers),
            ])].sort(),
          }]
        : [];

    for (const target of probeTargets) {
      const unitIndexDir = target.unitRoot === '.'
        ? indexRoot
        : join(indexRoot, ...target.unitRoot.split('/'));
      const candidateEntries: Array<{ filePath: string; languages: string[] }> = [
        ...target.languages.map((lang) => ({
          filePath: join(unitIndexDir, `${lang}.scip`),
          languages: [lang],
        })),
        {
          filePath: join(unitIndexDir, 'index.scip'),
          languages: target.unitKey ? [...target.languages] : [],
        },
      ];
      for (const entry of candidateEntries) {
        const candidate = resolveContainedPrecomputedFile(approvedRoots, entry.filePath, io);
        if (!candidate || seenCanonicalPaths.has(candidate)) continue;
        seenCanonicalPaths.add(candidate);
        const data = io.readFileSync(candidate);
        const bufferIndex = precomputed.push(data) - 1;
        indexerDiagnostics?.push({
          source: 'precomputed',
          indexer: basename(candidate),
          languages: entry.languages,
          status: 'succeeded',
          attempted: false,
          outputPath: candidate,
          outputBytes: data.byteLength,
          outputSha256: crypto.createHash('sha256').update(data).digest('hex'),
          bufferIndex,
          ...(target.unitKey && { unitKey: target.unitKey }),
          unitRoot: target.unitRoot,
        });
      }
    }
    if (precomputed.length > 0) return precomputed;
  }

  const projectLanguages = new Set(units.flatMap((unit) => unit.languages));
  if (diagnostics) diagnostics.detectedLanguages = [...projectLanguages].sort();
  if (units.length === 0) return [];

  let resolvedIndexers = resolveScipIndexerRegistry(settings.indexers);
  const log = getLogger();

  if (settings.allowIndexerExecution !== true) {
    for (const unit of units) {
      for (const language of [...unit.languages].sort()) {
        const indexer = resolvedIndexers[language];
        indexerDiagnostics?.push({
          source: 'command',
          indexer: indexer?.command ?? '(not configured)',
          languages: [language],
          status: 'skipped',
          attempted: false,
          message: 'SCIP indexer execution is disabled by host policy',
          unitKey: unit.id,
          unitRoot: unit.rootPath,
        });
      }
    }
    return [];
  }

  // Auto-install missing indexers once per unique executable across discovered units.
  const missingLanguages = [...projectLanguages].filter((lang) => {
    const indexer = resolvedIndexers[lang];
    const defaultIndexer = DEFAULT_SCIP_INDEXER_REGISTRY[lang];
    return settings.allowAutoInstall === true
      && indexer !== undefined
      && !indexer.available
      && indexer.command === defaultIndexer?.command;
  });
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
    resolvedIndexers = resolveScipIndexerRegistry(settings.indexers);
  }

  // Plan per-unit tasks, deduplicating identical invocations within each unit.
  const tasks: PlannedUnitTask[] = [];
  for (const unit of units) {
    const unitLanguages = [...unit.languages].sort();
    const seenInvocations = new Set<string>();
    for (const language of unitLanguages) {
      const indexer = resolvedIndexers[language];
      if (!indexer) {
        indexerDiagnostics?.push({
          source: 'command',
          indexer: '(not configured)',
          languages: [language],
          status: 'unavailable',
          attempted: false,
          message: 'no SCIP indexer is configured for this language',
          unitKey: unit.id,
          unitRoot: unit.rootPath,
        });
        continue;
      }
      if (!indexer.available) {
        indexerDiagnostics?.push({
          source: 'command',
          indexer: indexer.command,
          languages: [language],
          status: 'unavailable',
          attempted: false,
          message: 'indexer executable is unavailable after installation attempts',
          unitKey: unit.id,
          unitRoot: unit.rootPath,
        });
        continue;
      }
      const invocationKey = indexerInvocationKey(indexer);
      if (seenInvocations.has(invocationKey)) continue;
      seenInvocations.add(invocationKey);
      const commandLanguages = unitLanguages.filter((candidateLang) => {
        const candidate = resolvedIndexers[candidateLang];
        return candidate?.available && indexerInvocationKey(candidate) === invocationKey;
      });
      tasks.push({ unit, indexer, commandLanguages });
    }
  }

  if (tasks.length === 0) return [];

  const canonicalRepoRoot = safeRealpath(rootDir);
  const scopeCFamilyPaths = selection?.scope
    ? new Set(
        selection.scope.effectiveFiles
          .filter((file) => file.language === 'c' || file.language === 'cpp')
          .map((file) => safeRealpath(resolve(selection.scope!.rootDir, file.path))),
      )
    : null;

  const taskResults = await runWithConcurrency(
    tasks,
    Math.max(1, settings.concurrency),
    async ({ unit, indexer, commandLanguages }): Promise<PlannedTaskResult> => {
      signal?.throwIfAborted();
      const startedAt = Math.floor(Date.now() / 1000);
      let outputDirectory: string | null = null;
      let indexerAttempted = false;
      let compilerDiagnostics: CompilerDiagnosticEvidence | undefined;
      let cCppEntry: PlannedTaskResult['cCppEntry'];

      const cFamilyInvocation = commandLanguages.some((language) => language === 'c' || language === 'cpp');
      const nativeClang = cFamilyInvocation && isScipClangCommand(indexer.command);
      const commandArguments = nativeClang
        ? [...indexer.args.filter((argument) => !/^--show-compiler-diagnostics(?:=|$)/u.test(argument)), '--show-compiler-diagnostics']
        : [...indexer.args];
      const diagnosticsRequested = commandArguments.includes('--show-compiler-diagnostics');

      // Under scipScope, skip C/C++ units with zero selected files cleanly.
      const unitScopedFiles = cFamilyInvocation && scopeCFamilyPaths
        ? unit.files.filter((filePath) => scopeCFamilyPaths.has(safeRealpath(filePath)))
        : undefined;
      if (unitScopedFiles && unitScopedFiles.length === 0) {
        return {
          diagnostic: {
            source: 'command',
            indexer: indexer.command,
            languages: commandLanguages,
            status: 'skipped',
            attempted: false,
            message: 'no C/C++ files in unit match SCIP scope',
            unitKey: unit.id,
            unitRoot: unit.rootPath,
          },
        };
      }

      try {
        if (!indexer.args.some((argument) => argument.includes('{output}'))) {
          throw new Error(
            `SCIP indexer ${indexer.command} must declare a {output} argument; checkout output fallbacks are disabled`,
          );
        }
        outputDirectory = createPrivateScipOutputDirectory();
        const outputPath = join(outputDirectory, `${crypto.randomUUID()}.scip`);
        let args = commandArguments.map((argument) => argument.replace(/\{output\}/g, outputPath));
        const requestedCwd = indexer.cwd && indexer.cwd.trim() !== ''
          ? indexer.cwd
          : unit.absRootPath;
        const cwd = resolveApprovedCommandCwd(
          rootDir,
          requestedCwd,
          settings.allowedCwdRoots,
        );
        const indexerTimeout = cFamilyInvocation && settings.timeoutMsExplicit === false
          ? DEFAULT_SCIP_C_FAMILY_TIMEOUT_MS
          : settings.timeoutMs;
        if (cFamilyInvocation && selection?.scope && !args.some((argument) => argument.includes('{compdb}'))) {
          throw new Error('Scoped C/C++ indexers must declare a {compdb} argument');
        }

        if (cFamilyInvocation && args.some((argument) => argument.includes('{compdb}'))) {
          const compdb = await resolveUnitCompilationDatabase(
            unit,
            canonicalRepoRoot,
            settings,
            io,
            indexerTimeout,
            signal,
            responseFileLimits,
            unitScopedFiles,
          );
          cCppEntry = {
            unitKey: unit.id,
            compilationDatabase: compdb,
            indexerCommand: indexer.command,
            unitRoot: unit.rootPath,
          };
          if (!compdb.path) {
            const compdbReason = compdb.failure
              ?? compdb.database?.validation.reason
              ?? 'no usable compilation database was available';
            log.indexing(`scip-indexer: ${compdbReason} for ${unit.id}, skipping`);
            return {
              cCppEntry,
              diagnostic: {
                source: 'command',
                indexer: indexer.command,
                languages: commandLanguages,
                status: 'failed',
                attempted: false,
                startedAt,
                completedAt: Math.floor(Date.now() / 1000),
                message: compdbReason,
                arguments: [...indexer.args],
                unitKey: unit.id,
                unitRoot: unit.rootPath,
              },
            };
          }
          if (selection?.scope && unitScopedFiles) {
            const database = compdb.database ?? loadCompilationDatabase(compdb.path, undefined, canonicalRepoRoot, {
              approvedExternalRoots: settings.allowedCwdRoots,
              responseFileLimits,
              selectedFiles: unitScopedFiles,
            }).database;
            if (!database) throw new Error('Cannot filter an invalid compilation database');
            const unitScopedSet = new Set(unitScopedFiles.map(safeRealpath));
            const unitScope: ResolvedScipScope = {
              ...selection.scope,
              effectiveFiles: selection.scope.effectiveFiles.filter((file) =>
                unitScopedSet.has(safeRealpath(resolve(selection.scope!.rootDir, file.path)))),
            };
            const filtered = filterCompilationDatabase(database, unitScope);
            const filteredPath = join(outputDirectory, 'compile_commands.json');
            fs.writeFileSync(filteredPath, filtered.content, { mode: 0o600, flag: 'wx' });
            const loaded = loadCompilationDatabase(filteredPath, undefined, canonicalRepoRoot, {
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
          args = args.map((argument) => argument.replace(/\{compdb\}/g, compdb.path!));
        }

        // For JS/TS units: generate a broad unit-rooted tsconfig inside outputDirectory
        // when tsconfig.json exists, or pass --infer-tsconfig for default scip-typescript
        // on pure JS units without a tsconfig.json.
        let tempTsconfigPath: string | null = null;
        let usedInferTsconfig = false;
        if (commandLanguages.includes('typescript') || commandLanguages.includes('javascript')) {
          const includeJs = commandLanguages.includes('javascript');
          tempTsconfigPath = createLoreScipTsconfig(
            unit.absRootPath,
            rootDir,
            outputDirectory,
            includeJs,
          );
          if (tempTsconfigPath) {
            args.push(tempTsconfigPath);
          } else if (isScipTypescriptCommand(indexer.command)) {
            if (!args.includes('--infer-tsconfig')) {
              args.push('--infer-tsconfig');
            }
            usedInferTsconfig = true;
          }
        }

        const executablePath = indexer.resolvedPath ?? indexer.command;
        try {
          indexerAttempted = true;
          let output: ScipProcessOutput;
          try {
            output = await io.execFile(executablePath, args, {
              cwd,
              timeout: indexerTimeout,
              signal,
            });
          } catch (execError) {
            // scip-typescript's --infer-tsconfig calls statSync recursively and
            // crashes with ENOENT/ELOOP on dangling or circular symlinks in unbuilt checkouts.
            // Fall back to a synthesized tsconfig scoped to the walked unit files.
            if (usedInferTsconfig && isInferTsconfigBrokenSymlinkError(execError)) {
              const fallbackPath = createFallbackScipTsconfig(
                unit.files,
                canonicalRepoRoot,
                outputDirectory,
              );
              if (fallbackPath) {
                tempTsconfigPath = fallbackPath;
                const retryArgs = args.filter((arg) => arg !== '--infer-tsconfig');
                retryArgs.push(fallbackPath);
                output = await io.execFile(executablePath, retryArgs, {
                  cwd,
                  timeout: indexerTimeout,
                  signal,
                });
              } else {
                throw execError;
              }
            } else {
              throw execError;
            }
          }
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
            cCppEntry,
            diagnostic: {
              source: 'command',
              indexer: indexer.command,
              languages: commandLanguages,
              status: 'succeeded',
              attempted: true,
              startedAt,
              completedAt: Math.floor(Date.now() / 1000),
              outputPath,
              outputBytes: data.byteLength,
              outputSha256: crypto.createHash('sha256').update(data).digest('hex'),
              arguments: commandArguments,
              compilerDiagnostics,
              unitKey: unit.id,
              unitRoot: unit.rootPath,
            },
          };
        }
        return {
          cCppEntry,
          diagnostic: {
            source: 'command',
            indexer: indexer.command,
            languages: commandLanguages,
            status: 'failed',
            attempted: true,
            startedAt,
            completedAt: Math.floor(Date.now() / 1000),
            message: 'indexer exited without producing a SCIP index',
            arguments: commandArguments,
            compilerDiagnostics,
            unitKey: unit.id,
            unitRoot: unit.rootPath,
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
        log.indexing(`scip-indexer: indexer failed for ${unit.id}: ${msg}`);
        return {
          cCppEntry,
          diagnostic: {
            source: 'command',
            indexer: indexer.command,
            languages: commandLanguages,
            status: 'failed',
            attempted: indexerAttempted,
            startedAt,
            completedAt: Math.floor(Date.now() / 1000),
            message: msg,
            arguments: commandArguments,
            compilerDiagnostics,
            unitKey: unit.id,
            unitRoot: unit.rootPath,
          },
        };
      } finally {
        if (outputDirectory) {
          fs.rmSync(outputDirectory, { recursive: true, force: true });
        }
      }
    },
  );

  // Assemble outputs in deterministic task-index order.
  const indexBuffers: Uint8Array[] = [];
  for (const result of taskResults) {
    if (result.cCppEntry && diagnostics) {
      (diagnostics.cCppByUnit ??= {})[result.cCppEntry.unitKey] = {
        compilationDatabase: result.cCppEntry.compilationDatabase,
        indexerCommand: result.cCppEntry.indexerCommand,
        unitRoot: result.cCppEntry.unitRoot,
      };
    }
    if (result.buffer) {
      const bufferIndex = indexBuffers.push(result.buffer) - 1;
      result.diagnostic.bufferIndex = bufferIndex;
    }
    indexerDiagnostics?.push(result.diagnostic);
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
    if (!stat.isDirectory() || stat.isSymbolicLink() || (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o700)) {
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
