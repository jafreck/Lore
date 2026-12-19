/**
 * @module queries/blame
 *
 * Query operation: line-level git blame, line-range history, and ownership metadata.
 */

import type { Database } from '../db/read-only.js';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { BlameArgs } from './types.js';
import {
  enrichCommitsWithContext,
  getCommitBySha,
  type CommitWithFiles,
} from '../db/queries/commits.js';
import { listFilesByPathPrefix } from '../db/queries/files.js';
import type { SymbolRangeMatch } from '../db/queries/symbols.js';
import {
  clearGitRootCache,
  computeChurnForScope,
  computeRiskSignals,
  expandRenamePathVariants,
  normalizePathForMatch,
  pathMatchesScope,
  resolveGitPath,
  runBlamePorcelain,
  runHistoryLog,
  sortedCommits,
  type BlameHistoryEntry,
  type BlameLine,
  type BlameRiskSignals,
} from '../git/blame.js';
import {
  getIndexRootDir, isAbsoluteLikePath, resolveIndexedFile, resolveSymbolRangeAnchor,
  toIndexedPathPrefix, toRepoRelativePath,
} from '../paths.js';
import { repoPath } from '../services/keys.js';

export {
  clearGitRootCache,
  computeChurnForScope,
  computeRiskSignals,
  expandRenamePathVariants,
  normalizePathForMatch,
  pathMatchesScope,
  sortedCommits,
  type BlameHistoryEntry,
  type BlameLine,
  type BlameRiskSignals,
};

// ─── Types ────────────────────────────────────────────────────────────────────

export type BlameMode = NonNullable<BlameArgs['mode']>;

export type { BlameArgs } from './types.js';

export interface BlameQueryOptions { checkoutRoot?: string }

export interface ResolvedBlameSymbol {
  name: string;
  kind: string;
  path: string;
  branch: string;
  start_line: number;
  end_line: number;
}

export interface BlameResult {
  path: string;
  ref: string;
  start_line: number;
  end_line: number;
  lines: BlameLine[];
  commits?: CommitWithFiles[];
  risk?: BlameRiskSignals;
  resolved_symbol?: ResolvedBlameSymbol;
}

export interface BlameHistoryResult {
  mode: 'history';
  path: string;
  ref: string;
  start_line: number;
  end_line: number;
  count: number;
  history: BlameHistoryEntry[];
  commits: CommitWithFiles[];
  risk: BlameRiskSignals;
  resolved_symbol?: ResolvedBlameSymbol;
}

export interface OwnershipAuthor {
  author: string;
  author_email: string;
  lines: number;
  share: number;
  commit_count: number;
}

export interface BlameOwnershipResult {
  mode: 'ownership';
  scope: 'file' | 'directory';
  path: string;
  ref: string;
  files_analyzed: number;
  start_line?: number;
  end_line?: number;
  total_lines: number;
  ownership: OwnershipAuthor[];
  commits: CommitWithFiles[];
  risk: BlameRiskSignals;
  resolved_symbol?: ResolvedBlameSymbol;
}

interface ResolvedFileTarget {
  path: string;
  branch?: string;
  ref: string;
  start_line?: number;
  end_line?: number;
  symbol?: SymbolRangeMatch;
}

function checkoutPath(
  db: Database.Database,
  persistedPath: string,
  checkoutRoot: string | undefined,
  branch?: string,
): string {
  if (!checkoutRoot) return persistedPath;
  const checkout = realpathSync(checkoutRoot);
  const recorded = getIndexRootDir(db, branch, { fallbackToGlobal: false });
  if (!isAbsoluteLikePath(persistedPath)) {
    return resolve(checkout, repoPath(checkout, toRepoRelativePath(persistedPath)));
  }
  if (recorded) {
    const relativePath = toRepoRelativePath(persistedPath, recorded);
    if (!isAbsoluteLikePath(relativePath)) {
      return resolve(checkout, repoPath(checkout, relativePath));
    }
  }

  const direct = relative(checkout, persistedPath);
  if (isAbsolute(persistedPath) && !isAbsolute(direct) && direct !== '..' && !direct.startsWith(`..${sep}`)) {
    return resolve(checkout, repoPath(checkout, persistedPath));
  }
  if (recorded) throw new Error(`Indexed path is outside the recorded root or checkout: ${persistedPath}`);

  const components = persistedPath.replace(/\\/gu, '/').split('/').filter(Boolean);
  for (let index = 0; index < components.length; index++) {
    const suffix = components.slice(index).join('/');
    const candidate = resolve(checkout, suffix);
    try { lstatSync(candidate); } catch { continue; }
    const contained = resolve(checkout, repoPath(checkout, candidate));
    if (existsSync(contained)) return contained;
  }
  throw new Error(`Cannot locate indexed path in checkout ${checkout}: ${persistedPath}`);
}

