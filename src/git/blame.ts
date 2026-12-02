/**
 * @module git/blame
 *
 * Git blame/log-L porcelain execution and churn/risk scoring helpers.
 */

import { execFile as execFileCb, spawn } from 'node:child_process';
import { dirname, relative } from 'node:path';
import type { CommitWithFiles } from '../server/tools/history.js';

const GIT_BLAME_TIMEOUT_MS = 30_000;

const gitRootCache = new Map<string, string>();

/** Clear the cached git root lookups. Exposed for testing. */
export function clearGitRootCache(): void {
  gitRootCache.clear();
}

export interface BlameLine {
  line: number;
  commit_sha: string;
  author: string;
  author_email: string;
  timestamp: number;
  summary: string;
  text: string;
}

export interface BlameRiskSignals {
  recency: {
    latest_timestamp: number | null;
    days_since_latest: number | null;
    level: 'low' | 'medium' | 'high' | 'unknown';
  };
  author_dispersion: {
    distinct_authors: number;
    sample_size: number;
    ratio: number;
    level: 'low' | 'medium' | 'high' | 'unknown';
  };
  churn: {
    total_churn: number;
    commit_count: number;
    average_churn_per_commit: number;
    level: 'low' | 'medium' | 'high' | 'unknown';
  };
  overall: 'low' | 'medium' | 'high' | 'unknown';
}

export interface BlameHistoryEntry {
  commit_sha: string;
  author: string;
  author_email: string;
  timestamp: number;
  summary: string;
  patch: string;
  commit_context?: CommitWithFiles;
}

export interface GitPath {
  repoRoot: string;
  relPath: string;
}

interface BlameMeta {
  author?: string;
  author_email?: string;
  timestamp?: number;
  summary?: string;
}

function execFileAsync(
  cmd: string,
  args: string[],
  opts: { encoding: BufferEncoding },
): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    execFileCb(cmd, args, opts, (err, stdout) => {
      if (err) reject(err);
      else resolve({ stdout: String(stdout) });
    });
  });
}

export async function resolveGitPath(filePath: string): Promise<GitPath> {
  const dir = dirname(filePath);
  const cached = gitRootCache.get(dir);
  let repoRoot = '';
  if (cached) {
    repoRoot = cached;
  } else {
    try {
      const { stdout } = await execFileAsync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
        encoding: 'utf8',
      });
      repoRoot = stdout.trim();
    } catch {
      throw new Error(`Unable to resolve git repository root for path: ${filePath}`);
    }
    gitRootCache.set(dir, repoRoot);
  }

  const relPath = relative(repoRoot, filePath);
  if (relPath.startsWith('..')) {
    throw new Error(`Path is outside git repository root: ${filePath}`);
  }
  return { repoRoot, relPath };
}

export function runBlamePorcelain(
  repoRoot: string,
  relPath: string,
  ref: string,
  start?: number,
  end?: number,
): Promise<BlameLine[]> {
  const blameArgs = ['-C', repoRoot, 'blame', '--line-porcelain'];
  if (start != null && end != null) {
    blameArgs.push('-L', `${start},${end}`);
  }
  blameArgs.push(ref, '--', relPath);

  return new Promise((resolve, reject) => {
    const child = spawn('git', blameArgs);
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`git blame timed out after ${GIT_BLAME_TIMEOUT_MS}ms for ${relPath}`));
    }, GIT_BLAME_TIMEOUT_MS);
    const results: BlameLine[] = [];
    const metaBySha = new Map<string, BlameMeta>();
    let currentSha = '';
    let currentFinalLine = 0;
    let remainingSourceLines = 0;
    let buffer = '';
    let stderrBuf = '';

    function processLine(rawLine: string): void {
      const headerMatch = rawLine.match(/^([^\s]+)\s+\d+\s+(\d+)\s+(\d+)$/);
      if (headerMatch) {
        currentSha = headerMatch[1] ?? '';
        currentFinalLine = parseInt(headerMatch[2] ?? '0', 10);
        remainingSourceLines = parseInt(headerMatch[3] ?? '0', 10);
        if (!metaBySha.has(currentSha)) metaBySha.set(currentSha, {});
        return;
      }

      if (!currentSha) return;

      const meta = metaBySha.get(currentSha) ?? {};

      if (rawLine.startsWith('author ')) {
        meta.author = rawLine.slice('author '.length);
        metaBySha.set(currentSha, meta);
        return;
      }

      if (rawLine.startsWith('author-mail ')) {
        meta.author_email = rawLine.slice('author-mail '.length).replace(/^<|>$/g, '');
        metaBySha.set(currentSha, meta);
        return;
      }

      if (rawLine.startsWith('author-time ')) {
        const ts = parseInt(rawLine.slice('author-time '.length), 10);
        if (Number.isFinite(ts)) meta.timestamp = ts;
        metaBySha.set(currentSha, meta);
        return;
      }

      if (rawLine.startsWith('summary ')) {
        meta.summary = rawLine.slice('summary '.length);
        metaBySha.set(currentSha, meta);
        return;
      }

      if (rawLine.startsWith('\t') && remainingSourceLines > 0) {
        results.push({
          line: currentFinalLine,
          commit_sha: currentSha,
          author: meta.author ?? 'unknown',
          author_email: meta.author_email ?? '',
          timestamp: meta.timestamp ?? 0,
          summary: meta.summary ?? '',
          text: rawLine.slice(1),
        });
        currentFinalLine += 1;
        remainingSourceLines -= 1;
      }
    }

    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) processLine(line);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const detail = stderrBuf.trim() ? `: ${stderrBuf.trim()}` : '';
        if (start != null && end != null) {
          reject(new Error(`git blame failed for ${relPath}:${start}-${end} at ref ${ref}${detail}.`));
        } else {
          reject(new Error(`git blame failed for ${relPath} at ref ${ref}${detail}.`));
        }
        return;
      }
      if (buffer) processLine(buffer);
      resolve(results);
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

