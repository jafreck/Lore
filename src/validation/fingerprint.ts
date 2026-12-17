/**
 * @module validation/fingerprint
 *
 * Deterministic cache-identity fingerprinting for Lore indexes, executable
 * identity resolution, and persisted-embedding compatibility checks.
 */

import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { constants, createReadStream, readFileSync } from 'node:fs';
import { access, readFile, realpath, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import fg from 'fast-glob';
import type Database from 'better-sqlite3';
import { getLoreMeta } from '../db/meta.js';
import { discoverProjectUnits } from '../discovery/units.js';
import { walkFiles, walkFilesSync, type WalkerConfig } from '../discovery/walker.js';
import { getExecutableCandidates, getLoreBinDir } from '../executable-resolution.js';
import type { IndexExecutionOptions } from '../execution-policy.js';
import { discoverCompilationDatabase } from '../scip/compdb.js';
import { loadScipSettingsFromLoreConfig, resolveEffectiveScipSettings } from '../scip/config.js';
import { collectHoistedBinDirs } from '../scip/registry.js';
import { canonicalScopeRequest, type ScipScope } from '../scip/scope.js';

const execFileAsync = promisify(execFile);

function readPackageVersion(): string {
  const pkgPath = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
  if (typeof pkg.version !== 'string' || pkg.version.length === 0) {
    throw new Error(`Unable to determine installed @jafreck/lore version from ${pkgPath}`);
  }
  return pkg.version;
}

/** Installed `@jafreck/lore` package version. */
export const LORE_VERSION: string = readPackageVersion();

/** Standard compilation database relative paths checked by Lore. */
export const COMPILATION_DATABASE_PATHS = [
  'compile_commands.json',
  'build/compile_commands.json',
  'builddir/compile_commands.json',
  '.lore-compdb/compile_commands.json',
] as const;

/** Project configuration files that affect SCIP indexing outputs. */
export const SCIP_CONFIGURATION_PATHS = [
  '.lore.config',
  'package.json',
  'tsconfig.json',
  'setup.py',
  'pyproject.toml',
  'requirements.txt',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'Cargo.toml',
  'Makefile',
  'CMakeLists.txt',
  'meson.build',
  'configure',
  'configure.ac',
  'Gemfile',
  'go.mod',
  'composer.json',
  'pubspec.yaml',
] as const;

export interface SourceRevision {
  repositoryRoot: string;
  sourcePath: string;
  headSha: string;
}

export interface IndexFingerprintOptions {
  /** Ignore generated compdb / auto-installed indexer identities covered by explicit grants. */
  stabilityCheck?: boolean;
  /** Optional extra starting directories for hoisted `node_modules/.bin` discovery. */
  hoistedBinDirs?: readonly string[];
}

export interface IndexInputFingerprints {
  current: string;
  stable: string;
}

interface ToolchainIdentity {
  command: string;
  resolvedPath: string | null;
  size: number | null;
  mtimeMs: number | null;
  sha256: string | null;
}

interface IndexerIdentity extends ToolchainIdentity {
  language: string;
  args: string[];
  cwd: string;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function stableJson(value: unknown): string {
  const normalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(normalize);
    if (!input || typeof input !== 'object') return input;
    return Object.fromEntries(
      Object.entries(input)
        .filter(([, nested]) => nested !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, normalize(nested)]),
    );
  };
  return JSON.stringify(normalize(value));
}

function isPathWithin(rootDir: string, candidate: string): boolean {
  const pathFromRoot = relative(rootDir, candidate);
  return pathFromRoot === '' || (
    !isAbsolute(pathFromRoot) &&
    pathFromRoot !== '..' &&
    !pathFromRoot.startsWith(`..${sep}`)
  );
}

/**
 * Resolve the Git repository root, relative source path, and HEAD commit SHA
 * for `rootDir`, or `null` when `rootDir` is not inside a tracked Git tree.
 */
