/**
 * @module discovery/walker
 *
 * Deterministic, zero-dependency workspace file walker.
 *
 * - Respects nested `.gitignore` files by default (opt-out via `respectGitignore: false`).
 * - Always excludes standard VCS/build directories (`.git`, `node_modules`, `.lore`, etc.).
 * - Canonicalizes symlinks and rejects links that escape `rootDir`.
 * - Produces canonical repo-relative POSIX paths sorted deterministically.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { detectLanguage } from './languages.js';

export interface DiscoveredFilePath {
  /** Canonical repo-relative POSIX path (e.g. `src/auth/verify.ts`). */
  path: string;
  /** Canonical absolute path on disk. */
  absolutePath: string;
  language: string;
  mtimeMs: number;
  sizeBytes: number;
}

export interface DiscoveredFile extends DiscoveredFilePath {
  hash: string;
  lineCount: number;
  source: string;
}

export interface WalkOptions {
  include?: readonly string[];
  exclude?: readonly string[];
  languages?: readonly string[];
  respectGitignore?: boolean;
  maxFileBytes?: number;
}

export interface WalkPathsResult {
  canonicalRoot: string;
  files: DiscoveredFilePath[];
  /** Returns true when a repo-relative POSIX path is excluded by ignored dirs, `.gitignore`, `exclude`, `include`, or `languages`. */
  isExcluded: (relPath: string) => boolean;
}

export interface WalkResult {
  canonicalRoot: string;
  files: DiscoveredFile[];
  /** Returns true when a repo-relative POSIX path is excluded by ignored dirs, `.gitignore`, `exclude`, `include`, or `languages`. */
  isExcluded: (relPath: string) => boolean;
}

export const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB

const ALWAYS_IGNORED_DIRS = new Set([
  '.git',
  '.lore',
  'node_modules',
  '.hg',
  '.svn',
  '__pycache__',
  '.venv',
  'venv',
  '.mypy_cache',
  '.pytest_cache',
  '.next',
  '.nuxt',
  '.turbo',
  'coverage',
]);

interface IgnoreRule {
  baseDir: string; // POSIX repo-relative dir where rule applies ('' for root)
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
  regex: RegExp;
}

/**
 * Walk `rootDir` and return lightweight metadata for all recognized source files
 * without reading full file bodies into memory, sorted deterministically by
 * repo-relative POSIX path.
 */
