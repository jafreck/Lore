/**
 * @module query/communities
 *
 * Read-only query implementations for hierarchical symbol communities
 * (`communityGraph` and `resolveCommunity`).
 */

import { compareText, type LineRange, mergeLineRanges } from '../db/ranges.js';
import type { Database } from '../db/schema.js';
import {
  CommunityNotFoundError,
  type CommunityGraphEdge,
  type CommunityGraphNode,
  type CommunityGraphOptions,
  type CommunityGraphResult,
  type CommunityNodeKind,
  type CommunityResolution,
  type CommunityScopeCrumb,
  type ResolveCommunityOptions,
  type ResolvedCommunityFile,
  type ResolvedCommunitySymbol,
  type SymbolKind,
} from '../types.js';

interface DbCommunityRow {
  id: string;
  parent_id: string | null;
  level: number;
  label: string;
  kind: CommunityNodeKind;
  hub_symbols_json: string;
  sample_files_json: string;
  symbol_count: number;
  file_count: number;
  total_lines: number;
  has_children: number;
}

interface DbCommunityEdgeRow {
  from_id: string;
  to_id: string;
  weight: number;
}

interface DbMemberRow {
  symbol_id: string | null;
  file_path: string;
  name: string | null;
  kind: SymbolKind | null;
  signature: string | null;
  start_line: number | null;
  end_line: number | null;
  file_lines: number;
  total_top: number;
}

const DEFAULT_MAX_NODES = 50;
const DEFAULT_MAX_EDGES = 200;
const DEFAULT_MAX_SYMBOLS = 200;

function clampInt(value: number | undefined, fallback: number, min: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.trunc(value));
}