export async function resolveSourceRevision(rootDir: string): Promise<SourceRevision | null> {
  try {
    const [{ stdout: repositoryRootOutput }, { stdout: headOutput }] = await Promise.all([
      execFileAsync('git', ['-C', rootDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }),
      execFileAsync('git', ['-C', rootDir, 'rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' }),
    ]);
    const repositoryRoot = await realpath(repositoryRootOutput.trim());
    const canonicalRoot = await realpath(rootDir);
    if (!isPathWithin(repositoryRoot, canonicalRoot)) return null;
    const sourcePath = relative(repositoryRoot, canonicalRoot).replaceAll('\\', '/');
    const headSha = headOutput.trim();
    if (sourcePath) {
      const { stdout: objectType } = await execFileAsync(
        'git', ['-C', repositoryRoot, 'cat-file', '-t', `${headSha}:${sourcePath}`],
        { encoding: 'utf8' },
      );
      if (objectType.trim() !== 'tree') return null;
    }
    return { repositoryRoot, sourcePath, headSha };
  } catch {
    return null;
  }
}

/**
 * Return candidate executable file paths checked when resolving `command`
 * (including `~/.lore/bin` and hoisted `node_modules/.bin` when `includeLoreLocations` is true).
 */
export function executableCandidates(
  command: string,
  workingDirectory: string,
  includeLoreLocations: boolean,
  hoistedBinDirs?: readonly string[],
): string[] {
  const extraDirs = includeLoreLocations
    ? [getLoreBinDir(), ...(hoistedBinDirs ?? collectHoistedBinDirs())]
    : undefined;
  return getExecutableCandidates(command, {
    workingDirectory,
    extraDirs,
  }).map((candidate) => resolve(candidate));
}

async function hashFile(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolveHash, rejectHash) => {
    const stream = createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', rejectHash);
    stream.on('end', resolveHash);
  });
  return hash.digest('hex');
}

async function resolveExecutableIdentity(
  command: string,
  workingDirectory: string,
  includeLoreLocations: boolean,
  hoistedBinDirs?: readonly string[],
): Promise<ToolchainIdentity> {
  const unresolved: ToolchainIdentity = {
    command,
    resolvedPath: null,
    size: null,
    mtimeMs: null,
    sha256: null,
  };
  for (const candidate of executableCandidates(command, workingDirectory, includeLoreLocations, hoistedBinDirs)) {
    if (!(await pathExists(candidate))) continue;
    try {
      const canonicalPath = await realpath(candidate);
      await access(
        canonicalPath,
        process.platform === 'win32' ? constants.F_OK : constants.X_OK,
      );
      const metadata = await stat(canonicalPath);
      if (!metadata.isFile()) continue;
      return {
        command,
        resolvedPath: canonicalPath,
        size: metadata.size,
        mtimeMs: metadata.mtimeMs,
        sha256: await hashFile(canonicalPath),
      };
    } catch {
      // Preserve unresolved identity when executable cannot be inspected.
    }
  }
  return unresolved;
}

function fingerprintScope(indexConfiguration: unknown): ScipScope | undefined {
  if (!isRecord(indexConfiguration) || !isRecord(indexConfiguration.scipScope)) return undefined;
  const scope = indexConfiguration.scipScope;
  const languages = Array.isArray(scope.languages)
    && scope.languages.every((language) => typeof language === 'string')
    ? scope.languages as string[]
    : undefined;
  const units = Array.isArray(scope.units)
    && scope.units.every((unit) => typeof unit === 'string')
    ? scope.units as string[]
    : undefined;
  if ((!languages || languages.length === 0) && (!units || units.length === 0)) return undefined;
  const includeGlobs = Array.isArray(scope.includeGlobs) &&
    scope.includeGlobs.every(glob => typeof glob === 'string')
    ? scope.includeGlobs as string[] : undefined;
  const excludeGlobs = Array.isArray(scope.excludeGlobs) &&
    scope.excludeGlobs.every(glob => typeof glob === 'string')
    ? scope.excludeGlobs as string[] : undefined;
  return {
    ...(languages && languages.length > 0 ? { languages } : {}),
    ...(units && units.length > 0 ? { units } : {}),
    ...(includeGlobs ? { includeGlobs } : {}),
    ...(excludeGlobs ? { excludeGlobs } : {}),
  };
}

