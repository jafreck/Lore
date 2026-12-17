/**
 * @module queries/snippet
 *
 * Query operation: extract source-code snippets for a given file path and
 * optional line range directly from indexed source snapshots.
 */

import type { Database } from '../db/read-only.js';
import type { SnippetArgs } from './types.js';
import { getFileById } from '../db/queries/files.js';
import {
  presentationLineToStorage,
  storageLineToPresentation,
} from '../source-coordinates.js';
import { resolveIndexedFile, resolveSymbolAnchor, resolveSymbolRangeAnchor } from '../paths.js';

// ─── Handler ──────────────────────────────────────────────────────────────────

export type { SnippetArgs } from './types.js';

export interface SnippetContainingSymbol {
  id: number;
  name: string;
  kind: string;
  start_line: number;
  end_line: number;
  signature?: string | null;
  doc_comment?: string | null;
}

export interface SnippetResult {
  path: string;
  start_line: number;
  end_line: number;
  text: string;
  containing_symbol?: SnippetContainingSymbol;
}

interface SourceRow {
  source: string;
}

interface SymbolBounds {
  start_line: number;
  end_line: number;
}

function getIndexedSource(db: Database.Database, fileId: number, path: string): string {
  const row = db.prepare('SELECT source FROM effective_files WHERE id = ?').get(fileId) as SourceRow | undefined;
  if (!row) {
    throw new Error(`File not found in index: ${path}`);
  }
  return row.source;
}

function resolveSymbolBounds(
  db: Database.Database,
  fileId: number,
  path: string,
  symbol: string,
  branch?: string,
): SymbolBounds {
  const resolution = resolveSymbolRangeAnchor(db, { name: symbol, path, branch });
  if (resolution.outcome === 'missing') {
    throw new Error(`Symbol not found in indexed file: ${symbol} (${path})`);
  }
  if (resolution.outcome === 'ambiguous') {
    throw new Error(`Symbol is ambiguous in indexed file: ${symbol} (${path})`);
  }
  if (resolution.match.file_id !== fileId) throw new Error(`Symbol not found in indexed file: ${symbol} (${path})`);
  return { start_line: presentationLineToStorage(resolution.match.start_line), end_line: presentationLineToStorage(resolution.match.end_line) };
}

function formatContainingSymbol(
  sym: {
    id: number;
    name: string;
    kind: string;
    start_line: number;
    end_line: number;
    signature?: string | null;
    doc_comment?: string | null;
  },
): SnippetContainingSymbol {
  return {
    id: sym.id,
    name: sym.name,
    kind: sym.kind,
    start_line: sym.start_line,
    end_line: sym.end_line,
    ...(sym.signature != null ? { signature: sym.signature } : {}),
    ...(sym.doc_comment != null ? { doc_comment: sym.doc_comment } : {}),
  };
}

function sliceIndexedSource(
  raw: string,
  requestedStart: number,
  requestedEnd: number,
): { startLine: number; endLine: number; text: string } {
  const lines = raw.split('\n');
  const lineCount = lines.length;
  const startLine = Math.min(lineCount, Math.max(1, Math.floor(requestedStart)));
  const endLine = Math.min(lineCount, Math.max(startLine, Math.floor(requestedEnd)));
  return {
    startLine,
    endLine,
    text: lines.slice(presentationLineToStorage(startLine), endLine).join('\n'),
  };
}

function findContainingSymbol(
  db: Database.Database,
  fileId: number,
  startLine: number,
  endLine: number,
): SnippetContainingSymbol | undefined {
  const symbol = db
    .prepare(
      `SELECT id, name, kind, start_line, end_line, signature, doc_comment
        FROM effective_symbols
        WHERE file_id = ?
          AND start_line <= ?
          AND end_line >= ?
        ORDER BY (end_line - start_line) ASC, start_line DESC
        LIMIT 1`,
    )
    .get(
      fileId,
      presentationLineToStorage(startLine),
      presentationLineToStorage(endLine),
    ) as SnippetContainingSymbol | undefined;
  return symbol
    ? formatContainingSymbol({
        ...symbol,
        start_line: storageLineToPresentation(symbol.start_line),
        end_line: storageLineToPresentation(symbol.end_line),
      })
    : undefined;
}

/** Read source lines from indexed source snapshots for the given indexed file path or symbol ID. */
export function getSnippet(db: Database.Database, args: SnippetArgs): SnippetResult {
  if (args.symbol_id !== undefined) {
    if (args.symbol !== undefined || args.start_line !== undefined || args.end_line !== undefined) {
      throw new Error('Provide either `symbol_id`, `symbol`, or `start_line`/`end_line`, not a combination.');
    }
    const sym = resolveSymbolAnchor(db, { id: args.symbol_id, idNotFoundMessage: `Symbol not found in index: id=${args.symbol_id}` });
    if (!sym) throw new Error(`Symbol not found in index: id=${args.symbol_id}`);
    const fileRow = getFileById(db, sym.file_id, args.branch);
    if (!fileRow) throw new Error(`File not found in index for symbol id=${args.symbol_id}`);
    const raw = getIndexedSource(db, fileRow.id, fileRow.path);
    const { startLine, endLine, text } = sliceIndexedSource(raw, sym.start_line, sym.end_line);
    return {
      path: fileRow.path,
      start_line: startLine,
      end_line: endLine,
      text,
      containing_symbol: formatContainingSymbol({ ...sym, start_line: startLine, end_line: endLine }),
    };
  }

  if (!args.path || !args.path.trim()) {
    throw new Error('Provide either `path` or `symbol_id`.');
  }

  // Confirm the path is known to the index; supports both exact indexed and repo-relative paths.
  const fileRow = resolveIndexedFile(db, args.path, args.branch);
  if (!fileRow) {
    throw new Error(`File not found in index: ${args.path}`);
  }

  if (args.symbol !== undefined && (args.start_line !== undefined || args.end_line !== undefined)) {
    throw new Error('Provide either `symbol` or `start_line`/`end_line`, not both.');
  }

  const raw = getIndexedSource(db, fileRow.id, fileRow.path);
  let requestedStart = args.start_line ?? 1;
  let requestedEnd = args.end_line ?? Number.MAX_SAFE_INTEGER;

  if (args.symbol !== undefined) {
    const symbolName = args.symbol.trim();
    if (symbolName.length === 0) throw new Error('`symbol` must be a non-empty string.');
    const bounds = resolveSymbolBounds(db, fileRow.id, fileRow.path, symbolName, fileRow.branch);
    requestedStart = storageLineToPresentation(Math.floor(bounds.start_line));
    requestedEnd = storageLineToPresentation(Math.floor(bounds.end_line));
  }

  const { startLine, endLine, text } = sliceIndexedSource(raw, requestedStart, requestedEnd);
  const containingSymbol = findContainingSymbol(db, fileRow.id, startLine, endLine);
  return {
    path: fileRow.path,
    start_line: startLine,
    end_line: endLine,
    text,
    ...(containingSymbol ? { containing_symbol: containingSymbol } : {}),
  };
}
