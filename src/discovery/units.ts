/**
 * @module discovery/units
 *
 * Manifest-driven project unit discovery and persistence. Driven by
 * `LANGUAGE_REGISTRY.manifestFiles` with workspace-aware ownership rules for
 * Rust, JVM, and C/C++ so multi-module workspaces map to one owning unit.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Database } from '../db/schema.js';
import { LANGUAGE_REGISTRY, getLanguageEcosystem } from '../languages/registry.js';

export type ProjectUnitTier = 'required' | 'best-effort';

export interface ProjectUnit {
  readonly id: string;           // `${ecosystem}:${rootPath}`
  readonly rootPath: string;     // canonical repo-relative POSIX path, '.' for root
  readonly absRootPath: string;  // canonical absolute path strictly inside canonicalRoot
  readonly ecosystem: string;
  readonly languages: readonly string[];
  readonly manifestPath: string | null; // repo-relative POSIX path or null
  readonly tier: ProjectUnitTier;
  readonly files: readonly string[]; // sorted canonical absolute file paths
}

export interface ResolvedProjectUnits {
  readonly units: readonly ProjectUnit[];
  readonly fileToUnit: ReadonlyMap<string, ProjectUnit>;
  readonly unitById: ReadonlyMap<string, ProjectUnit>;
}

export interface UnitDiscoveryOptions {
  config?: {
    exclude?: readonly string[];
    tiers?: Readonly<Record<string, ProjectUnitTier>>;
  };
}

const C_FAMILY_COMPDB = [
  'compile_commands.json',
  'build/compile_commands.json',
  'builddir/compile_commands.json',
  '.lore-compdb/compile_commands.json',
] as const;
const C_FAMILY_WS = ['CMakeLists.txt', 'meson.build'] as const;
const JVM_GRADLE_WS = ['settings.gradle.kts', 'settings.gradle'] as const;

const ECOSYSTEM_MANIFESTS: ReadonlyMap<string, readonly string[]> = (() => {
  const map = new Map<string, string[]>();
  const add = (eco: string, p: string): void => {
    const list = map.get(eco) ?? [];
    if (!list.includes(p)) list.push(p);
    map.set(eco, list);
  };
  for (const p of C_FAMILY_COMPDB) add('c-family', p);
  for (const desc of LANGUAGE_REGISTRY) {
    for (const p of desc.manifestFiles ?? []) add(desc.ecosystem, p);
  }
  return map;
})();

interface DiscoveryCaches {
  dirEntries: Map<string, string[] | null>;
  isFile: Map<string, boolean>;
  manifestHit: Map<string, string | null>;
  fileMatch: Map<string, boolean>;
}

function memo<K, V>(map: Map<K, V>, key: K, compute: () => V): V {
  const hit = map.get(key);
  if (hit !== undefined) return hit;
  const val = compute();
  map.set(key, val);
  return val;
}

/**
 * Discover manifest-bounded project units for a list of indexed files.
 * Empty container units are never retained; directories matching
 * `options.config.exclude` are skipped as manifest boundaries.
 */
