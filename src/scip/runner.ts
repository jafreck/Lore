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
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { findCompilationDatabase, type DiscoveredUnit } from '../discovery/units.js';
import { isPathInside } from '../discovery/walker.js';
import type { ScipIndexerSpec, UnitRecord } from '../types.js';
import {
  buildIndexerRegistry,
  findIndexersForLanguages,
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
  exec?: (
    command: string,
    args: string[],
    opts: { cwd: string; timeoutMs: number; signal?: AbortSignal; env?: Readonly<Record<string, string>> },
  ) => Promise<void>;
  /** Optional seam for tests. */
  resolveCommand?: (command: string, cwd: string, env?: NodeJS.ProcessEnv) => string | null;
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
  const resolveCmd = options.resolveCommand ?? ((cmd, cwd, env) => resolveExecutable(cmd, { cwd, env }));
  const exec = options.exec ?? defaultExecIndexer;

  // 1. Load precomputed .scip files first (works for any SCIP indexer ever written)
  const hasPrecomputed = (options.scipFiles?.length ?? 0) > 0;
  for (const scipPath of options.scipFiles ?? []) {
    options.signal?.throwIfAborted();
    const resolved = resolve(scipPath);
    const bytes = fs.readFileSync(resolved);
    const scipDir = safeRealpath(dirname(resolved));
    const fallbackProjectRoot = isPathInside(options.canonicalRoot, scipDir)
      ? scipDir
      : options.canonicalRoot;
    indexes.push({
      buffer: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      fallbackProjectRoot,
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

  const resultsByUnit = new Map<string, { record: UnitRecord; indexes: CollectedScipIndex[] }>();

  await runWithConcurrency(options.units, concurrency, async (unit) => {
    options.signal?.throwIfAborted();
    const specs = findIndexersForLanguages(unit.languages, registry);
    if (specs.length === 0) {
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
        indexes: [],
      });
      return;
    }

    const outcomes: SpecRunOutcome[] = [];
    for (const spec of specs) {
      options.signal?.throwIfAborted();
      outcomes.push(
        await executeUnitSpec(unit, spec, {
          canonicalRoot: options.canonicalRoot,
          hasPrecomputed,
          timeoutMs,
          signal: options.signal,
          resolveCmd,
          exec,
        }),
      );
    }

    const unitIndexes = outcomes
      .map((o) => o.index)
      .filter((idx): idx is CollectedScipIndex => idx !== undefined);
    const failed = outcomes.filter((o) => o.status === 'failed');
    const skipped = outcomes.filter((o) => o.status === 'skipped');
    const allIndexed = outcomes.every((o) => o.status === 'indexed');
    const allPrecomputed = hasPrecomputed && outcomes.every((o) => o.status === 'unindexed');
    const status = allIndexed
      ? 'indexed'
      : failed.length > 0
        ? 'failed'
        : skipped.length > 0
          ? 'skipped'
          : 'unindexed';
    const indexer = allPrecomputed
      ? 'precomputed'
      : outcomes.map((o) => o.indexer).join(', ');
    const error = [...failed, ...skipped].map((o) => o.error).filter(Boolean).join('; ') || null;

    resultsByUnit.set(unit.id, {
      record: {
        id: unit.id,
        rootPath: unit.rootPath,
        ecosystem: unit.ecosystem,
        manifestPath: unit.manifestPath,
        manifestHash: unit.manifestHash,
        indexer,
        status,
        error,
      },
      indexes: unitIndexes,
    });
  });

  // Preserve deterministic unit order
  for (const unit of options.units) {
    const entry = resultsByUnit.get(unit.id);
    if (!entry) continue;
    unitRecords.push(entry.record);
    indexes.push(...entry.indexes);
  }

  return { indexes, unitRecords };
}

interface SpecRunOutcome {
  indexer: string;
  status: UnitRecord['status'];
  error: string | null;
  index?: CollectedScipIndex;
}

async function executeUnitSpec(
  unit: DiscoveredUnit,
  spec: ScipIndexerSpec,
  ctx: {
    canonicalRoot: string;
    hasPrecomputed: boolean;
    timeoutMs: number;
    signal?: AbortSignal;
    resolveCmd: (command: string, cwd: string, env?: NodeJS.ProcessEnv) => string | null;
    exec: (
      command: string,
      args: string[],
      opts: { cwd: string; timeoutMs: number; signal?: AbortSignal; env?: Readonly<Record<string, string>> },
    ) => Promise<void>;
  },
): Promise<SpecRunOutcome> {
  const execCwd = spec.cwd !== undefined ? resolve(ctx.canonicalRoot, spec.cwd) : unit.absRootPath;
  const resolveEnv = spec.env ? { ...process.env, ...spec.env } : undefined;
  const executable = ctx.resolveCmd(spec.command, execCwd, resolveEnv);
  if (!executable) {
    return {
      indexer: ctx.hasPrecomputed ? 'precomputed' : spec.id,
      status: ctx.hasPrecomputed ? 'unindexed' : 'skipped',
      error: ctx.hasPrecomputed
        ? null
        : `SCIP indexer "${spec.command}" not found on PATH or ~/.lore/bin (run \`lore install-scip ${unit.languages[0]}\`)`,
    };
  }

  let compdbPath: string | null = null;
  if (spec.requiresCompdb) {
    compdbPath = findCompilationDatabase(unit.absRootPath);
    if (!compdbPath) {
      return {
        indexer: ctx.hasPrecomputed ? 'precomputed' : spec.id,
        status: ctx.hasPrecomputed ? 'unindexed' : 'skipped',
        error: ctx.hasPrecomputed
          ? null
          : 'compile_commands.json not found — generate it with your build system (e.g. cmake -DCMAKE_EXPORT_COMPILE_COMMANDS=ON) or pass --scip <file>',
      };
    }
  }

  const tempDir = fs.mkdtempSync(join(tmpdir(), 'lore-scip-'));
  const usesOutputPlaceholder = spec.args.some((arg) => arg.includes('{output}'));
  const outputPath = usesOutputPlaceholder
    ? join(tempDir, 'index.scip')
    : join(execCwd, 'index.scip');
  const backupPath = !usesOutputPlaceholder && fs.existsSync(outputPath)
    ? join(tempDir, 'preexisting-index.scip')
    : null;
  const projectName = deriveProjectName(ctx.canonicalRoot, unit.rootPath);
  try {
    if (backupPath) {
      fs.copyFileSync(outputPath, backupPath);
      fs.unlinkSync(outputPath);
    }
    const args = spec.args.map((arg) =>
      arg
        .replaceAll('{output}', outputPath)
        .replaceAll('{compdb}', compdbPath ?? '')
        .replaceAll('{projectName}', projectName),
    );
    if (spec.inferTsconfig && needsInferredTsconfig(unit.absRootPath) && !args.includes('--infer-tsconfig')) {
      args.push('--infer-tsconfig');
    }
    await ctx.exec(executable, args, {
      cwd: execCwd,
      timeoutMs: ctx.timeoutMs,
      signal: ctx.signal,
      ...(spec.env ? { env: spec.env } : {}),
    });
    if (!fs.existsSync(outputPath)) {
      throw new Error(`Indexer "${spec.id}" exited cleanly without writing ${outputPath}`);
    }
    const bytes = fs.readFileSync(outputPath);
    return {
      indexer: spec.id,
      status: 'indexed',
      error: null,
      index: {
        buffer: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        fallbackProjectRoot: unit.absRootPath,
        source: `${spec.id}@${unit.rootPath}`,
        unitId: unit.id,
      },
    };
  } catch (error) {
    if (ctx.signal?.aborted) throw error;
    return {
      indexer: spec.id,
      status: 'failed',
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (!usesOutputPlaceholder) {
      try { fs.unlinkSync(outputPath); } catch { /* best-effort */ }
      if (backupPath && fs.existsSync(backupPath)) {
        try { fs.copyFileSync(backupPath, outputPath); } catch { /* best-effort */ }
      }
    }
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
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
  opts: { cwd: string; timeoutMs: number; signal?: AbortSignal; env?: Readonly<Record<string, string>> },
): Promise<void> {
  const currentPath = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  const mergedPath = [...new Set([...getTrustedBinDirs(), ...currentPath])].join(delimiter);
  const env: NodeJS.ProcessEnv = { ...process.env };
  // On Windows, process.env may expose a mixed-case `Path` key; normalize to a single `PATH` entry.
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'PATH' && key !== 'PATH') {
      delete env[key];
    }
  }
  env.PATH = mergedPath;
  if (opts.env) Object.assign(env, opts.env);
  await execFileCrossPlatform(command, args, {
    cwd: opts.cwd,
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
    env,
    maxBuffer: MAX_OUTPUT_BYTES,
  });
}

function deriveProjectName(canonicalRoot: string, unitRootPath: string): string {
  const raw = unitRootPath === '.' ? basename(canonicalRoot) : unitRootPath;
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '');
  return cleaned || 'project';
}

function safeRealpath(filePath: string): string {
  try { return fs.realpathSync(filePath); } catch { return resolve(filePath); }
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
