/**
 * @module discovery/units
 *
 * Manifest-anchored polyglot project unit discovery.
 *
 * Partitions discovered files into logical indexing units (e.g. a Rust
 * workspace, a TypeScript package, a Go module, a C/C++ project) so each
 * SCIP indexer executes at the right root directory. Also serves as the
 * natural boundary for future unit-level incremental indexing.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { LANGUAGES, getEcosystem } from './languages.js';
import { isPathInside, toPosixRelative, type DiscoveredFile } from './walker.js';

export interface DiscoveredUnit {
  /** Stable identifier: `${ecosystem}:${rootPath}` (e.g. `js-ts:.`, `rust:crates/core`). */
  readonly id: string;
  /** Repo-relative POSIX path (`.` for repository root). */
  readonly rootPath: string;
  /** Canonical absolute root directory of this unit. */
  readonly absRootPath: string;
  readonly ecosystem: string;
  readonly languages: readonly string[];
  /** Repo-relative POSIX path to the anchoring manifest, or `null` for root fallback. */
  readonly manifestPath: string | null;
  /** SHA-256 hash of the anchoring manifest file (for future incremental invalidation), or `null`. */
  readonly manifestHash: string | null;
  /** Repo-relative POSIX paths of files owned by this unit. */
  readonly files: readonly string[];
}

export interface DiscoveredWorkspaceUnits {
  readonly units: readonly DiscoveredUnit[];
  /** Maps repo-relative POSIX file path -> owning unit ID. */
  readonly fileToUnitId: ReadonlyMap<string, string>;
}

const COMPDB_CANDIDATES = [
  'compile_commands.json',
  'build/compile_commands.json',
  'builddir/compile_commands.json',
] as const;

const C_FAMILY_WS = ['CMakeLists.txt', 'meson.build'] as const;
const JVM_GRADLE_WS = ['settings.gradle.kts', 'settings.gradle'] as const;
const DOTNET_SLN_WS = ['.sln', '.slnx'] as const;
const ERLANG_WS = ['build_info.json', 'rebar.config'] as const;

const ECOSYSTEM_MANIFESTS: ReadonlyMap<string, readonly string[]> = (() => {
  const map = new Map<string, string[]>();
  const add = (eco: string, manifest: string): void => {
    const list = map.get(eco) ?? [];
    if (!list.includes(manifest)) list.push(manifest);
    map.set(eco, list);
  };
  for (const p of COMPDB_CANDIDATES) add('c-family', p);
  for (const desc of LANGUAGES) {
    for (const m of desc.manifests ?? []) add(desc.ecosystem, m);
  }
  return map;
})();

interface Cache {
  dirEntries: Map<string, string[] | null>;
  isFile: Map<string, boolean>;
  fileMatch: Map<string, boolean>;
}

/**
 * Group discovered workspace files into manifest-anchored project units.
 */
export function discoverUnits(
  canonicalRoot: string,
  files: readonly Pick<DiscoveredFile, 'path' | 'absolutePath' | 'language'>[],
): DiscoveredWorkspaceUnits {
  const cache: Cache = {
    dirEntries: new Map(),
    isFile: new Map(),
    fileMatch: new Map(),
  };

  const accById = new Map<string, {
    id: string;
    rootPath: string;
    absRootPath: string;
    ecosystem: string;
    manifestPath: string | null;
    manifestAbsPath: string | null;
    languages: Set<string>;
    files: string[];
  }>();
  const fileToUnitId = new Map<string, string>();

  for (const file of files) {
    const ecosystem = getEcosystem(file.language);
    const owner = findOwningUnit(file.absolutePath, ecosystem, canonicalRoot, cache);
    let unitAbsRoot = owner.absRootPath;
    try { unitAbsRoot = fs.realpathSync(unitAbsRoot); } catch { /* keep resolved */ }
    if (!isPathInside(canonicalRoot, unitAbsRoot)) continue;

    const rootPath = toPosixRelative(canonicalRoot, unitAbsRoot) || '.';
    const manifestPath = owner.manifest ? toPosixRelative(canonicalRoot, owner.manifest) || null : null;
    const id = `${ecosystem}:${rootPath}`;

    let acc = accById.get(id);
    if (!acc) {
      acc = {
        id,
        rootPath,
        absRootPath: unitAbsRoot,
        ecosystem,
        manifestPath,
        manifestAbsPath: owner.manifest,
        languages: new Set(),
        files: [],
      };
      accById.set(id, acc);
    }
    acc.languages.add(file.language);
    acc.files.push(file.path);
    fileToUnitId.set(file.path, id);
  }

  const units: DiscoveredUnit[] = [...accById.values()]
    .map((acc) => ({
      id: acc.id,
      rootPath: acc.rootPath,
      absRootPath: acc.absRootPath,
      ecosystem: acc.ecosystem,
      manifestPath: acc.manifestPath,
      manifestHash: acc.manifestAbsPath ? hashFile(acc.manifestAbsPath) : null,
      languages: [...acc.languages].sort(),
      files: [...new Set(acc.files)].sort(),
    }))
    .sort((a, b) => a.rootPath.localeCompare(b.rootPath) || a.ecosystem.localeCompare(b.ecosystem));

  return { units, fileToUnitId };
}

/** Find an existing `compile_commands.json` under `unitAbsRoot` (read-only). */
export function findCompilationDatabase(unitAbsRoot: string): string | null {
  for (const rel of COMPDB_CANDIDATES) {
    const full = resolve(unitAbsRoot, rel);
    try {
      if (fs.statSync(full).isFile()) return full;
    } catch {
      // ignore
    }
  }
  return null;
}

