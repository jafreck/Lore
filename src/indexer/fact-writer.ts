import { createHash } from 'node:crypto';
import type { Database } from '../db/schema.js';
import { extractReturnType } from '../enrichment-types.js';
import type { ResolutionMethod } from '../resolution/resolution-method.js';

export interface FileFact {
  path: string;
  branch: string;
  language: string;
  source: string;
  unitId?: number | null;
  hash?: string;
  sizeBytes?: number;
}

interface DefinitionFact {
  definitionUri?: string | null;
  definitionPath?: string | null;
  definitionLine?: number | null;
  definitionCharacter?: number | null;
}

export interface SymbolFact extends DefinitionFact {
  name: string;
  kind: string;
  startLine: number;
  startCharacter?: number | null;
  endLine: number;
  endCharacter?: number | null;
  selectionLine?: number | null;
  selectionCharacter?: number | null;
  signature?: string | null;
  docComment?: string | null;
  resolvedTypeSignature?: string | null;
  resolvedReturnType?: string | null;
  isExported?: number | boolean | null;
  parentSymbolId?: number | null;
}

export interface CallFact extends DefinitionFact {
  callerId: number;
  targetId?: number | null;
  targetName: string;
  line: number;
  character?: number | null;
  kind?: string;
  method?: ResolutionMethod | string;
  resolvedTypeSignature?: string | null;
  resolvedReturnType?: string | null;
}

export interface TypeFact extends DefinitionFact {
  symbolId?: number | null;
  targetId?: number | null;
  name: string;
  bareName: string;
  kind?: string;
  line: number;
  character?: number | null;
  method?: ResolutionMethod | string;
  resolvedTypeSignature?: string | null;
}

export interface RelationshipFact extends DefinitionFact {
  sourceId?: number | null;
  targetId?: number | null;
  targetName: string;
  kind: string;
  line?: number | null;
  character?: number | null;
  method?: ResolutionMethod | string;
}

export interface ImportFact {
  raw: string;
  targetId?: number | null;
  method?: ResolutionMethod | string;
}

export interface VirtualDispatchMapping {
  interfaceMethodId: number;
  concreteMethodId: number;
  concreteName: string;
  concreteDefUri: string | null;
  concreteDefPath: string | null;
  concreteDefLine: number | null;
  concreteDefChar: number | null;
}

export interface FileDeleterOptions {
  requeueTargets?: boolean;
  staleSymbolIds?: (id: number) => void;
}

/** Low-level prepared deletion shared by logical and numeric fact adapters. */
export function createFileDeleter(db: Database.Database, options: FileDeleterOptions = {}): (fileId: number) => void {
  const selectSymbols = options.staleSymbolIds ? db.prepare('SELECT id FROM symbols WHERE file_id = ?') : null;
  const deleteRelationships = db.prepare('DELETE FROM symbol_relationships WHERE file_id = ?');
  const deleteTypes = db.prepare('DELETE FROM type_refs WHERE file_id = ?');
  const clearCalls = db.prepare(options.requeueTargets
    ? "UPDATE symbol_refs SET callee_id = NULL, resolution_method = 'unresolved' WHERE callee_id IN (SELECT id FROM symbols WHERE file_id = ?)"
    : 'UPDATE symbol_refs SET callee_id = NULL WHERE callee_id IN (SELECT id FROM symbols WHERE file_id = ?)');
  const clearTypes = db.prepare(options.requeueTargets
    ? "UPDATE type_refs SET type_id = NULL, resolution_method = 'unresolved' WHERE type_id IN (SELECT id FROM symbols WHERE file_id = ?)"
    : 'UPDATE type_refs SET type_id = NULL WHERE type_id IN (SELECT id FROM symbols WHERE file_id = ?)');
  const clearRelationships = options.requeueTargets
    ? db.prepare("UPDATE symbol_relationships SET target_symbol_id = NULL, resolution_method = 'unresolved' WHERE target_symbol_id IN (SELECT id FROM symbols WHERE file_id = ?)")
    : null;
  const deleteSymbols = db.prepare('DELETE FROM symbols WHERE file_id = ?');
  const deleteImports = db.prepare('DELETE FROM file_imports WHERE file_id = ?');
  const deleteFile = db.prepare('DELETE FROM files WHERE id = ?');
  return (fileId) => {
    if (selectSymbols && options.staleSymbolIds) {
      for (const row of selectSymbols.all(fileId) as Array<{ id: number }>) options.staleSymbolIds(row.id);
    }
    deleteRelationships.run(fileId);
    deleteTypes.run(fileId);
    clearCalls.run(fileId);
    clearTypes.run(fileId);
    clearRelationships?.run(fileId);
    deleteSymbols.run(fileId);
    deleteImports.run(fileId);
    deleteFile.run(fileId);
  };
}