export function walkWorkspacePaths(rootDir: string, options: WalkOptions = {}): WalkPathsResult {
  const canonicalRoot = fs.realpathSync(resolve(rootDir));
  const respectGitignore = options.respectGitignore ?? true;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const callerRules: IgnoreRule[] = (options.exclude ?? [])
    .map((pattern) => compileIgnoreRule(pattern, ''))
    .filter((rule): rule is IgnoreRule => rule !== null);
  const includeMatchers: RegExp[] = (options.include ?? [])
    .map(compileIncludePattern)
    .filter((re): re is RegExp => re !== null);
  const normalizedLanguages = (options.languages ?? [])
    .map((lang) => lang.trim().toLowerCase())
    .filter(Boolean);
  const allowedLanguages = normalizedLanguages.length > 0 ? new Set(normalizedLanguages) : null;

  const visitedDirs = new Set<string>([canonicalRoot]);
  const seenFiles = new Set<string>();
  const rulesByDir = new Map<string, readonly IgnoreRule[]>();
  const files: DiscoveredFilePath[] = [];

  const walkDir = (absDir: string, relDir: string, inheritedRules: readonly IgnoreRule[]): void => {
    let rules = inheritedRules;
    if (respectGitignore) {
      const gitignorePath = join(absDir, '.gitignore');
      if (fs.existsSync(gitignorePath)) {
        const localRules = loadGitignoreRules(gitignorePath, relDir);
        if (localRules.length > 0) {
          rules = [...inheritedRules, ...localRules];
        }
      }
    }
    if (relDir === '' || rules !== inheritedRules) {
      rulesByDir.set(relDir, rules);
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      const absEntry = join(absDir, entry.name);
      const relEntry = relDir ? `${relDir}/${entry.name}` : entry.name;

      let realPath: string;
      let stat: fs.Stats;
      try {
        realPath = entry.isSymbolicLink() ? fs.realpathSync(absEntry) : absEntry;
        stat = fs.statSync(realPath);
      } catch {
        continue;
      }

      if (!isPathInside(canonicalRoot, realPath)) continue;

      if (stat.isDirectory()) {
        if (ALWAYS_IGNORED_DIRS.has(entry.name)) continue;
        if (isIgnored(relEntry, true, rules)) continue;
        if (visitedDirs.has(realPath)) continue;
        visitedDirs.add(realPath);
        walkDir(absEntry, relEntry, rules);
        continue;
      }

      if (!stat.isFile()) continue;
      if (isIgnored(relEntry, false, rules)) continue;

      const canonicalRel = toPosixRelative(canonicalRoot, realPath);
      if (!canonicalRel || seenFiles.has(canonicalRel)) continue;
      if (includeMatchers.length > 0 && !includeMatchers.some((re) => re.test(canonicalRel))) continue;

      const language = detectLanguage(canonicalRel);
      if (!language) continue;
      if (allowedLanguages && !allowedLanguages.has(language)) continue;
      if (stat.size > maxFileBytes) continue;

      seenFiles.add(canonicalRel);
      files.push({
        path: canonicalRel,
        absolutePath: realPath,
        language,
        mtimeMs: Math.trunc(stat.mtimeMs),
        sizeBytes: stat.size,
      });
    }
  };

  walkDir(canonicalRoot, '', callerRules);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const isExcluded = (relPath: string): boolean => {
    const segments = relPath.split('/').filter(Boolean);
    if (segments.length === 0) return true;
    let currentRules: readonly IgnoreRule[] = rulesByDir.get('') ?? callerRules;
    let prefix = '';
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      prefix = prefix ? `${prefix}/${seg}` : seg;
      const isDir = i < segments.length - 1;
      if (isDir) {
        if (ALWAYS_IGNORED_DIRS.has(seg)) return true;
        if (isIgnored(prefix, true, currentRules)) return true;
        const dirRules = rulesByDir.get(prefix);
        if (dirRules) currentRules = dirRules;
      } else {
        if (isIgnored(prefix, false, currentRules)) return true;
      }
    }
    if (includeMatchers.length > 0 && !includeMatchers.some((re) => re.test(relPath))) {
      return true;
    }
    if (allowedLanguages) {
      const lang = detectLanguage(relPath);
      if (!lang || !allowedLanguages.has(lang)) return true;
    }
    return false;
  };

  return { canonicalRoot, files, isExcluded };
}

/**
 * Read a single discovered file from disk, skipping unreadable, oversized, or
 * binary files, and compute its SHA-256 content hash and line count.
 */
export function readSourceSnapshot(
  file: DiscoveredFilePath,
  maxFileBytes: number = DEFAULT_MAX_FILE_BYTES,
): DiscoveredFile | null {
  let buf: Buffer;
  try {
    buf = fs.readFileSync(file.absolutePath);
  } catch {
    return null;
  }
  if (buf.byteLength > maxFileBytes || looksBinary(buf)) return null;

  const source = buf.toString('utf8');
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  const lineCount = countLines(source);

  return {
    path: file.path,
    absolutePath: file.absolutePath,
    language: file.language,
    hash,
    mtimeMs: file.mtimeMs,
    sizeBytes: buf.byteLength,
    lineCount,
    source,
  };
}

/**
 * Walk `rootDir` and return all recognized source files with content snapshots
 * and SHA-256 hashes, sorted deterministically by repo-relative POSIX path.
 */
export function walkWorkspace(rootDir: string, options: WalkOptions = {}): WalkResult {
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const { canonicalRoot, files: paths, isExcluded } = walkWorkspacePaths(rootDir, options);
  const files: DiscoveredFile[] = [];
  for (const file of paths) {
    const snap = readSourceSnapshot(file, maxFileBytes);
    if (snap) files.push(snap);
  }
  return { canonicalRoot, files, isExcluded };
}