function findOwningUnit(
  absFilePath: string,
  ecosystem: string,
  canonicalRoot: string,
  cache: Cache,
): { absRootPath: string; manifest: string | null } {
  // Ordered from repository root -> nearest enclosing directory
  const ancestors = collectAncestors(dirname(absFilePath), canonicalRoot);

  // Rust: prefer enclosing Cargo workspace root
  if (ecosystem === 'rust') {
    for (const dir of ancestors) {
      const cargo = findManifest(dir, 'Cargo.toml', cache);
      if (cargo && fileMatches(cargo, /^\s*\[workspace(?:\.|\])/mu, cache)) {
        return { absRootPath: dir, manifest: cargo };
      }
    }
  }

  // JVM: prefer Gradle settings root or multi-module Maven pom.xml
  if (ecosystem === 'jvm') {
    for (const dir of ancestors) {
      const gradle = findFirstManifest(dir, JVM_GRADLE_WS, cache);
      if (gradle) return { absRootPath: dir, manifest: gradle };
      const pom = findManifest(dir, 'pom.xml', cache);
      if (pom && fileMatches(pom, /<modules\b/u, cache)) {
        return { absRootPath: dir, manifest: pom };
      }
    }
  }

  // .NET: prefer enclosing solution (.sln / .slnx) root so multi-project solutions consolidate
  if (ecosystem === 'dotnet') {
    for (const dir of ancestors) {
      const sln = findFirstManifest(dir, DOTNET_SLN_WS, cache);
      if (sln) return { absRootPath: dir, manifest: sln };
    }
  }

  // Ada: prefer enclosing Alire crate root so nested .gpr subprojects consolidate
  if (ecosystem === 'ada') {
    for (const dir of ancestors) {
      const alire = findManifest(dir, 'alire.toml', cache);
      if (alire) return { absRootPath: dir, manifest: alire };
    }
  }

  // Erlang: prefer enclosing ELP build_info.json or Rebar3 umbrella rebar.config root
  if (ecosystem === 'erlang') {
    for (const dir of ancestors) {
      const erlWs = findFirstManifest(dir, ERLANG_WS, cache);
      if (erlWs) return { absRootPath: dir, manifest: erlWs };
    }
  }

  // C/C++: prefer nearest compdb within/below CMake/Meson root
  if (ecosystem === 'c-family') {
    const wsIdx = ancestors.findIndex((dir) => findFirstManifest(dir, C_FAMILY_WS, cache) !== null);
    if (wsIdx !== -1) {
      for (let i = ancestors.length - 1; i >= wsIdx; i--) {
        const compdb = findFirstManifest(ancestors[i]!, COMPDB_CANDIDATES, cache);
        if (compdb) return { absRootPath: ancestors[i]!, manifest: compdb };
      }
      const wsDir = ancestors[wsIdx]!;
      return { absRootPath: wsDir, manifest: findFirstManifest(wsDir, C_FAMILY_WS, cache) };
    }
  }

  // General rule: nearest enclosing manifest for this ecosystem
  const patterns = ECOSYSTEM_MANIFESTS.get(ecosystem);
  if (patterns) {
    for (let i = ancestors.length - 1; i >= 0; i--) {
      const hit = findFirstManifest(ancestors[i]!, patterns, cache);
      if (hit) return { absRootPath: ancestors[i]!, manifest: hit };
    }
  }

  return { absRootPath: canonicalRoot, manifest: null };
}

function collectAncestors(startDir: string, canonicalRoot: string): string[] {
  const dirs: string[] = [];
  let current = startDir;
  while (isPathInside(canonicalRoot, current)) {
    dirs.push(current);
    if (current === canonicalRoot) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  dirs.reverse();
  return dirs;
}

function findFirstManifest(dir: string, patterns: readonly string[], cache: Cache): string | null {
  for (const pattern of patterns) {
    const hit = findManifest(dir, pattern, cache);
    if (hit) return hit;
  }
  return null;
}

function findManifest(dir: string, pattern: string, cache: Cache): string | null {
  if (pattern.startsWith('.')) {
    let entries = cache.dirEntries.get(dir);
    if (entries === undefined) {
      try { entries = fs.readdirSync(dir).sort(); } catch { entries = null; }
      cache.dirEntries.set(dir, entries);
    }
    for (const name of entries ?? []) {
      if (name.length <= pattern.length || !name.endsWith(pattern)) continue;
      const full = join(dir, name);
      if (isFileCached(full, cache)) return full;
    }
    return null;
  }
  const full = join(dir, pattern);
  return isFileCached(full, cache) ? full : null;
}

function isFileCached(fullPath: string, cache: Cache): boolean {
  let ok = cache.isFile.get(fullPath);
  if (ok === undefined) {
    try { ok = fs.statSync(fullPath).isFile(); } catch { ok = false; }
    cache.isFile.set(fullPath, ok);
  }
  return ok;
}

function hashFile(filePath: string): string | null {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return null;
  }
}

function fileMatches(filePath: string, regex: RegExp, cache: Cache): boolean {
  const key = `${filePath}\0${regex.source}`;
  const cached = cache.fileMatch.get(key);
  if (cached !== undefined) return cached;
  let matched = false;
  try {
    matched = regex.test(fs.readFileSync(filePath, 'utf8'));
  } catch {
    matched = false;
  }
  cache.fileMatch.set(key, matched);
  return matched;
}
