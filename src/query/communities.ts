import type { Database } from '../db/schema.js';
import {
  CommunityNotFoundError,
  type CommunityDeclaration,
  type CommunityGraphEdge,
  type CommunityGraphNode,
  type CommunityGraphOptions,
  type CommunityGraphResult,
  type CommunityNodeKind,
  type CommunityResolution,
  type CommunityScopeCrumb,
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
  start_line: number | null;
  end_line: number | null;
  file_lines: number;
}

interface DbDeclarationRow {
  id: string;
  file_path: string;
  name: string;
  kind: SymbolKind;
  signature: string | null;
  start_line: number;
  end_line: number;
}

const DEFAULT_MAX_NODES = 50;
const DEFAULT_MAX_EDGES = 200;
const DEFAULT_MAX_DECLARATION_BYTES = 32 * 1024;

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function clampInt(value: number | undefined, fallback: number, min: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.trunc(value));
}

function mergeRanges(spans: ReadonlyArray<{ start: number; end: number }>, fileLines: number): Array<{ start: number; end: number }> {
  if (spans.length === 0 || fileLines <= 0) return [];
  const sorted = spans
    .map((s) => ({
      start: Math.max(1, Math.min(fileLines, s.start)),
      end: Math.max(1, Math.min(fileLines, s.end)),
    }))
    .filter((s) => s.end >= s.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  if (sorted.length === 0) return [];
  const merged: Array<{ start: number; end: number }> = [{ ...sorted[0]! }];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!;
    const prev = merged[merged.length - 1]!;
    if (cur.start <= prev.end + 1) {
      if (cur.end > prev.end) prev.end = cur.end;
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

function findStronglyConnectedCycles(
  nodeIds: readonly string[],
  edges: readonly CommunityGraphEdge[],
): string[][] {
  const indexById = new Map<string, number>();
  nodeIds.forEach((id, i) => indexById.set(id, i));
  const adjacency: number[][] = Array.from({ length: nodeIds.length }, () => []);
  for (const edge of edges) {
    const from = indexById.get(edge.from);
    const to = indexById.get(edge.to);
    if (from !== undefined && to !== undefined && from !== to) {
      adjacency[from]!.push(to);
    }
  }

  let nextIndex = 0;
  const indices = new Int32Array(nodeIds.length).fill(-1);
  const lowlink = new Int32Array(nodeIds.length);
  const onStack = new Uint8Array(nodeIds.length);
  const stack: number[] = [];
  const cycles: string[][] = [];

  const visit = (v: number): void => {
    indices[v] = nextIndex;
    lowlink[v] = nextIndex;
    nextIndex++;
    stack.push(v);
    onStack[v] = 1;

    for (const w of adjacency[v]!) {
      if (indices[w] === -1) {
        visit(w);
        if (lowlink[w]! < lowlink[v]!) lowlink[v] = lowlink[w]!;
      } else if (onStack[w]) {
        if (indices[w]! < lowlink[v]!) lowlink[v] = indices[w]!;
      }
    }

    if (lowlink[v] === indices[v]) {
      const comp: string[] = [];
      for (;;) {
        const w = stack.pop()!;
        onStack[w] = 0;
        comp.push(nodeIds[w]!);
        if (w === v) break;
      }
      if (comp.length > 1) {
        comp.sort(compareText);
        cycles.push(comp);
      }
    }
  };

  for (let i = 0; i < nodeIds.length; i++) {
    if (indices[i] === -1) visit(i);
  }
  cycles.sort((a, b) => compareText(a[0]!, b[0]!));
  return cycles;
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

function findEntryPointOwners(
  db: Database.Database,
  returnedIds: ReadonlySet<string>,
  entryPoints: readonly string[],
): Set<string> {
  const owners = new Set<string>();
  if (entryPoints.length === 0 || returnedIds.size === 0) return owners;
  const placeholders = entryPoints.map(() => '?').join(', ');
  const leafRows = db.prepare(
    `SELECT DISTINCT community_id FROM community_members WHERE file_path IN (${placeholders})`,
  ).all(...entryPoints) as Array<{ community_id: string }>;
  const selectParent = db.prepare('SELECT parent_id FROM communities WHERE id = ?');

  for (const { community_id } of leafRows) {
    let cur: string | null = community_id;
    const seen = new Set<string>();
    while (cur !== null && !seen.has(cur)) {
      if (returnedIds.has(cur)) {
        owners.add(cur);
        break;
      }
      seen.add(cur);
      const row = selectParent.get(cur) as { parent_id: string | null } | undefined;
      cur = row?.parent_id ?? null;
    }
  }
  return owners;
}

function loadBoundedDeclarations(
  db: Database.Database,
  nodeIds: readonly string[],
  maxBytes: number,
): Record<string, CommunityDeclaration[]> | undefined {
  if (nodeIds.length === 0 || maxBytes <= 0) return undefined;
  const placeholders = nodeIds.map(() => '?').join(', ');
  const rows = db.prepare(`
    WITH RECURSIVE subtree(id) AS (
      SELECT id FROM communities WHERE id IN (${placeholders})
      UNION ALL
      SELECT c.id FROM communities c JOIN subtree s ON c.parent_id = s.id
    )
    SELECT DISTINCT s.id, s.file_path, s.name, s.kind, s.signature, s.start_line, s.end_line
    FROM community_members cm
    JOIN subtree st ON st.id = cm.community_id
    JOIN symbols s ON s.id = cm.symbol_id
    ORDER BY s.file_path ASC, s.start_line ASC, s.id ASC
  `).all(...nodeIds) as DbDeclarationRow[];

  const result: Record<string, CommunityDeclaration[]> = {};
  let approxBytes = 2;
  for (const row of rows) {
    const entry: CommunityDeclaration = {
      id: row.id,
      name: row.name,
      kind: row.kind,
      signature: row.signature,
      startLine: row.start_line,
      endLine: row.end_line,
    };
    const itemBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 2;
    const fileHeaderBytes = result[row.file_path] ? 0 : Buffer.byteLength(row.file_path, 'utf8') + 6;
    if (approxBytes + itemBytes + fileHeaderBytes > maxBytes) {
      return undefined;
    }
    approxBytes += itemBytes + fileHeaderBytes;
    let list = result[row.file_path];
    if (!list) {
      list = [];
      result[row.file_path] = list;
    }
    list.push(entry);
  }
  return result;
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
  let edgeScopeKey: string;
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
    edgeScopeKey = parentId;
    level = allRows[0]?.level ?? Math.max(0, parentRow.level - 1);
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
    edgeScopeKey = '';
    level = allRows[0]?.level ?? 0;
    const fileTotals = db.prepare(
      'SELECT COUNT(*) AS files, COALESCE(SUM(line_count), 0) AS lines FROM files',
    ).get() as { files: number; lines: number };
    totalFiles = fileTotals.files;
    totalLines = fileTotals.lines;
    for (const row of allRows) {
      totalSymbols += row.symbol_count;
    }
  }

  const truncatedNodes = allRows.length > maxNodes;
  const visibleRows = truncatedNodes ? allRows.slice(0, maxNodes) : allRows;
  const visibleIds = new Set(visibleRows.map((r) => r.id));

  const entryOwners = findEntryPointOwners(db, visibleIds, options.entryPoints ?? []);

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
    hasEntryPoint: entryOwners.has(row.id),
  }));

  const rawEdges = db.prepare(`
    SELECT from_id, to_id, weight
    FROM community_edges
    WHERE parent_id = ?
    ORDER BY weight DESC, from_id ASC, to_id ASC
  `).all(edgeScopeKey) as DbCommunityEdgeRow[];

  const scopedEdges = rawEdges.filter((e) => visibleIds.has(e.from_id) && visibleIds.has(e.to_id));
  const truncatedEdges = scopedEdges.length > maxEdges;
  const edges: CommunityGraphEdge[] = (truncatedEdges ? scopedEdges.slice(0, maxEdges) : scopedEdges).map((e) => ({
    from: e.from_id,
    to: e.to_id,
    weight: e.weight,
  }));

  const cycles = findStronglyConnectedCycles(
    nodes.map((n) => n.id),
    edges,
  );

  const result: CommunityGraphResult = {
    parentId,
    level,
    scope,
    nodes,
    edges,
    cycles,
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

  if (options.includeDeclarations) {
    const budget = clampInt(options.maxDeclarationsBytes, DEFAULT_MAX_DECLARATION_BYTES, 1);
    const declarations = loadBoundedDeclarations(
      db,
      nodes.map((n) => n.id),
      budget,
    );
    if (declarations !== undefined) {
      result.declarations = declarations;
    }
  }

  return result;
}

export function queryResolveCommunity(
  db: Database.Database,
  communityId: string,
): CommunityResolution {
  const head = db.prepare(`
    SELECT id, parent_id, level, label, file_count, symbol_count, total_lines, has_children
    FROM communities
    WHERE id = ?
  `).get(communityId) as
    | {
        id: string;
        parent_id: string | null;
        level: number;
        label: string;
        file_count: number;
        symbol_count: number;
        total_lines: number;
        has_children: number;
      }
    | undefined;

  if (!head) {
    throw new CommunityNotFoundError(`Community not found: ${communityId}`);
  }

  const rows = db.prepare(`
    WITH RECURSIVE subtree(id) AS (
      SELECT id FROM communities WHERE id = ?
      UNION ALL
      SELECT c.id FROM communities c JOIN subtree s ON c.parent_id = s.id
    )
    SELECT cm.symbol_id, cm.file_path,
           s.name, s.kind, s.start_line, s.end_line,
           f.line_count AS file_lines
    FROM community_members cm
    JOIN subtree st ON st.id = cm.community_id
    JOIN files f ON f.path = cm.file_path
    LEFT JOIN symbols s ON s.id = cm.symbol_id
    ORDER BY cm.file_path ASC, s.start_line ASC, cm.symbol_id ASC
  `).all(communityId) as DbMemberRow[];

  const byFile = new Map<string, { fileLines: number; symbols: ResolvedCommunitySymbol[] }>();
  const symbols: ResolvedCommunitySymbol[] = [];

  for (const row of rows) {
    let entry = byFile.get(row.file_path);
    if (!entry) {
      entry = { fileLines: row.file_lines, symbols: [] };
      byFile.set(row.file_path, entry);
    }
    if (row.symbol_id !== null && row.name !== null && row.kind !== null && row.start_line !== null && row.end_line !== null) {
      const sym: ResolvedCommunitySymbol = {
        file: row.file_path,
        symbolId: row.symbol_id,
        name: row.name,
        kind: row.kind,
        startLine: row.start_line,
        endLine: row.end_line,
      };
      entry.symbols.push(sym);
      symbols.push(sym);
    }
  }

  const filePaths = [...byFile.keys()].sort(compareText);
  const totalTopByFile = new Map<string, number>();
  if (filePaths.length > 0) {
    const chunkSize = 500;
    for (let i = 0; i < filePaths.length; i += chunkSize) {
      const chunk = filePaths.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const countRows = db.prepare(`
        SELECT file_path, COUNT(*) AS cnt
        FROM community_members
        WHERE file_path IN (${placeholders}) AND symbol_id IS NOT NULL
        GROUP BY file_path
      `).all(...chunk) as Array<{ file_path: string; cnt: number }>;
      for (const r of countRows) totalTopByFile.set(r.file_path, r.cnt);
    }
  }

  const wholeFiles: string[] = [];
  const partialFiles: ResolvedCommunityFile[] = [];

  for (const file of filePaths) {
    const entry = byFile.get(file)!;
    const totalTop = totalTopByFile.get(file) ?? 0;
    const isWhole = totalTop === 0 || entry.symbols.length >= totalTop;
    if (isWhole) {
      wholeFiles.push(file);
    } else {
      const ranges = mergeRanges(
        entry.symbols.map((s) => ({ start: s.startLine, end: s.endLine })),
        entry.fileLines,
      );
      const ownedLines = ranges.reduce((acc, r) => acc + (r.end - r.start + 1), 0);
      partialFiles.push({
        file,
        ownership: 'partial',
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
    level: head.level,
    fileCount: head.file_count,
    symbolCount: head.symbol_count,
    totalLines: head.total_lines,
    canDrillDown: head.has_children === 1,
    wholeFiles,
    partialFiles,
    symbols,
  };
}
