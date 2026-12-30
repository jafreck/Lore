/**
 * @module scip/registry
 *
 * Declarative registry of SCIP indexers and cross-platform executable lookup
 * across `~/.lore/bin`, `~/.lore/npm/node_modules/.bin`, ancestor
 * `node_modules/.bin` directories, and `PATH`.
 */

import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ScipIndexerSpec } from '../types.js';

const PACKAGE_ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const DEFAULT_SCIP_INDEXERS: readonly ScipIndexerSpec[] = Object.freeze([
  {
    id: 'scip-typescript',
    languages: ['typescript', 'javascript'],
    command: 'scip-typescript',
    args: ['index', '--output', '{output}'],
    inferTsconfig: true,
  },
  {
    id: 'scip-python',
    languages: ['python'],
    command: 'scip-python',
    args: ['index', '.', '--project-name', '{projectName}', '--output', '{output}'],
  },
  {
    id: 'scip-go',
    languages: ['go'],
    command: 'scip-go',
    args: ['--output', '{output}'],
  },
  {
    id: 'rust-analyzer',
    languages: ['rust'],
    command: 'rust-analyzer',
    args: ['scip', '.', '--output', '{output}'],
  },
  {
    id: 'scip-java',
    languages: ['java', 'kotlin', 'scala'],
    command: 'scip-java',
    args: ['index', '--output', '{output}'],
  },
  {
    id: 'scip-clang',
    languages: ['c', 'cpp'],
    command: 'scip-clang',
    args: ['--compdb-path={compdb}', '--index-output-path={output}'],
    requiresCompdb: true,
  },
  {
    id: 'scip-dotnet',
    languages: ['csharp'],
    command: 'scip-dotnet',
    args: ['index', '--output', '{output}'],
    env: { DOTNET_ROLL_FORWARD: 'Major' },
  },
  {
    id: 'scip-ruby',
    languages: ['ruby'],
    command: 'scip-ruby',
    args: ['--index-file', '{output}', '--gem-metadata', '{projectName}@0.0.0', '--dir', '.'],
  },
  {
    id: 'scip-php',
    languages: ['php'],
    command: 'scip-php',
    args: [],
  },
  {
    id: 'scip-dart',
    languages: ['dart'],
    command: 'scip_dart',
    args: ['--output', '{output}', '.'],
  },
  {
    id: 'scip-ada',
    languages: ['ada'],
    command: 'scip_ada',
    args: ['index', '--source-dir', '.', '--output', '{output}', '--quiet'],
  },
  {
    id: 'scip-erlang',
    languages: ['erlang'],
    command: 'scip-erlang',
    args: ['index', '--project', '.', '--output', '{output}'],
  },
]);

/** Directory where Lore stores managed SCIP binaries (`~/.lore/bin`). */
export function getLoreBinDir(): string {
  return join(homedir(), '.lore', 'bin');
}

/** Directory where Lore installs npm-distributed SCIP indexers (`~/.lore/npm`). */
export function getLoreNpmDir(): string {
  return join(homedir(), '.lore', 'npm');
}

/** Merge custom indexer specs onto the built-in defaults (custom overrides move to the tail so they win in caller order). */
export function buildIndexerRegistry(custom: readonly ScipIndexerSpec[] = []): ScipIndexerSpec[] {
  const byId = new Map<string, ScipIndexerSpec>();
  for (const spec of DEFAULT_SCIP_INDEXERS) byId.set(spec.id, spec);
  for (const spec of custom) {
    byId.delete(spec.id);
    byId.set(spec.id, spec);
  }
  return [...byId.values()];
}

/**
 * Resolve the distinct SCIP indexers covering `languages`, evaluating each
 * language from the tail of `registry` so per-language custom overrides take
 * precedence without dropping sibling languages in a shared-ecosystem unit.
 */