function clampMaxSymbols(value: number | undefined): number {
  if (value === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
  return clampInt(value, DEFAULT_MAX_SYMBOLS, 0);
}

function clampLineSpan(start: number, end: number, fileLines: number): LineRange {
  const startLine = fileLines > 0 ? Math.max(1, Math.min(fileLines, start)) : Math.max(1, start);
  const endLine = Math.max(startLine, fileLines > 0 ? Math.min(fileLines, end) : end);
  return { start: startLine, end: endLine };
}

function buildScopeBreadcrumb(db: Database.Database, parentId: string): CommunityScopeCrumb[] {
  const selectParent = db.prepare('SELECT id, parent_id, label FROM communities WHERE id = ?');
  const crumbs: CommunityScopeCrumb[] = [];
  const seen = new Set<string>();
  let cur: string | null = parentId;
  while (cur !== null && !seen.has(cur)) {
    seen.add(cur);
    const row = selectParent.get(cur) as { id: string; parent_id: string | null; label: string } | undefined;
    if (!row) break;
    crumbs.push({ id: row.id, label: row.label });
    cur = row.parent_id;
  }
  crumbs.reverse();
  return crumbs;
}

export function queryCommunityGraph(
  db: Database.Database,
  options: CommunityGraphOptions = {},
): CommunityGraphResult {
  const maxNodes = clampInt(options.maxNodes, DEFAULT_MAX_NODES, 1);
  const maxEdges = clampInt(options.maxEdges, DEFAULT_MAX_EDGES, 0);
  const parentId = options.parentId ?? null;

  let allRows: DbCommunityRow[];
  let scope: CommunityScopeCrumb[];
  let level: number;
  let totalFiles = 0;
  let totalSymbols = 0;
  let totalLines = 0;

  if (parentId !== null) {
    const parentRow = db.prepare(
      'SELECT id, level, file_count, symbol_count, total_lines FROM communities WHERE id = ?',
    ).get(parentId) as
      | { id: string; level: number; file_count: number; symbol_count: number; total_lines: number }
      | undefined;
    if (!parentRow) {
      throw new CommunityNotFoundError(`Community not found: ${parentId}`);
    }
    scope = buildScopeBreadcrumb(db, parentId);
    allRows = db.prepare(`
      SELECT id, parent_id, level, label, kind, hub_symbols_json, sample_files_json,
             symbol_count, file_count, total_lines, has_children
      FROM communities
      WHERE parent_id = ?
      ORDER BY total_lines DESC, file_count DESC, id ASC
    `).all(parentId) as DbCommunityRow[];
    level = Math.max(0, parentRow.level - 1);
    totalFiles = parentRow.file_count;
    totalSymbols = parentRow.symbol_count;
    totalLines = parentRow.total_lines;
  } else {
    scope = [];
    allRows = db.prepare(`
      SELECT id, parent_id, level, label, kind, hub_symbols_json, sample_files_json,
             symbol_count, file_count, total_lines, has_children
      FROM communities
      WHERE parent_id IS NULL
      ORDER BY total_lines DESC, file_count DESC, id ASC
    `).all() as DbCommunityRow[];
    level = allRows.reduce((max, row) => Math.max(max, row.level), 0);
    totalFiles = (db.prepare('SELECT COUNT(*) AS c FROM files').get() as { c: number }).c;
    for (const row of allRows) {
      totalSymbols += row.symbol_count;
      totalLines += row.total_lines;
    }
  }

  const truncatedNodes = allRows.length > maxNodes;
  const visibleRows = truncatedNodes ? allRows.slice(0, maxNodes) : allRows;
  const visibleIds = new Set(visibleRows.map((r) => r.id));

  const nodes: CommunityGraphNode[] = visibleRows.map((row) => ({
    id: row.id,
    parentId: row.parent_id,
    label: row.label,
    kind: row.kind,
    level: row.level,
    fileCount: row.file_count,
    symbolCount: row.symbol_count,
    totalLines: row.total_lines,
    hubSymbols: JSON.parse(row.hub_symbols_json) as string[],
    sampleFiles: JSON.parse(row.sample_files_json) as string[],
    canDrillDown: row.has_children === 1,
  }));

  const rawEdges = (parentId !== null
    ? db.prepare(`
        SELECT from_id, to_id, weight
        FROM community_edges
        WHERE parent_id = ?
        ORDER BY weight DESC, from_id ASC, to_id ASC
      `).all(parentId)
    : db.prepare(`
        SELECT from_id, to_id, weight
        FROM community_edges
        WHERE parent_id IS NULL
        ORDER BY weight DESC, from_id ASC, to_id ASC
      `).all()) as DbCommunityEdgeRow[];

  const scopedEdges = rawEdges.filter((e) => visibleIds.has(e.from_id) && visibleIds.has(e.to_id));
  const truncatedEdges = scopedEdges.length > maxEdges;
  const edges: CommunityGraphEdge[] = (truncatedEdges ? scopedEdges.slice(0, maxEdges) : scopedEdges).map((e) => ({
    from: e.from_id,
    to: e.to_id,
    weight: e.weight,
  }));

  return {
    parentId,
    level,
    scope,
    nodes,
    edges,
    totals: {
      nodes: allRows.length,
      edges: rawEdges.length,
      files: totalFiles,
      symbols: totalSymbols,
      lines: totalLines,
    },
    truncatedNodes,
    truncatedEdges,
  };
}

export function queryResolveCommunity(
  db: Database.Database,
  communityId: string,
  options: ResolveCommunityOptions = {},
): CommunityResolution {
  const head = db.prepare(`
    SELECT id, parent_id, level, label, kind, hub_symbols_json, sample_files_json,
           file_count, symbol_count, total_lines, has_children
    FROM communities
    WHERE id = ?
  `).get(communityId) as DbCommunityRow | undefined;

  if (!head) {
    throw new CommunityNotFoundError(`Community not found: ${communityId}`);
  }

  const includeSymbols = options.includeSymbols ?? true;
  const maxSymbols = includeSymbols ? clampMaxSymbols(options.maxSymbols) : 0;
  const fetchSymbolDetails = includeSymbols && maxSymbols > 0;

  const rows = db.prepare(`
    WITH RECURSIVE subtree(id) AS (
      SELECT id FROM communities WHERE id = ?
      UNION ALL
      SELECT c.id FROM communities c JOIN subtree s ON c.parent_id = s.id
    ),
    member_rows AS (
      SELECT cm.symbol_id, cm.file_path
      FROM community_members cm
      JOIN subtree st ON st.id = cm.community_id
    ),
    file_totals AS (
      SELECT cm.file_path, COUNT(cm.symbol_id) AS total_top
      FROM community_members cm
      WHERE cm.file_path IN (SELECT DISTINCT file_path FROM member_rows)
      GROUP BY cm.file_path
    )
    SELECT mr.symbol_id, mr.file_path,
           ${fetchSymbolDetails ? 's.name, s.kind, s.signature,' : 'NULL AS name, NULL AS kind, NULL AS signature,'}
           s.start_line, s.end_line,
           f.line_count AS file_lines,
           COALESCE(ft.total_top, 0) AS total_top
    FROM member_rows mr
    JOIN files f ON f.path = mr.file_path
    LEFT JOIN symbols s ON s.id = mr.symbol_id
    LEFT JOIN file_totals ft ON ft.file_path = mr.file_path
    ORDER BY mr.file_path ASC, s.start_line ASC, mr.symbol_id ASC
  `).all(communityId) as DbMemberRow[];

  const byFile = new Map<string, { fileLines: number; totalTop: number; spans: LineRange[] }>();
  const symbols: ResolvedCommunitySymbol[] = [];
  let truncatedSymbols = false;

  for (const row of rows) {
    let entry = byFile.get(row.file_path);
    if (!entry) {
      entry = { fileLines: row.file_lines, totalTop: row.total_top, spans: [] };
      byFile.set(row.file_path, entry);
    }
    if (row.symbol_id !== null && row.start_line !== null && row.end_line !== null) {
      const span = clampLineSpan(row.start_line, row.end_line, row.file_lines);
      entry.spans.push(span);
      if (includeSymbols) {
        if (symbols.length < maxSymbols) {
          if (row.name !== null && row.kind !== null) {
            symbols.push({
              id: row.symbol_id,
              filePath: row.file_path,
              name: row.name,
              kind: row.kind,
              signature: row.signature,
              startLine: span.start,
              endLine: span.end,
            });
          }
        } else {
          truncatedSymbols = true;
        }
      }
    }
  }

  const filePaths = [...byFile.keys()].sort(compareText);
  const wholeFiles: string[] = [];
  const partialFiles: ResolvedCommunityFile[] = [];

  for (const filePath of filePaths) {
    const entry = byFile.get(filePath)!;
    const isWhole = entry.totalTop === 0 || entry.spans.length >= entry.totalTop;
    if (isWhole) {
      wholeFiles.push(filePath);
    } else {
      const ranges = mergeLineRanges(entry.spans, entry.fileLines);
      const ownedLines = ranges.reduce((acc, r) => acc + (r.end - r.start + 1), 0);
      partialFiles.push({
        filePath,
        totalLines: entry.fileLines,
        ownedLines,
        ranges,
      });
    }
  }

  return {
    id: head.id,
    parentId: head.parent_id,
    label: head.label,
    kind: head.kind,
    level: head.level,
    fileCount: head.file_count,
    symbolCount: head.symbol_count,
    totalLines: head.total_lines,
    hubSymbols: JSON.parse(head.hub_symbols_json) as string[],
    sampleFiles: JSON.parse(head.sample_files_json) as string[],
    canDrillDown: head.has_children === 1,
    wholeFiles,
    partialFiles,
    symbols,
    truncatedSymbols,
  };
}
