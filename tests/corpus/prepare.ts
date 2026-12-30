import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { resolveExecutable } from '../../src/index.js';
import type { CorpusPrepareStep, CorpusRepoSpec, CorpusRepoTelemetry, CorpusReport } from './types.js';

const DEFAULT_GIT_TIMEOUT_MS = 300_000;
const DEFAULT_PREPARE_TIMEOUT_MS = 300_000;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;

export interface EnsureCorpusRepoOptions {
  /** Override `LORE_CORPUS_SKIP_CLONE` env check (if true, never clone/fetch). */
  skipClone?: boolean;
}

/**
 * Resolve the corpus cache directory from `LORE_CORPUS_DIR` or default to
 * `<repoRoot>/.integration-repos`.
 */
export function resolveCorpusDir(repoRoot: string): string {
  const configured = process.env.LORE_CORPUS_DIR?.trim();
  if (configured) {
    return resolve(configured);
  }
  return join(repoRoot, '.integration-repos');
}

function isSkipCloneEnabled(options: EnsureCorpusRepoOptions): boolean {
  if (options.skipClone !== undefined) return options.skipClone;
  const raw = process.env.LORE_CORPUS_SKIP_CLONE?.trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

function readGitHead(repoDir: string): string | null {
  if (!fs.existsSync(join(repoDir, '.git'))) return null;
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    }).trim();
  } catch {
    return null;
  }
}

function runCommand(
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  label: string,
): void {
  const resolved = resolveExecutable(command) ?? command;
  const isWinBatch = process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(resolved);
  try {
    execFileSync(resolved, [...args], {
      cwd,
      timeout: timeoutMs,
      maxBuffer: MAX_BUFFER_BYTES,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(isWinBatch ? { shell: true } : {}),
    });
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stdout?: Buffer | string; stderr?: Buffer | string };
    const stderr = err.stderr ? String(err.stderr).trim() : '';
    const stdout = err.stdout ? String(err.stdout).trim() : '';
    const detail = [stderr, stdout].filter(Boolean).join('\n').slice(0, 2000);
    throw new Error(
      `${label} failed (${command} ${args.join(' ')} in ${cwd}): ${err.message}${detail ? `\n${detail}` : ''}`,
    );
  }
}

function hasRemoteOrigin(repoDir: string): boolean {
  try {
    execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd: repoDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
    });
    return true;
  } catch {
    return false;
  }
}

function runPrepareStep(spec: CorpusRepoSpec, repoDir: string, step: CorpusPrepareStep): void {
  if (step.checkFile) {
    const checkPath = join(repoDir, step.checkFile);
    if (fs.existsSync(checkPath)) {
      return;
    }
  }
  const stepCwd = step.cwd ? join(repoDir, step.cwd) : repoDir;
  runCommand(
    step.command,
    step.args,
    stepCwd,
    step.timeoutMs ?? DEFAULT_PREPARE_TIMEOUT_MS,
    `Corpus prepare step for "${spec.id}"`,
  );
}

/**
 * Ensure the commit-pinned corpus repository `<corpusDir>/<spec.id>` exists at
 * `spec.rev` and that all idempotent `spec.prepare` steps have completed.
 *
 * Existing checkouts already at `spec.rev` are left completely untouched.
 */
