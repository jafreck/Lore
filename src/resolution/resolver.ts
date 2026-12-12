/**
 * @module indexer/resolver
 *
 * Converts raw import strings extracted from source files into resolved file
 * paths (or marks them as external dependencies when resolution fails).
 *
 * Resolution strategies are language-specific and unit-aware. When a manifest
 * file (package.json, tsconfig.json, go.mod, go.work, Cargo.toml) is present
 * in the unit, workspace, or repository root, its metadata is cached and used
 * to resolve internal aliases, workspace packages, and external dependencies.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

/** Import candidate supplied to language-specific path resolution. */
interface ImportCandidate {
  source: string;
  resolvedPath?: string;
  importedNames: string[];
}

// ─── Public types ─────────────────────────────────────────────────────────────

export interface ResolverUnitContext {
  readonly id: string;
  readonly rootPath: string;
  readonly absRootPath: string;
  readonly ecosystem: string;
  readonly workspaceUnitId?: string | null;
}

export interface ImportResolveContext {
  readonly unit?: ResolverUnitContext;
  readonly allUnits?: readonly ResolverUnitContext[];
}

export interface ResolvedImport {
  /** Original raw import string. */
  rawSource: string;
  /** Absolute resolved file path (present when the import maps to a project file). */
  resolvedPath?: string;
  /** True when the import is an external (third-party / stdlib) dependency. */
  isExternal: boolean;
  /** Name of the external package/module (same as rawSource for most languages). */
  externalName?: string;
}

interface ParsedPackageInfo {
  readonly name: string | null;
  readonly main: string | null;
  readonly module: string | null;
  readonly types: string | null;
  readonly exports: ReadonlyMap<string, string>;
  readonly dependencies: ReadonlySet<string>;
}

interface TsPathMapping {
  readonly pattern: string;
  readonly prefix: string;
  readonly suffix: string;
  readonly hasWildcard: boolean;
  readonly targets: readonly string[];
  readonly baseDir: string;
}

interface ParsedTsConfig {
  readonly baseUrlDir: string | null;
  readonly paths: readonly TsPathMapping[];
}

interface ParsedCargoManifest {
  readonly packageName: string | null;
  readonly libName: string | null;
  readonly libPath: string | null;
  readonly hasWorkspace: boolean;
  readonly workspaceMembers: readonly string[];
  readonly workspaceExcludes: readonly string[];
  readonly pathDeps: ReadonlyMap<string, string>;
  readonly externalDeps: ReadonlySet<string>;
}

// ─── ImportResolver ───────────────────────────────────────────────────────────

export class ImportResolver {
  private static readonly JS_PROBE_EXTENSIONS: readonly string[] = [
    '',
    '.ts',
    '.tsx',
    '.mts',
    '.cts',
    '.js',
    '.jsx',
    '.mjs',
    '.cjs',
    '/index.ts',
    '/index.tsx',
    '/index.mts',
    '/index.cts',
    '/index.js',
    '/index.jsx',
    '/index.mjs',
    '/index.cjs',
  ];

  /**
   * JS/TS extension pairs: when a specifier ends with a JS extension,
   * strip it and probe the corresponding TS extension first.
   * This mirrors TypeScript's own resolution (import './foo.js' → foo.ts).
   */
  private static readonly JS_TO_TS: readonly [string, string][] = [
    ['.js', '.ts'],
    ['.js', '.tsx'],
    ['.jsx', '.tsx'],
    ['.mjs', '.mts'],
    ['.cjs', '.cts'],
  ];

  private readonly packageInfoCache = new Map<string, ParsedPackageInfo>();
  private readonly tsConfigCache = new Map<string, ParsedTsConfig | null>();
  private readonly goModCache = new Map<string, string | null>();
  private readonly goWorkCache = new Map<string, readonly string[]>();
  private readonly cargoManifestCache = new Map<string, ParsedCargoManifest>();
  private readonly cargoWorkspaceCratesCache = new Map<string, ReadonlyMap<string, string>>();

  /**
   * Resolve a single raw import extracted from `fromFile`.
   *
   * @param importCandidate Import text and any already-resolved path hint.
   * @param fromFile        Absolute path of the file that contains the import.
   * @param rootDir         Absolute path to the project root directory.
   * @param language        Language identifier (e.g. `'typescript'`, `'go'`).
   * @param resolveContext  Optional unit & workspace context for polyglot repos.
   */
  resolve(
    importCandidate: ImportCandidate,
    fromFile: string,
    rootDir: string,
    language: string,
    resolveContext?: ImportResolveContext,
  ): ResolvedImport {
    const source = importCandidate.source;

    switch (language) {
      case 'typescript':
      case 'javascript':
        return this.resolveJs(source, fromFile, rootDir, resolveContext);

      case 'go':
        return this.resolveGo(source, fromFile, rootDir, resolveContext);

      case 'python':
        return this.resolvePython(source, fromFile, rootDir, resolveContext);

      case 'rust':
        return this.resolveRust(source, fromFile, rootDir, resolveContext);

      case 'java':
      case 'kotlin':
      case 'scala':
        return this.resolveJvm(source, fromFile, rootDir, language, resolveContext);

      case 'csharp':
        return this.resolveCSharp(source, fromFile, rootDir);

      case 'c':
      case 'cpp':
      case 'objc':
        return this.resolveC(source, fromFile, rootDir, resolveContext);

      default:
        return this.markExternal(source);
    }
  }

  // ─── Language-specific strategies ────────────────────────────────────────

