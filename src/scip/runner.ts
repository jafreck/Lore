/**
 * @module scip/runner
 *
 * Executes SCIP indexers per discovered project unit (with bounded concurrency
 * and private temporary output directories) and/or loads precomputed `.scip`
 * files. Never executes project build systems.
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { findCompilationDatabase, type DiscoveredUnit } from '../discovery/units.js';
import type { ScipIndexerSpec, UnitRecord } from '../types.js';
import {
  buildIndexerRegistry,
  findIndexerForLanguages,
  getTrustedBinDirs,
  resolveExecutable,
} from './registry.js';

const execFileAsync = promisify(execFile);
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export interface CollectedScipIndex {
  buffer: Uint8Array;
  fallbackProjectRoot: string;
  source: string;
  unitId?: string;
}

export interface CollectScipOptions {
  canonicalRoot: string;
  units: readonly DiscoveredUnit[];
  scipFiles?: readonly string[];
  runIndexers?: boolean;
  indexers?: readonly ScipIndexerSpec[];
  concurrency?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Optional seam for tests. */
  exec?: (command: string, args: string[], opts: { cwd: string; timeoutMs: number; signal?: AbortSignal }) => Promise<void>;
  /** Optional seam for tests. */
  resolveCommand?: (command: string, cwd: string) => string | null;
}

export interface CollectScipResult {
  indexes: CollectedScipIndex[];
  unitRecords: UnitRecord[];
}

/**
 * Load any caller-supplied `.scip` files and (when enabled) run registered
 * SCIP indexers for each discovered project unit.
 */
