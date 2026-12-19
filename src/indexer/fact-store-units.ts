import { isAbsolute, relative, resolve, sep } from 'node:path';
import { getLanguageEcosystem } from '../languages/registry.js';
import type { ProjectUnit, ResolvedProjectUnits } from '../discovery/units.js';

interface EffectiveUnit {
  id: number; unit_key: string; root_path: string; ecosystem: string; manifest_path: string | null; tier: string;
}

/** Reconstruct only the units touched by an overlay from promoted unit rows. */
export function effectiveUnits(rootDir: string, files: readonly { path: string; language: string }[], rows: readonly EffectiveUnit[]): {
  units: ResolvedProjectUnits; unitRowIds: Map<string, number>;
} {
  const assignments = new Map<string, { row: EffectiveUnit; languages: Set<string>; files: string[] }>();
  const fileToUnitKey = new Map<string, string>();
  for (const file of files) {
    const matched = matchEffectiveUnit(file.path, file.language, rootDir, rows);
    if (!matched) continue;
    let acc = assignments.get(matched.unit_key);
    if (!acc) { acc = { row: matched, languages: new Set(), files: [] }; assignments.set(matched.unit_key, acc); }
    acc.languages.add(file.language);
    acc.files.push(file.path);
    fileToUnitKey.set(file.path, matched.unit_key);
  }
  const units: ProjectUnit[] = [];
  const unitById = new Map<string, ProjectUnit>();
  const unitRowIds = new Map<string, number>();
  for (const { row, languages, files: unitFiles } of assignments.values()) {
    const rootPath = normalizeUnitRootPath(row.root_path);
    const unit: ProjectUnit = {
      id: row.unit_key, rootPath, absRootPath: rootPath === '.' ? rootDir : resolve(rootDir, rootPath),
      ecosystem: row.ecosystem, languages: [...languages].sort(), manifestPath: row.manifest_path,
      tier: row.tier === 'best-effort' ? 'best-effort' : 'required', files: [...new Set(unitFiles)].sort(),
    };
    units.push(unit); unitById.set(unit.id, unit); unitRowIds.set(unit.id, row.id);
  }
  const fileToUnit = new Map<string, ProjectUnit>();
  for (const [file, key] of fileToUnitKey) fileToUnit.set(file, unitById.get(key)!);
  return { units: { units, unitById, fileToUnit }, unitRowIds };
}

function normalizeUnitRootPath(rootPath: string): string {
  const trimmed = rootPath.replace(/^(\.\/)+/u, '').replace(/\/+$/u, '');
  return trimmed === '' ? '.' : trimmed;
}

function matchEffectiveUnit(path: string, language: string, rootDir: string, rows: readonly EffectiveUnit[]): EffectiveUnit | null {
  const rel = relative(rootDir, path).split(sep).join('/');
  if (rel === '' || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) return null;
  const ecosystem = getLanguageEcosystem(language);
  const slash = rel.lastIndexOf('/');
  const directory = slash === -1 ? '.' : rel.slice(0, slash);
  let best: EffectiveUnit | null = null;
  let bestDepth = -1;
  for (const row of rows) {
    if (row.ecosystem !== ecosystem) continue;
    const root = normalizeUnitRootPath(row.root_path);
    let depth = -1;
    if (root === '.') depth = 0;
    else if (directory === root || directory.startsWith(`${root}/`)) depth = root.split('/').length;
    if (depth > bestDepth) { best = row; bestDepth = depth; }
  }
  return best;
}