  private resolveJs(
    source: string,
    fromFile: string,
    rootDir: string,
    resolveContext?: ImportResolveContext,
  ): ResolvedImport {
    if (source.startsWith('.')) {
      const resolved = this.resolveRelative(source, fromFile, ImportResolver.JS_PROBE_EXTENSIONS);
      if (resolved) return { rawSource: source, resolvedPath: resolved, isExternal: false };
      // Unresolved relative imports are still internal — never external packages.
      return { rawSource: source, isExternal: false };
    }

    const unitRoot = resolveContext?.unit?.absRootPath ?? rootDir;
    const workspaceRoot = this.findWorkspaceRoot(resolveContext);

    // 1. tsconfig.json / jsconfig.json paths & baseUrl resolution.
    const configDirs = uniquePaths([unitRoot, workspaceRoot, rootDir]);
    for (const configDir of configDirs) {
      const tsConfig = this.parseTsConfig(configDir);
      if (!tsConfig) continue;
      const aliased = this.resolveViaTsConfig(source, tsConfig);
      if (aliased) return { rawSource: source, resolvedPath: aliased, isExternal: false };
    }

    // 2. Monorepo workspace package resolution across js-ts units.
    if (resolveContext?.allUnits && resolveContext.allUnits.length > 0) {
      const workspaceResolved = this.resolveJsWorkspacePackage(source, resolveContext.allUnits);
      if (workspaceResolved) return workspaceResolved;
    }

    // 3. Bare specifier — walk up from unitRoot to rootDir checking package.json deps.
    const pkgName = source.startsWith('@')
      ? source.split('/').slice(0, 2).join('/')
      : (source.split('/')[0] ?? source);
    for (const dir of walkUpDirectories(unitRoot, rootDir)) {
      const pkg = this.parsePackageInfo(dir);
      if (pkg.dependencies.has(pkgName)) {
        return this.markExternal(source);
      }
    }

    return this.markExternal(source);
  }

