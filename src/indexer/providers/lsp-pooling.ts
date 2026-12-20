import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ProjectUnit } from '../../discovery/units.js';

export interface LspServerFileGroup<T extends { path: string; language: string }> {
  key: string;
  language: string;
  unit?: ProjectUnit;
  files: T[];
}

export interface LspServerPool {
  getServerGroupKey(language: string, unitRoot?: string): string;
}

export function lookupFileUnit(fileToUnit: ReadonlyMap<string, ProjectUnit> | undefined, filePath: string): ProjectUnit | undefined {
  if (!fileToUnit) return undefined;
  const direct = fileToUnit.get(filePath);
  if (direct) return direct;
  const resolved = path.resolve(filePath);
  if (resolved !== filePath) {
    const byResolved = fileToUnit.get(resolved);
    if (byResolved) return byResolved;
  }
  try { return fileToUnit.get(fs.realpathSync(resolved)); } catch { return undefined; }
}

export function groupFilesByLspServer<T extends { path: string; language: string }>(
  files: readonly T[], coordinator: LspServerPool, fileToUnit?: ReadonlyMap<string, ProjectUnit>,
): Array<LspServerFileGroup<T>> {
  const groups = new Map<string, LspServerFileGroup<T>>();
  for (const file of files) {
    const unit = lookupFileUnit(fileToUnit, file.path);
    const key = coordinator.getServerGroupKey(file.language, unit?.absRootPath);
    let group = groups.get(key);
    if (!group) {
      group = { key, language: file.language, ...(unit && { unit }), files: [] };
      groups.set(key, group);
    }
    group.files.push(file);
  }
  return [...groups.values()];
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[], concurrency: number, fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: limit }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!);
    }
  });
  const settled = await Promise.allSettled(workers);
  const failure = settled.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (failure) throw failure.reason;
  return results;
}