function fingerprintExecution(indexConfiguration: unknown): IndexExecutionOptions {
  if (!isRecord(indexConfiguration) || !isRecord(indexConfiguration.execution)) return {};
  const execution = indexConfiguration.execution;
  const readBool = (key: string): boolean | undefined =>
    typeof execution[key] === 'boolean' ? execution[key] : undefined;
  const allowedCwdRoots = Array.isArray(execution.allowedCwdRoots) &&
    execution.allowedCwdRoots.every(root => typeof root === 'string')
    ? execution.allowedCwdRoots as string[] : undefined;
  return {
    allowSubprocessExecution: readBool('allowSubprocessExecution'),
    allowBuildExecution: readBool('allowBuildExecution'),
    allowCustomIndexerCommands: readBool('allowCustomIndexerCommands'),
    allowCustomLspCommands: readBool('allowCustomLspCommands'),
    allowAutoInstall: readBool('allowAutoInstall'),
    ...(allowedCwdRoots ? { allowedCwdRoots } : {}),
  };
}

async function collectIndexerIdentities(
  rootDir: string,
  indexConfiguration: unknown,
  hoistedBinDirs?: readonly string[],
): Promise<IndexerIdentity[]> {
  const scope = fingerprintScope(indexConfiguration);
  if (!scope) return [];
  let languages = [...new Set(scope.languages ?? [])].sort();
  if (languages.length === 0 && scope.units && scope.units.length > 0) {
    const requestedUnits = canonicalScopeRequest(scope).units;
    const discovered = discoverProjectUnits(rootDir, walkFilesSync({ rootDir }));
    const matchedUnits = discovered.units.filter(
      (unit) => requestedUnits.includes(unit.id) || requestedUnits.includes(unit.rootPath),
    );
    languages = [...new Set(matchedUnits.flatMap((unit) => unit.languages))].sort();
  }
  const settings = resolveEffectiveScipSettings(
    loadScipSettingsFromLoreConfig(rootDir),
    { enabled: true },
    fingerprintExecution(indexConfiguration),
  );
  const identities: IndexerIdentity[] = [];
  for (const language of languages) {
    const indexer = settings.indexers[language];
    if (!indexer) continue;
    const cwd = indexer.cwd ? resolve(rootDir, indexer.cwd) : rootDir;
    const executable = await resolveExecutableIdentity(indexer.command, cwd, true, hoistedBinDirs);
    identities.push({
      language,
      args: [...indexer.args],
      cwd,
      ...executable,
    });
  }
  return identities;
}

async function collectToolchainIdentities(
  entries: Array<{ arguments: string[]; workingDirectory: string }>,
): Promise<ToolchainIdentity[]> {
  const commands = new Map<string, string>();
  for (const entry of entries) {
    const command = entry.arguments[0];
    if (command) commands.set(`${command}\0${entry.workingDirectory}`, entry.workingDirectory);
  }
  const identities: ToolchainIdentity[] = [];
  for (const key of [...commands.keys()].sort()) {
    const separator = key.indexOf('\0');
    const command = key.slice(0, separator);
    const workingDirectory = commands.get(key)!;
    identities.push(await resolveExecutableIdentity(command, workingDirectory, false));
  }
  return identities;
}

/**
 * Compute both the full (`current`) and build/auto-install-tolerant (`stable`)
 * Lore index input fingerprints in a single pass over the source tree.
 */