export function discoverProjectUnits(
  rootDir: string,
  files: ReadonlyArray<{ path: string; language: string }>,
  options?: UnitDiscoveryOptions,
): ResolvedProjectUnits {
  const canonicalRoot = safeRealpath(rootDir);
  const exclude = options?.config?.exclude ?? [];
  const tiers = options?.config?.tiers;
  const caches: DiscoveryCaches = {
    dirEntries: new Map(),
    isFile: new Map(),
    manifestHit: new Map(),
    fileMatch: new Map(),
  };

  const accById = new Map<string, {
    id: string; rootPath: string; absRootPath: string; ecosystem: string;
    manifestPath: string | null; languages: Set<string>; files: string[];
  }>();
  const fileUnitIds: Array<[string, string]> = [];

  for (const file of files) {
    const absPath = safeRealpath(file.path);
    if (!isInsideRoot(absPath, canonicalRoot)) continue;

    const ecosystem = getLanguageEcosystem(file.language);
    const owner = resolveOwningUnit(absPath, ecosystem, canonicalRoot, exclude, caches);
    const unitAbsRoot = safeRealpath(owner.absRootPath);
    if (!isInsideRoot(unitAbsRoot, canonicalRoot)) continue;

    const rootPath = toRelPosix(canonicalRoot, unitAbsRoot) || '.';
    const manifestPath = owner.manifest ? toRelPosix(canonicalRoot, owner.manifest) : null;
    const id = `${ecosystem}:${rootPath}`;

    let acc = accById.get(id);
    if (!acc) {
      acc = { id, rootPath, absRootPath: unitAbsRoot, ecosystem, manifestPath, languages: new Set(), files: [] };
      accById.set(id, acc);
    }
    acc.languages.add(file.language);
    acc.files.push(absPath);
    fileUnitIds.push([absPath, id]);
  }

  const units: ProjectUnit[] = [];
  const unitById = new Map<string, ProjectUnit>();
  for (const acc of accById.values()) {
    if (acc.files.length === 0) continue;
    const languages = [...acc.languages].sort();
    const unit: ProjectUnit = {
      id: acc.id,
      rootPath: acc.rootPath,
      absRootPath: acc.absRootPath,
      ecosystem: acc.ecosystem,
      languages,
      manifestPath: acc.manifestPath,
      tier: resolveUnitTier(acc.id, acc.ecosystem, languages, tiers),
      files: [...new Set(acc.files)].sort(),
    };
    units.push(unit);
    unitById.set(unit.id, unit);
  }
  units.sort((a, b) => a.rootPath.localeCompare(b.rootPath) || a.ecosystem.localeCompare(b.ecosystem));

  const fileToUnit = new Map<string, ProjectUnit>();
  for (const [absPath, id] of fileUnitIds) {
    const unit = unitById.get(id);
    if (unit) fileToUnit.set(absPath, unit);
  }
  return { units, fileToUnit, unitById };
}

/** Upsert project units into `project_units` and return `Map<unit.id, rowId>`. */
export function persistProjectUnits(
  db: Database.Database,
  branch: string,
  generation: number,
  units: readonly ProjectUnit[],
): Map<string, number> {
  const upsert = db.prepare(
    `INSERT INTO project_units (unit_key, branch, root_path, ecosystem, manifest_path, tier, generation)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(unit_key, branch, generation) DO UPDATE SET
       root_path = excluded.root_path,
       ecosystem = excluded.ecosystem,
       manifest_path = excluded.manifest_path,
       tier = excluded.tier
     RETURNING id`,
  );
  const idMap = new Map<string, number>();
  db.transaction(() => {
    for (const u of units) {
      const row = upsert.get(u.id, branch, u.rootPath, u.ecosystem, u.manifestPath, u.tier, generation) as { id: number };
      idMap.set(u.id, row.id);
    }
  })();
  return idMap;
}

function resolveOwningUnit(
  absFilePath: string,
  ecosystem: string,
  canonicalRoot: string,
  exclude: readonly string[],
  caches: DiscoveryCaches,
): { absRootPath: string; manifest: string | null } {
  const eligible = collectAncestors(path.dirname(absFilePath), canonicalRoot).filter((dir) => {
    const rel = toRelPosix(canonicalRoot, dir);
    return !rel || !exclude.some((pat) => matchesExcludePattern(rel, pat));
  });

  if (ecosystem === 'rust') {
    for (const dir of eligible) {
      const cargo = findManifest(dir, 'Cargo.toml', caches);
      if (cargo && fileMatches(cargo, /^\s*\[workspace(?:\.|\])/mu, caches)) {
        return { absRootPath: dir, manifest: cargo };
      }
    }
  }

  if (ecosystem === 'jvm') {
    for (const dir of eligible) {
      const gradle = findFirstManifest(dir, JVM_GRADLE_WS, caches);
      if (gradle) return { absRootPath: dir, manifest: gradle };
      const pom = findManifest(dir, 'pom.xml', caches);
      if (pom && fileMatches(pom, /<modules\b/u, caches)) {
        return { absRootPath: dir, manifest: pom };
      }
    }
  }

  if (ecosystem === 'c-family') {
    const wsIdx = eligible.findIndex((dir) => findFirstManifest(dir, C_FAMILY_WS, caches) !== null);
    if (wsIdx !== -1) {
      for (let i = eligible.length - 1; i >= wsIdx; i--) {
        const compdb = findFirstManifest(eligible[i]!, C_FAMILY_COMPDB, caches);
        if (compdb) return { absRootPath: eligible[i]!, manifest: compdb };
      }
      const wsDir = eligible[wsIdx]!;
      return { absRootPath: wsDir, manifest: findFirstManifest(wsDir, C_FAMILY_WS, caches) };
    }
  }

  const patterns = ECOSYSTEM_MANIFESTS.get(ecosystem);
  if (patterns) {
    for (let i = eligible.length - 1; i >= 0; i--) {
      const hit = findFirstManifest(eligible[i]!, patterns, caches);
      if (hit) return { absRootPath: eligible[i]!, manifest: hit };
    }
  }
  return { absRootPath: canonicalRoot, manifest: null };
}