export async function runHistoryLog(
  repoRoot: string,
  relPath: string,
  ref: string,
  start: number,
  end: number,
): Promise<BlameHistoryEntry[]> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', [
      '-C',
      repoRoot,
      'log',
      '--format=%H%x1f%an%x1f%ae%x1f%at%x1f%s',
      '-L',
      `${start},${end}:${relPath}`,
      ref,
    ]);
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`git log -L timed out after ${GIT_BLAME_TIMEOUT_MS}ms for ${relPath}`));
    }, GIT_BLAME_TIMEOUT_MS);
    const entries: BlameHistoryEntry[] = [];
    let current: BlameHistoryEntry | undefined;
    let patchLines: string[] = [];
    let buffer = '';
    let stderrBuf = '';

    function processLine(rawLine: string): void {
      const parts = rawLine.split('\u001f');
      const looksLikeHeader =
        parts.length === 5 &&
        /^[0-9a-f]{7,40}$/i.test(parts[0] ?? '') &&
        Number.isFinite(Number(parts[3]));

      if (looksLikeHeader) {
        if (current) {
          current.patch = patchLines.join('\n').trim();
          entries.push(current);
        }
        current = {
          commit_sha: parts[0] ?? '',
          author: parts[1] ?? '',
          author_email: parts[2] ?? '',
          timestamp: Number(parts[3] ?? 0),
          summary: parts[4] ?? '',
          patch: '',
        };
        patchLines = [];
        return;
      }

      if (current) {
        patchLines.push(rawLine);
      }
    }

    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) processLine(line);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const detail = stderrBuf.trim() ? `: ${stderrBuf.trim()}` : '';
        reject(new Error(`git log -L failed for ${relPath}:${start}-${end} at ref ${ref}${detail}.`));
        return;
      }
      if (buffer) processLine(buffer);
      if (current) {
        current.patch = patchLines.join('\n').trim();
        entries.push(current);
      }
      resolve(entries);
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

export function expandRenamePathVariants(path: string): string[] {
  if (!path.includes('=>')) return [path];

  const braceMatch = path.match(/^(.*)\{([^{}]+)\s=>\s([^{}]+)\}(.*)$/);
  if (braceMatch) {
    const [, prefix, oldSegment, newSegment, suffix] = braceMatch;
    if (prefix != null && oldSegment != null && newSegment != null && suffix != null) {
      return [`${prefix}${oldSegment}${suffix}`, `${prefix}${newSegment}${suffix}`];
    }
  }

  const split = path.split(/\s=>\s/, 2);
  if (split.length === 2 && split[0] && split[1]) {
    return [split[0].trim(), split[1].trim()];
  }

  return [path];
}

export function normalizePathForMatch(path: string): string {
  const unixLike = path.replaceAll('\\', '/');
  const strippedLeading = unixLike.replace(/^\/+/, '');
  const strippedTrailing = strippedLeading.replace(/\/+$/, '');
  return strippedTrailing;
}