// ─── Target & commit context resolution ───────────────────────────────────────

function resolveRange(args: BlameArgs): { start: number; end: number } | undefined {
  if (args.line != null) {
    const line = Math.max(1, Math.floor(args.line));
    return { start: line, end: line };
  }

  if (args.start_line != null || args.end_line != null) {
    const start = Math.max(1, Math.floor(args.start_line ?? args.end_line ?? 1));
    const end = Math.max(start, Math.floor(args.end_line ?? start));
    return { start, end };
  }

  return undefined;
}

function ensureRange(args: BlameArgs, symbol?: SymbolRangeMatch): { start: number; end: number } {
  const range = resolveRange(args);
  if (range) return range;
  if (symbol) return { start: symbol.start_line, end: symbol.end_line };
  throw new Error('Provide either `line`, `start_line`/`end_line`, or `symbol`.');
}

function normalizeRef(ref?: string): string {
  const trimmed = ref?.trim();
  if (trimmed && trimmed.startsWith('-')) {
    throw new Error(`Invalid git ref: "${trimmed}" — refs cannot start with '-'`);
  }
  return trimmed ? trimmed : 'HEAD';
}

function toResolvedSymbol(symbol: SymbolRangeMatch | undefined): ResolvedBlameSymbol | undefined {
  if (!symbol) return undefined;
  return {
    name: symbol.symbol_name,
    kind: symbol.symbol_kind,
    path: symbol.file_path,
    branch: symbol.branch,
    start_line: symbol.start_line,
    end_line: symbol.end_line,
  };
}

function resolveFileTarget(
  db: Database.Database,
  args: BlameArgs,
  options: { requireRange: boolean },
): ResolvedFileTarget {
  const pathFromArgs = args.path?.trim();
  const branchFromArgs = args.branch?.trim();
  const symbolName = args.symbol?.trim();
  const resolvedInputFile = pathFromArgs
    ? resolveIndexedFile(db, pathFromArgs, branchFromArgs)
    : undefined;
  const canonicalArgPath = resolvedInputFile?.path ?? pathFromArgs;

  let symbolMatch: SymbolRangeMatch | undefined;
  if (symbolName) {
    const symbolResolution = resolveSymbolRangeAnchor(db, { name: symbolName,
      path: canonicalArgPath,
      branch: branchFromArgs,
    });

    if (symbolResolution.outcome === 'missing') {
      throw new Error(`Symbol not found in index: ${symbolName}`);
    }
    if (symbolResolution.outcome === 'ambiguous') {
      const preview = symbolResolution.candidates
        .slice(0, 5)
        .map((candidate) => `${candidate.file_path}:${candidate.start_line}-${candidate.end_line}@${candidate.branch}`)
        .join(', ');
      throw new Error(`Symbol is ambiguous: ${symbolName}. Candidates: ${preview}`);
    }
    symbolMatch = symbolResolution.match;
  }

  const resolvedPath = canonicalArgPath ?? symbolMatch?.file_path;
  if (!resolvedPath) {
    throw new Error('`path` is required when `symbol` is not provided.');
  }

  const resolvedBranch = branchFromArgs ?? symbolMatch?.branch;
  const fileRow = resolvedInputFile ?? resolveIndexedFile(db, resolvedPath, resolvedBranch);
  if (!fileRow) {
    throw new Error(`File not found in index: ${pathFromArgs ?? resolvedPath}`);
  }

  const resolvedRange = options.requireRange
    ? ensureRange(args, symbolMatch)
    : resolveRange(args) ?? (symbolMatch ? { start: symbolMatch.start_line, end: symbolMatch.end_line } : undefined);

  return {
    path: fileRow.path,
    branch: resolvedBranch ?? fileRow.branch,
    ref: normalizeRef(args.ref),
    start_line: resolvedRange?.start,
    end_line: resolvedRange?.end,
    symbol: symbolMatch,
  };
}