function resolveUnitTier(
  id: string,
  ecosystem: string,
  languages: readonly string[],
  tiers?: Readonly<Record<string, ProjectUnitTier>>,
): ProjectUnitTier {
  if (!tiers) return 'required';
  if (tiers[id] !== undefined) return tiers[id];
  if (languages.length > 0 && languages.every((l) => tiers[l] === 'best-effort')) return 'best-effort';
  if (languages.some((l) => tiers[l] === 'required')) return 'required';
  return tiers[ecosystem] ?? 'required';
}

function collectAncestors(startDir: string, canonicalRoot: string): string[] {
  const dirs: string[] = [];
  for (let curr = startDir; isInsideRoot(curr, canonicalRoot); ) {
    dirs.push(curr);
    if (curr === canonicalRoot) break;
    const parent = path.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
  return dirs.reverse();
}

function findFirstManifest(dir: string, patterns: readonly string[], caches: DiscoveryCaches): string | null {
  for (const p of patterns) {
    const hit = findManifest(dir, p, caches);
    if (hit) return hit;
  }
  return null;
}

function findManifest(dir: string, pattern: string, caches: DiscoveryCaches): string | null {
  return memo(caches.manifestHit, `${dir}\0${pattern}`, () => {
    const isSuffix = pattern.startsWith('*.') || (pattern.startsWith('.') && !pattern.includes('/'));
    if (isSuffix) {
      const suffix = pattern.startsWith('*') ? pattern.slice(1) : pattern;
      const entries = memo(caches.dirEntries, dir, () => {
        try { return fs.readdirSync(dir).sort(); } catch { return null; }
      });
      for (const entry of entries ?? []) {
        if (entry.endsWith(suffix) && entry.length > suffix.length) {
          const full = path.join(dir, entry);
          if (isFile(full, caches)) return full;
        }
      }
      if (pattern.startsWith('*.')) return null;
    }
    const exact = path.join(dir, pattern);
    return isFile(exact, caches) ? exact : null;
  });
}

function fileMatches(filePath: string, re: RegExp, caches: DiscoveryCaches): boolean {
  return memo(caches.fileMatch, `${filePath}\0${re.source}`, () => {
    try { return re.test(fs.readFileSync(filePath, 'utf8')); } catch { return false; }
  });
}

function isFile(filePath: string, caches: DiscoveryCaches): boolean {
  return memo(caches.isFile, filePath, () => {
    try { return fs.statSync(filePath).isFile(); } catch { return false; }
  });
}

function matchesExcludePattern(relPath: string, rawPattern: string): boolean {
  const pat = rawPattern.replace(/^(\.\/)+/u, '').replace(/\/+$/u, '');
  if (!pat) return false;
  if (pat.endsWith('/**')) {
    const p = pat.slice(0, -3);
    return relPath === p || relPath.startsWith(`${p}/`);
  }
  if (pat.endsWith('/*')) {
    const p = pat.slice(0, -2);
    return relPath.startsWith(`${p}/`) && !relPath.slice(p.length + 1).includes('/');
  }
  if (!pat.includes('*')) return relPath === pat || relPath.startsWith(`${pat}/`);
  const relParts = relPath.split('/');
  const patParts = pat.split('/');
  if (relParts.length < patParts.length) return false;
  for (let i = 0; i < patParts.length; i++) {
    if (patParts[i] === '**') return true;
    const seg = relParts[i]!;
    const segPat = patParts[i]!;
    if (segPat !== '*' && seg !== segPat) return false;
  }
  return relParts.length === patParts.length;
}

function safeRealpath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  try { return fs.realpathSync(abs); } catch { return abs; }
}

function isInsideRoot(absPath: string, canonicalRoot: string): boolean {
  if (absPath === canonicalRoot) return true;
  const prefix = canonicalRoot.endsWith(path.sep) ? canonicalRoot : canonicalRoot + path.sep;
  return absPath.startsWith(prefix);
}

function toRelPosix(canonicalRoot: string, absPath: string): string {
  return path.relative(canonicalRoot, absPath).split(path.sep).join('/');
}
