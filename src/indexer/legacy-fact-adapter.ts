import type { EdgeKey, FileKey, SymbolKey } from '../services/contracts.js';
import type { LspExistingSymbol, LspStructuralReader } from './providers/lsp-state.js';
import { getPipelineFactStore, SqliteFactStore } from './fact-store.js';
import { legacyAbsolutePath } from './legacy-paths.js';
import type { PipelineContext } from './pipeline.js';

/** Use the coordinator's canonical fact store or the same real SQLite routing for standalone stages. */
export function legacyFactStore(context: PipelineContext): SqliteFactStore {
  if (context.stagePorts?.facts instanceof SqliteFactStore) return context.stagePorts.facts;
  if (typeof context.db?.prepare !== 'function') {
    throw new Error('A real SQLite database or an injected FactStore is required');
  }
  return getPipelineFactStore(context);
}

type SymbolRow = {
  id: number; file_id: number; name: string; kind: string; start_line: number; start_character: number | null;
  end_line: number; end_character: number | null; selection_line: number | null; selection_character: number | null;
  signature: string | null; parent_symbol_id: number | null;
};

/** Reads effective facts for baseline planning and LSP enrichment without exposing SQLite identifiers. */
export function legacyStructuralReader(
  context: PipelineContext,
  branch = context.run.branch,
): LspStructuralReader {
  const store = legacyFactStore(context);
  const db = context.db;
  const fileId = (key: FileKey, effective: boolean): number | undefined => {
    const absolute = legacyAbsolutePath(context.walkerConfig.rootDir, key);
    const row = effective
      ? db.prepare('SELECT id FROM effective_files WHERE path = ? AND branch = ?').get(absolute, branch)
      : db.prepare('SELECT id FROM files WHERE path = ? AND branch = ? AND layer = ? AND generation = ?')
        .get(absolute, branch, context.run.kind, context.run.generation);
    return (row as { id: number } | undefined)?.id;
  };
  const symbols = (id: number, file: FileKey): LspExistingSymbol[] => {
    const rows = db.prepare(`SELECT id, file_id, name, kind, start_line, start_character, end_line, end_character,
      selection_line, selection_character, signature, parent_symbol_id FROM symbols WHERE file_id = ? ORDER BY id`)
      .all(id) as SymbolRow[];
    const byId = new Map(rows.map(row => [row.id, row]));
    const chainCache = new Map<number, string[]>();
    const chain = (row: SymbolRow, visiting = new Set<number>()): string[] => {
      const cached = chainCache.get(row.id);
      if (cached) return cached;
      if (row.parent_symbol_id === null || visiting.has(row.id)) return [];
      const parent = byId.get(row.parent_symbol_id);
      if (!parent) return [];
      const result = [...chain(parent, new Set(visiting).add(row.id)), `${parent.kind}:${parent.name}`];
      chainCache.set(row.id, result);
      return result;
    };
    return rows.map(row => {
      const key = store.keyForId(row.id)!;
      return {
        key, path: legacyAbsolutePath(context.walkerConfig.rootDir, file), name: row.name, kind: row.kind,
        parent: row.parent_symbol_id !== null ? store.keyForId(row.parent_symbol_id) : undefined,
        parentChain: chain(row), signature: row.signature,
        range: { startLine: row.start_line, startCharacter: row.start_character, endLine: row.end_line, endCharacter: row.end_character },
        selectionLine: row.selection_line, selectionCharacter: row.selection_character,
      };
    });
  };
  return {
    file(key) {
      const id = fileId(key, context.run.kind === 'baseline');
      if (id === undefined) return undefined;
      const row = db.prepare('SELECT language FROM files WHERE id = ?').get(id) as { language: string };
      return { key, language: row.language, symbols: symbols(id, key) };
    },
    targets(key) {
      const id = fileId(key, true);
      if (id === undefined) return [];
      const targets: Array<{ key: SymbolKey | EdgeKey; line: number; character: number }> = [];
      for (const symbol of symbols(id, key)) {
        targets.push({ key: symbol.key, line: symbol.selectionLine ?? symbol.range.startLine,
          character: symbol.selectionCharacter ?? symbol.range.startCharacter ?? 0 });
      }
      const callRows = db.prepare(`SELECT sr.call_line, sr.call_character FROM effective_symbol_refs sr
        JOIN effective_symbols s ON s.id = sr.caller_id JOIN effective_files f ON f.id = s.file_id
        WHERE f.path = ? AND f.branch = ? ORDER BY sr.id`).all(legacyAbsolutePath(context.walkerConfig.rootDir, key), branch) as
        Array<{ call_line: number; call_character: number | null }>;
      const typeRows = db.prepare(`SELECT tr.ref_line, tr.ref_character FROM effective_type_refs tr
        JOIN effective_files f ON f.id = tr.file_id WHERE f.path = ? AND f.branch = ? ORDER BY tr.id`)
        .all(legacyAbsolutePath(context.walkerConfig.rootDir, key), branch) as
        Array<{ ref_line: number; ref_character: number | null }>;
      const relRows = db.prepare(`SELECT sr.line, sr.character FROM effective_symbol_relationships sr
        JOIN effective_files f ON f.id = sr.file_id WHERE f.path = ? AND f.branch = ? AND sr.line IS NOT NULL ORDER BY sr.id`)
        .all(legacyAbsolutePath(context.walkerConfig.rootDir, key), branch) as
        Array<{ line: number; character: number | null }>;
      const occurrences = new Map<string, number>();
      const add = (kind: EdgeKey['kind'], line: number, character: number | null): void => {
        const position = { line, character: character ?? 0 };
        const token = `${kind}:${line}:${position.character}`;
        const occurrence = occurrences.get(token) ?? 0;
        occurrences.set(token, occurrence + 1);
        targets.push({ key: { file: key, kind, position, occurrence }, line, character: position.character });
      };
      for (const row of callRows) add('call', row.call_line, row.call_character);
      for (const row of typeRows) add('type', row.ref_line, row.ref_character);
      for (const row of relRows) add('relationship', row.line, row.character);
      return targets;
    },
    findCallee(key, name, kind, position) {
      const absolute = legacyAbsolutePath(context.walkerConfig.rootDir, key);
      const rows = db.prepare(`SELECT s.id FROM effective_symbols s JOIN effective_files f ON f.id = s.file_id
        WHERE f.path = ? AND f.branch = ? AND s.name = ? AND s.kind = ?
          AND ((s.selection_line = ? AND s.selection_character = ?) OR (s.start_line = ? AND s.start_character = ?))
        ORDER BY s.id`).all(absolute, branch, name, kind, position.line, position.character, position.line, position.character) as
        Array<{ id: number }>;
      return rows.length === 1 ? store.keyForId(rows[0]!.id) : undefined;
    },
  };
}