export function buildCommitContextMap(
  db: Database.Database,
  shas: string[],
): Map<string, CommitWithFiles> {
  const uniqueShas = Array.from(new Set(shas));
  if (uniqueShas.length === 0) return new Map();

  const commitRows = uniqueShas
    .map((sha) => getCommitBySha(db, sha))
    .filter((row): row is NonNullable<typeof row> => row != null);

  if (commitRows.length === 0) return new Map();

  const enriched = enrichCommitsWithContext(db, commitRows);
  return new Map(enriched.map((commit) => [commit.sha, commit]));
}

// ─── Mode handlers ────────────────────────────────────────────────────────────

async function handleBlameMode(db: Database.Database, args: BlameArgs, checkoutRoot?: string): Promise<BlameResult> {
  const target = resolveFileTarget(db, args, { requireRange: true });
  const { start_line, end_line } = target;
  if (start_line == null || end_line == null) {
    throw new Error('Failed to resolve blame line range.');
  }

  const { repoRoot, relPath } = await resolveGitPath(checkoutPath(db, target.path, checkoutRoot, target.branch), checkoutRoot);
  const parsed = await runBlamePorcelain(repoRoot, relPath, target.ref, start_line, end_line);
  const commitMap = buildCommitContextMap(
    db,
    parsed.map((line) => line.commit_sha),
  );
  const commits = sortedCommits(commitMap);
  const churn = computeChurnForScope(commits, target.path, false);
  const risk = computeRiskSignals(
    parsed.map((line) => line.timestamp).filter((ts) => ts > 0),
    parsed.map((line) => `${line.author}|${line.author_email}`),
    churn,
  );

  return {
    path: target.path,
    ref: target.ref,
    start_line,
    end_line,
    lines: parsed,
    commits,
    risk,
    resolved_symbol: toResolvedSymbol(target.symbol),
  };
}

async function handleHistoryMode(db: Database.Database, args: BlameArgs, checkoutRoot?: string): Promise<BlameHistoryResult> {
  const target = resolveFileTarget(db, args, { requireRange: true });
  const { start_line, end_line } = target;
  if (start_line == null || end_line == null) {
    throw new Error('Failed to resolve history line range.');
  }

  const { repoRoot, relPath } = await resolveGitPath(checkoutPath(db, target.path, checkoutRoot, target.branch), checkoutRoot);
  const history = await runHistoryLog(repoRoot, relPath, target.ref, start_line, end_line);
  const commitMap = buildCommitContextMap(
    db,
    history.map((entry) => entry.commit_sha),
  );
  const commits = sortedCommits(commitMap);
  const churn = computeChurnForScope(commits, target.path, false);
  const risk = computeRiskSignals(
    history.map((entry) => entry.timestamp).filter((ts) => ts > 0),
    history.map((entry) => `${entry.author}|${entry.author_email}`),
    churn,
  );
  const enrichedHistory = history.map((entry) => ({
    ...entry,
    commit_context: commitMap.get(entry.commit_sha),
  }));

  return {
    mode: 'history',
    path: target.path,
    ref: target.ref,
    start_line,
    end_line,
    count: enrichedHistory.length,
    history: enrichedHistory,
    commits,
    risk,
    resolved_symbol: toResolvedSymbol(target.symbol),
  };
}

