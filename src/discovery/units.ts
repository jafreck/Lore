/**
 * @module discovery/units
 *
 * Deterministic polyglot indexing-unit (`ProjectUnit`) discovery and SQLite
 * persistence.
 *
 * Discovery is pure filesystem inspection (zero subprocesses) with canonical
 * path containment checks against the repository root and any host-approved
 * external roots.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Database } from '../db/schema.js';
import { getLanguageEcosystem, type LanguageEcosystem } from '../languages/registry.js';

export type ProjectUnitTier = 'required' | 'best-effort';
export type ProjectUnitSource = 'auto' | 'config' | 'host';

export interface ProjectUnit {
  readonly id: string;
  readonly rootPath: string;
  readonly absRootPath: string;
  readonly ecosystem: LanguageEcosystem;
  readonly languages: readonly string[];
  readonly manifestPath: string | null;
  readonly workspaceUnitId: string | null;
  readonly source: ProjectUnitSource;
  readonly tier: ProjectUnitTier;
  readonly compdbPath?: string | null;
  readonly lspEnabled?: boolean;
  readonly scipEnabled?: boolean;
  readonly files: readonly string[];
}

export interface UnitDiscoveryOptions {
  config?: {
    discovery?: 'auto' | 'manual';
    include?: ReadonlyArray<{
      id?: string;
      root: string;
      ecosystem: string;
      tier?: ProjectUnitTier;
      scip?: { enabled?: boolean; compdbPath?: string };
      lsp?: { enabled?: boolean };
    }>;
    exclude?: readonly string[];
    tiers?: Readonly<Record<string, ProjectUnitTier>>;
  };
  allowedRoots?: readonly string[];
  source?: ProjectUnitSource;
}

export interface ResolvedProjectUnits {
  readonly units: readonly ProjectUnit[];
  readonly fileToUnit: ReadonlyMap<string, ProjectUnit>;
  readonly unitById: ReadonlyMap<string, ProjectUnit>;
}

// ─── Ecosystem manifest specs ────────────────────────────────────────────────

const MAX_MANIFEST_READ_BYTES = 256 * 1024;

const COMPDB_CANDIDATES = [
  'compile_commands.json',
  'build/compile_commands.json',
  'builddir/compile_commands.json',
  '.lore-compdb/compile_commands.json',
] as const;

const C_FAMILY_BUILD_MANIFESTS = [
  'CMakeLists.txt',
  'meson.build',
  'configure.ac',
  'Makefile',
] as const;

const JVM_MANIFESTS = [
  'settings.gradle.kts',
  'settings.gradle',
  'pom.xml',
  'build.gradle.kts',
  'build.gradle',
  'build.sbt',
] as const;

const PYTHON_MANIFESTS = [
  'pyproject.toml',
  'pyrightconfig.json',
  'setup.cfg',
  'setup.py',
] as const;

const SIMPLE_ECOSYSTEM_MANIFESTS: Readonly<Record<string, readonly string[]>> = {
  ruby: ['Gemfile'],
  php: ['composer.json'],
  swift: ['Package.swift'],
  dart: ['pubspec.yaml'],
  zig: ['build.zig'],
  elixir: ['mix.exs'],
  ocaml: ['dune-project'],
  haskell: ['stack.yaml', 'cabal.project'],
  julia: ['Project.toml'],
  elm: ['elm.json'],
};

// ─── Filesystem probe cache ──────────────────────────────────────────────────

class DirProbeCache {
  private readonly existsCache = new Map<string, boolean>();
  private readonly entriesCache = new Map<string, readonly string[]>();
  private readonly textCache = new Map<string, string | null>();

  exists(dir: string, relPath: string): boolean {
    const full = path.join(dir, relPath);
    const cached = this.existsCache.get(full);
    if (cached !== undefined) return cached;
    let present = false;
    try {
      present = fs.existsSync(full);
    } catch {
      present = false;
    }
    this.existsCache.set(full, present);
    return present;
  }

  entries(dir: string): readonly string[] {
    const cached = this.entriesCache.get(dir);
    if (cached !== undefined) return cached;
    let result: readonly string[] = [];
    try {
      result = fs.readdirSync(dir).sort(compareLex);
    } catch {
      result = [];
    }
    this.entriesCache.set(dir, result);
    return result;
  }

  readSmallText(filePath: string): string | null {
    if (this.textCache.has(filePath)) return this.textCache.get(filePath) ?? null;
    let text: string | null = null;
    try {
      const stat = fs.statSync(filePath);
      if (stat.isFile() && stat.size <= MAX_MANIFEST_READ_BYTES) {
        text = fs.readFileSync(filePath, 'utf8');
      }
    } catch {
      text = null;
    }
    this.textCache.set(filePath, text);
    return text;
  }
}

// ─── Path helpers ────────────────────────────────────────────────────────────

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosixPath(p: string): string {
  const normalized = p.split(path.sep).join('/').replace(/\/+$/u, '');
  return normalized === '' ? '.' : normalized;
}

function joinPosix(dirRel: string, leaf: string): string {
  return dirRel === '.' ? leaf : `${dirRel}/${leaf}`;
}

function canonicalizeExistingOrNearest(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const trailing: string[] = [];
    let current = resolved;
    for (;;) {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      trailing.push(path.basename(current));
      current = parent;
      try {
        const canonicalParent = fs.realpathSync(current);
        return path.join(canonicalParent, ...trailing.reverse());
      } catch {
        // Keep walking up until an existing ancestor is found.
      }
    }
  }
}

function isWithinRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
}

function isWithinAnyRoot(roots: readonly string[], candidate: string): boolean {
  return roots.some((root) => isWithinRoot(root, candidate));
}

function relativePosixFromRoot(canonicalRoot: string, absPath: string): string {
  const rel = path.relative(canonicalRoot, absPath);
  if (rel === '') return '.';
  return toPosixPath(rel);
}

function ancestorRelDirs(relDir: string): string[] {
  const result: string[] = [];
  let current = relDir === '' ? '.' : relDir;
  for (;;) {
    result.push(current);
    if (current === '.') break;
    const slash = current.lastIndexOf('/');
    current = slash === -1 ? '.' : current.slice(0, slash);
  }
  return result;
}

function normalizeExcludePattern(raw: string): string {
  return raw
    .trim()
    .replace(/^(\.\/)+/u, '')
    .replace(/\/+$/u, '') || '.';
}

function matchesExclude(
  unitId: string,
  rootPath: string,
  excludes: readonly string[],
): boolean {
  for (const raw of excludes) {
    const pattern = normalizeExcludePattern(raw);
    if (pattern === unitId || pattern === rootPath) return true;
    const strippedGlob = pattern.replace(/\/\*\*$/u, '').replace(/\/\*$/u, '');
    if (strippedGlob === rootPath) return true;
    if (strippedGlob !== '.' && rootPath.startsWith(`${strippedGlob}/`)) return true;
  }
  return false;
}

// ─── Ecosystem manifest probing ──────────────────────────────────────────────

interface ManifestProbe {
  manifestRelPath: string;
  isWorkspace: boolean;
  compdbAbsPath?: string | null;
  isCmakeOrMeson?: boolean;
}

function packageJsonHasWorkspaces(pkgPath: string, cache: DirProbeCache): boolean {
  const text = cache.readSmallText(pkgPath);
  if (!text) return false;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const workspaces = parsed.workspaces;
    if (Array.isArray(workspaces) && workspaces.length > 0) return true;
    if (typeof workspaces === 'object' && workspaces !== null) return true;
  } catch {
    return false;
  }
  return false;
}

function probeEcosystemManifest(
  ecosystem: LanguageEcosystem,
  absDir: string,
  relDir: string,
  allowedRoots: readonly string[],
  cache: DirProbeCache,
): ManifestProbe | null {
  switch (ecosystem) {
    case 'js-ts': {
      const hasTsconfig = cache.exists(absDir, 'tsconfig.json');
      const hasJsconfig = cache.exists(absDir, 'jsconfig.json');
      const hasPackageJson = cache.exists(absDir, 'package.json');
      const hasPnpmWorkspace = cache.exists(absDir, 'pnpm-workspace.yaml');
      if (!hasTsconfig && !hasJsconfig && !hasPackageJson && !hasPnpmWorkspace) return null;
      const isWorkspace = hasPnpmWorkspace
        || (hasPackageJson && packageJsonHasWorkspaces(path.join(absDir, 'package.json'), cache));
      const manifestName = hasTsconfig
        ? 'tsconfig.json'
        : hasJsconfig
          ? 'jsconfig.json'
          : hasPackageJson
            ? 'package.json'
            : 'pnpm-workspace.yaml';
      return { manifestRelPath: joinPosix(relDir, manifestName), isWorkspace };
    }

    case 'go': {
      const hasGoWork = cache.exists(absDir, 'go.work');
      const hasGoMod = cache.exists(absDir, 'go.mod');
      if (!hasGoWork && !hasGoMod) return null;
      return {
        manifestRelPath: joinPosix(relDir, hasGoWork ? 'go.work' : 'go.mod'),
        isWorkspace: hasGoWork,
      };
    }

    case 'rust': {
      if (!cache.exists(absDir, 'Cargo.toml')) return null;
      const text = cache.readSmallText(path.join(absDir, 'Cargo.toml'));
      const isWorkspace = text !== null && /^\s*\[workspace\]/mu.test(text);
      return {
        manifestRelPath: joinPosix(relDir, 'Cargo.toml'),
        isWorkspace,
      };
    }

    case 'jvm': {
      for (const name of JVM_MANIFESTS) {
        if (!cache.exists(absDir, name)) continue;
        let isWorkspace = name === 'settings.gradle.kts' || name === 'settings.gradle';
        if (!isWorkspace && name === 'pom.xml') {
          const text = cache.readSmallText(path.join(absDir, name));
          isWorkspace = text !== null && /<modules\b/iu.test(text);
        }
        return { manifestRelPath: joinPosix(relDir, name), isWorkspace };
      }
      return null;
    }

    case 'python': {
      for (const name of PYTHON_MANIFESTS) {
        if (cache.exists(absDir, name)) {
          return { manifestRelPath: joinPosix(relDir, name), isWorkspace: false };
        }
      }
      return null;
    }

    case 'c-family': {
      let compdbRel: string | null = null;
      let compdbAbsPath: string | null = null;
      for (const candidate of COMPDB_CANDIDATES) {
        if (!cache.exists(absDir, candidate)) continue;
        const canonical = canonicalizeExistingOrNearest(path.join(absDir, candidate));
        if (!isWithinAnyRoot(allowedRoots, canonical)) continue;
        compdbRel = candidate;
        compdbAbsPath = canonical;
        break;
      }

      let buildManifest: string | null = null;
      for (const candidate of C_FAMILY_BUILD_MANIFESTS) {
        if (cache.exists(absDir, candidate)) {
          buildManifest = candidate;
          break;
        }
      }

      const isCmakeOrMeson = cache.exists(absDir, 'CMakeLists.txt') || cache.exists(absDir, 'meson.build');
      const manifestName = compdbRel ?? buildManifest;
      if (!manifestName) return null;
      return {
        manifestRelPath: joinPosix(relDir, manifestName),
        isWorkspace: false,
        compdbAbsPath,
        isCmakeOrMeson,
      };
    }

    case 'dotnet': {
      const entries = cache.entries(absDir);
      const sln = entries.find((name) => name.endsWith('.sln'));
      if (sln) {
        return { manifestRelPath: joinPosix(relDir, sln), isWorkspace: true };
      }
      const csproj = entries.find((name) => name.endsWith('.csproj'));
      if (csproj) {
        return { manifestRelPath: joinPosix(relDir, csproj), isWorkspace: false };
      }
      return null;
    }

    default: {
      const manifests = SIMPLE_ECOSYSTEM_MANIFESTS[ecosystem];
      if (!manifests) return null;
      for (const name of manifests) {
        if (cache.exists(absDir, name)) {
          return { manifestRelPath: joinPosix(relDir, name), isWorkspace: false };
        }
      }
      return null;
    }
  }
}

// ─── Internal unit candidate builder ─────────────────────────────────────────

interface MutableUnitCandidate {
  id: string;
  rootPath: string;
  absRootPath: string;
  ecosystem: LanguageEcosystem;
  manifestPath: string | null;
  workspaceUnitId: string | null;
  isWorkspace: boolean;
  isCmakeOrMeson: boolean;
  source: ProjectUnitSource;
  explicitTier?: ProjectUnitTier;
  compdbPath?: string | null;
  lspEnabled?: boolean;
  scipEnabled?: boolean;
  isExplicit: boolean;
  files: string[];
  languages: Set<string>;
}

function candidateKey(ecosystem: LanguageEcosystem, rootPath: string): string {
  return `${ecosystem}\0${rootPath}`;
}

function resolveConfiguredRoot(
  rawRoot: string,
  canonicalRoot: string,
  allowedRoots: readonly string[],
): { absRootPath: string; rootPath: string } {
  const trimmed = rawRoot.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')) {
    throw new Error(`Invalid project unit root path: ${rawRoot}`);
  }
  const lexical = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(canonicalRoot, trimmed);
  const canonical = canonicalizeExistingOrNearest(lexical);
  if (!isWithinAnyRoot(allowedRoots, canonical)) {
    throw new Error(
      `Project unit root escapes approved roots: ${rawRoot} (resolved to ${canonical})`,
    );
  }
  const rootPath = isWithinRoot(canonicalRoot, canonical)
    ? relativePosixFromRoot(canonicalRoot, canonical)
    : toPosixPath(canonical);
  return { absRootPath: canonical, rootPath };
}

function resolveConfiguredCompdbPath(
  rawCompdb: string,
  canonicalRoot: string,
  unitAbsRoot: string,
  allowedRoots: readonly string[],
): string {
  const trimmed = rawCompdb.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')) {
    throw new Error(`Invalid project unit compdbPath: ${rawCompdb}`);
  }
  let lexical: string;
  if (path.isAbsolute(trimmed)) {
    lexical = path.resolve(trimmed);
  } else {
    const fromRepo = path.resolve(canonicalRoot, trimmed);
    const fromUnit = path.resolve(unitAbsRoot, trimmed);
    lexical = !fs.existsSync(fromRepo) && fs.existsSync(fromUnit) ? fromUnit : fromRepo;
  }
  const canonical = canonicalizeExistingOrNearest(lexical);
  if (!isWithinAnyRoot(allowedRoots, canonical)) {
    throw new Error(
      `Project unit compdbPath escapes approved roots: ${rawCompdb} (resolved to ${canonical})`,
    );
  }
  return canonical;
}

function computeUnitTier(
  unitId: string,
  ecosystem: LanguageEcosystem,
  languages: readonly string[],
  explicitTier: ProjectUnitTier | undefined,
  tierOverrides: Readonly<Record<string, ProjectUnitTier>> | undefined,
): ProjectUnitTier {
  if (explicitTier !== undefined) return explicitTier;
  if (tierOverrides) {
    const byId = tierOverrides[unitId];
    if (byId !== undefined) return byId;
    if (languages.length > 0) {
      const langTiers = languages.map((lang) => tierOverrides[lang]);
      if (langTiers.every((tier) => tier === 'best-effort')) return 'best-effort';
      if (langTiers.every((tier) => tier !== undefined) && langTiers.some((tier) => tier === 'required')) {
        return 'required';
      }
    }
    const byEcosystem = tierOverrides[ecosystem];
    if (byEcosystem !== undefined) return byEcosystem;
  }
  return 'required';
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Deterministically discover polyglot `ProjectUnit`s for the given repository
 * root and walked file list.
 */
