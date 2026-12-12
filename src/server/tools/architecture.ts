/**
 * @module lore-server/tools/architecture
 *
 * MCP tool: high-level codebase architecture & graph intelligence.
 *
 * Surfaces Lore's structural graph analysis (`buildCodebaseSummary`,
 * `clusterSymbols`, `detectSymbolCycles`, `findConnectedComponents`) plus
 * architectural hubs (highest fan-in), entry points, language breakdown, and
 * directory summary directly to MCP agents in human-readable form.
 */

import { z } from 'zod';
import type { Database } from '../../db/read-only.js';
import {
  clampInt,
  clampLimit,
  normalizeUnitFilter,
  unitFileExistsClause,
} from '../../db/queries/helpers.js';
import {
  buildCodebaseSummary,
  clusterSymbols,
  detectSymbolCycles,
  findConnectedComponents,
  type EdgeKind,
} from '../../resolution/graph-analysis.js';
import {
  resolveEffectiveRootDir,
  resolveDirectorySegment,
  toRepoRelativePath,
} from '../path-resolution.js';

// ─── Tool definition ──────────────────────────────────────────────────────────

const inputSchema = {
  mode: z
    .enum(['overview', 'clusters', 'cycles', 'components'])
    .optional()
    .describe(
      'Analysis mode: "overview" (default architectural map), "clusters" (bounded symbol clusters), ' +
        '"cycles" (symbol SCCs), or "components" (connected components).',
    ),
  edge_kinds: z
    .enum(['both', 'call', 'type'])
    .optional()
    .describe('Which symbol edges to include: "both" (default), "call", or "type".'),
  scope: z
    .enum(['symbol', 'file'])
    .optional()
    .describe('For mode="components": whether to compute symbol or file connected components (default "symbol").'),
  max_lines_per_module: z
    .number()
    .int()
    .min(10)
    .max(10000)
    .optional()
    .describe('Maximum non-overlapping lines per module/cluster (default 500).'),
  branch: z.string().optional().describe('Optional branch name to scope the analysis.'),
  language: z.string().optional().describe('Optional source language filter (e.g. "typescript", "python").'),
  unit: z.string().optional().describe('Optional project unit filter (unit_key or repo-relative root_path).'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe('Maximum items to return per list (default 30, max 200).'),
};

export const toolDef = {
  name: 'lore_architecture',
  description:
    'Get a high-level architectural map and graph analysis of the codebase. ' +
    'Use mode="overview" (default) FIRST when orienting in an unfamiliar codebase: returns totals, language and directory breakdowns, ' +
    'clustered functional modules with inter-module dependencies, architectural hub symbols (highest fan-in), entry points, connected components, and cyclic module groups. ' +
    'Use mode="clusters" for bounded symbol clusters with human-readable symbol names and file paths, ' +
    'mode="cycles" for symbol-level call/type strongly connected components, or ' +
    'mode="components" for file- or symbol-level undirected connected components.',
  inputSchema,
} as const;

// ─── Types ────────────────────────────────────────────────────────────────────

export type ArchitectureMode = 'overview' | 'clusters' | 'cycles' | 'components';

export type ArchitectureArgs = z.infer<z.ZodObject<typeof inputSchema>>;

export interface ArchitectureSymbolRef {
  id: number;
  name: string;
  kind: string;
  file: string;
}

export interface ArchitectureHub extends ArchitectureSymbolRef {
  fan_in: number;
  fan_out: number;
}

export interface ArchitectureEntryPoint extends ArchitectureSymbolRef {
  fan_out: number;
  is_exported: boolean;
}

export interface ArchitectureDirectorySummary {
  directory: string;
  files: number;
  symbols: number;
}

export interface ArchitectureUnitSummary {
  id: string;
  root_path: string;
  ecosystem: string;
  languages: string[];
  files: number;
  symbols: number;
  tier: 'required' | 'best-effort';
}

export interface ArchitectureModule {
  id: number;
  files: string[];
  symbol_count: number;
  symbols: string[];
  total_lines: number;
  depends_on: number[];
  depended_on_by: number[];
}

export interface ArchitectureOverviewResult {
  mode: 'overview';
  totals: {
    files: number;
    symbols: number;
    edges: number;
    lines: number;
    languages: Record<string, number>;
  };
  units: ArchitectureUnitSummary[];
  directories: ArchitectureDirectorySummary[];
  modules: ArchitectureModule[];
  total_modules: number;
  hubs: ArchitectureHub[];
  entry_points: ArchitectureEntryPoint[];
  connected_components: number[][];
  cyclic_groups: number[][];
}

export interface ArchitectureClusterEntry {
  id: number;
  total_lines: number;
  files: string[];
  symbol_count: number;
  symbols: ArchitectureSymbolRef[];
  depends_on: number[];
  internal_edges: number;
  external_edges: number;
}

export interface ArchitectureClustersResult {
  mode: 'clusters';
  total_clusters: number;
  clusters: ArchitectureClusterEntry[];
}

export interface ArchitectureCycleEntry {
  size: number;
  symbols: ArchitectureSymbolRef[];
}

export interface ArchitectureCyclesResult {
  mode: 'cycles';
  total_cycles: number;
  cycles: ArchitectureCycleEntry[];
}

export interface ArchitectureComponentsResult {
  mode: 'components';
  scope: 'symbol' | 'file';
  total_components: number;
  components: Array<
    | { size: number; symbols: ArchitectureSymbolRef[] }
    | { size: number; files: Array<{ id: number; path: string }> }
  >;
}

export type ArchitectureResult =
  | ArchitectureOverviewResult
  | ArchitectureClustersResult
  | ArchitectureCyclesResult
  | ArchitectureComponentsResult;

// ─── Helpers ──────────────────────────────────────────────────────────────────

interface SymbolMetaRow {
  id: number;
  name: string;
  kind: string;
  file_path: string;
  is_exported: number;
}

function batchLoadByIds<TRow extends { id: number }, TVal>(
  db: Database.Database,
  ids: number[],
  buildSql: (placeholders: string) => string,
  mapRow: (row: TRow) => TVal,
): Map<number, TVal> {
  const map = new Map<number, TVal>();
  const uniqueIds = [...new Set(ids)];
  const BATCH = 400;
  for (let i = 0; i < uniqueIds.length; i += BATCH) {
    const batch = uniqueIds.slice(i, i + BATCH);
    const placeholders = batch.map(() => '?').join(', ');
    const rows = db.prepare(buildSql(placeholders)).all(...batch) as TRow[];
    for (const row of rows) {
      map.set(row.id, mapRow(row));
    }
  }
  return map;
}

function loadSymbolMetaMap(
  db: Database.Database,
  ids: number[],
  rootDir?: string,
): Map<number, ArchitectureSymbolRef> {
  return batchLoadByIds<SymbolMetaRow, ArchitectureSymbolRef>(
    db,
    ids,
    (ph) =>
      `SELECT s.id, s.name, s.kind, f.path AS file_path, s.is_exported
         FROM effective_symbols s
         JOIN effective_files f ON f.id = s.file_id
        WHERE s.id IN (${ph})`,
    (row) => ({
      id: row.id,
      name: row.name,
      kind: row.kind,
      file: toRepoRelativePath(row.file_path, rootDir),
    }),
  );
}

function loadFileMetaMap(
  db: Database.Database,
  ids: number[],
  rootDir?: string,
): Map<number, { id: number; path: string }> {
  return batchLoadByIds<{ id: number; path: string }, { id: number; path: string }>(
    db,
    ids,
    (ph) => `SELECT id, path FROM effective_files WHERE id IN (${ph})`,
    (row) => ({ id: row.id, path: toRepoRelativePath(row.path, rootDir) }),
  );
}

function appendFileScope(
  where: string[],
  params: Array<string | number>,
  fileAlias: string,
  scope: { branch?: string; language?: string; unit?: string },
): void {
  if (scope.branch !== undefined) {
    where.push(`${fileAlias}.branch = ?`);
    params.push(scope.branch);
  }
  if (scope.language !== undefined) {
    where.push(`${fileAlias}.language = ?`);
    params.push(scope.language);
  }
  if (scope.unit !== undefined) {
    const normalized = normalizeUnitFilter(scope.unit);
    where.push(unitFileExistsClause(fileAlias));
    params.push(normalized, normalized);
  }
}

function loadUnitsSummary(
  db: Database.Database,
  scope: { branch?: string; language?: string; unit?: string },
): ArchitectureUnitSummary[] {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (scope.branch !== undefined) {
    where.push('f.branch = ?');
    params.push(scope.branch);
  }
  if (scope.language !== undefined) {
    where.push('f.language = ?');
    params.push(scope.language);
  }
  if (scope.unit !== undefined) {
    const normalized = normalizeUnitFilter(scope.unit);
    where.push('(u.unit_key = ? OR u.root_path = ?)');
    params.push(normalized, normalized);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT u.unit_key AS id,
              u.root_path,
              u.ecosystem,
              u.tier,
              f.language,
              COUNT(DISTINCT f.id) AS file_count,
              COUNT(s.id) AS symbol_count
         FROM effective_project_units u
         JOIN effective_files f ON f.unit_id = u.id
         LEFT JOIN effective_symbols s ON s.file_id = f.id
         ${whereSql}
        GROUP BY u.unit_key, u.root_path, u.ecosystem, u.tier, f.language
        ORDER BY u.root_path ASC, u.ecosystem ASC, f.language ASC`,
    )
    .all(...params) as Array<{
      id: string;
      root_path: string;
      ecosystem: string;
      tier: string;
      language: string;
      file_count: number;
      symbol_count: number;
    }>;

  const byId = new Map<string, ArchitectureUnitSummary>();
  for (const row of rows) {
    let entry = byId.get(row.id);
    if (!entry) {
      entry = {
        id: row.id,
        root_path: row.root_path,
        ecosystem: row.ecosystem,
        languages: [],
        files: 0,
        symbols: 0,
        tier: row.tier === 'best-effort' ? 'best-effort' : 'required',
      };
      byId.set(row.id, entry);
    }
    if (!entry.languages.includes(row.language)) entry.languages.push(row.language);
    entry.files += row.file_count;
    entry.symbols += row.symbol_count;
  }
  return [...byId.values()];
}

function computeHubsAndEntryPoints(
  db: Database.Database,
  scope: { branch?: string; language?: string; unit?: string },
  rootDir: string | undefined,
  hubLimit: number,
  entryLimit: number,
): { hubs: ArchitectureHub[]; entryPoints: ArchitectureEntryPoint[] } {
  const scopeEdges = scope.language !== undefined || scope.unit !== undefined;
  const inWhere = ['sr.callee_id IS NOT NULL', 'sr.caller_id != sr.callee_id'];
  const inParams: Array<string | number> = [];
  if (scopeEdges) appendFileScope(inWhere, inParams, 'fc', { language: scope.language, unit: scope.unit });

  const outWhere = ['sr.callee_id IS NOT NULL', 'sr.caller_id != sr.callee_id'];
  const outParams: Array<string | number> = [];
  if (scopeEdges) appendFileScope(outWhere, outParams, 'ft', { language: scope.language, unit: scope.unit });

  const outerWhere = ['(COALESCE(in_deg.cnt, 0) > 0 OR COALESCE(out_deg.cnt, 0) > 0)'];
  const outerParams: Array<string | number> = [];
  appendFileScope(outerWhere, outerParams, 'f', scope);

  const inJoin = scopeEdges ? 'JOIN effective_files fc ON fc.id = sc.file_id' : '';
  const outJoin = scopeEdges ? 'JOIN effective_files ft ON ft.id = st.file_id' : '';

  const rows = db
    .prepare(
      `SELECT s.id, s.name, s.kind, s.is_exported, f.path AS file_path,
              COALESCE(in_deg.cnt, 0) AS fan_in,
              COALESCE(out_deg.cnt, 0) AS fan_out
         FROM effective_symbols s
         JOIN effective_files f ON f.id = s.file_id
         LEFT JOIN (
           SELECT sr.callee_id AS sid, COUNT(DISTINCT sr.caller_id) AS cnt
             FROM effective_symbol_refs sr
             JOIN effective_symbols sc ON sc.id = sr.caller_id
             ${inJoin}
            WHERE ${inWhere.join(' AND ')}
            GROUP BY sr.callee_id
         ) in_deg ON in_deg.sid = s.id
         LEFT JOIN (
           SELECT sr.caller_id AS sid, COUNT(DISTINCT sr.callee_id) AS cnt
             FROM effective_symbol_refs sr
             JOIN effective_symbols st ON st.id = sr.callee_id
             ${outJoin}
            WHERE ${outWhere.join(' AND ')}
            GROUP BY sr.caller_id
         ) out_deg ON out_deg.sid = s.id
        WHERE ${outerWhere.join(' AND ')}`,
    )
    .all(...inParams, ...outParams, ...outerParams) as Array<{
      id: number;
      name: string;
      kind: string;
      is_exported: number;
      file_path: string;
      fan_in: number;
      fan_out: number;
    }>;

  const hubs: ArchitectureHub[] = rows
    .filter((row) => row.fan_in > 0)
    .sort((a, b) => b.fan_in - a.fan_in || b.fan_out - a.fan_out || a.name.localeCompare(b.name))
    .slice(0, hubLimit)
    .map((row) => ({
      id: row.id,
      name: row.name,
      kind: row.kind,
      file: toRepoRelativePath(row.file_path, rootDir),
      fan_in: row.fan_in,
      fan_out: row.fan_out,
    }));

  const callableKinds = new Set(['function', 'method', 'constructor']);
  const entryPoints: ArchitectureEntryPoint[] = rows
    .filter((row) => row.fan_in === 0 && row.fan_out > 0 && callableKinds.has(row.kind))
    .sort((a, b) => b.is_exported - a.is_exported || b.fan_out - a.fan_out || a.name.localeCompare(b.name))
    .slice(0, entryLimit)
    .map((row) => ({
      id: row.id,
      name: row.name,
      kind: row.kind,
      file: toRepoRelativePath(row.file_path, rootDir),
      fan_out: row.fan_out,
      is_exported: row.is_exported === 1,
    }));

  return { hubs, entryPoints };
}

// ─── Handler ──────────────────────────────────────────────────────────────────

/** Produce architectural overview and graph-analysis insights for MCP agents. */
export function handler(db: Database.Database, args: ArchitectureArgs = {}): ArchitectureResult {
  const mode = args.mode ?? 'overview';
  const edgeKinds: EdgeKind = args.edge_kinds ?? 'both';
  const limit = clampLimit(args.limit, 30, 200);
  const maxLines = clampInt(args.max_lines_per_module, 500, 10, 10_000);
  const branch = args.branch;
  const language = args.language;
  const unit = args.unit;
  const fileScope = { branch, language, unit };
  const rootDir = resolveEffectiveRootDir(db, branch);

  if (mode === 'cycles') {
    const rawCycles = detectSymbolCycles(db, { edgeKinds, branch, language, unit });
    const sorted = [...rawCycles].sort((a, b) => b.length - a.length || (a[0] ?? 0) - (b[0] ?? 0));
    const shown = sorted.slice(0, limit);
    const meta = loadSymbolMetaMap(db, shown.flat(), rootDir);
    return {
      mode: 'cycles',
      total_cycles: rawCycles.length,
      cycles: shown.map((cycleIds) => ({
        size: cycleIds.length,
        symbols: cycleIds
          .map((id) => meta.get(id))
          .filter((sym): sym is ArchitectureSymbolRef => sym !== undefined),
      })),
    };
  }

  if (mode === 'components') {
    const scope = args.scope ?? 'symbol';
    const rawComponents = findConnectedComponents(db, { scope, edgeKinds, branch, language, unit });
    const sorted = [...rawComponents].sort((a, b) => b.length - a.length || (a[0] ?? 0) - (b[0] ?? 0));
    const shown = sorted.slice(0, limit);
    if (scope === 'file') {
      const fileMeta = loadFileMetaMap(db, shown.flat(), rootDir);
      return {
        mode: 'components',
        scope: 'file',
        total_components: rawComponents.length,
        components: shown.map((fileIds) => ({
          size: fileIds.length,
          files: fileIds
            .map((id) => fileMeta.get(id))
            .filter((file): file is { id: number; path: string } => file !== undefined),
        })),
      };
    }
    const symMeta = loadSymbolMetaMap(db, shown.flat(), rootDir);
    return {
      mode: 'components',
      scope: 'symbol',
      total_components: rawComponents.length,
      components: shown.map((symIds) => ({
        size: symIds.length,
        symbols: symIds
          .slice(0, 50)
          .map((id) => symMeta.get(id))
          .filter((sym): sym is ArchitectureSymbolRef => sym !== undefined),
      })),
    };
  }

  if (mode === 'clusters') {
    const rawClusters = clusterSymbols(db, {
      edgeKinds,
      branch,
      language,
      unit,
      maxLinesPerCluster: maxLines,
    });
    const shown = rawClusters.slice(0, limit);
    const symIds = shown.flatMap((c) => c.symbolIds.slice(0, 25));
    const fileIds = shown.flatMap((c) => c.fileIds);
    const symMeta = loadSymbolMetaMap(db, symIds, rootDir);
    const fileMeta = loadFileMetaMap(db, fileIds, rootDir);

    return {
      mode: 'clusters',
      total_clusters: rawClusters.length,
      clusters: shown.map((c) => ({
        id: c.id,
        total_lines: c.totalLines,
        files: c.fileIds
          .map((fid) => fileMeta.get(fid)?.path ?? `file:${fid}`)
          .sort(),
        symbol_count: c.symbolIds.length,
        symbols: c.symbolIds
          .slice(0, 25)
          .map((sid) => symMeta.get(sid))
          .filter((sym): sym is ArchitectureSymbolRef => sym !== undefined),
        depends_on: c.dependsOn,
        internal_edges: c.internalEdges,
        external_edges: c.externalEdges,
      })),
    };
  }

  // mode === 'overview'
  const summary = buildCodebaseSummary(db, {
    edgeKinds,
    branch,
    language,
    unit,
    maxLinesPerModule: maxLines,
  });

  // Language breakdown & top-level directory breakdown
  const statsWhere: string[] = [];
  const statsParams: Array<string | number> = [];
  appendFileScope(statsWhere, statsParams, 'f', fileScope);
  const whereClause = statsWhere.length > 0 ? `WHERE ${statsWhere.join(' AND ')}` : '';
  const fileStatsRows = db
    .prepare(
      `SELECT f.path, f.language, COUNT(s.id) AS sym_count
         FROM effective_files f
         LEFT JOIN effective_symbols s ON s.file_id = f.id
        ${whereClause}
        GROUP BY f.id, f.path, f.language`,
    )
    .all(...statsParams) as Array<{ path: string; language: string; sym_count: number }>;

  const languages: Record<string, number> = {};
  const dirStats = new Map<string, { files: number; symbols: number }>();
  for (const row of fileStatsRows) {
    languages[row.language] = (languages[row.language] ?? 0) + 1;
    const dir = resolveDirectorySegment(row.path, 2, rootDir);
    const entry = dirStats.get(dir) ?? { files: 0, symbols: 0 };
    entry.files++;
    entry.symbols += row.sym_count;
    dirStats.set(dir, entry);
  }

  const units = loadUnitsSummary(db, fileScope);

  const directories: ArchitectureDirectorySummary[] = [...dirStats.entries()]
    .map(([directory, stats]) => ({ directory, files: stats.files, symbols: stats.symbols }))
    .sort((a, b) => b.symbols - a.symbols || b.files - a.files || a.directory.localeCompare(b.directory))
    .slice(0, limit);

  const modules: ArchitectureModule[] = summary.modules.slice(0, limit).map((mod) => ({
    id: mod.id,
    files: mod.files.map((filePath) => toRepoRelativePath(filePath, rootDir)).sort(),
    symbol_count: mod.symbolCount,
    symbols: mod.symbols,
    total_lines: mod.totalLines,
    depends_on: mod.dependsOn,
    depended_on_by: mod.dependedOnBy,
  }));

  const { hubs, entryPoints } = computeHubsAndEntryPoints(
    db,
    fileScope,
    rootDir,
    Math.min(limit, 15),
    Math.min(limit, 15),
  );

  return {
    mode: 'overview',
    totals: {
      files: summary.totalFiles,
      symbols: summary.totalSymbols,
      edges: summary.totalEdges,
      lines: summary.totalLines,
      languages,
    },
    units,
    directories,
    modules,
    total_modules: summary.modules.length,
    hubs,
    entry_points: entryPoints,
    connected_components: summary.connectedComponents,
    cyclic_groups: summary.cyclicGroups,
  };
}
