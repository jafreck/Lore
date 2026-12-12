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
import { clampInt, clampLimit } from '../../db/queries/helpers.js';
import {
  buildCodebaseSummary,
  clusterSymbols,
  detectSymbolCycles,
  findConnectedComponents,
  normalizeUnitFilter,
  unitFileExistsClause,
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
  language: z.string().optional().describe('Optional source language filter to scope the analysis.'),
  unit: z
    .string()
    .optional()
    .describe('Optional project unit filter (matches unit_key or root_path) to scope the analysis.'),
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

export interface ArchitectureModule {
  id: number;
  files: string[];
  symbol_count: number;
  symbols: string[];
  total_lines: number;
  depends_on: number[];
  depended_on_by: number[];
}

export interface ArchitectureUnitSummary {
  id: string;
  root_path: string;
  ecosystem: string;
  languages: string[];
  files: number;
  symbols: number;
  tier: string;
}

export interface ArchitectureCrossLanguageEdges {
  total: number;
  idl_contract: number;
  ffi_binding: number;
  other: number;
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
  cross_language_edges: ArchitectureCrossLanguageEdges;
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

function computeHubsAndEntryPoints(
  db: Database.Database,
  branch: string | undefined,
  language: string | undefined,
  unit: string | undefined,
  rootDir: string | undefined,
  hubLimit: number,
  entryLimit: number,
): { hubs: ArchitectureHub[]; entryPoints: ArchitectureEntryPoint[] } {
  const outerConditions: string[] = ['(COALESCE(in_deg.cnt, 0) > 0 OR COALESCE(out_deg.cnt, 0) > 0)'];
  const outerParams: Array<string | number> = [];

  const inConditions: string[] = ['sr.callee_id IS NOT NULL', 'sr.caller_id != sr.callee_id'];
  const inParams: Array<string | number> = [];
  const outConditions: string[] = ['sr.callee_id IS NOT NULL', 'sr.caller_id != sr.callee_id'];
  const outParams: Array<string | number> = [];

  if (branch !== undefined) {
    outerConditions.push('f.branch = ?');
    outerParams.push(branch);
  }
  if (language !== undefined) {
    outerConditions.push('f.language = ?');
    outerParams.push(language);
    inConditions.push('fc.language = ?');
    inParams.push(language);
    outConditions.push('ft.language = ?');
    outParams.push(language);
  }
  if (unit !== undefined) {
    outerConditions.push(unitFileExistsClause('f'));
    outerParams.push(unit, unit);
    inConditions.push(unitFileExistsClause('fc'));
    inParams.push(unit, unit);
    outConditions.push(unitFileExistsClause('ft'));
    outParams.push(unit, unit);
  }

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
             JOIN effective_files fc ON fc.id = sc.file_id
            WHERE ${inConditions.join(' AND ')}
            GROUP BY sr.callee_id
         ) in_deg ON in_deg.sid = s.id
         LEFT JOIN (
           SELECT sr.caller_id AS sid, COUNT(DISTINCT sr.callee_id) AS cnt
             FROM effective_symbol_refs sr
             JOIN effective_symbols st ON st.id = sr.callee_id
             JOIN effective_files ft ON ft.id = st.file_id
            WHERE ${outConditions.join(' AND ')}
            GROUP BY sr.caller_id
         ) out_deg ON out_deg.sid = s.id
        WHERE ${outerConditions.join(' AND ')}`,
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

function computeUnitSummaries(
  db: Database.Database,
  branch: string | undefined,
  language: string | undefined,
  unit: string | undefined,
): ArchitectureUnitSummary[] {
  const fileJoinClauses: string[] = ['f.unit_id = u.id'];
  const params: Array<string | number> = [];

  if (branch !== undefined) {
    fileJoinClauses.push('f.branch = ?');
    params.push(branch);
  }
  if (language !== undefined) {
    fileJoinClauses.push('f.language = ?');
    params.push(language);
  }

  const unitWhereClauses: string[] = [];
  if (branch !== undefined) {
    unitWhereClauses.push('u.branch = ?');
    params.push(branch);
  }
  if (unit !== undefined) {
    unitWhereClauses.push('(u.unit_key = ? OR u.root_path = ?)');
    params.push(unit, unit);
  }

  const unitWhereSql = unitWhereClauses.length > 0 ? `WHERE ${unitWhereClauses.join(' AND ')}` : '';

  const rows = db
    .prepare(
      `SELECT u.unit_key AS id,
              u.root_path,
              u.ecosystem,
              u.tier,
              f.id AS file_id,
              f.language,
              COUNT(s.id) AS sym_count
         FROM effective_project_units u
         LEFT JOIN effective_files f ON ${fileJoinClauses.join(' AND ')}
         LEFT JOIN effective_symbols s ON s.file_id = f.id
        ${unitWhereSql}
        GROUP BY u.id, u.unit_key, u.root_path, u.ecosystem, u.tier, f.id, f.language
        ORDER BY u.unit_key ASC`,
    )
    .all(...params) as Array<{
      id: string;
      root_path: string;
      ecosystem: string;
      tier: string;
      file_id: number | null;
      language: string | null;
      sym_count: number;
    }>;

  const grouped = new Map<
    string,
    {
      id: string;
      root_path: string;
      ecosystem: string;
      tier: string;
      languages: Set<string>;
      files: number;
      symbols: number;
    }
  >();

  for (const row of rows) {
    let entry = grouped.get(row.id);
    if (!entry) {
      entry = {
        id: row.id,
        root_path: row.root_path,
        ecosystem: row.ecosystem,
        tier: row.tier,
        languages: new Set<string>(),
        files: 0,
        symbols: 0,
      };
      grouped.set(row.id, entry);
    }
    if (row.file_id !== null) {
      entry.files++;
      entry.symbols += row.sym_count;
      if (row.language) {
        entry.languages.add(row.language);
      }
    }
  }

  const summaries: ArchitectureUnitSummary[] = [];
  for (const entry of grouped.values()) {
    if (language !== undefined && entry.files === 0) continue;
    summaries.push({
      id: entry.id,
      root_path: entry.root_path,
      ecosystem: entry.ecosystem,
      languages: [...entry.languages].sort(),
      files: entry.files,
      symbols: entry.symbols,
      tier: entry.tier,
    });
  }

  summaries.sort((a, b) => b.files - a.files || a.id.localeCompare(b.id));
  return summaries;
}

function computeCrossLanguageEdges(
  db: Database.Database,
  branch: string | undefined,
  language: string | undefined,
  unit: string | undefined,
): ArchitectureCrossLanguageEdges {
  const buildFilter = (): { clauses: string[]; params: Array<string | number> } => {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (branch !== undefined) {
      clauses.push('f_src.branch = ?');
      params.push(branch);
    }
    if (language !== undefined) {
      clauses.push('(f_src.language = ? OR f_dst.language = ?)');
      params.push(language, language);
    }
    if (unit !== undefined) {
      clauses.push(`(${unitFileExistsClause('f_src')} OR ${unitFileExistsClause('f_dst')})`);
      params.push(unit, unit, unit, unit);
    }
    return { clauses, params };
  };

  const refFilter = buildFilter();
  const refExtra = refFilter.clauses.length > 0 ? `AND ${refFilter.clauses.join(' AND ')}` : '';
  const refRows = db
    .prepare(
      `SELECT sr.resolution_method, COUNT(*) AS cnt
         FROM effective_symbol_refs sr
         JOIN effective_symbols s_src ON s_src.id = sr.caller_id
         JOIN effective_files f_src ON f_src.id = s_src.file_id
         JOIN effective_symbols s_dst ON s_dst.id = sr.callee_id
         JOIN effective_files f_dst ON f_dst.id = s_dst.file_id
        WHERE sr.callee_id IS NOT NULL
          AND (f_src.language != f_dst.language OR sr.resolution_method IN ('idl_contract', 'ffi_binding'))
          ${refExtra}
        GROUP BY sr.resolution_method`,
    )
    .all(...refFilter.params) as Array<{ resolution_method: string; cnt: number }>;

  const relFilter = buildFilter();
  const relExtra = relFilter.clauses.length > 0 ? `AND ${relFilter.clauses.join(' AND ')}` : '';
  const relRows = db
    .prepare(
      `SELECT rel.resolution_method, COUNT(*) AS cnt
         FROM effective_symbol_relationships rel
         JOIN effective_symbols s_src ON s_src.id = rel.source_symbol_id
         JOIN effective_files f_src ON f_src.id = s_src.file_id
         JOIN effective_symbols s_dst ON s_dst.id = rel.target_symbol_id
         JOIN effective_files f_dst ON f_dst.id = s_dst.file_id
        WHERE rel.source_symbol_id IS NOT NULL
          AND rel.target_symbol_id IS NOT NULL
          AND (f_src.language != f_dst.language OR rel.resolution_method IN ('idl_contract', 'ffi_binding'))
          ${relExtra}
        GROUP BY rel.resolution_method`,
    )
    .all(...relFilter.params) as Array<{ resolution_method: string; cnt: number }>;

  let idlContract = 0;
  let ffiBinding = 0;
  let other = 0;

  for (const row of [...refRows, ...relRows]) {
    if (row.resolution_method === 'idl_contract') {
      idlContract += row.cnt;
    } else if (row.resolution_method === 'ffi_binding') {
      ffiBinding += row.cnt;
    } else {
      other += row.cnt;
    }
  }

  return {
    total: idlContract + ffiBinding + other,
    idl_contract: idlContract,
    ffi_binding: ffiBinding,
    other,
  };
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
  const unit = args.unit !== undefined ? normalizeUnitFilter(args.unit) : undefined;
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
  const fileStatConditions: string[] = [];
  const fileStatParams: Array<string | number> = [];
  if (branch !== undefined) {
    fileStatConditions.push('f.branch = ?');
    fileStatParams.push(branch);
  }
  if (language !== undefined) {
    fileStatConditions.push('f.language = ?');
    fileStatParams.push(language);
  }
  if (unit !== undefined) {
    fileStatConditions.push(unitFileExistsClause('f'));
    fileStatParams.push(unit, unit);
  }
  const fileStatsWhere = fileStatConditions.length > 0 ? `WHERE ${fileStatConditions.join(' AND ')}` : '';
  const fileStatsRows = db
    .prepare(
      `SELECT f.path, f.language, COUNT(s.id) AS sym_count
         FROM effective_files f
         LEFT JOIN effective_symbols s ON s.file_id = f.id
        ${fileStatsWhere}
        GROUP BY f.id, f.path, f.language`,
    )
    .all(...fileStatParams) as Array<{ path: string; language: string; sym_count: number }>;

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
    branch,
    language,
    unit,
    rootDir,
    Math.min(limit, 15),
    Math.min(limit, 15),
  );

  const units = computeUnitSummaries(db, branch, language, unit);
  const crossLanguageEdges = computeCrossLanguageEdges(db, branch, language, unit);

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
    cross_language_edges: crossLanguageEdges,
    directories,
    modules,
    total_modules: summary.modules.length,
    hubs,
    entry_points: entryPoints,
    connected_components: summary.connectedComponents,
    cyclic_groups: summary.cyclicGroups,
  };
}