export function discoverProjectUnits(
  rootDir: string,
  files: ReadonlyArray<{ path: string; language: string }>,
  options: UnitDiscoveryOptions = {},
): ResolvedProjectUnits {
  const rawRoot = path.resolve(rootDir);
  const canonicalRoot = canonicalizeExistingOrNearest(rawRoot);
  const allowedRoots: string[] = [canonicalRoot];
  for (const extra of options.allowedRoots ?? []) {
    try {
      const canonicalExtra = canonicalizeExistingOrNearest(path.resolve(extra));
      if (!allowedRoots.includes(canonicalExtra)) allowedRoots.push(canonicalExtra);
    } catch {
      // Ignore unresolvable external root entries.
    }
  }

  const config = options.config;
  const discoveryMode = config?.discovery ?? 'auto';
  const excludes = config?.exclude ?? [];
  const configSource: ProjectUnitSource = options.source ?? 'config';

  // Normalize walked files and filter to files contained in canonicalRoot.
  interface NormalizedFile {
    canonicalAbsPath: string;
    relDir: string;
    language: string;
    ecosystem: LanguageEcosystem;
  }
  const normalizedFiles: NormalizedFile[] = [];
  const dirsByEcosystem = new Map<LanguageEcosystem, Set<string>>();

  for (const file of files) {
    const lexical = path.isAbsolute(file.path)
      ? path.resolve(file.path)
      : path.resolve(canonicalRoot, file.path);
    const canonicalAbsPath = canonicalizeExistingOrNearest(lexical);
    if (!isWithinRoot(canonicalRoot, canonicalAbsPath)) continue;

    const relFilePath = relativePosixFromRoot(canonicalRoot, canonicalAbsPath);
    const slash = relFilePath.lastIndexOf('/');
    const relDir = slash === -1 ? '.' : relFilePath.slice(0, slash);
    const ecosystem = getLanguageEcosystem(file.language);

    normalizedFiles.push({ canonicalAbsPath, relDir, language: file.language, ecosystem });
    let dirSet = dirsByEcosystem.get(ecosystem);
    if (!dirSet) {
      dirSet = new Set();
      dirsByEcosystem.set(ecosystem, dirSet);
    }
    dirSet.add(relDir);
  }

  const candidates = new Map<string, MutableUnitCandidate>();
  const cache = new DirProbeCache();

  // 1. Auto-discover ecosystem manifests along file directories and ancestors.
  if (discoveryMode !== 'manual') {
    for (const [ecosystem, leafDirs] of dirsByEcosystem) {
      const visitedDirs = new Set<string>();
      const discoveredForEcosystem: MutableUnitCandidate[] = [];

      for (const leafDir of leafDirs) {
        for (const relDir of ancestorRelDirs(leafDir)) {
          if (visitedDirs.has(relDir)) continue;
          visitedDirs.add(relDir);

          const absDir = relDir === '.' ? canonicalRoot : path.join(canonicalRoot, relDir);
          const probe = probeEcosystemManifest(ecosystem, absDir, relDir, allowedRoots, cache);
          if (!probe) continue;

          const id = `${ecosystem}:${relDir}`;
          if (matchesExclude(id, relDir, excludes)) continue;

          discoveredForEcosystem.push({
            id,
            rootPath: relDir,
            absRootPath: absDir,
            ecosystem,
            manifestPath: probe.manifestRelPath,
            workspaceUnitId: null,
            isWorkspace: probe.isWorkspace,
            isCmakeOrMeson: probe.isCmakeOrMeson === true,
            source: 'auto',
            ...(ecosystem === 'c-family' && { compdbPath: probe.compdbAbsPath ?? null }),
            isExplicit: false,
            files: [],
            languages: new Set(),
          });
        }
      }

      // For c-family: avoid splitting subdirectory Makefiles / nested CMakeLists
      // inside a CMake or Meson root unless the nested directory has its own compdb.
      if (ecosystem === 'c-family') {
        const cmakeOrMesonDirs = new Set(
          discoveredForEcosystem
            .filter((candidate) => candidate.isCmakeOrMeson)
            .map((candidate) => candidate.rootPath),
        );
        for (const candidate of discoveredForEcosystem) {
          const ancestors = ancestorRelDirs(candidate.rootPath).slice(1);
          const hasCmakeOrMesonAncestor = ancestors.some((anc) => cmakeOrMesonDirs.has(anc));
          if (hasCmakeOrMesonAncestor && !candidate.compdbPath) continue;
          candidates.set(candidateKey(ecosystem, candidate.rootPath), candidate);
        }
      } else {
        for (const candidate of discoveredForEcosystem) {
          candidates.set(candidateKey(ecosystem, candidate.rootPath), candidate);
        }
      }
    }
  }

  // 2. Merge explicit config.include units (configured beats auto at same root/ecosystem).
  for (const entry of config?.include ?? []) {
    const ecosystem = getLanguageEcosystem(entry.ecosystem);
    const { absRootPath, rootPath } = resolveConfiguredRoot(entry.root, canonicalRoot, allowedRoots);
    const compdbPath = entry.scip?.compdbPath !== undefined
      ? resolveConfiguredCompdbPath(entry.scip.compdbPath, canonicalRoot, absRootPath, allowedRoots)
      : undefined;

    const key = candidateKey(ecosystem, rootPath);
    const existing = candidates.get(key);
    const id = entry.id ?? `${ecosystem}:${rootPath}`;

    const merged: MutableUnitCandidate = {
      id,
      rootPath,
      absRootPath,
      ecosystem,
      manifestPath: existing?.manifestPath ?? null,
      workspaceUnitId: null,
      isWorkspace: existing?.isWorkspace ?? false,
      isCmakeOrMeson: existing?.isCmakeOrMeson ?? false,
      source: configSource,
      ...(entry.tier !== undefined && { explicitTier: entry.tier }),
      ...(compdbPath !== undefined
        ? { compdbPath }
        : existing?.compdbPath !== undefined
          ? { compdbPath: existing.compdbPath }
          : {}),
      ...(entry.lsp?.enabled !== undefined && { lspEnabled: entry.lsp.enabled }),
      ...(entry.scip?.enabled !== undefined && { scipEnabled: entry.scip.enabled }),
      isExplicit: true,
      files: [],
      languages: new Set(),
    };
    candidates.set(key, merged);
  }

  // 3. Link workspaceUnitId for units nested inside a same-ecosystem workspace.
  for (const candidate of candidates.values()) {
    const strictAncestors = ancestorRelDirs(candidate.rootPath).slice(1);
    for (const ancRel of strictAncestors) {
      const anc = candidates.get(candidateKey(candidate.ecosystem, ancRel));
      if (anc?.isWorkspace) {
        candidate.workspaceUnitId = anc.id;
        break;
      }
    }
  }

  // 4. Assign each file to the nearest enclosing unit with matching ecosystem,
  //    creating a root fallback unit (<ecosystem>:.) for unowned files.
  for (const file of normalizedFiles) {
    let owner: MutableUnitCandidate | undefined;
    for (const ancRel of ancestorRelDirs(file.relDir)) {
      const match = candidates.get(candidateKey(file.ecosystem, ancRel));
      if (match) {
        owner = match;
        break;
      }
    }
    if (!owner) {
      const fallbackKey = candidateKey(file.ecosystem, '.');
      owner = candidates.get(fallbackKey);
      if (!owner) {
        owner = {
          id: `${file.ecosystem}:.`,
          rootPath: '.',
          absRootPath: canonicalRoot,
          ecosystem: file.ecosystem,
          manifestPath: null,
          workspaceUnitId: null,
          isWorkspace: false,
          isCmakeOrMeson: false,
          source: 'auto',
          isExplicit: false,
          files: [],
          languages: new Set(),
        };
        candidates.set(fallbackKey, owner);
      }
    }
    owner.files.push(file.canonicalAbsPath);
    owner.languages.add(file.language);
  }

  // 5. Retain units with assigned files, explicit config units, and workspace
  //    roots referenced by retained member units.
  const retainedById = new Map<string, MutableUnitCandidate>();
  const allById = new Map<string, MutableUnitCandidate>();
  for (const candidate of candidates.values()) {
    allById.set(candidate.id, candidate);
    if (candidate.files.length > 0 || candidate.isExplicit) {
      retainedById.set(candidate.id, candidate);
    }
  }

  let addedWorkspace = true;
  while (addedWorkspace) {
    addedWorkspace = false;
    for (const unit of retainedById.values()) {
      if (unit.workspaceUnitId && !retainedById.has(unit.workspaceUnitId)) {
        const ws = allById.get(unit.workspaceUnitId);
        if (ws) {
          retainedById.set(ws.id, ws);
          addedWorkspace = true;
        }
      }
    }
  }

  // Propagate member languages to empty workspace root units so their language
  // metadata accurately reflects the workspace's members.
  for (const unit of retainedById.values()) {
    if (!unit.workspaceUnitId) continue;
    const ws = retainedById.get(unit.workspaceUnitId);
    if (ws && ws.files.length === 0) {
      for (const lang of unit.languages) ws.languages.add(lang);
    }
  }

  // 6. Finalize immutable ProjectUnit objects, sorted deterministically by id.
  const finalized: ProjectUnit[] = [];
  for (const candidate of retainedById.values()) {
    const languages = [...candidate.languages].sort(compareLex);
    const sortedFiles = [...candidate.files].sort(compareLex);
    const tier = computeUnitTier(
      candidate.id,
      candidate.ecosystem,
      languages,
      candidate.explicitTier,
      config?.tiers,
    );

    finalized.push({
      id: candidate.id,
      rootPath: candidate.rootPath,
      absRootPath: candidate.absRootPath,
      ecosystem: candidate.ecosystem,
      languages,
      manifestPath: candidate.manifestPath,
      workspaceUnitId: candidate.workspaceUnitId && retainedById.has(candidate.workspaceUnitId)
        ? candidate.workspaceUnitId
        : null,
      source: candidate.source,
      tier,
      ...(candidate.compdbPath !== undefined && { compdbPath: candidate.compdbPath }),
      ...(candidate.lspEnabled !== undefined && { lspEnabled: candidate.lspEnabled }),
      ...(candidate.scipEnabled !== undefined && { scipEnabled: candidate.scipEnabled }),
      files: sortedFiles,
    });
  }

  finalized.sort((a, b) => compareLex(a.id, b.id));

  const unitById = new Map<string, ProjectUnit>();
  const fileToUnit = new Map<string, ProjectUnit>();
  for (const unit of finalized) {
    unitById.set(unit.id, unit);
    for (const filePath of unit.files) {
      fileToUnit.set(filePath, unit);
    }
  }

  return { units: finalized, fileToUnit, unitById };
}

