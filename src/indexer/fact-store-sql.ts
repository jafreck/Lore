import type { Database } from '../db/schema.js';
import type { EdgeKey } from '../services/contracts.js';
import type { Statement } from 'better-sqlite3';

const SYMBOL_COLUMNS = `s.id, s.file_id, s.name, s.kind, s.start_line, s.start_character, s.end_line, s.end_character,
  s.selection_line, s.selection_character, s.parent_symbol_id, s.layer, s.generation,
  f.layer AS file_layer, f.generation AS file_generation, f.path, f.branch`;

const EDGES = {
  call: { table: 'symbol_refs', target: 'callee_id', line: 'call_line', character: 'call_character' },
  type: { table: 'type_refs', target: 'type_id', line: 'ref_line', character: 'ref_character' },
  relationship: { table: 'symbol_relationships', target: 'target_symbol_id', line: 'line', character: 'character' },
} as const;

type Sql = Statement;
type EdgeSql = { find: Sql; set: Sql; clear: Sql; signature?: Sql; definition: Sql };
export interface FactSql {
  file: Sql; fileById: Sql; effectiveFile: Sql; unit: Sql; effectiveUnit: Sql; effectiveUnits: Sql;
  symbol: Sql; symbolsForFile: Sql; local: Sql; ownLocal: Sql; parent: Sql; clearParent: Sql; span: Sql; coordinates: Sql;
  importTarget: Sql; clearImport: Sql; resetImport: Sql; dirty: Sql; edges: Record<EdgeKey['kind'], EdgeSql>;
  symbolSignature: Sql; symbolReturn: Sql; symbolDefinition: Sql; callReturn: Sql;
}

export function prepareFactSql(db: Database.Database): FactSql {
  const local = `SELECT s.id FROM symbols s WHERE s.file_id = ? AND s.name = ? AND s.kind = ?
    AND COALESCE(s.selection_line, s.start_line) = ? AND COALESCE(s.selection_character, s.start_character, 0) = ?
    AND s.parent_symbol_id IS ?`;
  const symbol = `SELECT ${SYMBOL_COLUMNS} FROM symbols s JOIN files f ON f.id = s.file_id`;
  const edge = (kind: EdgeKey['kind']): EdgeSql => {
    const spec = EDGES[kind];
    const find = db.prepare(`SELECT id FROM ${spec.table} WHERE file_id = @fileId AND (@positioned = 0 OR
      (${spec.line} = @line AND COALESCE(${spec.character}, 0) = @character))
      AND layer = @layer AND generation = @generation ORDER BY id LIMIT 1 OFFSET @occurrence`);
    const set = db.prepare(`UPDATE ${spec.table} SET ${spec.target} = ?, resolution_method = ?
      WHERE id = ? AND ${spec.target} IS NULL AND layer = ? AND generation = ?`);
    const clear = db.prepare(`UPDATE ${spec.table} SET ${spec.target} = NULL, resolution_method = 'unresolved'
      WHERE id = ? AND ${spec.target} = ? AND layer = ? AND generation = ?`);
    const signature = kind === 'relationship' ? undefined
      : db.prepare(`UPDATE ${spec.table} SET resolved_type_signature = ? WHERE id = ? AND layer = ? AND generation = ?`);
    const definition = db.prepare(`UPDATE ${spec.table} SET definition_uri = CASE WHEN @uriSet THEN @uri ELSE definition_uri END,
      definition_path = CASE WHEN @pathSet THEN @path ELSE definition_path END, definition_line = CASE WHEN @positionSet THEN @line ELSE definition_line END,
      definition_character = CASE WHEN @positionSet THEN @character ELSE definition_character END
      WHERE id = @id AND layer = @layer AND generation = @generation`);
    return { find, set, clear, signature, definition };
  };
  return {
    file: db.prepare('SELECT id, last_hash FROM files WHERE path = ? AND branch = ? AND layer = ? AND generation = ?'),
    fileById: db.prepare('SELECT branch, layer, generation FROM files WHERE id = ?'),
    effectiveFile: db.prepare('SELECT id, last_hash FROM effective_files WHERE path = ? AND branch = ?'),
    unit: db.prepare('SELECT id FROM project_units WHERE branch = ? AND unit_key = ? AND generation = ?'),
    effectiveUnit: db.prepare('SELECT id FROM effective_project_units WHERE branch = ? AND unit_key = ?'),
    effectiveUnits: db.prepare('SELECT id, unit_key, root_path, ecosystem, manifest_path, tier FROM effective_project_units WHERE branch = ?'),
    symbol: db.prepare(`${symbol} WHERE s.id = ?`),
    symbolsForFile: db.prepare(`${symbol} WHERE s.file_id = ? ORDER BY s.id`),
    local: db.prepare(`${local} ORDER BY s.id LIMIT 2`),
    ownLocal: db.prepare(`${local} AND s.layer = ? AND s.generation = ? ORDER BY s.id LIMIT 2`),
    parent: db.prepare('UPDATE symbols SET parent_symbol_id = ? WHERE id = ? AND parent_symbol_id IS NULL AND layer = ? AND generation = ?'),
    clearParent: db.prepare('UPDATE symbols SET parent_symbol_id = NULL WHERE id = ? AND parent_symbol_id = ? AND layer = ? AND generation = ?'),
    span: db.prepare(`UPDATE symbols SET start_line = ?, start_character = COALESCE(?, start_character),
      end_line = ?, end_character = COALESCE(?, end_character), selection_line = COALESCE(selection_line, ?),
      selection_character = COALESCE(selection_character, ?) WHERE id = ? AND layer = ? AND generation = ?`),
    coordinates: db.prepare(`UPDATE symbols SET start_character = COALESCE(start_character, ?), end_character = COALESCE(end_character, ?),
      selection_line = COALESCE(selection_line, ?), selection_character = COALESCE(selection_character, ?) WHERE id = ? AND layer = ? AND generation = ?`),
    importTarget: db.prepare('UPDATE file_imports SET resolved_id = ?, resolution_method = ? WHERE id = ? AND resolved_id IS NULL AND layer = ? AND generation = ?'),
    clearImport: db.prepare(`UPDATE file_imports SET resolved_id = NULL, resolution_method = 'unresolved'
      WHERE id = ? AND resolved_id = ? AND layer = ? AND generation = ?`),
    resetImport: db.prepare(`UPDATE file_imports SET resolution_method = 'unresolved' WHERE id = ? AND resolved_id IS NULL AND layer = ? AND generation = ?`),
    dirty: db.prepare('INSERT OR REPLACE INTO dirty_files (path, branch, dirty_since, overlay_gen) VALUES (?, ?, unixepoch(), ?)'),
    edges: { call: edge('call'), type: edge('type'), relationship: edge('relationship') },
    symbolSignature: db.prepare('UPDATE symbols SET resolved_type_signature = ? WHERE id = ? AND layer = ? AND generation = ?'),
    symbolReturn: db.prepare('UPDATE symbols SET resolved_return_type = ? WHERE id = ? AND layer = ? AND generation = ?'),
    symbolDefinition: db.prepare(`UPDATE symbols SET definition_uri = CASE WHEN @uriSet THEN @uri ELSE definition_uri END,
      definition_path = CASE WHEN @pathSet THEN @path ELSE definition_path END WHERE id = @id AND layer = @layer AND generation = @generation`),
    callReturn: db.prepare('UPDATE symbol_refs SET resolved_return_type = ? WHERE id = ? AND layer = ? AND generation = ?'),
  };
}
