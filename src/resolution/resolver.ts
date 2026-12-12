/**
 * @module resolution/resolver
 *
 * Unit-rooted import resolution converting raw import specifiers into
 * resolved project file paths or external dependency markers. When
 * `context.indexedFiles` is supplied, existence checks run in O(1) memory
 * with zero filesystem `statSync` calls and ignore unindexed build output.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseJsonc } from '../jsonc.js';

interface ImportCandidate {
  source: string;
  resolvedPath?: string;
  importedNames: string[];
}

export interface ResolverUnitContext {
  readonly id: string;
  readonly rootPath: string;
  readonly absRootPath: string;
  readonly ecosystem: string;
}

export interface ImportResolveContext {
  readonly unit?: ResolverUnitContext;
  readonly allUnits?: readonly ResolverUnitContext[];
  readonly indexedFiles?: ReadonlySet<string>;
}

export interface ResolvedImport {
  rawSource: string;
  resolvedPath?: string;
  isExternal: boolean;
  externalName?: string;
}

interface TsPathRule {
  readonly prefix: string;
  readonly suffix: string;
  readonly wildcard: boolean;
  readonly targets: readonly string[];
}

interface TsConfigPaths {
  readonly baseUrl: string | null;
  readonly paths: readonly TsPathRule[];
}

interface GoModuleEntry {
  readonly moduleName: string;
  readonly absRootPath: string;
}

const JS_EXTS = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '/index.ts', '/index.tsx', '/index.js', '/index.jsx'] as const;
const WS_ENTRIES = ['src/index.ts', 'src/index.tsx', 'src/index.js', 'index.ts', 'index.js'] as const;
const JS_TO_TS: ReadonlyArray<readonly [string, string]> = [['.js', '.ts'], ['.jsx', '.tsx'], ['.mjs', '.mts'], ['.cjs', '.cts']];
const JVM_SRC_ROOTS = ['src/main/java', 'src/main/kotlin', 'src/main/scala', 'src', ''] as const;

function memo<K, V>(map: Map<K, V>, key: K, fn: () => V): V {
  const hit = map.get(key);
  if (hit !== undefined) return hit;
  const val = fn();
  map.set(key, val);
  return val;
}

function weakMemo<K extends object, V>(map: WeakMap<K, V>, key: K, fn: () => V): V {
  const hit = map.get(key);
  if (hit !== undefined) return hit;
  const val = fn();
  map.set(key, val);
  return val;
}

export class ImportResolver {
  private readonly tsConfigCache = new Map<string, TsConfigPaths | null>();
  private readonly pkgNameCache = new Map<string, string | null>();
  private readonly goModCache = new Map<string, string | null>();
  private readonly cargoPkgNameCache = new Map<string, string | null>();
  private readonly cargoInternalCache = new Map<string, ReadonlyMap<string, string>>();
  private readonly fileExistsCache = new Map<string, boolean>();
  private readonly dirExistsCache = new Map<string, boolean>();

  private readonly wsJsUnits = new WeakMap<readonly ResolverUnitContext[], ReadonlyMap<string, ResolverUnitContext>>();
  private readonly wsGoMods = new WeakMap<readonly ResolverUnitContext[], readonly GoModuleEntry[]>();
  private readonly wsRustCrates = new WeakMap<readonly ResolverUnitContext[], ReadonlyMap<string, string>>();
  private readonly indexedGoDirs = new WeakMap<ReadonlySet<string>, ReadonlyMap<string, string>>();

  resolve(
    importCandidate: ImportCandidate,
    fromFile: string,
    rootDir: string,
    language: string,
    context?: ImportResolveContext,
  ): ResolvedImport {
    const source = importCandidate.source;
    switch (language) {
      case 'typescript':
      case 'javascript':
        return this.resolveJs(source, fromFile, rootDir, context);
      case 'go':
        return this.resolveGo(source, rootDir, context);
      case 'python':
        return this.resolvePython(source, fromFile, rootDir, context);
      case 'rust':
        return this.resolveRust(source, rootDir, context);
      case 'java':
      case 'kotlin':
      case 'scala':
        return this.resolveJvm(source, rootDir, language, context);
      case 'c':
      case 'cpp':
      case 'objc':
        return this.resolveC(source, fromFile, rootDir, context);
      default:
        return this.markExternal(source);
    }
  }

  private resolveJs(source: string, fromFile: string, rootDir: string, ctx?: ImportResolveContext): ResolvedImport {
    const indexed = ctx?.indexedFiles;
    const unitRoot = ctx?.unit?.absRootPath ?? rootDir;

    if (source.startsWith('.')) {
      const resolved = this.probeJsPath(path.resolve(path.dirname(fromFile), source), source, indexed);
      return resolved ? { rawSource: source, resolvedPath: resolved, isExternal: false } : { rawSource: source, isExternal: false };
    }

    const tsConfig = this.getTsConfig(unitRoot);
    if (tsConfig) {
      const pathsBase = tsConfig.baseUrl ? path.resolve(unitRoot, tsConfig.baseUrl) : unitRoot;
      for (const rule of tsConfig.paths) {
        const star = matchTsPathRule(source, rule);
        if (star === null) continue;
        for (const target of rule.targets) {
          const mapped = rule.wildcard ? target.replace('*', star) : target;
          const resolved = this.probeJsPath(path.resolve(pathsBase, mapped), mapped, indexed);
          if (resolved) return { rawSource: source, resolvedPath: resolved, isExternal: false };
        }
      }
      if (tsConfig.baseUrl) {
        const resolved = this.probeJsPath(path.resolve(pathsBase, source), source, indexed);
        if (resolved) return { rawSource: source, resolvedPath: resolved, isExternal: false };
      }
    }

    if (ctx?.allUnits?.length) {
      const { pkgName, subpath } = splitJsSpecifier(source);
      const targetUnit = this.getJsWorkspaceMap(ctx.allUnits).get(pkgName);
      if (targetUnit) {
        if (subpath) {
          for (const dir of ['src', ''] as const) {
            const base = dir ? path.join(targetUnit.absRootPath, dir, subpath) : path.join(targetUnit.absRootPath, subpath);
            const resolved = this.probeJsPath(base, subpath, indexed);
            if (resolved) return { rawSource: source, resolvedPath: resolved, isExternal: false };
          }
        } else {
          for (const entry of WS_ENTRIES) {
            const candidate = path.join(targetUnit.absRootPath, entry);
            if (this.fileExists(candidate, indexed)) return { rawSource: source, resolvedPath: candidate, isExternal: false };
          }
        }
        return { rawSource: source, isExternal: false };
      }
    }

    return this.markExternal(source);
  }

  private resolveGo(source: string, rootDir: string, ctx?: ImportResolveContext): ResolvedImport {
    const indexed = ctx?.indexedFiles;
    const unitRoot = ctx?.unit?.absRootPath ?? rootDir;
    for (const mod of this.getGoModules(unitRoot, ctx?.allUnits)) {
      if (source !== mod.moduleName && !source.startsWith(`${mod.moduleName}/`)) continue;
      const rel = source.slice(mod.moduleName.length).replace(/^\//u, '');
      const dir = rel ? path.join(mod.absRootPath, rel) : mod.absRootPath;
      const goFile = this.findFirstGoFile(dir, indexed);
      if (goFile) return { rawSource: source, resolvedPath: goFile, isExternal: false };
      if (!indexed && this.dirExists(dir)) return { rawSource: source, resolvedPath: dir, isExternal: false };
    }
    return this.markExternal(source);
  }

  private resolvePython(source: string, fromFile: string, rootDir: string, ctx?: ImportResolveContext): ResolvedImport {
    const indexed = ctx?.indexedFiles;
    const unitRoot = ctx?.unit?.absRootPath ?? rootDir;

    if (source.startsWith('.')) {
      const dots = source.match(/^\.+/u)?.[0].length ?? 1;
      const modPath = source.slice(dots).replace(/\./gu, '/');
      let base = path.dirname(fromFile);
      for (let i = 1; i < dots; i++) base = path.dirname(base);
      const resolved = this.tryPythonModule(modPath ? path.join(base, modPath) : base, indexed);
      return resolved ? { rawSource: source, resolvedPath: resolved, isExternal: false } : { rawSource: source, isExternal: false };
    }

    const modRel = source.replace(/\./gu, '/');
    for (const root of new Set([unitRoot, path.join(unitRoot, 'src'), rootDir, path.join(rootDir, 'src')])) {
      const resolved = this.tryPythonModule(path.join(root, modRel), indexed);
      if (resolved) return { rawSource: source, resolvedPath: resolved, isExternal: false };
    }
    return this.markExternal(source);
  }

  private resolveRust(source: string, rootDir: string, ctx?: ImportResolveContext): ResolvedImport {
    if (source.startsWith('crate::') || source.startsWith('self::') || source.startsWith('super::')) {
      return { rawSource: source, isExternal: false };
    }
    const indexed = ctx?.indexedFiles;
    const unitRoot = ctx?.unit?.absRootPath ?? rootDir;
    const crateName = (source.split('::')[0] ?? source).replace(/-/gu, '_');
    const crateDir =
      (ctx?.allUnits?.length ? this.getRustWorkspaceCrates(ctx.allUnits).get(crateName) : undefined)
      ?? this.getCargoInternalCrates(unitRoot).get(crateName)
      ?? (unitRoot !== rootDir ? this.getCargoInternalCrates(rootDir).get(crateName) : undefined);

    if (crateDir !== undefined) {
      for (const entry of ['src/lib.rs', 'src/main.rs'] as const) {
        const candidate = path.join(crateDir, entry);
        if (this.fileExists(candidate, indexed)) return { rawSource: source, resolvedPath: candidate, isExternal: false };
      }
      return { rawSource: source, isExternal: false };
    }
    return this.markExternal(source);
  }

  private resolveJvm(source: string, rootDir: string, language: string, ctx?: ImportResolveContext): ResolvedImport {
    const indexed = ctx?.indexedFiles;
    const unitRoot = ctx?.unit?.absRootPath ?? rootDir;
    const relBase = source.replace(/\./gu, '/');
    const exts = language === 'kotlin' ? ['.kt', '.java', '.scala'] : language === 'scala' ? ['.scala', '.java', '.kt'] : ['.java', '.kt', '.scala'];
    const roots = new Set([unitRoot, ...(ctx?.allUnits?.filter((u) => u.ecosystem === 'jvm').map((u) => u.absRootPath) ?? []), rootDir]);

    for (const root of roots) {
      for (const srcRoot of JVM_SRC_ROOTS) {
        for (const ext of exts) {
          const candidate = srcRoot ? path.join(root, srcRoot, relBase + ext) : path.join(root, relBase + ext);
          if (this.fileExists(candidate, indexed)) return { rawSource: source, resolvedPath: candidate, isExternal: false };
        }
      }
    }
    return this.markExternal(source);
  }

  private resolveC(source: string, fromFile: string, rootDir: string, ctx?: ImportResolveContext): ResolvedImport {
    if (source.startsWith('<')) return this.markExternal(source);
    const indexed = ctx?.indexedFiles;
    const unitRoot = ctx?.unit?.absRootPath ?? rootDir;
    for (const base of new Set([path.dirname(fromFile), unitRoot, rootDir])) {
      const candidate = path.resolve(base, source);
      if (this.fileExists(candidate, indexed)) return { rawSource: source, resolvedPath: candidate, isExternal: false };
    }
    return { rawSource: source, isExternal: false };
  }

  // ─── Manifest & workspace caches ──────────────────────────────────────────

  private getTsConfig(unitRoot: string): TsConfigPaths | null {
    return memo(this.tsConfigCache, unitRoot, () => {
      try {
        const json = parseJsonc(fs.readFileSync(path.join(unitRoot, 'tsconfig.json'), 'utf8')) as {
          compilerOptions?: { baseUrl?: unknown; paths?: unknown };
        } | null;
        const co = json?.compilerOptions;
        if (!co || typeof co !== 'object') return null;
        const baseUrl = typeof co.baseUrl === 'string' ? co.baseUrl : null;
        const rules: TsPathRule[] = [];
        if (co.paths && typeof co.paths === 'object' && !Array.isArray(co.paths)) {
          for (const [pat, rawTargets] of Object.entries(co.paths as Record<string, unknown>)) {
            if (!Array.isArray(rawTargets)) continue;
            const targets = rawTargets.filter((t): t is string => typeof t === 'string');
            if (!targets.length) continue;
            const star = pat.indexOf('*');
            rules.push(star === -1
              ? { prefix: pat, suffix: '', wildcard: false, targets }
              : { prefix: pat.slice(0, star), suffix: pat.slice(star + 1), wildcard: true, targets });
          }
          rules.sort((a, b) => Number(a.wildcard) - Number(b.wildcard) || b.prefix.length - a.prefix.length || b.suffix.length - a.suffix.length);
        }
        return baseUrl !== null || rules.length > 0 ? { baseUrl, paths: rules } : null;
      } catch {
        return null;
      }
    });
  }

  private getJsWorkspaceMap(allUnits: readonly ResolverUnitContext[]): ReadonlyMap<string, ResolverUnitContext> {
    return weakMemo(this.wsJsUnits, allUnits, () => {
      const map = new Map<string, ResolverUnitContext>();
      for (const u of allUnits) {
        if (u.ecosystem !== 'js-ts') continue;
        const name = memo(this.pkgNameCache, u.absRootPath, () => {
          try {
            const p = JSON.parse(fs.readFileSync(path.join(u.absRootPath, 'package.json'), 'utf8')) as { name?: unknown };
            return typeof p.name === 'string' && p.name ? p.name : null;
          } catch { return null; }
        });
        if (name && !map.has(name)) map.set(name, u);
      }
      return map;
    });
  }

  private getGoModules(unitRoot: string, allUnits?: readonly ResolverUnitContext[]): readonly GoModuleEntry[] {
    if (allUnits?.length) {
      return weakMemo(this.wsGoMods, allUnits, () => {
        const entries: GoModuleEntry[] = [];
        const seen = new Set<string>();
        for (const u of allUnits) {
          if (u.ecosystem !== 'go' || seen.has(u.absRootPath)) continue;
          seen.add(u.absRootPath);
          const modName = this.parseGoMod(u.absRootPath);
          if (modName) entries.push({ moduleName: modName, absRootPath: u.absRootPath });
        }
        return entries.sort((a, b) => b.moduleName.length - a.moduleName.length);
      });
    }
    const modName = this.parseGoMod(unitRoot);
    return modName ? [{ moduleName: modName, absRootPath: unitRoot }] : [];
  }

  private parseGoMod(dir: string): string | null {
    return memo(this.goModCache, dir, () => {
      try {
        return fs.readFileSync(path.join(dir, 'go.mod'), 'utf8').match(/^module\s+(\S+)/mu)?.[1] ?? null;
      } catch { return null; }
    });
  }

  private getRustWorkspaceCrates(allUnits: readonly ResolverUnitContext[]): ReadonlyMap<string, string> {
    return weakMemo(this.wsRustCrates, allUnits, () => {
      const crates = new Map<string, string>();
      for (const u of allUnits) {
        if (u.ecosystem !== 'rust') continue;
        for (const [name, dir] of this.getCargoInternalCrates(u.absRootPath)) {
          if (!crates.has(name)) crates.set(name, dir);
        }
      }
      return crates;
    });
  }

  private readCargoPkgName(dir: string): string | null {
    return memo(this.cargoPkgNameCache, dir, () => {
      try {
        let inPkg = false;
        for (const line of fs.readFileSync(path.join(dir, 'Cargo.toml'), 'utf8').split('\n')) {
          const t = line.trim();
          if (t === '[package]') { inPkg = true; continue; }
          if (t.startsWith('[')) { inPkg = false; continue; }
          if (inPkg) {
            const m = t.match(/^name\s*=\s*"([^"]+)"/u);
            if (m?.[1]) return m[1].replace(/-/gu, '_');
          }
        }
      } catch { /* absent */ }
      return null;
    });
  }

  private getCargoInternalCrates(dir: string): ReadonlyMap<string, string> {
    return memo(this.cargoInternalCache, dir, () => {
      const internal = new Map<string, string>();
      const own = this.readCargoPkgName(dir);
      if (own) internal.set(own, dir);
      try {
        let section = '';
        let inMembers = false;
        for (const line of fs.readFileSync(path.join(dir, 'Cargo.toml'), 'utf8').split('\n')) {
          const t = line.trim();
          if (t.startsWith('[')) { section = t; inMembers = false; continue; }
          if (section === '[dependencies]' || section === '[workspace.dependencies]') {
            const m = t.match(/^([A-Za-z0-9_-]+)\s*=/u);
            const p = t.match(/\bpath\s*=\s*"([^"]+)"/u);
            if (m?.[1] && p?.[1]) {
              const depDir = path.resolve(dir, p[1]);
              const key = m[1].replace(/-/gu, '_');
              internal.set(key, depDir);
              const depName = this.readCargoPkgName(depDir);
              if (depName) internal.set(depName, depDir);
            }
          } else if (section === '[workspace]') {
            if (/^members\s*=/u.test(t)) inMembers = true;
            if (inMembers) {
              for (const mm of t.matchAll(/"([^"]+)"/gu)) this.addCargoMember(dir, mm[1]!, internal);
              if (t.includes(']')) inMembers = false;
            }
          }
        }
      } catch { /* absent */ }
      return internal;
    });
  }

  private addCargoMember(wsDir: string, member: string, target: Map<string, string>): void {
    if (member.endsWith('/*') && !member.slice(0, -2).includes('*')) {
      try {
        const parent = path.resolve(wsDir, member.slice(0, -2));
        for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const crateDir = path.join(parent, entry.name);
          const name = this.readCargoPkgName(crateDir);
          if (name) target.set(name, crateDir);
        }
      } catch { /* absent */ }
      return;
    }
    if (member.includes('*') || member.includes('?') || member.includes('[')) return;
    const crateDir = path.resolve(wsDir, member);
    const name = this.readCargoPkgName(crateDir) ?? (member.split('/').pop() ?? member).replace(/-/gu, '_');
    target.set(name, crateDir);
  }

  // ─── Low-level probing ────────────────────────────────────────────────────

  private probeJsPath(base: string, raw: string, indexed?: ReadonlySet<string>): string | null {
    for (const ext of JS_EXTS) {
      if (this.fileExists(base + ext, indexed)) return base + ext;
    }
    for (const [jsExt, tsExt] of JS_TO_TS) {
      if (raw.endsWith(jsExt)) {
        const candidate = base.slice(0, -jsExt.length) + tsExt;
        if (this.fileExists(candidate, indexed)) return candidate;
      }
    }
    return null;
  }

  private tryPythonModule(base: string, indexed?: ReadonlySet<string>): string | null {
    for (const suffix of ['.py', '/__init__.py'] as const) {
      if (this.fileExists(base + suffix, indexed)) return base + suffix;
    }
    return null;
  }

  private findFirstGoFile(dir: string, indexed?: ReadonlySet<string>): string | null {
    if (indexed) {
      const dirMap = weakMemo(this.indexedGoDirs, indexed, () => {
        const built = new Map<string, string>();
        for (const f of indexed) {
          if (!f.endsWith('.go') || f.endsWith('_test.go')) continue;
          const d = path.dirname(f);
          const prev = built.get(d);
          if (prev === undefined || f < prev) built.set(d, f);
        }
        return built;
      });
      return dirMap.get(dir) ?? null;
    }
    try {
      for (const entry of fs.readdirSync(dir).sort()) {
        if (entry.endsWith('.go') && !entry.endsWith('_test.go')) {
          const full = path.join(dir, entry);
          if (this.fileExists(full)) return full;
        }
      }
    } catch { /* unreadable */ }
    return null;
  }

  private fileExists(p: string, indexed?: ReadonlySet<string>): boolean {
    if (indexed) return indexed.has(p);
    return memo(this.fileExistsCache, p, () => {
      try { return fs.statSync(p).isFile(); } catch { return false; }
    });
  }

  private dirExists(p: string): boolean {
    return memo(this.dirExistsCache, p, () => {
      try { return fs.statSync(p).isDirectory(); } catch { return false; }
    });
  }

  private markExternal(source: string): ResolvedImport {
    return { rawSource: source, isExternal: true, externalName: source };
  }
}

function matchTsPathRule(source: string, rule: TsPathRule): string | null {
  if (!rule.wildcard) return source === rule.prefix ? '' : null;
  return source.length >= rule.prefix.length + rule.suffix.length
    && source.startsWith(rule.prefix)
    && source.endsWith(rule.suffix)
    ? source.slice(rule.prefix.length, source.length - rule.suffix.length)
    : null;
}

function splitJsSpecifier(source: string): { pkgName: string; subpath: string } {
  if (source.startsWith('@')) {
    const parts = source.split('/');
    return { pkgName: parts.slice(0, 2).join('/'), subpath: parts.slice(2).join('/') };
  }
  const slash = source.indexOf('/');
  return slash === -1
    ? { pkgName: source, subpath: '' }
    : { pkgName: source.slice(0, slash), subpath: source.slice(slash + 1) };
}
