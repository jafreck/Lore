/**
 * @module lore-server/tools/snippet
 *
 * MCP tool: extract source-code snippets for a given file path and
 * optional line range directly from indexed source snapshots.
 */

import type { Database } from '../../db/read-only.js';
import { getFileById } from '../../db/queries/files.js';
import { getSymbolById } from '../../db/queries/symbols.js';
import {
  presentationLineToStorage,
  storageLineToPresentation,
} from '../../source-coordinates.js';
import { resolveIndexedFile } from '../path-resolution.js';

// ─── Tool definition ──────────────────────────────────────────────────────────

export const toolDef = {
  name: 'lore_snippet',
  description:
    'Return source lines from indexed snapshots for a file path (repo-relative or absolute) or a symbol_id recorded in the index. ' +
    'Provide `symbol_id` to extract a specific symbol directly, or provide `path` with optional `symbol` or `start_line`/`end_line` (1-based, inclusive).',
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'File path (repo-relative or absolute) as stored in the knowledge-base index. Optional when `symbol_id` is provided.',
      },
      symbol_id: {
        type: 'integer',
        minimum: 1,
        description: 'Optional indexed symbol ID to resolve file path and line bounds directly without needing `path`.',
      },
      start_line: {
        type: 'number',
        description: 'First line to include (1-based, inclusive).  Defaults to 1.',
      },
      end_line: {
        type: 'number',
        description: 'Last line to include (1-based, inclusive).  Defaults to end-of-file.',
      },
      symbol: {
        type: 'string',
        description: 'Optional symbol name to resolve snippet bounds from indexed symbol metadata.',
      },
      branch: {
        type: 'string',
        description: 'Optional branch to disambiguate the file path.',
      },
    },
    required: [],
  },
} as const;

// ─── Handler ──────────────────────────────────────────────────────────────────

export interface SnippetArgs {
  path?: string;
  symbol_id?: number;
  start_line?: number;
  end_line?: number;
  symbol?: string;
  branch?: string;
}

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
): SymbolBounds {
  const matches = db
    .prepare(
      'SELECT start_line, end_line FROM effective_symbols WHERE file_id = ? AND name = ? COLLATE NOCASE ORDER BY start_line ASC, end_line ASC',
    )
    .all(fileId, symbol) as SymbolBounds[];

  if (matches.length === 0) {
    throw new Error(`Symbol not found in indexed file: ${symbol} (${path})`);
  }
  if (matches.length > 1) {
    throw new Error(`Symbol is ambiguous in indexed file: ${symbol} (${path})`);
  }
  const [match] = matches;
  if (!match) {
    throw new Error(`Symbol not found in indexed file: ${symbol} (${path})`);
  }
  return match;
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
    ? {
        id: symbol.id,
        name: symbol.name,
        kind: symbol.kind,
        start_line: storageLineToPresentation(symbol.start_line),
        end_line: storageLineToPresentation(symbol.end_line),
        ...(symbol.signature !== null && symbol.signature !== undefined ? { signature: symbol.signature } : {}),
        ...(symbol.doc_comment !== null && symbol.doc_comment !== undefined ? { doc_comment: symbol.doc_comment } : {}),
      }
    : undefined;
}

/** Read source lines from indexed source snapshots for the given indexed file path or symbol ID. */
export function handler(db: Database.Database, args: SnippetArgs): SnippetResult {
  if (args.symbol_id !== undefined) {
    if (args.symbol !== undefined || args.start_line !== undefined || args.end_line !== undefined) {
      throw new Error('Provide either `symbol_id`, `symbol`, or `start_line`/`end_line`, not a combination.');
    }
    const sym = getSymbolById(db, args.symbol_id);
    if (!sym) {
      throw new Error(`Symbol not found in index: id=${args.symbol_id}`);
    }
    const fileRow = getFileById(db, sym.file_id, args.branch);
    if (!fileRow) {
      throw new Error(`File not found in index for symbol id=${args.symbol_id}`);
    }
    const raw = getIndexedSource(db, fileRow.id, fileRow.path);
    const lines = raw.split('\n');
    const lineCount = lines.length;
    const startLine = Math.min(lineCount, Math.max(1, Math.floor(sym.start_line)));
    const endLine = Math.min(lineCount, Math.max(startLine, Math.floor(sym.end_line)));
    const text = lines.slice(presentationLineToStorage(startLine), endLine).join('\n');
    return {
      path: fileRow.path,
      start_line: startLine,
      end_line: endLine,
      text,
      containing_symbol: {
        id: sym.id,
        name: sym.name,
        kind: sym.kind,
        start_line: startLine,
        end_line: endLine,
        ...(sym.signature !== null ? { signature: sym.signature } : {}),
        ...(sym.doc_comment !== null ? { doc_comment: sym.doc_comment } : {}),
      },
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
  const lines = raw.split('\n');
  const lineCount = lines.length;

  let startLine: number;
  let endLine: number;

  if (args.symbol !== undefined) {
    const symbolName = args.symbol.trim();
    if (symbolName.length === 0) {
      throw new Error('`symbol` must be a non-empty string.');
    }
    const bounds = resolveSymbolBounds(db, fileRow.id, fileRow.path, symbolName);
    startLine = Math.min(
      lineCount,
      Math.max(1, storageLineToPresentation(Math.floor(bounds.start_line))),
    );
    endLine = Math.min(
      lineCount,
      Math.max(startLine, storageLineToPresentation(Math.floor(bounds.end_line))),
    );
  } else {
    startLine = Math.min(lineCount, Math.max(1, Math.floor(args.start_line ?? 1)));
    endLine = Math.min(lineCount, Math.max(startLine, Math.floor(args.end_line ?? lineCount)));
  }

  const text = lines.slice(presentationLineToStorage(startLine), endLine).join('\n');
  const containingSymbol = findContainingSymbol(db, fileRow.id, startLine, endLine);

  if (containingSymbol) {
    return {
      path: fileRow.path,
      start_line: startLine,
      end_line: endLine,
      text,
      containing_symbol: containingSymbol,
    };
  }

  return { path: fileRow.path, start_line: startLine, end_line: endLine, text };
}
