/**
 * @module scip/compdb-generate
 *
 * Build-system detection and compilation-database generation (CMake, Meson,
 * Bear/Make) when explicitly authorized by host policy.
 */

import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getLogger } from '../logger.js';
import {
  MAX_COMPDB_BYTES,
  type CompdbIO,
  type ResponseFileLimits,
} from './compdb-parse.js';

const execFileAsync = promisify(execFile);

export type BuildSystem = 'cmake' | 'meson' | 'make' | 'none';

export interface EnsureCompilationDatabaseOptions {
  /** Permit running repository configuration/build commands. Defaults to false. */
  allowBuildExecution?: boolean;
  /** Abort build-system subprocesses when the enclosing index run is cancelled. */
  signal?: AbortSignal;
  /** Host-approved out-of-tree build roots containing generated translation units. */
  approvedExternalRoots?: readonly string[];
  /** Resource limits applied independently to every compilation entry. */
  responseFileLimits?: Partial<ResponseFileLimits>;
  selectedFiles?: readonly string[];
}

export function createDefaultCompdbIO(): CompdbIO {
  return {
    existsSync,
    readFileSync: readUtf8FileBounded,
    mkdirSync: (p, o) => mkdirSync(p, o),
    execFileAsync: (cmd, args, opts) => execFileAsync(cmd, args, {
      maxBuffer: 64 * 1024 * 1024,
      ...opts,
    } as Record<string, unknown>),
  };
}

function readUtf8FileBounded(filePath: string, maxBytes = MAX_COMPDB_BYTES): string {
  const fd = openSync(filePath, 'r');
  try {
    const size = fstatSync(fd).size;
    if (size > maxBytes) {
      throw new Error(`${basename(filePath)} exceeds the ${maxBytes}-byte read limit`);
    }

    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= maxBytes) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1 - total));
      const bytesRead = readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new Error(`${basename(filePath)} exceeds the ${maxBytes}-byte read limit`);
      }
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

export function detectBuildSystem(rootDir: string, io: Pick<CompdbIO, 'existsSync'> = { existsSync }): BuildSystem {
  if (io.existsSync(join(rootDir, 'CMakeLists.txt'))) return 'cmake';
  if (io.existsSync(join(rootDir, 'meson.build'))) return 'meson';
  if (io.existsSync(join(rootDir, 'Makefile')) || io.existsSync(join(rootDir, 'configure'))) return 'make';
  return 'none';
}

export async function generateCompdb(
  rootDir: string,
  buildSystem: BuildSystem,
  timeoutMs: number,
  io: CompdbIO = createDefaultCompdbIO(),
  options: EnsureCompilationDatabaseOptions = {},
): Promise<string | null> {
  if (options.allowBuildExecution !== true) return null;
  options.signal?.throwIfAborted();
  switch (buildSystem) {
    case 'cmake': return generateCmakeCompdb(rootDir, timeoutMs, io, options.signal);
    case 'meson': return generateMesonCompdb(rootDir, timeoutMs, io, options.signal);
    case 'make':  return generateBearCompdb(rootDir, timeoutMs, io, options.signal);
    default:      return null;
  }
}

async function generateCmakeCompdb(
  rootDir: string,
  timeoutMs: number,
  io: CompdbIO,
  signal?: AbortSignal,
): Promise<string | null> {
  const buildDir = join(rootDir, '.lore-compdb');
  io.mkdirSync(buildDir, { recursive: true });
  await io.execFileAsync('cmake', ['-S', rootDir, '-B', buildDir, '-DCMAKE_EXPORT_COMPILE_COMMANDS=ON'], {
    cwd: rootDir,
    timeout: timeoutMs,
    signal,
  });
  const result = join(buildDir, 'compile_commands.json');
  return io.existsSync(result) ? result : null;
}

async function generateMesonCompdb(
  rootDir: string,
  timeoutMs: number,
  io: CompdbIO,
  signal?: AbortSignal,
): Promise<string | null> {
  const log = getLogger();
  const buildDir = join(rootDir, '.lore-compdb');

  if (io.existsSync(join(buildDir, 'meson-private'))) {
    const result = join(buildDir, 'compile_commands.json');
    if (io.existsSync(result)) return result;
  }

  log.indexing(`compdb: running meson setup ${buildDir} (timeout: ${timeoutMs}ms)`);
  const { stderr } = await io.execFileAsync('meson', ['setup', buildDir], {
    cwd: rootDir,
    timeout: timeoutMs,
    signal,
  });
  if (stderr) log.indexing(`compdb: meson stderr: ${stderr.slice(-200)}`);

  const result = join(buildDir, 'compile_commands.json');
  const found = io.existsSync(result);
  log.indexing(`compdb: meson complete, compile_commands.json exists: ${found}`);
  return found ? result : null;
}

async function generateBearCompdb(
  rootDir: string,
  timeoutMs: number,
  io: CompdbIO,
  signal?: AbortSignal,
): Promise<string | null> {
  const log = getLogger();

  try {
    await io.execFileAsync('bear', ['--version'], { timeout: 5000, signal });
  } catch {
    log.indexing('compdb: bear not found — cannot generate compile_commands.json for Make projects. Install via: brew install bear / apt install bear');
    return null;
  }

  if (io.existsSync(join(rootDir, 'configure')) && !io.existsSync(join(rootDir, 'config.status'))) {
    try {
      await io.execFileAsync('./configure', [], { cwd: rootDir, timeout: timeoutMs, signal });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      log.indexing(`compdb: ./configure failed: ${msg}`);
    }
  }

  const buildDir = join(rootDir, '.lore-compdb');
  io.mkdirSync(buildDir, { recursive: true });
  const output = join(buildDir, 'compile_commands.json');
  // Respect the repository/user's MAKEFLAGS instead of imposing a fixed job count.
  await io.execFileAsync('bear', ['--output', output, '--', 'make'], {
    cwd: rootDir,
    timeout: timeoutMs,
    signal,
  });

  return io.existsSync(output) ? output : null;
}