export function ensureCorpusRepo(
  spec: CorpusRepoSpec,
  corpusDir: string,
  options: EnsureCorpusRepoOptions = {},
): string {
  const resolvedCorpusDir = resolve(corpusDir);
  const repoDir = join(resolvedCorpusDir, spec.id);
  const currentHead = readGitHead(repoDir);

  if (currentHead !== spec.rev) {
    if (isSkipCloneEnabled(options)) {
      const reason = currentHead === null
        ? `directory "${repoDir}" is missing or not a git checkout`
        : `HEAD is ${currentHead}, expected pinned rev ${spec.rev}`;
      throw new Error(
        `Corpus repo "${spec.id}" unavailable (${reason}) and LORE_CORPUS_SKIP_CLONE is enabled.`,
      );
    }

    fs.mkdirSync(repoDir, { recursive: true });
    if (!fs.existsSync(join(repoDir, '.git'))) {
      runCommand('git', ['init'], repoDir, DEFAULT_GIT_TIMEOUT_MS, `git init (${spec.id})`);
    }
    if (hasRemoteOrigin(repoDir)) {
      runCommand(
        'git',
        ['remote', 'set-url', 'origin', spec.url],
        repoDir,
        DEFAULT_GIT_TIMEOUT_MS,
        `git remote set-url (${spec.id})`,
      );
    } else {
      runCommand(
        'git',
        ['remote', 'add', 'origin', spec.url],
        repoDir,
        DEFAULT_GIT_TIMEOUT_MS,
        `git remote add (${spec.id})`,
      );
    }
    runCommand(
      'git',
      ['fetch', '--depth', '1', 'origin', spec.rev],
      repoDir,
      DEFAULT_GIT_TIMEOUT_MS,
      `git fetch (${spec.id}@${spec.rev.slice(0, 12)})`,
    );
    runCommand(
      'git',
      ['checkout', '--force', 'FETCH_HEAD'],
      repoDir,
      DEFAULT_GIT_TIMEOUT_MS,
      `git checkout (${spec.id}@${spec.rev.slice(0, 12)})`,
    );
  }

  for (const step of spec.prepare ?? []) {
    runPrepareStep(spec, repoDir, step);
  }

  return fs.realpathSync(repoDir);
}

function formatDuration(durationMs: number): string {
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  return `${(durationMs / 1000).toFixed(1)}s`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KiB`;
  return `${(kb / 1024).toFixed(2)} MiB`;
}

/**
 * Format corpus telemetry results as a GitHub-flavored Markdown summary table
 * suitable for `$GITHUB_STEP_SUMMARY` or report artifacts.
 */
export function formatCorpusSummaryMarkdown(results: readonly CorpusRepoTelemetry[]): string {
  const lines: string[] = [
    '## Lore Real-Repo Corpus Telemetry',
    '',
    '| Repo | Languages | Status | Duration | Peak RSS | DB Size | Files (SCIP) | Coverage | Symbols | Edges | Imports | Probes |',
    '| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];

  for (const r of results) {
    const status = r.passed ? 'PASS' : 'FAIL';
    const langs = r.languages.join(', ');
    lines.push(
      `| \`${r.id}\` (\`${r.rev.slice(0, 7)}\`) | ${langs} | ${status} | ${formatDuration(r.durationMs)} | ${r.peakRssMb.toFixed(1)} MiB | ${formatBytes(r.dbSizeBytes)} | ${r.files} (${r.scipIndexedFiles}) | ${r.coveragePercent.toFixed(1)}% | ${r.symbols.toLocaleString('en-US')} | ${r.edges.toLocaleString('en-US')} | ${r.imports.toLocaleString('en-US')} | ${r.probesPassed} |`,
    );
  }

  const failed = results.filter((r) => !r.passed && r.error);
  if (failed.length > 0) {
    lines.push('', '### Failures', '');
    for (const r of failed) {
      lines.push(`- **${r.id}**: ${r.error}`);
    }
  }

  lines.push('');
  return lines.join('\n');
}

export interface WrittenCorpusReport {
  readonly report: CorpusReport;
  readonly jsonPath: string;
  readonly markdownPath: string;
  readonly markdown: string;
}

/**
 * Write structured JSON telemetry to `reportPath` and a companion Markdown
 * summary next to it.
 */
export function writeCorpusReport(
  results: readonly CorpusRepoTelemetry[],
  reportPath: string,
): WrittenCorpusReport {
  const jsonPath = resolve(reportPath);
  const markdownPath = jsonPath.endsWith('.json')
    ? `${jsonPath.slice(0, -'.json'.length)}.md`
    : `${jsonPath}.md`;

  const report: CorpusReport = {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    results: [...results],
  };

  const markdown = formatCorpusSummaryMarkdown(results);

  fs.mkdirSync(dirname(jsonPath), { recursive: true });
  fs.writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  fs.writeFileSync(markdownPath, markdown, 'utf8');

  return { report, jsonPath, markdownPath, markdown };
}