/**
 * Upsert discovered project units into `project_units` for the given
 * `(branch, layer, generation)` scope and return a map of `unit.id -> row.id`.
 */
export function persistProjectUnits(
  db: Database.Database,
  branch: string,
  layer: 'baseline' | 'overlay',
  generation: number,
  units: readonly ProjectUnit[],
): Map<string, number> {
  const rowIds = new Map<string, number>();
  if (units.length === 0) return rowIds;

  const upsert = db.prepare(
    `INSERT INTO project_units (
       unit_key, branch, root_path, ecosystem, manifest_path,
       workspace_unit_key, source, tier, layer, generation
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(unit_key, branch, layer, generation) DO UPDATE SET
       root_path = excluded.root_path,
       ecosystem = excluded.ecosystem,
       manifest_path = excluded.manifest_path,
       workspace_unit_key = excluded.workspace_unit_key,
       source = excluded.source,
       tier = excluded.tier
     RETURNING id`,
  );

  const persistBatch = db.transaction((items: readonly ProjectUnit[]) => {
    for (const unit of items) {
      const row = upsert.get(
        unit.id,
        branch,
        unit.rootPath,
        unit.ecosystem,
        unit.manifestPath,
        unit.workspaceUnitId,
        unit.source,
        unit.tier,
        layer,
        generation,
      ) as { id: number };
      rowIds.set(unit.id, row.id);
    }
  });

  persistBatch(units);
  return rowIds;
}