export function findIndexersForLanguages(
  languages: readonly string[],
  registry: readonly ScipIndexerSpec[],
): ScipIndexerSpec[] {
  const matched: ScipIndexerSpec[] = [];
  const seenIds = new Set<string>();
  for (const lang of languages) {
    for (let i = registry.length - 1; i >= 0; i--) {
      const spec = registry[i]!;
      if (spec.languages.includes(lang)) {
        if (!seenIds.has(spec.id)) {
          seenIds.add(spec.id);
          matched.push(spec);
        }
        break;
      }
    }
  }
  return matched;
}

/** Find the highest-precedence SCIP indexer matching any of a unit's languages. */
export function findIndexerForLanguages(
  languages: readonly string[],
  registry: readonly ScipIndexerSpec[],
): ScipIndexerSpec | null {
  const langSet = new Set(languages);
  // Check custom (tail) specs first so user overrides win over built-ins for the same language.
  for (let i = registry.length - 1; i >= 0; i--) {
    const spec = registry[i]!;
    if (spec.languages.some((lang) => langSet.has(lang))) {
      return spec;
    }
  }
  return null;
}

/**
 * Resolve an executable across Lore-managed bin dirs (`~/.lore/bin`,
 * `~/.lore/npm/node_modules/.bin`), Lore's own hoisted `node_modules/.bin`,
 * and `PATH`. Never searches an indexed repository's `node_modules/.bin`.
 */
export function resolveExecutable(
  command: string,
  options: { env?: NodeJS.ProcessEnv; cwd?: string; extraDirs?: readonly string[] } = {},
): string | null {
  if (!command.trim()) return null;
  const env = options.env ?? process.env;

  if (command.includes('/') || command.includes('\\') || isAbsolute(command)) {
    const full = isAbsolute(command) || !options.cwd ? command : resolve(options.cwd, command);
    return isExecutable(full) ? full : null;
  }

  const extraDirs = [
    ...(options.extraDirs ?? []),
    ...getTrustedBinDirs(),
  ];
  const pathDirs = (env.PATH ?? '').split(delimiter).filter(Boolean);
  const dirs = deduplicateDirs([...extraDirs, ...pathDirs]);
  const suffixes = process.platform === 'win32'
    ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : [''];

  for (const dir of dirs) {
    for (const ext of suffixes) {
      const candidate = join(dir, process.platform === 'win32' ? `${command}${ext}` : command);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

/** Return the trusted executable search directories owned by Lore or standard user tool managers (never a target repo). */
export function getTrustedBinDirs(): string[] {
  const home = homedir();
  const userToolDirs = [
    join(home, '.dotnet', 'tools'),
    join(home, '.pub-cache', 'bin'),
    join(home, '.composer', 'vendor', 'bin'),
    join(home, '.config', 'composer', 'vendor', 'bin'),
    join(home, '.local', 'share', 'coursier', 'bin'),
    ...(process.platform === 'darwin' ? [join(home, 'Library', 'Application Support', 'Coursier', 'bin')] : []),
    ...(process.platform === 'win32'
      ? [
          join(process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'Coursier', 'data', 'bin'),
          join(process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'Pub', 'Cache', 'bin'),
          join(process.env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'Composer', 'vendor', 'bin'),
        ]
      : []),
  ];
  return deduplicateDirs([
    getLoreBinDir(),
    join(getLoreNpmDir(), 'node_modules', '.bin'),
    ...userToolDirs,
    ...collectHoistedBinDirs([PACKAGE_ROOT_DIR]),
  ]);
}

/** Collect existing ancestor `node_modules/.bin` directories starting from `startDirs`. */
export function collectHoistedBinDirs(startDirs: readonly string[]): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const start of startDirs) {
    let cur = resolve(start);
    for (;;) {
      if (basename(cur) !== 'node_modules') {
        const candidate = join(cur, 'node_modules', '.bin');
        if (isDirectory(candidate)) {
          const key = safeRealpath(candidate);
          if (!seen.has(key)) {
            seen.add(key);
            dirs.push(candidate);
          }
        }
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return dirs;
}

function deduplicateDirs(dirs: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of dirs) {
    if (!seen.has(dir)) {
      seen.add(dir);
      out.push(dir);
    }
  }
  return out;
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function safeRealpath(p: string): string {
  try { return realpathSync(p); } catch { return resolve(p); }
}
