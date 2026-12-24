import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import fg from 'fast-glob';
import { discoverProjectUnits, type ResolvedProjectUnits, type UnitDiscoveryOptions } from '../discovery/units.js';
import {
  DEFAULT_EXCLUDES,
  SUPPORTED_WALKER_LANGUAGES,
  detectLanguageForPath,
  sourceExtension,
  walkFilePathsSync,
  type FileEntry,
  type WalkerConfig,
} from '../discovery/walker.js';
import type { LoadedCompilationDatabase } from './compdb.js';

export interface FilteredCompilationDatabaseIdentity {
  sourcePath: string;
  sourceSha256: string;
  sha256: string;
  scopeHash: string;
  entries: number;
  translationUnits: string[];
}

export interface ScipScope {
  languages?: readonly string[];
  units?: readonly string[];
  includeGlobs?: readonly string[];
  excludeGlobs?: readonly string[];
}

export interface ResolvedScipScope {
  schemaVersion: 1;
  rootDir: string;
  requested: {
    languages: string[];
    units: string[];
    includeGlobs: string[];
    excludeGlobs: string[];
  };
  walker: {
    includeGlobs: string[];
    excludeGlobs: string[];
    extensions: string[] | null;
  };
  effectiveFiles: Array<{ path: string; language: string }>;
  languageCounts: Record<string, number>;
  unitCounts: Record<string, number>;
  scopeHash: string;
}

/** Reuse workspace unit ownership, or apply the same discovery policy directly. */
export interface ScipScopeResolutionOptions {
  units?: ResolvedProjectUnits;
  unitConfig?: UnitDiscoveryOptions['config'];
}

function normalizeGlobs(globs: readonly string[] | undefined, defaults: string[]): string[] {
  const normalized = (globs ?? defaults).map((glob) => {
    if (typeof glob !== 'string' || !glob.trim() || glob.startsWith('!')
      || glob.includes('\\') || isAbsolute(glob) || glob.split('/').includes('..')) {
      throw new Error(`SCIP scope requires nonempty, root-relative globs: ${String(glob)}`);
    }
    return glob.replace(/^(\.\/)+/u, '');
  });
  return [...new Set(normalized)].sort();
}

