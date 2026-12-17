/**
 * @module executable-resolution
 *
 * Shared PATH and executable-candidate resolution used by LSP, SCIP, and
 * validation fingerprinting.
 */

import { accessSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

/** Directory where Lore stores managed SCIP indexer binaries (`~/.lore/bin`). */
export function getLoreBinDir(): string {
  return join(homedir(), '.lore', 'bin');
}

/** Return true when `filePath` exists and is executable on the current platform. */
export function isExecutableSync(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Return the list of executable filename suffixes checked on the current platform. */
export function getPlatformExecutableExtensions(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return process.platform === 'win32'
    ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter((entry) => entry.length > 0)
    : [''];
}

export interface ExecutableCandidateOptions {
  /** Base directory for resolving relative path-containing commands. */
  workingDirectory?: string;
  /** Extra directories searched ahead of `env.PATH`. */
  extraDirs?: readonly string[];
  /** Environment used for `PATH` and Windows `PATHEXT`. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Enumerate deduplicated candidate paths checked when resolving `command`.
 */
export function getExecutableCandidates(
  command: string,
  options: ExecutableCandidateOptions = {},
): string[] {
  if (!command.trim()) return [];

  if (command.includes('/') || command.includes('\\') || isAbsolute(command)) {
    const target = isAbsolute(command) || !options.workingDirectory
      ? command
      : resolve(options.workingDirectory, command);
    return [target];
  }

  const env = options.env ?? process.env;
  const extensions = getPlatformExecutableExtensions(env);
  const pathEntries = (env.PATH ?? '').split(delimiter).filter((entry) => entry.length > 0);
  const directories = [...(options.extraDirs ?? []), ...pathEntries];

  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const dir of directories) {
    for (const ext of extensions) {
      const candidate = join(dir, process.platform === 'win32' ? `${command}${ext}` : command);
      if (!seen.has(candidate)) {
        seen.add(candidate);
        candidates.push(candidate);
      }
    }
  }
  return candidates;
}

/**
 * Resolve `command` to the first executable file found in `extraDirs` or `env.PATH`.
 */
export function resolveExecutableOnPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  extraDirs?: readonly string[],
): string | null {
  for (const candidate of getExecutableCandidates(command, { env, extraDirs })) {
    if (isExecutableSync(candidate)) {
      return candidate;
    }
  }
  return null;
}
