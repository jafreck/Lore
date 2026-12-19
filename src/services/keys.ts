import { realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { FileKey, RepoPath } from './contracts.js';

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

function canonicalize(target: string): string {
  try {
    return realpathSync(target);
  } catch (error) {
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT') throw error;
    const parent = dirname(target);
    if (parent === target) throw error;
    return resolve(canonicalize(parent), target.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
  }
}

/** Convert caller input to a canonical repository-relative POSIX path. */
export function repoPath(rootDir: string, input: string): RepoPath {
  if (!input.trim()) throw new Error('Repository path must not be empty');
  const root = realpathSync(rootDir);
  const target = resolve(root, input);
  const lexicalInside = inside(root, target);
  if (!lexicalInside && !isAbsolute(input)) throw new Error(`Path escapes repository root: ${input}`);
  const canonical = canonicalize(target);
  if (!inside(root, canonical)) {
    throw new Error(lexicalInside ? `Path symlink escapes repository root: ${input}` : `Path escapes repository root: ${input}`);
  }
  const rel = relative(root, canonical).split(sep).join('/');
  return (rel || '.') as RepoPath;
}

export function fileKey(branch: string, path: RepoPath): FileKey {
  return { branch, path };
}