function normalizeUnitPath(rawPath: string): string {
  let normalized = rawPath.trim();
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  while (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  return normalized === '' ? '.' : normalized;
}

function normalizeUnits(units: readonly string[] | undefined): string[] {
  if (!units || units.length === 0) return [];
  const normalized = units.map((raw) => {
    if (typeof raw !== 'string' || !raw.trim() || raw.includes('\\') || isAbsolute(raw)) {
      throw new Error(`SCIP scope requires nonempty, root-relative unit selectors: ${String(raw)}`);
    }
    const trimmed = raw.trim();
    const colonIdx = trimmed.indexOf(':');
    const ecosystem = colonIdx >= 0 ? trimmed.slice(0, colonIdx) : null;
    const rawPath = colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : trimmed;
    if ((ecosystem !== null && !ecosystem) || !rawPath || isAbsolute(rawPath)) {
      throw new Error(`SCIP scope requires nonempty, root-relative unit selectors: ${String(raw)}`);
    }
    const pathPart = normalizeUnitPath(rawPath);
    if (pathPart.split('/').includes('..')) {
      throw new Error(`SCIP scope requires nonempty, root-relative unit selectors: ${String(raw)}`);
    }
    return ecosystem !== null ? `${ecosystem}:${pathPart}` : pathPart;
  });
  return [...new Set(normalized)].sort();
}

export function canonicalScopeRequest(scope: ScipScope): ResolvedScipScope['requested'] {
  const rawLanguages = scope.languages ?? [];
  if (!Array.isArray(rawLanguages)) {
    throw new Error('SCIP scope languages must be an array');
  }
  if (scope.units !== undefined && !Array.isArray(scope.units)) {
    throw new Error('SCIP scope units must be an array');
  }
  const languages = [...new Set(rawLanguages)].sort();
  for (const language of languages) {
    if (!SUPPORTED_WALKER_LANGUAGES.includes(language)) {
      throw new Error(`Unknown SCIP scope language: ${String(language)}`);
    }
  }
  const units = normalizeUnits(scope.units);
  if (languages.length === 0 && units.length === 0) {
    throw new Error('SCIP scope requires at least one language or unit');
  }
  return {
    languages,
    units,
    includeGlobs: normalizeGlobs(scope.includeGlobs, ['**/*']),
    excludeGlobs: normalizeGlobs(scope.excludeGlobs, []),
  };
}

export function canonicalScopedPath(rootDir: string, filePath: string): string {
  const lexicalPath = resolve(rootDir, filePath);
  const relativePath = relative(rootDir, lexicalPath);
  if (isAbsolute(relativePath) || relativePath === '..' || relativePath.startsWith(`..${sep}`)) {
    throw new Error(`SCIP scope path escapes repository root: ${filePath}`);
  }
  const canonicalPath = realpathSync(lexicalPath);
  const canonicalRelative = relative(rootDir, canonicalPath);
  if (isAbsolute(canonicalRelative) || canonicalRelative === '..' || canonicalRelative.startsWith(`..${sep}`)) {
    throw new Error(`SCIP scope symlink escapes repository root: ${filePath}`);
  }
  return canonicalPath;
}

export function resolveScipScope(
  walkerConfig: WalkerConfig,
  scope: ScipScope,
  walkerFiles: readonly FileEntry[],
  unitOptions?: ResolvedProjectUnits | ScipScopeResolutionOptions | UnitDiscoveryOptions,
): ResolvedScipScope {
  const rootDir = realpathSync(walkerConfig.rootDir);
  const requested = canonicalScopeRequest(scope);
  const matchedUnits = requested.units.length > 0
    ? resolveScopeUnits(rootDir, walkerFiles, unitOptions).units.filter(
        (unit) => requested.units.includes(unit.id) || requested.units.includes(unit.rootPath),
      )
    : undefined;
  const unitAllowedPaths = matchedUnits
    ? new Set(matchedUnits.flatMap((unit) => unit.files))
    : undefined;
  const fileToMatchedUnit = new Map<string, string>();
  if (matchedUnits) {
    for (const unit of matchedUnits) {
      for (const filePath of unit.files) {
        fileToMatchedUnit.set(filePath, unit.id);
      }
    }
  }
  const effectiveLanguages = requested.languages.length > 0
    ? requested.languages
    : matchedUnits
      ? [...new Set(matchedUnits.flatMap((unit) => unit.languages))].sort()
      : [];
  const matchingPaths = fg.sync(requested.includeGlobs, {
    cwd: rootDir,
    absolute: true,
    onlyFiles: true,
    followSymbolicLinks: true,
    ignore: [...DEFAULT_EXCLUDES, ...(walkerConfig.excludeGlobs ?? []), ...requested.excludeGlobs],
    dot: false,
  });
  const matchingPathSet = new Set(matchingPaths.map((filePath) => resolve(filePath)));
  const selectedPaths = new Set<string>();
  let walkerPaths: Set<string> | undefined;
  for (const filePath of matchingPaths) {
    const canonicalPath = realpathSync(filePath);
    const language = detectLanguageForPath(canonicalPath, walkerConfig);
    const cFamilyHeader = sourceExtension(canonicalPath) === '.h'
      && effectiveLanguages.some(candidate => candidate === 'c' || candidate === 'cpp');
    if (!language || (!effectiveLanguages.includes(language) && !cFamilyHeader)) continue;
    if (canonicalPath !== rootDir && !canonicalPath.startsWith(rootDir + sep)) {
      walkerPaths ??= new Set(walkFilePathsSync({ ...walkerConfig, rootDir }).map((walked) => resolve(walked)));
      if (walkerPaths.has(resolve(filePath))) canonicalScopedPath(rootDir, filePath);
      continue;
    }
    if (unitAllowedPaths && !unitAllowedPaths.has(canonicalPath)) continue;
    if (matchingPathSet.has(canonicalPath)) selectedPaths.add(canonicalPath);
  }
  const effectiveFiles = walkerFiles
    .filter((file) => {
      const canonicalPath = realpathSync(file.path);
      return effectiveLanguages.includes(file.language)
        && selectedPaths.has(canonicalPath)
        && (!unitAllowedPaths || unitAllowedPaths.has(canonicalPath));
    })
    .map((file) => ({ path: relative(rootDir, realpathSync(file.path)).split(sep).join('/'), language: file.language }))
    .sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  const languageCounts = Object.fromEntries(effectiveLanguages.map((language) => [language, 0]));
  for (const file of effectiveFiles) languageCounts[file.language]!++;
  const unitCounts = matchedUnits
    ? Object.fromEntries([...matchedUnits].sort((a, b) => a.id.localeCompare(b.id)).map((unit) => [unit.id, 0]))
    : {};
  if (matchedUnits) {
    for (const file of effectiveFiles) {
      const unitId = fileToMatchedUnit.get(resolve(rootDir, file.path));
      if (unitId !== undefined) unitCounts[unitId] = (unitCounts[unitId] ?? 0) + 1;
    }
  }
  const walker = {
    includeGlobs: [...new Set(walkerConfig.includeGlobs?.length ? walkerConfig.includeGlobs : ['**/*'])].sort(),
    excludeGlobs: [...new Set(walkerConfig.excludeGlobs ?? [])].sort(),
    extensions: walkerConfig.extensions ? [...new Set(walkerConfig.extensions)].sort() : null,
  };
  const manifest = {
    schemaVersion: 1 as const,
    rootDir,
    requested,
    walker,
    effectiveFiles,
    languageCounts,
    unitCounts,
  };
  return { ...manifest, scopeHash: createHash('sha256').update(JSON.stringify(manifest)).digest('hex') };
}

function resolveScopeUnits(
  rootDir: string,
  files: readonly FileEntry[],
  options?: ResolvedProjectUnits | ScipScopeResolutionOptions | UnitDiscoveryOptions,
): ResolvedProjectUnits {
  if (options && 'unitById' in options) return options;
  if (options && 'units' in options && options.units) return options.units;
  const config = options && 'unitConfig' in options ? options.unitConfig
    : options && 'config' in options ? options.config : undefined;
  return discoverProjectUnits(rootDir, files, { config });
}

export function filterCompilationDatabase(
  database: LoadedCompilationDatabase,
  scope: ResolvedScipScope,
): { content: string; identity: FilteredCompilationDatabaseIdentity } {
  if (database.validation.status !== 'valid') {
    throw new Error(`Selected compilation database is ${database.validation.status}: ${database.validation.reason ?? database.validation.warnings.join('; ')}`);
  }
  const selectedPaths = new Set(scope.effectiveFiles
    .filter((file) => file.language === 'c' || file.language === 'cpp')
    .map((file) => resolve(scope.rootDir, file.path)));
  const commands = new Map<string, { directory: string; file: string; arguments: string[] }>();
  for (const entry of database.entries) {
    let file: string;
    try {
      file = canonicalScopedPath(scope.rootDir, entry.filePath);
    } catch {
      continue;
    }
    if (!selectedPaths.has(file)) continue;
    if (entry.responseFiles.status !== 'complete') {
      throw new Error(`Selected compilation entry has degraded response files: ${file}`);
    }
    const command = {
      directory: realpathSync(entry.workingDirectory),
      file,
      arguments: entry.arguments,
    };
    commands.set(JSON.stringify(command), command);
  }
  if (commands.size === 0) throw new Error('SCIP scope selects no compilation-database translation units');
  const entries = [...commands.keys()].sort().map((key) => commands.get(key)!);
  const content = `${JSON.stringify(entries, null, 2)}\n`;
  return {
    content,
    identity: {
      sourcePath: realpathSync(database.path),
      sourceSha256: database.sha256,
      sha256: createHash('sha256').update(content).digest('hex'),
      scopeHash: scope.scopeHash,
      entries: entries.length,
      translationUnits: [...new Set(entries.map((entry) =>
        relative(scope.rootDir, entry.file).split(sep).join('/')))].sort(),
    },
  };
}