export function pathMatchesScope(filePath: string, scopePath: string, directoryScope: boolean): boolean {
  const scope = normalizePathForMatch(scopePath);
  if (!scope) return false;
  for (const variant of expandRenamePathVariants(filePath)) {
    const file = normalizePathForMatch(variant);
    if (!file) continue;
    if (directoryScope) {
      if (
        file === scope ||
        file.startsWith(`${scope}/`) ||
        file.includes(`/${scope}/`) ||
        file.endsWith(`/${scope}`)
      ) {
        return true;
      }
      continue;
    }
    if (file === scope || file.endsWith(`/${scope}`) || scope.endsWith(`/${file}`)) return true;
  }
  return false;
}

export function computeChurnForScope(
  commits: CommitWithFiles[],
  scopePath: string,
  directoryScope: boolean,
): { totalChurn: number; commitCount: number } {
  let totalChurn = 0;
  let commitCount = 0;
  for (const commit of commits) {
    const files = commit.files ?? [];
    let matched = false;
    let commitChurn = 0;
    for (const file of files) {
      if (!pathMatchesScope(file.file_path, scopePath, directoryScope)) continue;
      matched = true;
      const insertions = Math.max(0, file.insertions ?? 0);
      const deletions = Math.max(0, file.deletions ?? 0);
      commitChurn += insertions + deletions;
    }
    if (matched) {
      commitCount += 1;
      totalChurn += commitChurn;
    }
  }
  return { totalChurn, commitCount };
}

export function computeRiskSignals(
  timestamps: number[],
  authors: string[],
  churn: { totalChurn: number; commitCount: number },
): BlameRiskSignals {
  const latestTs = timestamps.length > 0 ? Math.max(...timestamps) : null;
  const now = Math.floor(Date.now() / 1000);
  const recencyDays = latestTs == null ? null : Math.max(0, Math.floor((now - latestTs) / 86_400));
  const recencyLevel: BlameRiskSignals['recency']['level'] =
    recencyDays == null ? 'unknown' : recencyDays <= 14 ? 'high' : recencyDays <= 60 ? 'medium' : 'low';

  const distinctAuthors = new Set(authors.filter((author) => author.trim().length > 0)).size;
  const sampleSize = authors.length;
  const ratio = sampleSize > 0 ? distinctAuthors / sampleSize : 0;
  const authorLevel: BlameRiskSignals['author_dispersion']['level'] =
    sampleSize === 0
      ? 'unknown'
      : distinctAuthors >= 5 || ratio >= 0.6
        ? 'high'
        : distinctAuthors >= 3 || ratio >= 0.35
          ? 'medium'
          : 'low';

  const averageChurn = churn.commitCount > 0 ? churn.totalChurn / churn.commitCount : 0;
  const churnLevel: BlameRiskSignals['churn']['level'] =
    churn.commitCount === 0
      ? 'unknown'
      : churn.totalChurn >= 500 || averageChurn >= 120
        ? 'high'
        : churn.totalChurn >= 150 || averageChurn >= 40
          ? 'medium'
          : 'low';

  const rank: Record<BlameRiskSignals['overall'], number> = {
    unknown: 0,
    low: 1,
    medium: 2,
    high: 3,
  };
  const overall =
    rank[recencyLevel] >= rank[authorLevel] && rank[recencyLevel] >= rank[churnLevel]
      ? recencyLevel
      : rank[authorLevel] >= rank[churnLevel]
        ? authorLevel
        : churnLevel;

  return {
    recency: {
      latest_timestamp: latestTs,
      days_since_latest: recencyDays,
      level: recencyLevel,
    },
    author_dispersion: {
      distinct_authors: distinctAuthors,
      sample_size: sampleSize,
      ratio,
      level: authorLevel,
    },
    churn: {
      total_churn: churn.totalChurn,
      commit_count: churn.commitCount,
      average_churn_per_commit: averageChurn,
      level: churnLevel,
    },
    overall,
  };
}

export function sortedCommits(commitMap: Map<string, CommitWithFiles>): CommitWithFiles[] {
  return Array.from(commitMap.values()).sort((a, b) => {
    if (b.timestamp !== a.timestamp) return b.timestamp - a.timestamp;
    return a.sha.localeCompare(b.sha);
  });
}