export async function computeIndexFingerprints(
  rootDir: string,
  walkerConfig: WalkerConfig,
  indexConfiguration: unknown,
  options: Pick<IndexFingerprintOptions, 'hoistedBinDirs'> = {},
): Promise<IndexInputFingerprints> {
  const canonicalRoot = await realpath(rootDir);
  const normalizedWalkerConfig = { ...walkerConfig, rootDir: canonicalRoot };
  const execution = fingerprintExecution(indexConfiguration);
  const ignoreGeneratedCompdb = execution.allowBuildExecution === true;
  const ignoreInstalledIndexers = execution.allowAutoInstall === true;
  const approvedExternalRoots = await Promise.all(
    (execution.allowedCwdRoots ?? []).map(async root => {
      const absoluteRoot = resolve(root);
      return await pathExists(absoluteRoot) ? realpath(absoluteRoot) : absoluteRoot;
    }),
  );
  const sourceRevision = await resolveSourceRevision(canonicalRoot);

  const currentHash = createHash('sha256');
  const stableHash = createHash('sha256');
  currentHash.update('lore-index-fingerprint-v1\0');
  stableHash.update('lore-index-fingerprint-v1\0');
  currentHash.update(stableJson({
    loreVersion: LORE_VERSION,
    rootDir: canonicalRoot,
    sourceRevision,
    walkerConfig: normalizedWalkerConfig,
    indexConfiguration,
    stabilityCheck: false,
  }));
  stableHash.update(stableJson({
    loreVersion: LORE_VERSION,
    rootDir: canonicalRoot,
    sourceRevision,
    walkerConfig: normalizedWalkerConfig,
    indexConfiguration,
    stabilityCheck: true,
  }));

  const sharedInputs = new Map<string, string>();
  const compdbInputs = new Map<string, string>();
  const addInput = async (
    target: Map<string, string>,
    candidate: string,
    opts: { rejectExternalTarget?: boolean; allowApprovedExternalTarget?: boolean } = {},
  ): Promise<void> => {
    if (!(await pathExists(candidate))) return;
    const canonicalPath = await realpath(candidate);
    const insideRoot = isPathWithin(canonicalRoot, canonicalPath);
    const insideApprovedRoot = opts.allowApprovedExternalTarget &&
      approvedExternalRoots.some(root => isPathWithin(root, canonicalPath));
    if (!insideRoot && !insideApprovedRoot) {
      if (opts.rejectExternalTarget) {
        throw new Error(
          `Compilation database must resolve inside the source root: ${candidate} -> ${canonicalPath}`,
        );
      }
      return;
    }
    const inputKey = insideRoot
      ? relative(canonicalRoot, canonicalPath).replaceAll('\\', '/')
      : `@external/${canonicalPath.replaceAll('\\', '/')}`;
    target.set(inputKey, canonicalPath);
  };

  const discoveredFiles = await walkFiles(normalizedWalkerConfig);
  for (const file of discoveredFiles) await addInput(sharedInputs, file.path);

  const compilationDatabase = discoverCompilationDatabase(canonicalRoot, undefined, {
    approvedExternalRoots,
  });
  const toolchains = compilationDatabase.database
    ? await collectToolchainIdentities(compilationDatabase.database.entries)
    : [];
  const indexers = await collectIndexerIdentities(canonicalRoot, indexConfiguration, options.hoistedBinDirs);
  const fullCompilationDatabaseMeta = compilationDatabase.database ? {
    path: isPathWithin(canonicalRoot, compilationDatabase.database.path)
      ? relative(canonicalRoot, compilationDatabase.database.path)
      : compilationDatabase.database.path,
    sha256: compilationDatabase.database.sha256,
    validation: compilationDatabase.database.validation,
    entries: compilationDatabase.database.entries.map(entry => ({
      filePath: entry.filePath,
      workingDirectory: entry.workingDirectory,
      arguments: entry.arguments,
      includePaths: entry.includePaths,
      language: entry.language,
      responseFiles: entry.responseFiles,
    })),
  } : null;

  currentHash.update(stableJson({
    compilationDatabase: fullCompilationDatabaseMeta,
    candidates: compilationDatabase.candidates,
    toolchains,
    indexers,
  }));
  stableHash.update(stableJson({
    compilationDatabase: ignoreGeneratedCompdb ? null : fullCompilationDatabaseMeta,
    candidates: ignoreGeneratedCompdb ? [] : compilationDatabase.candidates,
    toolchains: ignoreGeneratedCompdb ? [] : toolchains,
    indexers: ignoreInstalledIndexers ? [] : indexers,
  }));

  if (compilationDatabase.database) {
    await addInput(compdbInputs, compilationDatabase.database.path, {
      rejectExternalTarget: true,
      allowApprovedExternalTarget: true,
    });
  }
  for (const relativePath of SCIP_CONFIGURATION_PATHS) {
    await addInput(sharedInputs, resolve(canonicalRoot, relativePath), { rejectExternalTarget: true });
  }
  for (const relativePath of COMPILATION_DATABASE_PATHS) {
    await addInput(compdbInputs, resolve(canonicalRoot, relativePath), {
      rejectExternalTarget: true,
      allowApprovedExternalTarget: true,
    });
  }

  const scipSettings = loadScipSettingsFromLoreConfig(canonicalRoot);
  if (scipSettings.indexDir) {
    const requestedIndexDir = resolve(canonicalRoot, scipSettings.indexDir);
    if (await pathExists(requestedIndexDir)) {
      const canonicalIndexDir = await realpath(requestedIndexDir);
      const indexDirAllowed = isPathWithin(canonicalRoot, canonicalIndexDir) ||
        approvedExternalRoots.some(root => isPathWithin(root, canonicalIndexDir));
      if (!indexDirAllowed) {
        throw new Error(
          `Precomputed SCIP directory must resolve inside an approved root: ` +
          `${requestedIndexDir} -> ${canonicalIndexDir}`,
        );
      }
      const precomputedIndexes = await fg('*.scip', {
        cwd: canonicalIndexDir,
        absolute: true,
        onlyFiles: true,
        followSymbolicLinks: true,
      });
      for (const indexPath of precomputedIndexes) {
        await addInput(sharedInputs, indexPath, {
          rejectExternalTarget: true,
          allowApprovedExternalTarget: true,
        });
      }
    }
  }

  const allKeys = new Set<string>([...sharedInputs.keys(), ...compdbInputs.keys()]);
  for (const relativePath of [...allKeys].sort((a, b) => a.localeCompare(b))) {
    const inShared = sharedInputs.has(relativePath);
    const inCompdb = compdbInputs.has(relativePath);
    const absolutePath = sharedInputs.get(relativePath) ?? compdbInputs.get(relativePath)!;
    const contents = await readFile(absolutePath);
    const header = `\0${relativePath.length}:${relativePath}:${contents.byteLength}:`;
    if (inShared || inCompdb) {
      currentHash.update(header);
      currentHash.update(contents);
    }
    if (inShared || (!ignoreGeneratedCompdb && inCompdb)) {
      stableHash.update(header);
      stableHash.update(contents);
    }
  }

  return {
    current: currentHash.digest('hex'),
    stable: stableHash.digest('hex'),
  };
}

/**
 * Compute a single Lore index input fingerprint (`current` or `stable`).
 */
export async function computeIndexFingerprint(
  rootDir: string,
  walkerConfig: WalkerConfig,
  indexConfiguration: unknown,
  options: IndexFingerprintOptions = {},
): Promise<string> {
  const fingerprints = await computeIndexFingerprints(rootDir, walkerConfig, indexConfiguration, options);
  return options.stabilityCheck === true ? fingerprints.stable : fingerprints.current;
}

/**
 * Verify that `db` holds persisted embedding metadata compatible with
 * `embeddingModelName` (returns `true` when embeddings are not requested).
 */
export function hasPersistedEmbeddings(
  db: Database.Database,
  embeddingModelName: string | undefined,
): boolean {
  if (!embeddingModelName) return true;
  const persistedModel = getLoreMeta(db, 'embedding_model');
  const persistedDims = Number.parseInt(getLoreMeta(db, 'embedding_dims') ?? '', 10);
  return persistedModel === embeddingModelName &&
    Number.isSafeInteger(persistedDims) && persistedDims > 0;
}