export function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function toPosixRelative(root: string, absolutePath: string): string {
  const rel = relative(root, absolutePath);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return '';
  return rel.split(sep).join('/');
}

export function countLines(source: string): number {
  if (source.length === 0) return 0;
  let count = 1;
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) count++;
  }
  if (source.endsWith('\n')) count--;
  return count;
}

export function looksBinary(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function loadGitignoreRules(gitignorePath: string, baseDir: string): IgnoreRule[] {
  let content: string;
  try {
    content = fs.readFileSync(gitignorePath, 'utf8');
  } catch {
    return [];
  }
  const rules: IgnoreRule[] = [];
  for (const rawLine of content.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const rule = compileIgnoreRule(trimmed, baseDir);
    if (rule) rules.push(rule);
  }
  return rules;
}

function compileIgnoreRule(rawPattern: string, baseDir: string): IgnoreRule | null {
  let pattern = rawPattern.trim();
  if (!pattern || pattern.startsWith('#')) return null;

  let negated = false;
  if (pattern.startsWith('!')) {
    negated = true;
    pattern = pattern.slice(1);
  } else if (pattern.startsWith('\\#') || pattern.startsWith('\\!')) {
    pattern = pattern.slice(1);
  }
  if (!pattern) return null;

  let dirOnly = false;
  if (pattern.endsWith('/')) {
    dirOnly = true;
    pattern = pattern.slice(0, -1);
  } else if (pattern.endsWith('/**')) {
    // Allow pruning the directory itself (e.g. `**/generated/**` skips walking `generated/`).
    dirOnly = true;
    pattern = pattern.slice(0, -3);
  }
  if (!pattern) return null;

  const hasLeadingSlash = pattern.startsWith('/');
  if (hasLeadingSlash) pattern = pattern.slice(1);
  const anchored = hasLeadingSlash || pattern.includes('/');

  const regex = globToRegExp(pattern, anchored);
  return { baseDir, negated, dirOnly, anchored, regex };
}

function compileIncludePattern(rawPattern: string): RegExp | null {
  let pattern = rawPattern.trim();
  if (!pattern) return null;
  if (pattern.startsWith('./')) pattern = pattern.slice(2);
  const hasLeadingSlash = pattern.startsWith('/');
  if (hasLeadingSlash) pattern = pattern.slice(1);
  const hasTrailingSlash = pattern.endsWith('/');
  if (hasTrailingSlash) pattern = pattern.slice(0, -1);
  if (!pattern) return null;
  const anchored = hasLeadingSlash || hasTrailingSlash || pattern.includes('/');
  return globToRegExp(pattern, anchored);
}

function globToRegExp(pattern: string, anchored: boolean): RegExp {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '\\' && i + 1 < pattern.length) {
      const next = pattern[++i]!;
      out += '.+^${}()|[]\\*?'.includes(next) ? `\\${next}` : next;
    } else if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '[') {
      const close = findCharClassEnd(pattern, i);
      if (close > i) {
        let inner = pattern.slice(i + 1, close);
        if (inner.startsWith('!')) inner = `^${inner.slice(1)}`;
        out += `[${inner}]`;
        i = close;
      } else {
        out += '\\[';
      }
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  const prefix = anchored ? '^' : '(?:^|/)';
  return new RegExp(`${prefix}${out}(?:$|/)`, 'u');
}

function findCharClassEnd(pattern: string, openIdx: number): number {
  let i = openIdx + 1;
  if (i < pattern.length && (pattern[i] === '!' || pattern[i] === '^')) i++;
  if (i < pattern.length && pattern[i] === ']') i++;
  while (i < pattern.length) {
    if (pattern[i] === '\\') { i += 2; continue; }
    if (pattern[i] === ']') return i;
    i++;
  }
  return -1;
}

function isIgnored(relPath: string, isDir: boolean, rules: readonly IgnoreRule[]): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    let target = relPath;
    if (rule.baseDir) {
      if (relPath === rule.baseDir) continue;
      if (!relPath.startsWith(`${rule.baseDir}/`)) continue;
      target = relPath.slice(rule.baseDir.length + 1);
    }
    if (rule.regex.test(target)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}