async function handleOwnershipMode(
  db: Database.Database,
  args: BlameArgs,
  checkoutRoot?: string,
): Promise<BlameOwnershipResult> {
  const branch = args.branch?.trim();
  const scopeFromArgs = args.scope;
  const explicitRange = resolveRange(args);
  const hasSymbol = (args.symbol?.trim() ?? '').length > 0;

  let scope: 'file' | 'directory' = 'file';
  let targetPath = '';
  let ref = normalizeRef(args.ref);
  let startLine: number | undefined;
  let endLine: number | undefined;
  let resolvedSymbol: ResolvedBlameSymbol | undefined;
  let files: Array<{ path: string; branch?: string }> = [];

  if (hasSymbol || explicitRange) {
    const target = resolveFileTarget(db, args, { requireRange: false });
    scope = 'file';
    targetPath = target.path;
    ref = target.ref;
    startLine = target.start_line;
    endLine = target.end_line;
    resolvedSymbol = toResolvedSymbol(target.symbol);
    files = [{ path: target.path, branch: target.branch }];
  } else {
    const path = args.path?.trim();
    if (!path) {
      throw new Error('`path` is required for ownership mode.');
    }
    const fileRow = resolveIndexedFile(db, path, branch);
    if (fileRow && scopeFromArgs !== 'directory') {
      scope = 'file';
      targetPath = fileRow.path;
      files = [{ path: fileRow.path, branch: fileRow.branch }];
    } else {
      scope = 'directory';
      if (scopeFromArgs === 'file') {
        throw new Error(`File not found in index: ${path}`);
      }
      const resolvedPrefix = toIndexedPathPrefix(db, path, branch) ?? path;
      const directoryFiles = listFilesByPathPrefix(db, resolvedPrefix, branch, 10_000)
        .map((file) => ({ path: file.path, branch: file.branch }));
      if (directoryFiles.length === 0) {
        throw new Error(`No indexed files found for directory scope: ${path}`);
      }
      targetPath = resolvedPrefix;
      files = directoryFiles;
    }
  }

  if (scope === 'directory' && (startLine != null || endLine != null)) {
    throw new Error('Line ranges are only supported for file ownership scope.');
  }

  const ownershipMap = new Map<string, { author: string; author_email: string; lines: number; commits: Set<string> }>();
  const allTimestamps: number[] = [];
  const allAuthors: string[] = [];
  const commitShas = new Set<string>();

  for (const file of files) {
    const { repoRoot, relPath } = await resolveGitPath(checkoutPath(db, file.path, checkoutRoot, file.branch), checkoutRoot);
    const lines = await runBlamePorcelain(repoRoot, relPath, ref, startLine, endLine);
    for (const line of lines) {
      const key = `${line.author}\u0000${line.author_email}`;
      const current = ownershipMap.get(key) ?? {
        author: line.author,
        author_email: line.author_email,
        lines: 0,
        commits: new Set<string>(),
      };
      current.lines += 1;
      current.commits.add(line.commit_sha);
      ownershipMap.set(key, current);
      commitShas.add(line.commit_sha);
      allAuthors.push(`${line.author}|${line.author_email}`);
      if (line.timestamp > 0) {
        allTimestamps.push(line.timestamp);
      }
    }
  }

  const commitMap = buildCommitContextMap(db, Array.from(commitShas));
  const commits = sortedCommits(commitMap);
  const churn = computeChurnForScope(commits, targetPath, scope === 'directory');
  const risk = computeRiskSignals(allTimestamps, allAuthors, churn);

  const totalLines = Array.from(ownershipMap.values()).reduce((sum, entry) => sum + entry.lines, 0);
  const ownership = Array.from(ownershipMap.values())
    .map((entry) => ({
      author: entry.author,
      author_email: entry.author_email,
      lines: entry.lines,
      share: totalLines > 0 ? entry.lines / totalLines : 0,
      commit_count: entry.commits.size,
    }))
    .sort((a, b) => {
      if (b.lines !== a.lines) return b.lines - a.lines;
      return a.author.localeCompare(b.author);
    });

  return {
    mode: 'ownership',
    scope,
    path: targetPath,
    ref,
    files_analyzed: files.length,
    start_line: startLine,
    end_line: endLine,
    total_lines: totalLines,
    ownership,
    commits,
    risk,
    resolved_symbol: resolvedSymbol,
  };
}

/** Execute lore_blame mode routing against the indexed repository metadata. */
export async function getBlame(
  db: Database.Database,
  args: BlameArgs,
  options: BlameQueryOptions = {},
): Promise<BlameResult | BlameHistoryResult | BlameOwnershipResult> {
  const mode = args.mode ?? 'blame';
  if (mode === 'history') {
    return handleHistoryMode(db, args, options.checkoutRoot);
  }
  if (mode === 'ownership') {
    return handleOwnershipMode(db, args, options.checkoutRoot);
  }
  return handleBlameMode(db, args, options.checkoutRoot);
}