export async function collectScipIndexes(options: CollectScipOptions): Promise<CollectScipResult> {
  const indexes: CollectedScipIndex[] = [];
  const unitRecords: UnitRecord[] = [];
  const registry = buildIndexerRegistry(options.indexers);
  const runIndexers = options.runIndexers ?? true;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? DEFAULT_CONCURRENCY));
  const resolveCmd = options.resolveCommand ?? ((cmd, cwd) => resolveExecutable(cmd, { cwd }));
  const exec = options.exec ?? defaultExecIndexer;

  // 1. Load precomputed .scip files first (works for any SCIP indexer ever written)
  const hasPrecomputed = (options.scipFiles?.length ?? 0) > 0;
  for (const scipPath of options.scipFiles ?? []) {
    options.signal?.throwIfAborted();
    const resolved = resolve(scipPath);
    const bytes = fs.readFileSync(resolved);
    indexes.push({
      buffer: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      fallbackProjectRoot: options.canonicalRoot,
      source: resolved,
    });
  }

  // 2. Plan per-unit indexer runs
  if (!runIndexers) {
    for (const unit of options.units) {
      unitRecords.push({
        id: unit.id,
        rootPath: unit.rootPath,
        ecosystem: unit.ecosystem,
        manifestPath: unit.manifestPath,
        manifestHash: unit.manifestHash,
        indexer: hasPrecomputed ? 'precomputed' : null,
        status: hasPrecomputed ? 'unindexed' : 'skipped',
        error: null,
      });
    }
    return { indexes, unitRecords };
  }

  const resultsByUnit = new Map<string, { record: UnitRecord; index?: CollectedScipIndex }>();

  await runWithConcurrency(options.units, concurrency, async (unit) => {
    options.signal?.throwIfAborted();
    const spec = findIndexerForLanguages(unit.languages, registry);
    if (!spec) {
      resultsByUnit.set(unit.id, {
        record: {
          id: unit.id,
          rootPath: unit.rootPath,
          ecosystem: unit.ecosystem,
          manifestPath: unit.manifestPath,
          manifestHash: unit.manifestHash,
          indexer: hasPrecomputed ? 'precomputed' : null,
          status: 'unindexed',
          error: hasPrecomputed ? null : `No SCIP indexer registered for languages: ${unit.languages.join(', ')}`,
        },
      });
      return;
    }

    const executable = resolveCmd(spec.command, unit.absRootPath);
    if (!executable) {
      resultsByUnit.set(unit.id, {
        record: {
          id: unit.id,
          rootPath: unit.rootPath,
          ecosystem: unit.ecosystem,
          manifestPath: unit.manifestPath,
          manifestHash: unit.manifestHash,
          indexer: hasPrecomputed ? 'precomputed' : spec.id,
          status: hasPrecomputed ? 'unindexed' : 'skipped',
          error: hasPrecomputed
            ? null
            : `SCIP indexer "${spec.command}" not found on PATH or ~/.lore/bin (run \`lore install-scip ${unit.languages[0]}\`)`,
        },
      });
      return;
    }

    let compdbPath: string | null = null;
    if (spec.requiresCompdb) {
      compdbPath = findCompilationDatabase(unit.absRootPath);
      if (!compdbPath) {
        resultsByUnit.set(unit.id, {
          record: {
            id: unit.id,
            rootPath: unit.rootPath,
            ecosystem: unit.ecosystem,
            manifestPath: unit.manifestPath,
            manifestHash: unit.manifestHash,
            indexer: hasPrecomputed ? 'precomputed' : spec.id,
            status: hasPrecomputed ? 'unindexed' : 'skipped',
            error: hasPrecomputed
              ? null
              : 'compile_commands.json not found — generate it with your build system (e.g. cmake -DCMAKE_EXPORT_COMPILE_COMMANDS=ON) or pass --scip <file>',
          },
        });
        return;
      }
    }

    const tempDir = fs.mkdtempSync(join(tmpdir(), 'lore-scip-'));
    const usesOutputPlaceholder = spec.args.some((arg) => arg.includes('{output}'));
    let runCwd = unit.absRootPath;
    let outputPath = usesOutputPlaceholder
      ? join(tempDir, 'index.scip')
      : join(unit.absRootPath, 'index.scip');
    let backupPath: string | null = null;
    let backupMoved = false;
    let restoreGuard: (() => void) | null = null;
    let mayHaveWrittenRepoOutput = false;
    const projectName = deriveProjectName(options.canonicalRoot, unit.rootPath);
    try {
      if (!usesOutputPlaceholder) {
        const shadowDir = createShadowWorkdir(unit.absRootPath, tempDir);
        if (shadowDir) {
          runCwd = shadowDir;
          outputPath = join(shadowDir, 'index.scip');
        } else {
          // Fallback when symlinks are unavailable (e.g. unprivileged Windows):
          // atomically rename any pre-existing index.scip to a sibling backup
          // and restore it synchronously on process exit as well as in finally.
          const candidateBackup = join(unit.absRootPath, `.lore-scip-backup-${basename(tempDir)}.scip`);
          try {
            fs.renameSync(outputPath, candidateBackup);
            backupPath = candidateBackup;
            backupMoved = true;
            restoreGuard = () => {
              if (!backupMoved || !backupPath) return;
              backupMoved = false;
              try { fs.unlinkSync(outputPath); } catch { /* best-effort */ }
              try { fs.renameSync(backupPath, outputPath); } catch { /* best-effort */ }
            };
            process.once('exit', restoreGuard);
          } catch (renameErr) {
            if ((renameErr as NodeJS.ErrnoException).code !== 'ENOENT') {
              throw renameErr;
            }
          }
          mayHaveWrittenRepoOutput = true;
        }
      }
      const args = spec.args.map((arg) =>
        arg
          .replaceAll('{output}', outputPath)
          .replaceAll('{compdb}', compdbPath ?? '')
          .replaceAll('{projectName}', projectName),
      );
      if (spec.id === 'scip-typescript' && needsInferredTsconfig(unit.absRootPath) && !args.includes('--infer-tsconfig')) {
        args.push('--infer-tsconfig');
      }
      await exec(executable, args, { cwd: runCwd, timeoutMs, signal: options.signal });
      if (!fs.existsSync(outputPath)) {
        throw new Error(`Indexer "${spec.id}" exited cleanly without writing ${outputPath}`);
      }
      const bytes = fs.readFileSync(outputPath);
      resultsByUnit.set(unit.id, {
        record: {
          id: unit.id,
          rootPath: unit.rootPath,
          ecosystem: unit.ecosystem,
          manifestPath: unit.manifestPath,
          manifestHash: unit.manifestHash,
          indexer: spec.id,
          status: 'indexed',
          error: null,
        },
        index: {
          buffer: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
          fallbackProjectRoot: unit.absRootPath,
          source: `${spec.id}@${unit.rootPath}`,
          unitId: unit.id,
        },
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      resultsByUnit.set(unit.id, {
        record: {
          id: unit.id,
          rootPath: unit.rootPath,
          ecosystem: unit.ecosystem,
          manifestPath: unit.manifestPath,
          manifestHash: unit.manifestHash,
          indexer: spec.id,
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        },
      });
    } finally {
      if (!usesOutputPlaceholder && runCwd === unit.absRootPath) {
        if (restoreGuard) {
          process.off('exit', restoreGuard);
          restoreGuard();
        } else if (mayHaveWrittenRepoOutput) {
          try { fs.unlinkSync(outputPath); } catch { /* best-effort */ }
        }
      }
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
  });

  // Preserve deterministic unit order
  for (const unit of options.units) {
    const entry = resultsByUnit.get(unit.id);
    if (!entry) continue;
    unitRecords.push(entry.record);
    if (entry.index) indexes.push(entry.index);
  }

  return { indexes, unitRecords };
}

/**
 * Execute an external binary cross-platform, wrapping Windows `.cmd`/`.bat` shims
 * via `cmd.exe` so Node 22+ does not reject them with `EINVAL`.
 */
export async function execFileCrossPlatform(
  command: string,
  args: readonly string[],
  opts: {
    cwd?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    env?: NodeJS.ProcessEnv;
    maxBuffer?: number;
  } = {},
): Promise<void> {
  const isWinBatch = process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(command);
  const quoteCmd = (arg: string): string => {
    const escaped = arg.replaceAll('"', '""');
    return arg.length === 0 || /[\s&()<>^|"%!]/u.test(escaped) ? `"${escaped}"` : escaped;
  };
  const execCmd = isWinBatch ? (process.env.ComSpec || process.env.COMSPEC || 'cmd.exe') : command;
  const execArgs = isWinBatch
    ? ['/d', '/s', '/c', `"${[command, ...args].map(quoteCmd).join(' ')}"`]
    : [...args];

  await execFileAsync(execCmd, execArgs, {
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.timeoutMs !== undefined ? { timeout: opts.timeoutMs } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(isWinBatch ? { windowsVerbatimArguments: true } : {}),
    ...(opts.env ? { env: opts.env } : {}),
    maxBuffer: opts.maxBuffer ?? MAX_OUTPUT_BYTES,
  });
}

async function defaultExecIndexer(
  command: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; signal?: AbortSignal },
): Promise<void> {
  const currentPath = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  const mergedPath = [...new Set([...getTrustedBinDirs(), ...currentPath])].join(delimiter);
  await execFileCrossPlatform(command, args, {
    cwd: opts.cwd,
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
    env: { ...process.env, PATH: mergedPath },
    maxBuffer: MAX_OUTPUT_BYTES,
  });
}

function createShadowWorkdir(unitAbsRoot: string, tempDir: string): string | null {
  const shadowDir = join(tempDir, 'cwd');
  try {
    fs.mkdirSync(shadowDir, { recursive: true });
    for (const entry of fs.readdirSync(unitAbsRoot, { withFileTypes: true })) {
      if (entry.name === 'index.scip') continue;
      const target = join(unitAbsRoot, entry.name);
      const linkPath = join(shadowDir, entry.name);
      let isDir = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        try {
          isDir = fs.statSync(target).isDirectory();
        } catch {
          isDir = false;
        }
      }
      const linkType = isDir
        ? (process.platform === 'win32' ? 'junction' : 'dir')
        : 'file';
      fs.symlinkSync(target, linkPath, linkType);
    }
    return shadowDir;
  } catch {
    try { fs.rmSync(shadowDir, { recursive: true, force: true }); } catch { /* best-effort */ }
    return null;
  }
}

function deriveProjectName(canonicalRoot: string, unitRootPath: string): string {
  const raw = unitRootPath === '.' ? basename(canonicalRoot) : unitRootPath;
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '');
  return cleaned || 'project';
}

function needsInferredTsconfig(unitAbsRoot: string): boolean {
  return !fs.existsSync(join(unitAbsRoot, 'tsconfig.json'))
    && !fs.existsSync(join(unitAbsRoot, 'jsconfig.json'));
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      await worker(items[idx]!);
    }
  });
  await Promise.all(runners);
}