/** Prepared, provider-independent persistence for one generation. Transactions remain caller-owned. */
export class IndexWriter {
  private readonly insertFile;
  private readonly findFile;
  private readonly insertSymbol;
  private readonly insertCall;
  private readonly insertType;
  private readonly insertRelationship;
  private readonly insertImport;
  private readonly updateScipImport;
  private readonly deleteFile;

  constructor(private readonly db: Database.Database, private readonly layer: string, private readonly generation: number, options: FileDeleterOptions = {}) {
    this.insertFile = db.prepare(`INSERT INTO files (path, branch, language, size_bytes, last_hash, source, layer, generation, unit_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    this.findFile = db.prepare('SELECT id FROM files WHERE path = ? AND branch = ? AND layer = ? AND generation = ?');
    this.insertSymbol = db.prepare(`INSERT INTO symbols (file_id, name, kind, start_line, start_character, end_line, end_character, selection_line, selection_character, signature, doc_comment, resolved_type_signature, resolved_return_type, definition_uri, definition_path, is_exported, parent_symbol_id, layer, generation)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    this.insertCall = db.prepare(`INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_character, call_kind, resolution_method, resolved_type_signature, resolved_return_type, definition_uri, definition_path, definition_line, definition_character, layer, generation)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    this.insertType = db.prepare(`INSERT INTO type_refs (file_id, symbol_id, type_id, type_name, type_name_bare, ref_kind, ref_line, ref_character, resolution_method, resolved_type_signature, definition_uri, definition_path, definition_line, definition_character, layer, generation)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    this.insertRelationship = db.prepare(`INSERT INTO symbol_relationships (file_id, source_symbol_id, target_symbol_id, target_symbol_name, relationship_type, line, character, resolution_method, definition_uri, definition_path, definition_line, definition_character, layer, generation)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    this.insertImport = db.prepare(`INSERT INTO file_imports (file_id, raw_import, resolved_id, resolution_method, layer, generation)
      VALUES (?, ?, ?, ?, ?, ?)`);
    this.updateScipImport = db.prepare(`UPDATE file_imports SET resolved_id = ?, resolution_method = 'scip_definition'
      WHERE file_id = ? AND raw_import = ?`);
    this.deleteFile = createFileDeleter(db, options);
  }

  file(fact: FileFact): number {
    const hash = fact.hash ?? createHash('sha256').update(fact.source).digest('hex');
    const size = fact.sizeBytes ?? Buffer.byteLength(fact.source, 'utf8');
    const result = this.insertFile.run(fact.path, fact.branch, fact.language, size, hash, fact.source,
      this.layer, this.generation, fact.unitId ?? null);
    return Number(result.lastInsertRowid);
  }

  replaceFile(fact: FileFact): number {
    const existing = this.findFile.get(fact.path, fact.branch, this.layer, this.generation) as { id: number } | undefined;
    if (existing) this.deleteFile(existing.id);
    return this.file(fact);
  }

  symbol(fileId: number, fact: SymbolFact): number {
    const signature = fact.signature ?? null;
    const resolved = fact.resolvedTypeSignature === undefined ? (signature || null) : fact.resolvedTypeSignature;
    const result = this.insertSymbol.run(fileId, fact.name, fact.kind, fact.startLine, fact.startCharacter ?? null,
      fact.endLine, fact.endCharacter ?? null, fact.selectionLine ?? null, fact.selectionCharacter ?? null,
      signature, fact.docComment ?? null, resolved, fact.resolvedReturnType === undefined ? extractReturnType(resolved) : fact.resolvedReturnType,
      fact.definitionUri ?? null, fact.definitionPath ?? null, typeof fact.isExported === 'boolean' ? Number(fact.isExported) : fact.isExported ?? 0, fact.parentSymbolId ?? null, this.layer, this.generation);
    return Number(result.lastInsertRowid);
  }

  call(fileId: number, fact: CallFact): number {
    const result = this.insertCall.run(fact.callerId, fileId, fact.targetId ?? null, fact.targetName, fact.line,
      fact.character ?? null, fact.kind ?? 'direct', fact.method ?? 'unresolved', fact.resolvedTypeSignature ?? null,
      fact.resolvedReturnType === undefined ? extractReturnType(fact.resolvedTypeSignature ?? null) : fact.resolvedReturnType,
      fact.definitionUri ?? null, fact.definitionPath ?? null, fact.definitionLine ?? null, fact.definitionCharacter ?? null, this.layer, this.generation);
    return Number(result.lastInsertRowid);
  }

  type(fileId: number, fact: TypeFact): number {
    const result = this.insertType.run(fileId, fact.symbolId ?? null, fact.targetId ?? null, fact.name, fact.bareName,
      fact.kind ?? 'other', fact.line, fact.character ?? null, fact.method ?? 'unresolved', fact.resolvedTypeSignature ?? null,
      fact.definitionUri ?? null, fact.definitionPath ?? null, fact.definitionLine ?? null, fact.definitionCharacter ?? null, this.layer, this.generation);
    return Number(result.lastInsertRowid);
  }

  relationship(fileId: number, fact: RelationshipFact): number {
    const result = this.insertRelationship.run(fileId, fact.sourceId ?? null, fact.targetId ?? null, fact.targetName, fact.kind, fact.line ?? null,
      fact.character ?? null, fact.method ?? 'unresolved', fact.definitionUri ?? null, fact.definitionPath ?? null,
      fact.definitionLine ?? null, fact.definitionCharacter ?? null, this.layer, this.generation);
    return Number(result.lastInsertRowid);
  }

  import(fileId: number, fact: ImportFact): number {
    const result = this.insertImport.run(fileId, fact.raw, fact.targetId ?? null, fact.method ?? 'unresolved', this.layer, this.generation);
    return Number(result.lastInsertRowid);
  }

  resolveScipImport(fileId: number, raw: string, targetId: number): void {
    this.updateScipImport.run(targetId, fileId, raw);
  }

  virtualDispatch(mappings: readonly VirtualDispatchMapping[]): number {
    if (mappings.length === 0) return 0;
    const unique = new Map<string, VirtualDispatchMapping>();
    for (const mapping of mappings) unique.set(`${mapping.interfaceMethodId}:${mapping.concreteMethodId}`, mapping);
    this.db.exec(`CREATE TEMP TABLE _vdispatch_map (
      iface_method_id INTEGER NOT NULL, concrete_method_id INTEGER NOT NULL, concrete_name TEXT NOT NULL,
      concrete_def_uri TEXT, concrete_def_path TEXT, concrete_def_line INTEGER, concrete_def_char INTEGER)`);
    try {
      const insert = this.db.prepare('INSERT INTO _vdispatch_map VALUES (?, ?, ?, ?, ?, ?, ?)');
      for (const m of unique.values()) insert.run(m.interfaceMethodId, m.concreteMethodId, m.concreteName,
        m.concreteDefUri, m.concreteDefPath, m.concreteDefLine, m.concreteDefChar);
      return this.db.prepare(`INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_character,
        call_kind, resolution_method, resolved_type_signature, resolved_return_type, definition_uri, definition_path, definition_line, definition_character, layer, generation)
        SELECT sr.caller_id, sr.file_id, m.concrete_method_id, m.concrete_name, sr.call_line, sr.call_character,
          'virtual_dispatch', 'scip_definition', sr.resolved_type_signature, sr.resolved_return_type,
          m.concrete_def_uri, m.concrete_def_path, m.concrete_def_line, m.concrete_def_char, @layer, @gen
        FROM _vdispatch_map m JOIN symbol_refs sr ON sr.callee_id = m.iface_method_id
        WHERE NOT EXISTS (SELECT 1 FROM symbol_refs ex WHERE ex.caller_id = sr.caller_id
          AND ex.callee_id = m.concrete_method_id AND ex.call_line = sr.call_line AND ex.call_character IS sr.call_character)`)
        .run({ layer: this.layer, gen: this.generation }).changes;
    } finally {
      this.db.exec('DROP TABLE _vdispatch_map');
    }
  }
}