  private resolveGo(
    source: string,
    _fromFile: string,
    rootDir: string,
    resolveContext?: ImportResolveContext,
  ): ResolvedImport {
    const unitRoot = resolveContext?.unit?.absRootPath ?? rootDir;
    const workspaceRoot = this.findWorkspaceRoot(resolveContext);

    const modules = new Map<string, string>(); // moduleName -> abs modDir
    const registerModuleDir = (modDir: string): void => {
      const modName = this.parseGoMod(modDir);
      if (modName && !modules.has(modName)) {
        modules.set(modName, modDir);
      }
    };

    // 1. Unit's own go.mod first.
    registerModuleDir(unitRoot);

    // 2. Enclosing go.work files (workspace unit root, walking up from unitRoot to rootDir).
    const goWorkSearchDirs = uniquePaths([
      workspaceRoot,
      ...walkUpDirectories(unitRoot, rootDir),
      rootDir,
    ]);
    for (const dir of goWorkSearchDirs) {
      const workDirs = this.parseGoWork(dir);
      for (const modDir of workDirs) {
        registerModuleDir(modDir);
      }
    }

    // 3. Repo root go.mod fallback.
    registerModuleDir(rootDir);

    // 4. Sibling Go units in allUnits.
    if (resolveContext?.allUnits) {
      for (const unit of resolveContext.allUnits) {
        if (unit.ecosystem === 'go') {
          registerModuleDir(unit.absRootPath);
        }
      }
    }

    // Longest matching module prefix wins when modules are nested.
    const sortedModules = [...modules.entries()].sort((a, b) => b[0].length - a[0].length);
    for (const [moduleName, modDir] of sortedModules) {
      if (source === moduleName || source.startsWith(moduleName + '/')) {
        const rel = source.slice(moduleName.length).replace(/^\//, '');
        const candidate = path.join(modDir, rel);
        if (this.dirExists(candidate)) {
          const goFile = this.findFirstGoFile(candidate);
          if (goFile) {
            return { rawSource: source, resolvedPath: goFile, isExternal: false };
          }
          return { rawSource: source, resolvedPath: candidate, isExternal: false };
        }
      }
    }

    return this.markExternal(source);
  }

  private resolvePython(
    source: string,
    fromFile: string,
    rootDir: string,
    resolveContext?: ImportResolveContext,
  ): ResolvedImport {
    if (source.startsWith('.')) {
      const dots = source.match(/^\.+/)?.[0].length ?? 1;
      const modPath = source.slice(dots).replace(/\./g, '/');
      let base = path.dirname(fromFile);
      for (let i = 1; i < dots; i++) base = path.dirname(base);
      const candidate = path.join(base, modPath.length ? modPath : '');
      const resolved = this.tryPythonModule(candidate);
      if (resolved) return { rawSource: source, resolvedPath: resolved, isExternal: false };
      return { rawSource: source, isExternal: false };
    }

    const unitRoot = resolveContext?.unit?.absRootPath ?? rootDir;
    const modRel = source.replace(/\./g, '/');

    // Probe unitRoot, unitRoot/src, rootDir, rootDir/src in order.
    const primaryRoots = uniquePaths([
      unitRoot,
      path.join(unitRoot, 'src'),
      rootDir,
      path.join(rootDir, 'src'),
    ]);
    for (const probeRoot of primaryRoots) {
      const resolved = this.tryPythonModule(path.join(probeRoot, modRel));
      if (resolved) return { rawSource: source, resolvedPath: resolved, isExternal: false };
    }

    // Probe sibling Python units' roots and src/ directories if unambiguous.
    if (resolveContext?.allUnits) {
      const matches = new Set<string>();
      const resolvedUnitRoot = path.resolve(unitRoot);
      for (const unit of resolveContext.allUnits) {
        if (unit.ecosystem !== 'python') continue;
        if (path.resolve(unit.absRootPath) === resolvedUnitRoot) continue;
        for (const probeRoot of [unit.absRootPath, path.join(unit.absRootPath, 'src')]) {
          const resolved = this.tryPythonModule(path.join(probeRoot, modRel));
          if (resolved) matches.add(resolved);
        }
      }
      if (matches.size === 1) {
        const sole = [...matches][0]!;
        return { rawSource: source, resolvedPath: sole, isExternal: false };
      }
    }

    return this.markExternal(source);
  }

  private resolveRust(
    source: string,
    fromFile: string,
    rootDir: string,
    resolveContext?: ImportResolveContext,
  ): ResolvedImport {
    const unitRoot = resolveContext?.unit?.absRootPath ?? rootDir;

    if (source.startsWith('crate::') || source.startsWith('self::') || source.startsWith('super::')) {
      const localFile = this.resolveRustLocalModule(source, fromFile, unitRoot);
      if (localFile) {
        return { rawSource: source, resolvedPath: localFile, isExternal: false };
      }
      return { rawSource: source, isExternal: false };
    }

    const crateName = normalizeCargoCrateName(source.split('::')[0] ?? source);
    const workspaceRoot = this.findWorkspaceRoot(resolveContext);

    // Collect candidate Cargo.toml roots: unitRoot, enclosing workspace(s), and rootDir.
    const cargoDirs = uniquePaths([
      unitRoot,
      workspaceRoot,
      ...walkUpDirectories(unitRoot, rootDir),
      rootDir,
    ]);

    const internalCrates = new Map<string, string>(); // normalized crateName -> abs crateDir
    const externalDeps = new Set<string>();

    for (const dir of cargoDirs) {
      const manifest = this.parseCargoManifest(dir);
      for (const [depName, depDir] of manifest.pathDeps) {
        if (!internalCrates.has(depName)) internalCrates.set(depName, depDir);
      }
      if (manifest.hasWorkspace) {
        const memberCrates = this.resolveCargoWorkspaceCrates(dir, manifest);
        for (const [memberName, memberDir] of memberCrates) {
          if (!internalCrates.has(memberName)) internalCrates.set(memberName, memberDir);
        }
      }
      for (const extDep of manifest.externalDeps) {
        externalDeps.add(extDep);
      }
    }

    // Also inspect sibling Rust units in allUnits for internal crate mappings.
    if (resolveContext?.allUnits) {
      for (const unit of resolveContext.allUnits) {
        if (unit.ecosystem !== 'rust') continue;
        const manifest = this.parseCargoManifest(unit.absRootPath);
        const name = manifest.libName ?? manifest.packageName;
        if (name) {
          const normalized = normalizeCargoCrateName(name);
          if (!internalCrates.has(normalized)) {
            internalCrates.set(normalized, unit.absRootPath);
          }
        }
      }
    }

    const internalDir = internalCrates.get(crateName);
    if (internalDir !== undefined) {
      const entry = this.findRustCrateEntry(internalDir);
      if (entry) {
        return { rawSource: source, resolvedPath: entry, isExternal: false };
      }
      return { rawSource: source, isExternal: false };
    }

    if (externalDeps.has(crateName)) {
      return this.markExternal(source);
    }

    return this.markExternal(source);
  }

  private resolveJvm(
    source: string,
    _fromFile: string,
    rootDir: string,
    language: 'java' | 'kotlin' | 'scala',
    resolveContext?: ImportResolveContext,
  ): ResolvedImport {
    const cleaned = source.replace(/\.(?:\*|_)$/u, '');
    if (!cleaned) return this.markExternal(source);

    const extensions: readonly string[] =
      language === 'kotlin'
        ? ['.kt', '.java', '.scala']
        : language === 'scala'
          ? ['.scala', '.java', '.kt']
          : ['.java', '.kt', '.scala'];

    const srcRoots: readonly string[] =
      language === 'kotlin'
        ? ['src/main/kotlin', 'src/main/java', 'src/main/scala', 'src', '']
        : language === 'scala'
          ? ['src/main/scala', 'src/main/java', 'src/main/kotlin', 'src', '']
          : ['src/main/java', 'src/main/kotlin', 'src/main/scala', 'src', ''];

    const unitRoot = resolveContext?.unit?.absRootPath ?? rootDir;
    const siblingJvmRoots = (resolveContext?.allUnits ?? [])
      .filter(unit => unit.ecosystem === 'jvm')
      .map(unit => unit.absRootPath);
    const searchRoots = uniquePaths([unitRoot, rootDir, ...siblingJvmRoots]);

    const relCandidates = [cleaned.replace(/\./g, '/')];
    const lastDot = cleaned.lastIndexOf('.');
    if (lastDot > 0) {
      // Handle static/member/companion imports like com.example.Util.helper -> com/example/Util
      relCandidates.push(cleaned.slice(0, lastDot).replace(/\./g, '/'));
    }

    for (const rel of relCandidates) {
      for (const baseRoot of searchRoots) {
        for (const srcRoot of srcRoots) {
          for (const ext of extensions) {
            const candidate = path.join(baseRoot, srcRoot, rel + ext);
            if (this.fileExists(candidate)) {
              return { rawSource: source, resolvedPath: candidate, isExternal: false };
            }
          }
        }
      }
    }

    return this.markExternal(source);
  }

  private resolveCSharp(
    source: string,
    _fromFile: string,
    _rootDir: string,
  ): ResolvedImport {
    // C# `using` directives are namespace identifiers, not file paths.
    // We cannot reliably map them to files without a project model.
    return this.markExternal(source);
  }

  private resolveC(
    source: string,
    fromFile: string,
    rootDir: string,
    resolveContext?: ImportResolveContext,
  ): ResolvedImport {
    // Quoted includes are relative; angle-bracket includes are system/external.
    if (!source.startsWith('<')) {
      const unitRoot = resolveContext?.unit?.absRootPath ?? rootDir;
      const probeRoots = uniquePaths([unitRoot, rootDir]);

      const fromRel = this.resolveRelative('./' + source, fromFile, ['']);
      if (fromRel) return { rawSource: source, resolvedPath: fromRel, isExternal: false };

      for (const probeRoot of probeRoots) {
        const fromRoot = this.resolveRelative('./' + source, path.join(probeRoot, 'fake'), ['']);
        if (fromRoot) return { rawSource: source, resolvedPath: fromRoot, isExternal: false };
      }

      // Quoted includes are project/build inputs even when their generated
      // target is currently absent. Only angle-bracket includes are safely
      // classifiable as system/external dependencies.
      return { rawSource: source, isExternal: false };
    }
    return this.markExternal(source);
  }

  // ─── JS/TS helpers ────────────────────────────────────────────────────────

  private resolveViaTsConfig(source: string, tsConfig: ParsedTsConfig): string | null {
    for (const mapping of tsConfig.paths) {
      let matchedWildcard: string | null = null;
      if (mapping.hasWildcard) {
        if (
          source.startsWith(mapping.prefix)
          && source.endsWith(mapping.suffix)
          && source.length >= mapping.prefix.length + mapping.suffix.length
        ) {
          matchedWildcard = source.slice(
            mapping.prefix.length,
            source.length - mapping.suffix.length,
          );
        }
      } else if (source === mapping.pattern) {
        matchedWildcard = '';
      }

      if (matchedWildcard === null) continue;

      for (const target of mapping.targets) {
        const substituted = mapping.hasWildcard
          ? target.replace('*', matchedWildcard)
          : target;
        const candidateBase = path.resolve(mapping.baseDir, substituted);
        const resolved = this.probeJsPath(candidateBase);
        if (resolved) return resolved;
      }
    }

    if (tsConfig.baseUrlDir) {
      const candidateBase = path.resolve(tsConfig.baseUrlDir, source);
      const resolved = this.probeJsPath(candidateBase);
      if (resolved) return resolved;
    }

    return null;
  }

  private resolveJsWorkspacePackage(
    source: string,
    allUnits: readonly ResolverUnitContext[],
  ): ResolvedImport | null {
    for (const unit of allUnits) {
      if (unit.ecosystem !== 'js-ts') continue;
      const pkg = this.parsePackageInfo(unit.absRootPath);
      if (!pkg.name) continue;

      if (source === pkg.name) {
        const entryCandidates: string[] = [];
        const exportRoot = pkg.exports.get('.');
        if (exportRoot) entryCandidates.push(exportRoot);
        if (pkg.main) entryCandidates.push(pkg.main);
        if (pkg.module) entryCandidates.push(pkg.module);
        if (pkg.types) entryCandidates.push(pkg.types);
        entryCandidates.push('src/index', 'index');

        for (const entry of entryCandidates) {
          const resolved = this.probeJsPath(path.resolve(unit.absRootPath, entry));
          if (resolved) {
            return { rawSource: source, resolvedPath: resolved, isExternal: false };
          }
        }
        return { rawSource: source, isExternal: false };
      }

      if (source.startsWith(pkg.name + '/')) {
        const subpath = source.slice(pkg.name.length + 1);
        const subpathCandidates: string[] = [];

        const exactExport = pkg.exports.get('./' + subpath);
        if (exactExport) {
          subpathCandidates.push(path.resolve(unit.absRootPath, exactExport));
        } else {
          for (const [exportKey, exportTarget] of pkg.exports) {
            const starIdx = exportKey.indexOf('*');
            if (starIdx === -1 || !exportKey.startsWith('./')) continue;
            const prefix = exportKey.slice(2, starIdx);
            const suffix = exportKey.slice(starIdx + 1);
            if (
              subpath.startsWith(prefix)
              && subpath.endsWith(suffix)
              && subpath.length >= prefix.length + suffix.length
            ) {
              const starVal = subpath.slice(prefix.length, subpath.length - suffix.length);
              subpathCandidates.push(
                path.resolve(unit.absRootPath, exportTarget.replace('*', starVal)),
              );
            }
          }
        }

        subpathCandidates.push(
          path.join(unit.absRootPath, subpath),
          path.join(unit.absRootPath, 'src', subpath),
        );

        for (const candidate of subpathCandidates) {
          const resolved = this.probeJsPath(candidate);
          if (resolved) {
            return { rawSource: source, resolvedPath: resolved, isExternal: false };
          }
        }
        return { rawSource: source, isExternal: false };
      }
    }

    return null;
  }

  private probeJsPath(basePath: string): string | null {
    for (const ext of ImportResolver.JS_PROBE_EXTENSIONS) {
      const candidate = basePath + ext;
      if (this.fileExists(candidate)) return candidate;
    }

    for (const [jsExt, tsExt] of ImportResolver.JS_TO_TS) {
      if (basePath.endsWith(jsExt)) {
        const candidate = basePath.slice(0, -jsExt.length) + tsExt;
        if (this.fileExists(candidate)) return candidate;
      }
    }

    return null;
  }

  // ─── Manifest parsers ─────────────────────────────────────────────────────

  private parsePackageInfo(dir: string): ParsedPackageInfo {
    const cacheKey = path.resolve(dir);
    const cached = this.packageInfoCache.get(cacheKey);
    if (cached) return cached;

    let name: string | null = null;
    let main: string | null = null;
    let moduleField: string | null = null;
    let types: string | null = null;
    const exportsMap = new Map<string, string>();
    const dependencies = new Set<string>();

    const pkgPath = path.join(cacheKey, 'package.json');
    try {
      const raw = fs.readFileSync(pkgPath, 'utf8');
      const pkg = JSON.parse(raw) as Record<string, unknown>;
      if (typeof pkg.name === 'string' && pkg.name.trim()) name = pkg.name.trim();
      if (typeof pkg.main === 'string' && pkg.main.trim()) main = pkg.main.trim();
      if (typeof pkg.module === 'string' && pkg.module.trim()) moduleField = pkg.module.trim();
      if (typeof pkg.types === 'string' && pkg.types.trim()) types = pkg.types.trim();
      else if (typeof pkg.typings === 'string' && pkg.typings.trim()) types = pkg.typings.trim();

      collectPackageExports(pkg.exports, exportsMap);

      for (const section of ['dependencies', 'devDependencies', 'peerDependencies']) {
        const obj = pkg[section];
        if (obj && typeof obj === 'object') {
          for (const depName of Object.keys(obj as Record<string, unknown>)) {
            dependencies.add(depName);
          }
        }
      }
    } catch {
      // No package.json or unreadable
    }

    const info: ParsedPackageInfo = {
      name,
      main,
      module: moduleField,
      types,
      exports: exportsMap,
      dependencies,
    };
    this.packageInfoCache.set(cacheKey, info);
    return info;
  }

  private parseTsConfig(dir: string): ParsedTsConfig | null {
    const cacheKey = path.resolve(dir);
    if (this.tsConfigCache.has(cacheKey)) {
      return this.tsConfigCache.get(cacheKey) ?? null;
    }

    let configPath: string | null = null;
    for (const filename of ['tsconfig.json', 'jsconfig.json']) {
      const candidate = path.join(cacheKey, filename);
      if (this.fileExists(candidate)) {
        configPath = candidate;
        break;
      }
    }

    if (!configPath) {
      this.tsConfigCache.set(cacheKey, null);
      return null;
    }

    const parsed = this.loadTsConfigFile(configPath, new Set());
    this.tsConfigCache.set(cacheKey, parsed);
    return parsed;
  }

  private loadTsConfigFile(configPath: string, visited: Set<string>): ParsedTsConfig | null {
    const canonical = path.resolve(configPath);
    if (visited.has(canonical)) return null;
    visited.add(canonical);

    let json: Record<string, unknown>;
    try {
      const raw = fs.readFileSync(canonical, 'utf8');
      json = JSON.parse(stripJsonCommentsAndTrailingCommas(raw)) as Record<string, unknown>;
    } catch {
      return null;
    }

    const configDir = path.dirname(canonical);
    let inherited: ParsedTsConfig | null = null;
    if (typeof json.extends === 'string' && json.extends.startsWith('.')) {
      const rawExtends = path.resolve(configDir, json.extends);
      const extendsCandidate = this.fileExists(rawExtends)
        ? rawExtends
        : this.fileExists(rawExtends + '.json')
          ? rawExtends + '.json'
          : null;
      if (extendsCandidate) {
        inherited = this.loadTsConfigFile(extendsCandidate, visited);
      }
    }

    const compilerOptions =
      json.compilerOptions && typeof json.compilerOptions === 'object'
        ? (json.compilerOptions as Record<string, unknown>)
        : {};

    const ownBaseUrl =
      typeof compilerOptions.baseUrl === 'string' && compilerOptions.baseUrl.trim()
        ? path.resolve(configDir, compilerOptions.baseUrl.trim())
        : null;
    const baseUrlDir = ownBaseUrl ?? inherited?.baseUrlDir ?? null;

    const ownPaths: TsPathMapping[] = [];
    if (compilerOptions.paths && typeof compilerOptions.paths === 'object') {
      const pathsBaseDir = ownBaseUrl ?? configDir;
      for (const [pattern, rawTargets] of Object.entries(
        compilerOptions.paths as Record<string, unknown>,
      )) {
        if (!Array.isArray(rawTargets)) continue;
        const targets = rawTargets.filter((t): t is string => typeof t === 'string' && t.length > 0);
        if (targets.length === 0) continue;

        const starIdx = pattern.indexOf('*');
        if (starIdx !== -1 && pattern.indexOf('*', starIdx + 1) === -1) {
          ownPaths.push({
            pattern,
            prefix: pattern.slice(0, starIdx),
            suffix: pattern.slice(starIdx + 1),
            hasWildcard: true,
            targets,
            baseDir: pathsBaseDir,
          });
        } else if (starIdx === -1) {
          ownPaths.push({
            pattern,
            prefix: pattern,
            suffix: '',
            hasWildcard: false,
            targets,
            baseDir: pathsBaseDir,
          });
        }
      }
    }

    // Merge child paths ahead of inherited paths, prioritizing exact aliases
    // and longer wildcard prefixes/suffixes.
    const mergedByPattern = new Map<string, TsPathMapping>();
    for (const mapping of inherited?.paths ?? []) {
      mergedByPattern.set(mapping.pattern, mapping);
    }
    for (const mapping of ownPaths) {
      mergedByPattern.set(mapping.pattern, mapping);
    }

    const paths = [...mergedByPattern.values()].sort((a, b) => {
      if (a.hasWildcard !== b.hasWildcard) return a.hasWildcard ? 1 : -1;
      return (b.prefix.length + b.suffix.length) - (a.prefix.length + a.suffix.length);
    });

    if (!baseUrlDir && paths.length === 0) return null;
    return { baseUrlDir, paths };
  }

  private parseGoMod(dir: string): string | null {
    const cacheKey = path.resolve(dir);
    if (this.goModCache.has(cacheKey)) {
      return this.goModCache.get(cacheKey) ?? null;
    }

    let moduleName: string | null = null;
    const modPath = path.join(cacheKey, 'go.mod');
    try {
      const raw = fs.readFileSync(modPath, 'utf8');
      const match = raw.match(/^module\s+(\S+)/m);
      if (match?.[1]) {
        moduleName = match[1].replace(/^["'`]|["'`]$/g, '');
      }
    } catch {
      // No go.mod
    }

    this.goModCache.set(cacheKey, moduleName);
    return moduleName;
  }

  private parseGoWork(dir: string): readonly string[] {
    const cacheKey = path.resolve(dir);
    const cached = this.goWorkCache.get(cacheKey);
    if (cached) return cached;

    const moduleDirs: string[] = [];
    const seen = new Set<string>();
    const workPath = path.join(cacheKey, 'go.work');
    try {
      const raw = fs.readFileSync(workPath, 'utf8');
      let inUseBlock = false;
      for (const rawLine of raw.split('\n')) {
        const line = rawLine.replace(/\/\/.*$/u, '').trim();
        if (!line) continue;

        if (inUseBlock) {
          if (line.startsWith(')')) {
            inUseBlock = false;
            continue;
          }
          const entry = line.replace(/^["'`]|["'`]$/g, '').trim();
          if (entry) {
            const resolved = path.resolve(cacheKey, entry);
            if (!seen.has(resolved)) {
              seen.add(resolved);
              moduleDirs.push(resolved);
            }
          }
          continue;
        }

        if (/^use\s*\(/u.test(line)) {
          inUseBlock = true;
          const rest = line.slice(line.indexOf('(') + 1).trim();
          if (rest.includes(')')) {
            const inner = rest.slice(0, rest.indexOf(')')).trim();
            if (inner) {
              const entry = inner.replace(/^["'`]|["'`]$/g, '').trim();
              const resolved = path.resolve(cacheKey, entry);
              if (!seen.has(resolved)) {
                seen.add(resolved);
                moduleDirs.push(resolved);
              }
            }
            inUseBlock = false;
          }
          continue;
        }

        const singleUse = line.match(/^use\s+(\S+)/u);
        if (singleUse?.[1]) {
          const entry = singleUse[1].replace(/^["'`]|["'`]$/g, '');
          const resolved = path.resolve(cacheKey, entry);
          if (!seen.has(resolved)) {
            seen.add(resolved);
            moduleDirs.push(resolved);
          }
        }
      }
    } catch {
      // No go.work
    }

    this.goWorkCache.set(cacheKey, moduleDirs);
    return moduleDirs;
  }

  private parseCargoManifest(dir: string): ParsedCargoManifest {
    const cacheKey = path.resolve(dir);
    const cached = this.cargoManifestCache.get(cacheKey);
    if (cached) return cached;

    let packageName: string | null = null;
    let libName: string | null = null;
    let libPath: string | null = null;
    let hasWorkspace = false;
    const workspaceMembers: string[] = [];
    const workspaceExcludes: string[] = [];
    const pathDeps = new Map<string, string>();
    const externalDeps = new Set<string>();

    const cargoPath = path.join(cacheKey, 'Cargo.toml');
    try {
      const raw = fs.readFileSync(cargoPath, 'utf8');
      let section = '';
      let activeDepTable: string | null = null;
      let activeDepTableHasPath = false;
      let activeDepTableIsWorkspace = false;
      let arrayField: 'members' | 'exclude' | null = null;

      const flushDepTable = (): void => {
        if (activeDepTable && !activeDepTableHasPath && !activeDepTableIsWorkspace) {
          externalDeps.add(normalizeCargoCrateName(activeDepTable));
        }
        activeDepTable = null;
        activeDepTableHasPath = false;
        activeDepTableIsWorkspace = false;
      };

      for (const rawLine of raw.split('\n')) {
        const line = stripTomlComment(rawLine).trim();
        if (!line) continue;

        const sectionMatch = line.match(/^\[([^\]]+)\]$/u);
        if (sectionMatch?.[1]) {
          flushDepTable();
          arrayField = null;
          section = sectionMatch[1].trim();
          if (section === 'workspace') {
            hasWorkspace = true;
          } else {
            const subDepMatch = section.match(
              /^(?:workspace\.)?(?:dev-|build-)?dependencies\.([A-Za-z0-9_-]+)$/u,
            );
            if (subDepMatch?.[1]) {
              activeDepTable = subDepMatch[1];
            }
          }
          continue;
        }

        if (activeDepTable) {
          const pathMatch = line.match(/^path\s*=\s*"([^"]+)"/u);
          if (pathMatch?.[1]) {
            pathDeps.set(normalizeCargoCrateName(activeDepTable), path.resolve(cacheKey, pathMatch[1]));
            activeDepTableHasPath = true;
          } else if (/^workspace\s*=\s*true\b/u.test(line)) {
            activeDepTableIsWorkspace = true;
          }
          continue;
        }

        if (section === 'package') {
          const nameMatch = line.match(/^name\s*=\s*"([^"]+)"/u);
          if (nameMatch?.[1]) packageName = nameMatch[1];
          continue;
        }

        if (section === 'lib') {
          const nameMatch = line.match(/^name\s*=\s*"([^"]+)"/u);
          if (nameMatch?.[1]) libName = nameMatch[1];
          const pathMatch = line.match(/^path\s*=\s*"([^"]+)"/u);
          if (pathMatch?.[1]) libPath = pathMatch[1];
          continue;
        }

        if (section === 'workspace') {
          if (/^members\s*=/u.test(line)) arrayField = 'members';
          else if (/^exclude\s*=/u.test(line)) arrayField = 'exclude';

          if (arrayField) {
            const target = arrayField === 'members' ? workspaceMembers : workspaceExcludes;
            for (const mm of line.matchAll(/"([^"]+)"/gu)) {
              if (mm[1]) target.push(mm[1]);
            }
            if (line.includes(']')) arrayField = null;
          }
          continue;
        }

        if (
          section === 'dependencies'
          || section === 'dev-dependencies'
          || section === 'build-dependencies'
          || section === 'workspace.dependencies'
        ) {
          const depMatch = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/u);
          if (depMatch?.[1] && depMatch[2]) {
            const depName = normalizeCargoCrateName(depMatch[1]);
            const value = depMatch[2];
            const pathMatch = value.match(/path\s*=\s*"([^"]+)"/u);
            if (pathMatch?.[1]) {
              pathDeps.set(depName, path.resolve(cacheKey, pathMatch[1]));
            } else if (!/workspace\s*=\s*true\b/u.test(value)) {
              externalDeps.add(depName);
            }
          }
        }
      }

      flushDepTable();
    } catch {
      // No Cargo.toml
    }

    const manifest: ParsedCargoManifest = {
      packageName,
      libName,
      libPath,
      hasWorkspace,
      workspaceMembers,
      workspaceExcludes,
      pathDeps,
      externalDeps,
    };
    this.cargoManifestCache.set(cacheKey, manifest);
    return manifest;
  }

  private resolveCargoWorkspaceCrates(
    workspaceDir: string,
    manifest: ParsedCargoManifest,
  ): ReadonlyMap<string, string> {
    const cacheKey = path.resolve(workspaceDir);
    const cached = this.cargoWorkspaceCratesCache.get(cacheKey);
    if (cached) return cached;

    const excluded = new Set<string>();
    for (const pattern of manifest.workspaceExcludes) {
      for (const dir of this.expandSimpleDirGlob(cacheKey, pattern, false)) {
        excluded.add(path.resolve(dir));
      }
    }

    const crates = new Map<string, string>();
    for (const pattern of manifest.workspaceMembers) {
      const hasGlob = pattern.includes('*');
      const memberDirs = hasGlob
        ? this.expandSimpleDirGlob(cacheKey, pattern, true)
        : [path.resolve(cacheKey, pattern)];

      for (const memberDir of memberDirs) {
        const resolvedDir = path.resolve(memberDir);
        if (excluded.has(resolvedDir)) continue;
        const memberManifest = this.parseCargoManifest(resolvedDir);
        const rawName =
          memberManifest.libName
          ?? memberManifest.packageName
          ?? path.basename(resolvedDir);
        crates.set(normalizeCargoCrateName(rawName), resolvedDir);
      }
    }

    this.cargoWorkspaceCratesCache.set(cacheKey, crates);
    return crates;
  }

  private expandSimpleDirGlob(
    baseDir: string,
    pattern: string,
    requireCargoToml: boolean,
  ): string[] {
    const segments = pattern.split('/').filter(Boolean);
    let currentDirs = [path.resolve(baseDir)];

    for (const seg of segments) {
      const nextDirs: string[] = [];
      if (seg === '*') {
        for (const dir of currentDirs) {
          try {
            const entries = fs.readdirSync(dir, { withFileTypes: true });
            for (const entry of entries) {
              if (!entry.isDirectory()) continue;
              if (entry.name.startsWith('.') || entry.name === 'target') continue;
              nextDirs.push(path.join(dir, entry.name));
            }
          } catch {
            // Directory unreadable
          }
        }
      } else if (seg.includes('*')) {
        const regex = new RegExp(
          '^' + seg.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$',
        );
        for (const dir of currentDirs) {
          try {
            const entries = fs.readdirSync(dir, { withFileTypes: true });
            for (const entry of entries) {
              if (!entry.isDirectory()) continue;
              if (regex.test(entry.name)) {
                nextDirs.push(path.join(dir, entry.name));
              }
            }
          } catch {
            // Directory unreadable
          }
        }
      } else {
        for (const dir of currentDirs) {
          const candidate = path.join(dir, seg);
          if (this.dirExists(candidate)) nextDirs.push(candidate);
        }
      }
      currentDirs = nextDirs;
      if (currentDirs.length === 0) break;
    }

    if (!requireCargoToml) return currentDirs;
    return currentDirs.filter(dir => this.fileExists(path.join(dir, 'Cargo.toml')));
  }

  private findRustCrateEntry(crateDir: string): string | null {
    const manifest = this.parseCargoManifest(crateDir);
    if (manifest.libPath) {
      const explicit = path.resolve(crateDir, manifest.libPath);
      if (this.fileExists(explicit)) return explicit;
    }
    const libRs = path.join(crateDir, 'src', 'lib.rs');
    if (this.fileExists(libRs)) return libRs;
    const mainRs = path.join(crateDir, 'src', 'main.rs');
    if (this.fileExists(mainRs)) return mainRs;
    return null;
  }

  private resolveRustLocalModule(
    source: string,
    fromFile: string,
    unitRoot: string,
  ): string | null {
    const parts = source.split('::').filter(Boolean);
    if (parts.length < 2) return null;

    const head = parts[0]!;
    let baseDirs: string[] = [];
    let rest: string[] = [];

    if (head === 'crate') {
      baseDirs = [path.join(unitRoot, 'src')];
      rest = parts.slice(1);
    } else if (head === 'self') {
      const fromDir = path.dirname(fromFile);
      const stem = path.basename(fromFile, '.rs');
      baseDirs =
        stem === 'lib' || stem === 'main' || stem === 'mod'
          ? [fromDir]
          : [path.join(fromDir, stem), fromDir];
      rest = parts.slice(1);
    } else if (head === 'super') {
      let superCount = 0;
      while (parts[superCount] === 'super') superCount++;
      rest = parts.slice(superCount);
      if (rest.length === 0) return null;
      const stem = path.basename(fromFile, '.rs');
      let dir = path.dirname(fromFile);
      // For `foo.rs` (not mod.rs/lib.rs/main.rs), `super::` is already its containing directory.
      const hops = stem === 'mod' || stem === 'lib' || stem === 'main'
        ? superCount
        : Math.max(0, superCount - 1);
      for (let i = 0; i < hops; i++) dir = path.dirname(dir);
      baseDirs = [dir];
    }

    for (const baseDir of baseDirs) {
      // Try progressively shorter prefixes so `crate::utils::helper` resolves to `src/utils.rs`.
      for (let len = rest.length; len >= 1; len--) {
        const sub = rest.slice(0, len);
        const fileCandidate = path.join(baseDir, ...sub) + '.rs';
        if (this.fileExists(fileCandidate)) return fileCandidate;
        const modCandidate = path.join(baseDir, ...sub, 'mod.rs');
        if (this.fileExists(modCandidate)) return modCandidate;
      }
    }

    return null;
  }

  // ─── Low-level helpers ────────────────────────────────────────────────────

  private findWorkspaceRoot(resolveContext?: ImportResolveContext): string | null {
    const workspaceId = resolveContext?.unit?.workspaceUnitId;
    if (!workspaceId || !resolveContext?.allUnits) return null;
    const workspaceUnit = resolveContext.allUnits.find(u => u.id === workspaceId);
    return workspaceUnit?.absRootPath ?? null;
  }

  private resolveRelative(
    source: string,
    fromFile: string,
    extensions: readonly string[],
  ): string | null {
    const base = path.resolve(path.dirname(fromFile), source);
    for (const ext of extensions) {
      const candidate = base + ext;
      if (this.fileExists(candidate)) return candidate;
    }

    // TypeScript convention: import './foo.js' resolves to './foo.ts'.
    // Strip JS-family extensions and re-probe with TS equivalents.
    for (const [jsExt, tsExt] of ImportResolver.JS_TO_TS) {
      if (source.endsWith(jsExt)) {
        const stripped = base.slice(0, -jsExt.length);
        const candidate = stripped + tsExt;
        if (this.fileExists(candidate)) return candidate;
      }
    }

    return null;
  }

  private tryPythonModule(base: string): string | null {
    for (const suffix of ['.py', '/__init__.py']) {
      const candidate = base + suffix;
      if (this.fileExists(candidate)) return candidate;
    }
    return null;
  }

  /**
   * Find the first non-test `.go` file in a directory (lexicographic order).
   * Go imports refer to packages (directories), but import-resolution needs
   * a file path. Returns `null` if no suitable file is found.
   */
  private findFirstGoFile(dir: string): string | null {
    try {
      const entries = fs.readdirSync(dir).sort();
      for (const entry of entries) {
        if (entry.endsWith('.go') && !entry.endsWith('_test.go')) {
          const full = path.join(dir, entry);
          if (this.fileExists(full)) return full;
        }
      }
    } catch {
      // Directory unreadable
    }
    return null;
  }

  private fileExists(p: string): boolean {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  }

  private dirExists(p: string): boolean {
    try {
      return fs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  }

  private markExternal(source: string): ResolvedImport {
    return { rawSource: source, isExternal: true, externalName: source };
  }
}

// ─── Pure helper functions ────────────────────────────────────────────────────

function uniquePaths(paths: readonly (string | null | undefined)[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const p of paths) {
    if (!p) continue;
    const resolved = path.resolve(p);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
  }
  return out;
}

function walkUpDirectories(startDir: string, stopDir: string): string[] {
  const start = path.resolve(startDir);
  const stop = path.resolve(stopDir);
  const dirs: string[] = [];
  let current = start;

  for (;;) {
    dirs.push(current);
    if (current === stop) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    // Stop if start is not inside stopDir to avoid walking to filesystem root.
    if (!current.startsWith(stop + path.sep)) break;
    current = parent;
  }

  if (dirs.at(-1) !== stop) dirs.push(stop);
  return dirs;
}

function normalizeCargoCrateName(name: string): string {
  return name.replace(/-/g, '_');
}

function stripTomlComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === '#') return line.slice(0, i);
  }
  return line;
}

/**
 * Strip `//` and `/* ... *\/` comments plus trailing commas from JSONC
 * (such as `tsconfig.json`) while leaving string literals like `"@/*"` intact.
 */
function stripJsonCommentsAndTrailingCommas(raw: string): string {
  let withoutComments = '';
  let state: 'code' | 'string' | 'line-comment' | 'block-comment' = 'code';
  let escaped = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    const next = raw[i + 1];

    if (state === 'string') {
      withoutComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        state = 'code';
      }
      continue;
    }

    if (state === 'line-comment') {
      if (ch === '\n' || ch === '\r') {
        withoutComments += ch;
        state = 'code';
      }
      continue;
    }

    if (state === 'block-comment') {
      if (ch === '*' && next === '/') {
        i++;
        state = 'code';
      } else if (ch === '\n' || ch === '\r') {
        withoutComments += ch;
      }
      continue;
    }

    if (ch === '"') {
      withoutComments += ch;
      state = 'string';
    } else if (ch === '/' && next === '/') {
      i++;
      state = 'line-comment';
    } else if (ch === '/' && next === '*') {
      i++;
      state = 'block-comment';
    } else {
      withoutComments += ch;
    }
  }

  // Remove trailing commas before `}` or `]` outside strings.
  let out = '';
  let inString = false;
  escaped = false;
  for (let i = 0; i < withoutComments.length; i++) {
    const ch = withoutComments[i]!;
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < withoutComments.length && /\s/u.test(withoutComments[j]!)) j++;
      const nextToken = withoutComments[j];
      if (nextToken === '}' || nextToken === ']') {
        continue;
      }
    }
    out += ch;
  }

  return out;
}

function collectPackageExports(
  exportsField: unknown,
  out: Map<string, string>,
): void {
  if (typeof exportsField === 'string') {
    out.set('.', exportsField);
    return;
  }
  if (!exportsField || typeof exportsField !== 'object' || Array.isArray(exportsField)) {
    return;
  }
  const record = exportsField as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0) return;

  if (keys.some(key => key.startsWith('.'))) {
    for (const [key, value] of Object.entries(record)) {
      if (!key.startsWith('.')) continue;
      const target = resolveExportConditionTarget(value);
      if (target) out.set(key, target);
    }
  } else {
    const target = resolveExportConditionTarget(record);
    if (target) out.set('.', target);
  }
}

function resolveExportConditionTarget(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  for (const cond of ['source', 'import', 'module', 'default', 'require', 'types']) {
    if (cond in record) {
      const resolved = resolveExportConditionTarget(record[cond]);
      if (resolved) return resolved;
    }
  }
  for (const entry of Object.values(record)) {
    const resolved = resolveExportConditionTarget(entry);
    if (resolved) return resolved;
  }
  return null;
}
