import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { Database } from '../db/schema.js';
import { getLanguageEcosystem } from '../languages/registry.js';
import { persistProjectUnits, type ProjectUnit, type ResolvedProjectUnits } from '../discovery/units.js';
import { reconcileEffectiveTargets } from '../resolution/effective-targets.js';
import type {
  EdgeFact, EdgeKey, EffectiveTargetReconciliation, EnrichmentFact, FactBatch, FactStore, FileKey,
  SourceFact, SymbolDeclaration, SymbolKey, Target,
} from '../services/contracts.js';
import { repoPath } from '../services/keys.js';
import {
  createFileDeleter, IndexWriter, type CallFact, type FileDeleterOptions, type FileFact, type ImportFact,
  type RelationshipFact, type SymbolFact, type TypeFact, type VirtualDispatchMapping,
} from './fact-writer.js';

export type { FileDeleterOptions } from './fact-writer.js';

export interface FactStoreOptions extends FileDeleterOptions {
  rootDir?: string;
  branch?: string;
  legacyPaths?: boolean;
  staleSymbols?: (symbol: { id: number; key: SymbolKey }) => void;
  unitRowIds?: ReadonlyMap<string, number>;
}

interface PipelineFactContext {
  db: Database.Database;
  walkerConfig: { rootDir: string };
  run: {
    kind: 'baseline' | 'overlay'; branch: string; generation: number;
    delta?: { stale(ids: Iterable<number>): void; staleSymbol(id: number, key: SymbolKey): void };
  };
}

interface StoredSymbol {
  id: number;
  file_id: number;
  name: string;
  kind: string;
  start_line: number;
  start_character: number | null;
  end_line: number;
  end_character: number | null;
  selection_line: number | null;
  selection_character: number | null;
  parent_symbol_id: number | null;
  layer: string;
  generation: number;
  file_layer: string;
  file_generation: number;
  path: string;
  branch: string;
}

interface EffectiveUnit {
  id: number;
  unit_key: string;
  root_path: string;
  ecosystem: string;
  manifest_path: string | null;
  tier: string;
}

interface TargetPending {
  table: 'symbol_refs' | 'type_refs' | 'symbol_relationships';
  column: 'callee_id' | 'type_id' | 'target_symbol_id';
  id: number;
  method: string;
  key: SymbolKey;
  boundId?: number;
}

interface ParentPending {
  id: number;
  key: SymbolKey;
  boundId?: number;
}

interface SymbolImportPending {
  id: number;
  method: string;
  key: SymbolKey;
  boundId?: number;
}

type CallEdge = Extract<EdgeFact, { kind: 'call' }>;
type DispatchEdge = Extract<EdgeFact, { kind: 'dispatch' }>;
interface PendingCall { edge: CallEdge; done: boolean }
interface PendingDispatch { edge: DispatchEdge; interfaceId?: number; concreteId?: number }
type SymbolResolver = (key: SymbolKey) => number | undefined;

const MULTILINE_KINDS = new Set(['class', 'constructor', 'enum', 'function', 'interface', 'method', 'struct']);

/** Prepared SQLite ownership for logical facts and the legacy numeric writer. */
export class SqliteFactStore implements FactStore {
  private readonly writer: IndexWriter;
  private readonly deleteFacts: (fileId: number) => void;
  private readonly findFile;
  private readonly findFileById;
  private readonly findEffectiveFile;
  private readonly findUnit;
  private readonly findEffectiveUnit;
  private readonly findEffectiveUnits;
  private readonly findSymbol;
  private readonly findLocalSymbol;
  private readonly findOwnLocalSymbol;
  private readonly findSymbolsForFile;
  private readonly updateSymbolParent;
  private readonly clearSymbolParent;
  private readonly updateSymbolSpan;
  private readonly updateSymbolCoordinates;
  private readonly updateImportTarget;
  private readonly markFileDirty;
  private readonly findCall;
  private readonly findType;
  private readonly findRelationship;
  private readonly updateCallTarget;
  private readonly clearCallTarget;
  private readonly updateTypeTarget;
  private readonly clearTypeTarget;
  private readonly updateRelationshipTarget;
  private readonly clearRelationshipTarget;
  private readonly clearImportTarget;
  private readonly resetImportMethod;
  private readonly updateSymbolSignature;
  private readonly updateSymbolReturn;
  private readonly updateSymbolDefinition;
  private readonly updateCallSignature;
  private readonly updateCallReturn;
  private readonly updateCallDefinition;
  private readonly updateTypeSignature;
  private readonly updateTypeDefinition;
  private readonly updateRelationshipDefinition;

  private readonly providerFiles = new Map<string, Map<string, number>>();
  private readonly providerGlobal = new Map<string, Set<number>>();
  private readonly symbolKeys = new Map<number, SymbolKey>();
  private readonly providerKeysById = new Map<number, Map<string, SymbolKey>>();
  /** Run-local identities also cover children whose parent is not yet resolvable. */
  private readonly declarationIds = new Map<string, Set<number>>();
  private readonly declarationKeysById = new Map<number, Map<string, SymbolKey>>();
  private readonly changedSymbolTokens = new Set<string>();
  private readonly unresolvedLocalTokens = new Set<string>();
  private readonly edgeKeys = new Map<string, number>();
  private readonly pendingTargets = new Map<string, TargetPending[]>();
  private readonly pendingImports = new Map<string, Array<{ id: number; method: string }>>();
  private readonly pendingSymbolImports = new Map<string, SymbolImportPending[]>();
  private readonly pendingParents = new Map<string, ParentPending[]>();
  private readonly pendingCalls = new Map<string, Set<PendingCall>>();
  private readonly pendingDispatch = new Map<string, Set<PendingDispatch>>();
  private readonly pendingDispatchBySymbolId = new Map<number, Set<PendingDispatch>>();
  private readonly dispatches = new Map<string, PendingDispatch>();
  private applying = 0;
  private flushing = false;

  constructor(
    private readonly db: Database.Database,
    private readonly layer: string,
    private readonly generation: number,
    private readonly options: FactStoreOptions = {},
  ) {
    this.writer = new IndexWriter(db, layer, generation, { requeueTargets: options.requeueTargets ?? false });
    this.deleteFacts = createFileDeleter(db, { requeueTargets: options.requeueTargets ?? true });
    this.findFile = db.prepare('SELECT id, last_hash FROM files WHERE path = ? AND branch = ? AND layer = ? AND generation = ?');
    this.findFileById = db.prepare('SELECT branch, layer, generation FROM files WHERE id = ?');
    this.findEffectiveFile = db.prepare('SELECT id, last_hash FROM effective_files WHERE path = ? AND branch = ?');
    this.findUnit = db.prepare('SELECT id FROM project_units WHERE branch = ? AND unit_key = ? AND generation = ?');
    this.findEffectiveUnit = db.prepare('SELECT id FROM effective_project_units WHERE branch = ? AND unit_key = ?');
    this.findEffectiveUnits = db.prepare(
      'SELECT id, unit_key, root_path, ecosystem, manifest_path, tier FROM effective_project_units WHERE branch = ?',
    );
    const symbolColumns = `s.id, s.file_id, s.name, s.kind, s.start_line, s.start_character, s.end_line, s.end_character,
      s.selection_line, s.selection_character, s.parent_symbol_id, s.layer, s.generation,
      f.layer AS file_layer, f.generation AS file_generation, f.path, f.branch`;
    this.findSymbol = db.prepare(`SELECT ${symbolColumns} FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.id = ?`);
    this.findSymbolsForFile = db.prepare(`SELECT ${symbolColumns} FROM symbols s JOIN files f ON f.id = s.file_id
      WHERE s.file_id = ? ORDER BY s.id`);
    this.findLocalSymbol = db.prepare(`SELECT s.id FROM symbols s WHERE s.file_id = ? AND s.name = ? AND s.kind = ?
      AND COALESCE(s.selection_line, s.start_line) = ? AND COALESCE(s.selection_character, s.start_character, 0) = ?
      AND s.parent_symbol_id IS ? ORDER BY s.id LIMIT 2`);
    this.findOwnLocalSymbol = db.prepare(`SELECT s.id FROM symbols s WHERE s.file_id = ? AND s.name = ? AND s.kind = ?
      AND COALESCE(s.selection_line, s.start_line) = ? AND COALESCE(s.selection_character, s.start_character, 0) = ?
      AND s.parent_symbol_id IS ? AND s.layer = ? AND s.generation = ? ORDER BY s.id LIMIT 2`);
    this.updateSymbolParent = db.prepare(`UPDATE symbols SET parent_symbol_id = ? WHERE id = ? AND parent_symbol_id IS NULL
      AND layer = ? AND generation = ?`);
    this.clearSymbolParent = db.prepare(`UPDATE symbols SET parent_symbol_id = NULL WHERE id = ? AND parent_symbol_id = ?
      AND layer = ? AND generation = ?`);
    this.updateSymbolSpan = db.prepare(`UPDATE symbols SET start_line = ?, start_character = COALESCE(?, start_character),
      end_line = ?, end_character = COALESCE(?, end_character),
      selection_line = COALESCE(selection_line, ?), selection_character = COALESCE(selection_character, ?)
      WHERE id = ? AND layer = ? AND generation = ?`);
    this.updateSymbolCoordinates = db.prepare(`UPDATE symbols SET start_character = COALESCE(start_character, ?),
      end_character = COALESCE(end_character, ?), selection_line = COALESCE(selection_line, ?),
      selection_character = COALESCE(selection_character, ?) WHERE id = ? AND layer = ? AND generation = ?`);
    this.updateImportTarget = db.prepare(`UPDATE file_imports SET resolved_id = ?, resolution_method = ?
      WHERE id = ? AND resolved_id IS NULL AND layer = ? AND generation = ?`);
    this.clearImportTarget = db.prepare(`UPDATE file_imports SET resolved_id = NULL, resolution_method = 'unresolved'
      WHERE id = ? AND resolved_id = ? AND layer = ? AND generation = ?`);
    this.resetImportMethod = db.prepare(`UPDATE file_imports SET resolution_method = 'unresolved'
      WHERE id = ? AND resolved_id IS NULL AND layer = ? AND generation = ?`);
    this.markFileDirty = db.prepare('INSERT OR REPLACE INTO dirty_files (path, branch, dirty_since, overlay_gen) VALUES (?, ?, unixepoch(), ?)');
    this.findCall = db.prepare(`SELECT id FROM symbol_refs WHERE file_id = @fileId AND (@positioned = 0 OR
      (call_line = @line AND COALESCE(call_character, 0) = @character))
      AND layer = @layer AND generation = @generation ORDER BY id LIMIT 1 OFFSET @occurrence`);
    this.findType = db.prepare(`SELECT id FROM type_refs WHERE file_id = @fileId AND (@positioned = 0 OR
      (ref_line = @line AND COALESCE(ref_character, 0) = @character))
      AND layer = @layer AND generation = @generation ORDER BY id LIMIT 1 OFFSET @occurrence`);
    this.findRelationship = db.prepare(`SELECT id FROM symbol_relationships WHERE file_id = @fileId AND (@positioned = 0 OR
      (line = @line AND COALESCE(character, 0) = @character))
      AND layer = @layer AND generation = @generation ORDER BY id LIMIT 1 OFFSET @occurrence`);
    this.updateCallTarget = db.prepare(`UPDATE symbol_refs SET callee_id = ?, resolution_method = ?
      WHERE id = ? AND callee_id IS NULL AND layer = ? AND generation = ?`);
    this.clearCallTarget = db.prepare(`UPDATE symbol_refs SET callee_id = NULL, resolution_method = 'unresolved'
      WHERE id = ? AND callee_id = ? AND layer = ? AND generation = ?`);
    this.updateTypeTarget = db.prepare(`UPDATE type_refs SET type_id = ?, resolution_method = ?
      WHERE id = ? AND type_id IS NULL AND layer = ? AND generation = ?`);
    this.clearTypeTarget = db.prepare(`UPDATE type_refs SET type_id = NULL, resolution_method = 'unresolved'
      WHERE id = ? AND type_id = ? AND layer = ? AND generation = ?`);
    this.updateRelationshipTarget = db.prepare(`UPDATE symbol_relationships SET target_symbol_id = ?, resolution_method = ?
      WHERE id = ? AND target_symbol_id IS NULL AND layer = ? AND generation = ?`);
    this.clearRelationshipTarget = db.prepare(`UPDATE symbol_relationships SET target_symbol_id = NULL, resolution_method = 'unresolved'
      WHERE id = ? AND target_symbol_id = ? AND layer = ? AND generation = ?`);
    this.updateSymbolSignature = db.prepare('UPDATE symbols SET resolved_type_signature = ? WHERE id = ? AND layer = ? AND generation = ?');
    this.updateSymbolReturn = db.prepare('UPDATE symbols SET resolved_return_type = ? WHERE id = ? AND layer = ? AND generation = ?');
    this.updateSymbolDefinition = db.prepare(`UPDATE symbols SET definition_uri = CASE WHEN @uriSet THEN @uri ELSE definition_uri END,
      definition_path = CASE WHEN @pathSet THEN @path ELSE definition_path END
      WHERE id = @id AND layer = @layer AND generation = @generation`);
    this.updateCallSignature = db.prepare('UPDATE symbol_refs SET resolved_type_signature = ? WHERE id = ? AND layer = ? AND generation = ?');
    this.updateCallReturn = db.prepare('UPDATE symbol_refs SET resolved_return_type = ? WHERE id = ? AND layer = ? AND generation = ?');
    this.updateCallDefinition = db.prepare(`UPDATE symbol_refs SET definition_uri = CASE WHEN @uriSet THEN @uri ELSE definition_uri END,
      definition_path = CASE WHEN @pathSet THEN @path ELSE definition_path END, definition_line = CASE WHEN @positionSet THEN @line ELSE definition_line END,
      definition_character = CASE WHEN @positionSet THEN @character ELSE definition_character END
      WHERE id = @id AND layer = @layer AND generation = @generation`);
    this.updateTypeSignature = db.prepare('UPDATE type_refs SET resolved_type_signature = ? WHERE id = ? AND layer = ? AND generation = ?');
    this.updateTypeDefinition = db.prepare(`UPDATE type_refs SET definition_uri = CASE WHEN @uriSet THEN @uri ELSE definition_uri END,
      definition_path = CASE WHEN @pathSet THEN @path ELSE definition_path END, definition_line = CASE WHEN @positionSet THEN @line ELSE definition_line END,
      definition_character = CASE WHEN @positionSet THEN @character ELSE definition_character END
      WHERE id = @id AND layer = @layer AND generation = @generation`);
    this.updateRelationshipDefinition = db.prepare(`UPDATE symbol_relationships SET definition_uri = CASE WHEN @uriSet THEN @uri ELSE definition_uri END,
      definition_path = CASE WHEN @pathSet THEN @path ELSE definition_path END, definition_line = CASE WHEN @positionSet THEN @line ELSE definition_line END,
      definition_character = CASE WHEN @positionSet THEN @character ELSE definition_character END
      WHERE id = @id AND layer = @layer AND generation = @generation`);
  }

  apply(batch: FactBatch): void {
    this.applyWithFallback(batch, batch.files?.length === 1 ? batch.files[0]!.file : undefined);
  }

  applyWithFallback(batch: FactBatch, fallbackFile?: FileKey): void {
    this.applying++;
    try {
      this.applyBatch(batch, fallbackFile);
    } finally {
      this.applying--;
      if (this.applying === 0) this.flushChanged();
    }
  }

  transaction<T>(work: () => T): T {
    return this.db.inTransaction ? work() : this.db.transaction(work)();
  }

  private applyBatch(batch: FactBatch, fallbackFile?: FileKey): void {
    this.validateBatchBranches(batch);
    for (const file of batch.files ?? []) this.writeSource(file);
    const declarations = new Map<string, SymbolDeclaration>();
    for (const symbol of batch.symbols ?? []) declarations.set(symbolToken(declarationKey(symbol, fallbackFile)), symbol);
    const visiting = new Set<string>();
    const write = (declaration: SymbolDeclaration): void => {
      const token = symbolToken(declarationKey(declaration, fallbackFile));
      if (visiting.has(token)) throw new Error(`Cyclic symbol parent: ${token}`);
      visiting.add(token);
      const parent = declaration.parent ?? (declaration.key.kind === 'local' ? declaration.key.parent : undefined);
      if (parent) {
        const parentDeclaration = declarations.get(symbolToken(parent));
        if (parentDeclaration) write(parentDeclaration);
      }
      if (declarations.delete(token)) this.writeSymbol(declaration, fallbackFile);
      visiting.delete(token);
    };
    for (const symbol of [...declarations.values()]) {
      if (declarations.has(symbolToken(declarationKey(symbol, fallbackFile)))) write(symbol);
    }

    const dispatch: VirtualDispatchMapping[] = [];
    for (const edge of batch.edges ?? []) {
      if (edge.kind === 'dispatch') {
        const work = this.queueDispatch(edge);
        const mapping = this.dispatchMapping(edge, key => key === edge.interfaceMethod ? work.interfaceId : work.concreteId);
        if (mapping) dispatch.push(mapping);
      } else if (edge.kind === 'call') {
        this.writeCall(edge);
      } else if (edge.kind === 'type') {
        this.writeType(edge);
      } else {
        this.writeRelationship(edge);
      }
    }
    if (dispatch.length > 0) this.virtualDispatch(dispatch);
    for (const fact of batch.imports ?? []) this.writeImport(fact);
    for (const fact of batch.enrichments ?? []) this.enrich(fact);
  }

  removeFile(file: FileKey): void {
    const absolutePath = this.absolutePath(file);
    const existing = this.findFile.get(absolutePath, file.branch, this.layer, this.generation) as { id: number } | undefined;
    const effective = this.effectiveFile(file);
    if (this.layer === 'overlay' && effective && effective.id !== existing?.id) this.collectStale(effective.id);
    if (existing) this.deleteFileId(existing.id);
    if (this.layer === 'overlay') this.markFileDirty.run(absolutePath, file.branch, this.generation);
    this.flushChanged();
  }

  reconcileTargets(): EffectiveTargetReconciliation {
    const result = reconcileEffectiveTargets(this.db, this.options.branch);
    for (const token of this.unresolvedLocalTokens) this.changedSymbolTokens.add(token);
    this.flushChanged();
    return result;
  }

  effectiveFile(file: FileKey): { id: number; hash: string | null } | undefined {
    const row = this.findEffectiveFile.get(this.absolutePath(file), file.branch) as { id: number; last_hash: string | null } | undefined;
    return row && { id: row.id, hash: row.last_hash };
  }

  fileId(file: FileKey, effective = false): number | undefined {
    if (effective) return this.effectiveFile(file)?.id;
    const path = this.absolutePath(file);
    const own = this.findFile.get(path, file.branch, this.layer, this.generation) as { id: number } | undefined;
    if (own) return own.id;
    if (this.layer === 'overlay') return this.effectiveFile(file)?.id;
    if (this.options.legacyPaths && this.layer === 'baseline' && this.generation === 0) return this.effectiveFile(file)?.id;
    return undefined;
  }

  symbolId(key: SymbolKey): number | undefined {
    this.assertSymbolBranch(key);
    return this.findSymbolId(key, false);
  }

  private ownSymbolId(key: SymbolKey): number | undefined {
    this.assertSymbolBranch(key);
    return this.findSymbolId(key, true);
  }

  private findSymbolId(key: SymbolKey, ownOnly: boolean): number | undefined {
    const remembered = key.kind === 'local' ? this.declarationIds.get(symbolToken(key)) : undefined;
    if (remembered) {
      const live = [...remembered].filter((id) => {
        const row = this.findSymbol.get(id) as StoredSymbol | undefined;
        return row && this.isCurrentSymbol(row);
      });
      if (live.length === 1) return live[0];
      if (live.length > 1) return undefined;
      this.declarationIds.delete(symbolToken(key));
    }
    if (key.kind === 'provider') {
      if (key.file) {
        const id = this.providerFiles.get(providerToken(key))?.get(fileToken(key.file));
        const row = id === undefined ? undefined : this.findSymbol.get(id) as StoredSymbol | undefined;
        if (row && (this.options.branch === undefined || row.branch === this.options.branch)
          && (!ownOnly || this.isCurrentSymbol(row))) return row.id;
      }

      const ids = this.providerGlobal.get(providerToken(key));
      const live = [...(ids ?? [])].filter((id) => {
        const row = this.findSymbol.get(id) as StoredSymbol | undefined;
        return row && (!key.file || fileToken(this.keyForRow(row)) === fileToken(key.file))
          && (this.options.branch === undefined || row.branch === this.options.branch)
          && (!ownOnly || this.isCurrentSymbol(row));
      });
      if (live.length === 1) return live[0];
      return undefined;
    }
    const fileId = ownOnly ? this.ownFileId(key.file) : this.fileId(key.file);
    if (fileId === undefined) return undefined;
    const parent = key.parent ? this.findSymbolId(key.parent, false) : null;
    if (key.parent && parent === undefined) return undefined;
    const matches = (ownOnly
      ? this.findOwnLocalSymbol.all(fileId, key.name, key.symbolKind, key.selection.line, key.selection.character, parent, this.layer, this.generation)
      : this.findLocalSymbol.all(fileId, key.name, key.symbolKind, key.selection.line, key.selection.character, parent)) as Array<{ id: number }>;
    if (matches.length === 1) return matches[0]!.id;
    if (matches.length === 0 && !ownOnly && this.layer === 'overlay') {
      const effective = this.effectiveFile(key.file);
      if (effective && effective.id !== fileId) {
        const fallback = this.findLocalSymbol.all(effective.id, key.name, key.symbolKind, key.selection.line,
          key.selection.character, parent) as Array<{ id: number }>;
        if (fallback.length === 1) return fallback[0]!.id;
      }
    }
    return undefined;
  }

  keyForId(id: number): SymbolKey | undefined {
    const known = this.symbolKeys.get(id);
    if (known) return known;
    const row = this.findSymbol.get(id) as StoredSymbol | undefined;
    if (!row) return undefined;
    const key = this.localKey(row);
    if (key) this.symbolKeys.set(id, key);
    return key;
  }

  staleKey(id: number): SymbolKey | undefined { return this.keyForId(id); }

  /** Overlay unit assignments come from promoted storage, never from new unit rows. */
  effectiveUnits(branch: string, rootDir: string, files: readonly { path: string; language: string }[]): {
    units: ResolvedProjectUnits; unitRowIds: Map<string, number>;
  } {
    this.assertBranch(branch);
    rootDir = realpathSync(rootDir);
    const rows = this.findEffectiveUnits.all(branch) as EffectiveUnit[];
    const assignments = new Map<string, { row: EffectiveUnit; languages: Set<string>; files: string[] }>();
    const fileToUnitKey = new Map<string, string>();
    for (const file of files) {
      const matched = matchEffectiveUnit(file.path, file.language, rootDir, rows);
      if (!matched) continue;
      let acc = assignments.get(matched.unit_key);
      if (!acc) {
        acc = { row: matched, languages: new Set(), files: [] };
        assignments.set(matched.unit_key, acc);
      }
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
      units.push(unit);
      unitById.set(unit.id, unit);
      unitRowIds.set(unit.id, row.id);
    }
    const fileToUnit = new Map<string, ProjectUnit>();
    for (const [file, key] of fileToUnitKey) fileToUnit.set(file, unitById.get(key)!);
    return { units: { units, unitById, fileToUnit }, unitRowIds };
  }

  persistUnits(branch: string, units: readonly ProjectUnit[]): Map<string, number> {
    this.assertBranch(branch);
    return persistProjectUnits(this.db, branch, this.generation, units);
  }

  numericFile(fact: FileFact): number {
    this.assertBranch(fact.branch);
    return this.writer.file(fact);
  }

  numericReplaceFile(fact: FileFact): number {
    this.assertBranch(fact.branch);
    const existing = this.findFile.get(fact.path, fact.branch, this.layer, this.generation) as { id: number } | undefined;
    if (existing) this.collectStale(existing.id);
    const id = this.writer.replaceFile(fact);
    this.flushIfStandalone();
    return id;
  }

  numericSymbol(fileId: number, fact: SymbolFact): number {
    this.assertOwnFileId(fileId);
    const id = this.writer.symbol(fileId, fact);
    const row = this.findSymbol.get(id) as StoredSymbol | undefined;
    const key = row ? this.localKey(row) : undefined;
    if (key) {
      this.markSymbolChanged(key);
      this.flushIfStandalone();
    }
    return id;
  }

  numericCall(fileId: number, fact: CallFact): number {
    this.assertOwnFileId(fileId);
    const id = this.writer.call(fileId, fact);
    if (fact.targetId !== undefined && fact.targetId !== null) {
      this.notifyDispatchTarget(fact.targetId);
      this.flushIfStandalone();
    }
    return id;
  }

  numericType(fileId: number, fact: TypeFact): number {
    this.assertOwnFileId(fileId);
    return this.writer.type(fileId, fact);
  }

  numericRelationship(fileId: number, fact: RelationshipFact): number {
    this.assertOwnFileId(fileId);
    return this.writer.relationship(fileId, fact);
  }

  numericImport(fileId: number, fact: ImportFact): number {
    this.assertOwnFileId(fileId);
    return this.writer.import(fileId, fact);
  }

  numericResolveScipImport(fileId: number, raw: string, targetId: number): void {
    this.assertOwnFileId(fileId);
    this.writer.resolveScipImport(fileId, raw, targetId);
  }

  virtualDispatch(mappings: readonly VirtualDispatchMapping[]): number {
    const unique = new Map<string, VirtualDispatchMapping>();
    for (const mapping of mappings) unique.set(`${mapping.interfaceMethodId}:${mapping.concreteMethodId}`, mapping);
    return this.writer.virtualDispatch([...unique.values()]);
  }

  private absolutePath(file: FileKey): string {
    this.assertBranch(file.branch);
    if (this.options.legacyPaths && this.options.rootDir) {
      return isAbsolute(file.path) ? file.path : resolve(this.options.rootDir, file.path);
    }
    return this.options.rootDir
      ? resolve(realpathSync(this.options.rootDir), repoPath(this.options.rootDir, file.path))
      : file.path;
  }

  private assertBranch(branch: string): void {
    if (this.options.branch !== undefined && branch !== this.options.branch) {
      throw new Error(`File key branch mismatch: expected ${this.options.branch}, got ${branch}`);
    }
  }

  private assertSymbolBranch(key: SymbolKey): void {
    if (key.file) this.assertBranch(key.file.branch);
    if (key.kind === 'local' && key.parent) this.assertSymbolBranch(key.parent);
  }

  private assertTargetBranch(target?: Target): void {
    if (target?.kind === 'file') this.assertBranch(target.key.branch);
    else if (target?.kind === 'symbol') this.assertSymbolBranch(target.key);
  }

  private validateBatchBranches(batch: FactBatch): void {
    if (this.options.branch === undefined) return;
    for (const fact of batch.files ?? []) this.assertBranch(fact.file.branch);
    for (const fact of batch.symbols ?? []) {
      this.assertSymbolBranch(fact.key);
      if (fact.parent) this.assertSymbolBranch(fact.parent);
    }
    for (const edge of batch.edges ?? []) {
      if (edge.kind === 'dispatch') {
        this.assertSymbolBranch(edge.interfaceMethod);
        this.assertSymbolBranch(edge.concreteMethod);
      } else {
        this.assertBranch(edge.file.branch);
        if (edge.source) this.assertSymbolBranch(edge.source);
        this.assertTargetBranch(edge.target);
      }
    }
    for (const fact of batch.imports ?? []) {
      this.assertBranch(fact.file.branch);
      this.assertTargetBranch(fact.target);
    }
    for (const fact of batch.enrichments ?? []) {
      if (fact.key.kind === 'local' || fact.key.kind === 'provider') this.assertSymbolBranch(fact.key);
      else this.assertBranch(fact.key.file.branch);
    }
  }

  private assertOwnFileId(fileId: number): void {
    const file = this.findFileById.get(fileId) as { branch: string; layer: string; generation: number } | undefined;
    if (!file || file.layer !== this.layer || file.generation !== this.generation
      || (this.options.branch !== undefined && file.branch !== this.options.branch)) {
      throw new Error(`Fact file ${fileId} does not belong to the current layer/generation`);
    }
  }

  private isCurrentSymbol(row: StoredSymbol): boolean {
    return row.layer === this.layer && row.generation === this.generation
      && row.file_layer === this.layer && row.file_generation === this.generation
      && (this.options.branch === undefined || row.branch === this.options.branch);
  }

  private writeSource(fact: SourceFact): void {
    const file = fact.file;
    const path = this.absolutePath(file);
    const own = this.findFile.get(path, file.branch, this.layer, this.generation) as { id: number } | undefined;
    const effective = this.effectiveFile(file);
    if (this.layer === 'overlay' && effective && effective.id !== own?.id) this.collectStale(effective.id);
    if (own) this.deleteFileId(own.id);
    const unitId = fact.unit ? this.unitRowId(file.branch, fact.unit) : null;
    const id = this.numericFile({ path, branch: file.branch, language: fact.language, source: fact.source,
      hash: fact.hash, sizeBytes: fact.sizeBytes, unitId });
    if (this.layer === 'overlay') this.markFileDirty.run(path, file.branch, this.generation);
    this.flushImports(file, id);
  }

  private unitRowId(branch: string, key: string): number | null {
    const provided = this.options.unitRowIds?.get(key);
    if (provided !== undefined) return provided;
    const row = (this.layer === 'overlay' ? this.findEffectiveUnit.get(branch, key) : this.findUnit.get(branch, key, this.generation)) as { id: number } | undefined;
    return row?.id ?? null;
  }

  private deleteFileId(fileId: number): void {
    this.collectStale(fileId);
    this.deleteFacts(fileId);
  }

  private collectStale(fileId: number): void {
    if (!this.options.staleSymbolIds && !this.options.staleSymbols
      && this.pendingTargets.size === 0 && this.pendingParents.size === 0 && this.pendingSymbolImports.size === 0
      && this.pendingCalls.size === 0 && this.pendingDispatch.size === 0 && this.pendingDispatchBySymbolId.size === 0
      && this.providerKeysById.size === 0) return;
    const rows = this.findSymbolsForFile.all(fileId) as StoredSymbol[];
    for (const row of rows) {
      this.options.staleSymbolIds?.(row.id);
      this.invalidatePendingSymbol(row.id);
      const local = this.localKey(row);
      if (local) {
        this.symbolKeys.set(row.id, local);
        if (this.options.staleSymbols) this.options.staleSymbols({ id: row.id, key: local });
        this.markSymbolChanged(local);
      }
      for (const key of this.declarationKeysById.get(row.id)?.values() ?? []) {
        this.markSymbolChanged(key);
        const token = symbolToken(key);
        const ids = this.declarationIds.get(token);
        ids?.delete(row.id);
        if (ids?.size === 0) this.declarationIds.delete(token);
      }
      this.declarationKeysById.delete(row.id);
      for (const key of this.providerKeysById.get(row.id)?.values() ?? []) {
        this.markSymbolChanged(key);
        if (key.kind === 'provider') {
          const token = providerToken(key);
          const ids = this.providerGlobal.get(token);
          ids?.delete(row.id);
          if (ids?.size === 0) this.providerGlobal.delete(token);
          if (key.file) {
            const files = this.providerFiles.get(token);
            if (files?.get(fileToken(key.file)) === row.id) files.delete(fileToken(key.file));
            if (files?.size === 0) this.providerFiles.delete(token);
          }
        }
      }
      this.providerKeysById.delete(row.id);
    }
  }

  private invalidatePendingSymbol(id: number): void {
    for (const work of [...(this.pendingDispatchBySymbolId.get(id) ?? [])]) {
      if (work.interfaceId === id) {
        this.cacheDispatchSymbol(work, 'interfaceId', undefined);
        this.markSymbolChanged(work.edge.interfaceMethod);
        if (work.edge.interfaceMethod.kind === 'local') this.unresolvedLocalTokens.add(symbolToken(work.edge.interfaceMethod));
      }
      if (work.concreteId === id) {
        this.cacheDispatchSymbol(work, 'concreteId', undefined);
        this.markSymbolChanged(work.edge.concreteMethod);
        if (work.edge.concreteMethod.kind === 'local') this.unresolvedLocalTokens.add(symbolToken(work.edge.concreteMethod));
      }
    }
  }

  private cacheDispatchSymbol(work: PendingDispatch, field: 'interfaceId' | 'concreteId', id: number | undefined): void {
    const previous = work[field];
    if (previous === id) return;
    work[field] = id;
    if (previous !== undefined && work.interfaceId !== previous && work.concreteId !== previous) {
      const works = this.pendingDispatchBySymbolId.get(previous);
      works?.delete(work);
      if (works?.size === 0) this.pendingDispatchBySymbolId.delete(previous);
    }
    if (id !== undefined) {
      const works = this.pendingDispatchBySymbolId.get(id) ?? new Set<PendingDispatch>();
      works.add(work);
      this.pendingDispatchBySymbolId.set(id, works);
    }
  }

  private markSymbolChanged(key: SymbolKey): void {
    this.changedSymbolTokens.add(symbolToken(key));
    if (key.kind === 'provider') this.changedSymbolTokens.add(providerToken(key));
  }

  private notifyDispatchTarget(id: number): void {
    const row = this.findSymbol.get(id) as StoredSymbol | undefined;
    if (!row) return;
    const local = this.localKey(row);
    const keys = new Set<SymbolKey>([
      ...(local ? [local] : []),
      ...(this.declarationKeysById.get(id)?.values() ?? []),
      ...(this.providerKeysById.get(id)?.values() ?? []),
    ]);
    const tokens = new Set<string>();
    for (const key of keys) {
      tokens.add(symbolToken(key));
      if (key.kind === 'provider') tokens.add(providerToken(key));
    }
    for (const token of tokens) {
      if ([...(this.pendingDispatch.get(token) ?? [])].some((work) =>
        symbolToken(work.edge.interfaceMethod) === token && work.concreteId !== undefined)) {
        this.changedSymbolTokens.add(token);
      }
    }
  }

  private localKey(row: StoredSymbol, seen = new Set<number>()): SymbolKey | undefined {
    if (seen.has(row.id)) return undefined;
    const next = new Set(seen).add(row.id);
    const parent = row.parent_symbol_id === null ? undefined : this.findSymbol.get(row.parent_symbol_id) as StoredSymbol | undefined;
    const parentKey = parent ? this.localKey(parent, next) : undefined;
    if (parent && !parentKey) return undefined;
    return {
      kind: 'local', file: this.keyForRow(row), name: row.name, symbolKind: row.kind,
      selection: { line: row.selection_line ?? row.start_line, character: row.selection_character ?? row.start_character ?? 0 },
      ...(parentKey && { parent: parentKey }),
    };
  }

  private keyForRow(row: { path: string; branch: string }): FileKey {
    if (!this.options.rootDir) return { branch: row.branch, path: row.path as FileKey['path'] };
    const root = this.options.legacyPaths ? resolve(this.options.rootDir) : realpathSync(this.options.rootDir);
    const path = relative(root, row.path).split(sep).join('/');
    const outside = path === '..' || path.startsWith('../');
    return { branch: row.branch, path: (path === '' ? '.' : this.options.legacyPaths && outside ? row.path : path) as FileKey['path'] };
  }

  private registerSymbol(key: SymbolKey, id: number, changed = true): void {
    this.symbolKeys.set(id, key);
    if (key.kind === 'provider') {
      const token = providerToken(key);
      let keys = this.providerKeysById.get(id);
      if (!keys) { keys = new Map(); this.providerKeysById.set(id, keys); }
      keys.set(symbolToken(key), key);
      if (key.file) {
        let files = this.providerFiles.get(token);
        if (!files) { files = new Map(); this.providerFiles.set(token, files); }
        if (files.get(fileToken(key.file)) !== id) changed = true;
        files.set(fileToken(key.file), id);
      }
      let ids = this.providerGlobal.get(token);
      if (!ids) { ids = new Set(); this.providerGlobal.set(token, ids); }
      if (!ids.has(id)) changed = true;
      ids.add(id);
    }
    if (changed) this.markSymbolChanged(key);
  }

  private rememberDeclaration(key: SymbolKey, id: number, original?: SymbolKey): void {
    if (key.kind !== 'local') return;
    const keys = this.declarationKeysById.get(id) ?? new Map<string, SymbolKey>();
    this.declarationKeysById.set(id, keys);
    for (const candidate of original ? [key, original] : [key]) {
      const token = symbolToken(candidate);
      let ids = this.declarationIds.get(token);
      if (!ids) { ids = new Set(); this.declarationIds.set(token, ids); }
      ids.add(id);
      keys.set(token, candidate);
    }
  }

  private writeSymbol(declaration: SymbolDeclaration, fallbackFile?: FileKey): number {
    this.assertSymbolBranch(declaration.key);
    if (declaration.parent) this.assertSymbolBranch(declaration.parent);
    declaration = defaultSelection(declaration);
    const parent = declaration.parent ?? (declaration.key.kind === 'local' ? declaration.key.parent : undefined);
    const file = symbolFile(declaration.key) ?? (parent && symbolFile(parent)) ?? fallbackFile
      ?? (declaration.definitionPath && this.options.rootDir && this.options.branch
        ? this.definitionFile(declaration.definitionPath, this.options.branch) : undefined);
    const key = declarationKey(declaration, file);
    const global = declaration.key.kind === 'provider' && !declaration.key.file
      ? this.ownSymbolId(declaration.key) : undefined;
    const known = global ?? this.ownSymbolId(key);
    if (known !== undefined) {
      this.reconcileSymbolSpan(known, declaration);
      this.rememberDeclaration(key, known, declaration.key);
      this.registerSymbol(key, known, false);
      if (declaration.key.kind === 'provider' && !declaration.key.file && key.file) {
        this.registerSymbol(declaration.key, known, false);
      }
      return known;
    }
    if (!file) throw new Error('Symbol declarations require a file key');
    const fileId = this.ownFileId(file);
    if (fileId === undefined) throw new Error(`Symbol file is not indexed: ${file.path}`);
    const parentId = parent ? this.symbolId(parent) : undefined;
    const id = this.numericSymbol(fileId, {
      ...declaration,
      definitionPath: normalizeDefinitionPath(declaration.definitionPath, this.options.rootDir, this.options.legacyPaths),
      parentSymbolId: parentId ?? null,
    });
    if (parent && (parentId === undefined || (parent.kind === 'provider' && !parent.file))) {
      const token = symbolToken(parent);
      const pending = this.pendingParents.get(token) ?? [];
      pending.push({ id, key: parent, ...(parentId !== undefined && { boundId: parentId }) });
      this.pendingParents.set(token, pending);
      if (parent.kind === 'local' && parentId === undefined) this.unresolvedLocalTokens.add(token);
    }
    this.rememberDeclaration(key, id, declaration.key);
    this.registerSymbol(key, id);
    if (declaration.key.kind === 'provider' && !declaration.key.file && key.file) {
      this.registerSymbol(declaration.key, id, false);
    }
    return id;
  }

  private definitionFile(path: string, branch: string): FileKey | undefined {
    if (!this.options.rootDir) return undefined;
    if (this.options.legacyPaths) {
      if (isAbsolute(path)) return this.keyForRow({ path, branch });
      if (path === '..' || path.startsWith('../')) return undefined;
      return { branch, path: path as FileKey['path'] };
    }
    try { return { branch, path: repoPath(this.options.rootDir, path) }; } catch { return undefined; }
  }

  /** Reconcile LSP spans without replacing authoritative multiline SCIP spans. */
  reconcileSymbolSpan(id: number, declaration: Pick<SymbolFact, 'startLine' | 'startCharacter' | 'endLine' | 'endCharacter' | 'selectionLine' | 'selectionCharacter'>): void {
    const current = this.findSymbol.get(id) as StoredSymbol | undefined;
    if (!current || !this.isCurrentSymbol(current)) return;
    if (spanNeedsRepair(current)) {
      this.updateSymbolSpan.run(declaration.startLine, declaration.startCharacter ?? null, declaration.endLine,
        declaration.endCharacter ?? null, declaration.selectionLine ?? null, declaration.selectionCharacter ?? null,
        id, this.layer, this.generation);
    } else {
      this.updateSymbolCoordinates.run(declaration.startCharacter ?? null, declaration.endCharacter ?? null,
        declaration.selectionLine ?? null, declaration.selectionCharacter ?? null, id, this.layer, this.generation);
    }
  }

  private writeCall(edge: CallEdge, sourceId?: number): void {
    const fileId = this.requiredFile(edge.file);
    this.assertSymbolBranch(edge.source);
    const source = sourceId ?? this.symbolId(edge.source);
    if (source === undefined) {
      this.queueCall(edge);
      return;
    }
    const target = this.target(edge.target, edge.data, edge.file.branch);
    const id = this.numericCall(fileId, { ...edge.data, ...target.fact,
      definitionPath: normalizeDefinitionPath(target.fact.definitionPath, this.options.rootDir, this.options.legacyPaths),
      callerId: source, targetId: target.id ?? null });
    if (target.key) this.addPendingTarget(target.key, { table: 'symbol_refs', column: 'callee_id', id,
      method: edge.data.method ?? 'unresolved', key: target.key, ...(target.id !== undefined && { boundId: target.id }) });
  }

  private writeType(edge: Extract<EdgeFact, { kind: 'type' }>): void {
    const fileId = this.requiredFile(edge.file);
    if (edge.source) this.assertSymbolBranch(edge.source);
    const source = edge.source ? this.symbolId(edge.source) : undefined;
    const target = this.target(edge.target, edge.data, edge.file.branch);
    const id = this.numericType(fileId, { ...edge.data, ...target.fact,
      definitionPath: normalizeDefinitionPath(target.fact.definitionPath, this.options.rootDir, this.options.legacyPaths),
      symbolId: source ?? null, targetId: target.id ?? null });
    if (target.key) this.addPendingTarget(target.key, { table: 'type_refs', column: 'type_id', id,
      method: edge.data.method ?? 'unresolved', key: target.key, ...(target.id !== undefined && { boundId: target.id }) });
  }

  private writeRelationship(edge: Extract<EdgeFact, { kind: 'relationship' }>): void {
    const fileId = this.requiredFile(edge.file);
    if (edge.source) this.assertSymbolBranch(edge.source);
    const source = edge.source ? this.symbolId(edge.source) : undefined;
    const target = this.target(edge.target, edge.data, edge.file.branch);
    const id = this.numericRelationship(fileId, { ...edge.data, ...target.fact,
      definitionPath: normalizeDefinitionPath(target.fact.definitionPath, this.options.rootDir, this.options.legacyPaths),
      sourceId: source ?? null, targetId: target.id ?? null });
    if (target.key) this.addPendingTarget(target.key, { table: 'symbol_relationships', column: 'target_symbol_id', id,
      method: edge.data.method ?? 'unresolved', key: target.key, ...(target.id !== undefined && { boundId: target.id }) });
  }

  private dispatchMapping(edge: DispatchEdge, resolve: SymbolResolver = (key) => this.symbolId(key)): VirtualDispatchMapping | undefined {
    this.assertSymbolBranch(edge.interfaceMethod);
    this.assertSymbolBranch(edge.concreteMethod);
    const interfaceMethodId = resolve(edge.interfaceMethod);
    const concreteMethodId = resolve(edge.concreteMethod);
    if (interfaceMethodId === undefined || concreteMethodId === undefined) return undefined;
    return { ...edge.data, interfaceMethodId, concreteMethodId };
  }

  private writeImport(fact: NonNullable<FactBatch['imports']>[number]): void {
    const fileId = this.requiredFile(fact.file);
    let target: FileKey | undefined;
    let symbolTarget: SymbolKey | undefined;
    if (fact.target?.kind === 'file') target = fact.target.key;
    else if (fact.target?.kind === 'symbol') {
      this.assertSymbolBranch(fact.target.key);
      if (fact.target.key.kind === 'provider') {
        symbolTarget = fact.target.key;
        const symbolId = this.symbolId(fact.target.key);
        const row = symbolId === undefined ? undefined : this.findSymbol.get(symbolId) as StoredSymbol | undefined;
        if (row) target = this.keyForRow(row);
      } else target = symbolFile(fact.target.key);
    } else if (fact.target?.kind === 'name' && fact.target.definition?.path) {
      target = { branch: fact.file.branch, path: fact.target.definition.path };
    }
    const id = target ? this.fileId(target) : undefined;
    const importId = this.numericImport(fileId, { ...fact, targetId: id ?? null,
      method: id === undefined && symbolTarget ? 'unresolved'
        : fact.method ?? (fact.target?.kind === 'external' ? 'external_definition' : undefined) });
    if (symbolTarget) {
      const token = symbolToken(symbolTarget);
      const pending = this.pendingSymbolImports.get(token) ?? [];
      pending.push({ id: importId, method: fact.method ?? 'unresolved', key: symbolTarget, ...(id !== undefined && { boundId: id }) });
      this.pendingSymbolImports.set(token, pending);
    } else if (target && id === undefined) {
      const token = fileToken(target);
      const pending = this.pendingImports.get(token) ?? [];
      pending.push({ id: importId, method: fact.method ?? 'unresolved' });
      this.pendingImports.set(token, pending);
    }
  }

  private target(target: Target, data: { definitionUri?: string | null; definitionPath?: string | null; definitionLine?: number | null; definitionCharacter?: number | null; method?: string }, branch: string): {
    id?: number; key?: SymbolKey; fact: { definitionUri?: string | null; definitionPath?: string | null; definitionLine?: number | null; definitionCharacter?: number | null; method?: string };
  } {
    const fact = { ...data };
    if (target.kind === 'symbol') {
      this.assertSymbolBranch(target.key);
      const id = this.symbolId(target.key);
      if (id === undefined && data.method && data.method !== 'unresolved') fact.method = 'unresolved';
      return { id, ...((id === undefined || (target.key.kind === 'provider' && !target.key.file)) && { key: target.key }), fact };
    }
    if (target.kind === 'file') {
      fact.definitionPath ??= this.absolutePath(target.key);
    } else if (target.kind === 'name' && target.definition) {
      fact.definitionPath ??= this.absolutePath({ branch, path: target.definition.path });
      fact.definitionUri ??= target.definition.uri;
      fact.definitionLine ??= target.definition.position?.line;
      fact.definitionCharacter ??= target.definition.position?.character;
    } else if (target.kind === 'external') {
      fact.method ??= 'external_definition';
    }
    return { fact };
  }

  private addPendingTarget(key: SymbolKey, pending: TargetPending): void {
    const token = symbolToken(key);
    const rows = this.pendingTargets.get(token) ?? [];
    rows.push(pending);
    this.pendingTargets.set(token, rows);
    if (key.kind === 'local' && pending.boundId === undefined) this.unresolvedLocalTokens.add(token);
  }

  private flushImports(file: FileKey, id: number): void {
    const token = fileToken(file);
    for (const pending of this.pendingImports.get(token) ?? []) {
      this.updateImportTarget.run(id, pending.method, pending.id, this.layer, this.generation);
    }
    this.pendingImports.delete(token);
  }

  private queueCall(edge: CallEdge): void {
    const work = { edge, done: false };
    if (edge.source.kind === 'local') this.unresolvedLocalTokens.add(symbolToken(edge.source));
    for (const token of symbolDependencyTokens(edge.source)) {
      const queue = this.pendingCalls.get(token) ?? new Set<PendingCall>();
      queue.add(work);
      this.pendingCalls.set(token, queue);
    }
  }

  private queueDispatch(edge: DispatchEdge): PendingDispatch {
    const token = JSON.stringify([symbolToken(edge.interfaceMethod), symbolToken(edge.concreteMethod)]);
    const existing = this.dispatches.get(token);
    if (existing) {
      existing.edge = edge;
      return existing;
    }
    const work: PendingDispatch = { edge };
    this.dispatches.set(token, work);
    this.cacheDispatchSymbol(work, 'interfaceId', this.symbolId(edge.interfaceMethod));
    this.cacheDispatchSymbol(work, 'concreteId', this.symbolId(edge.concreteMethod));
    if (edge.interfaceMethod.kind === 'local' && work.interfaceId === undefined) this.unresolvedLocalTokens.add(symbolToken(edge.interfaceMethod));
    if (edge.concreteMethod.kind === 'local' && work.concreteId === undefined) this.unresolvedLocalTokens.add(symbolToken(edge.concreteMethod));
    for (const token of new Set([
      ...symbolDependencyTokens(edge.interfaceMethod), ...symbolDependencyTokens(edge.concreteMethod),
    ])) {
      const queue = this.pendingDispatch.get(token) ?? new Set<PendingDispatch>();
      queue.add(work);
      this.pendingDispatch.set(token, queue);
    }
    return work;
  }

  private flushPending(changed: readonly string[]): void {
    const resolutions = new Map<string, number | undefined>();
    const changedSet = new Set(changed);
    const seenDispatch = new Set<PendingDispatch>();
    const mappings: VirtualDispatchMapping[] = [];
    const resolve: SymbolResolver = (key) => {
      const token = symbolToken(key);
      if (!resolutions.has(token)) resolutions.set(token, this.symbolId(key));
      return resolutions.get(token);
    };
    for (const token of changed) {
      for (const work of [...(this.pendingCalls.get(token) ?? [])]) {
        if (work.done) continue;
        const source = resolve(work.edge.source);
        if (source === undefined) continue;
        work.done = true;
        if (work.edge.source.kind === 'local') this.unresolvedLocalTokens.delete(symbolToken(work.edge.source));
        for (const dependency of symbolDependencyTokens(work.edge.source)) {
          const queue = this.pendingCalls.get(dependency);
          queue?.delete(work);
          if (queue?.size === 0) this.pendingCalls.delete(dependency);
        }
        this.writeCall(work.edge, source);
      }
      for (const work of [...(this.pendingDispatch.get(token) ?? [])]) {
        if (seenDispatch.has(work)) continue;
        seenDispatch.add(work);
        const resolveDispatch: SymbolResolver = (key) => {
          const token = symbolToken(key);
          const affected = symbolDependencyTokens(key).some((dependency) => changedSet.has(dependency));
          if (token === symbolToken(work.edge.interfaceMethod) && work.interfaceId !== undefined && !affected) {
            if (this.findSymbol.get(work.interfaceId)) return work.interfaceId;
            this.cacheDispatchSymbol(work, 'interfaceId', undefined);
          }
          if (token === symbolToken(work.edge.concreteMethod) && work.concreteId !== undefined && !affected) {
            if (this.findSymbol.get(work.concreteId)) return work.concreteId;
            this.cacheDispatchSymbol(work, 'concreteId', undefined);
          }
          const id = resolve(key);
          if (key.kind === 'local') {
            if (id === undefined) this.unresolvedLocalTokens.add(token);
            else this.unresolvedLocalTokens.delete(token);
          }
          if (token === symbolToken(work.edge.interfaceMethod)) this.cacheDispatchSymbol(work, 'interfaceId', id);
          if (token === symbolToken(work.edge.concreteMethod)) this.cacheDispatchSymbol(work, 'concreteId', id);
          return id;
        };
        const mapping = this.dispatchMapping(work.edge, resolveDispatch);
        if (!mapping) continue;
        mappings.push(mapping);
        if (work.edge.interfaceMethod.kind === 'local') this.unresolvedLocalTokens.delete(symbolToken(work.edge.interfaceMethod));
        if (work.edge.concreteMethod.kind === 'local') this.unresolvedLocalTokens.delete(symbolToken(work.edge.concreteMethod));
      }
    }
    if (mappings.length > 0) this.virtualDispatch(mappings);
  }

  private flushChanged(): void {
    if (this.flushing || this.changedSymbolTokens.size === 0) return;
    this.flushing = true;
    try {
      while (this.changedSymbolTokens.size > 0) {
        const changed = [...this.changedSymbolTokens];
        this.flushAllPending();
        this.flushPending(changed);
      }
    } finally {
      this.flushing = false;
    }
  }

  private flushIfStandalone(): void {
    if (this.applying === 0) this.flushChanged();
  }

  /** Resolved global references stay tracked, but only changed keys are revisited. */
  private flushAllPending(): void {
    const changed = [...this.changedSymbolTokens];
    this.changedSymbolTokens.clear();
    for (const token of changed) {
      const targets = this.pendingTargets.get(token);
      const parents = this.pendingParents.get(token);
      const imports = this.pendingSymbolImports.get(token);
      const key = targets?.[0]?.key ?? parents?.[0]?.key ?? imports?.[0]?.key;
      if (!key) continue;
      const resolved = this.symbolId(key);
      if (key.kind === 'local') {
        if (resolved === undefined) this.unresolvedLocalTokens.add(token);
        else this.unresolvedLocalTokens.delete(token);
      }
      for (const row of targets ?? []) {
        if (resolved !== undefined) {
          const statement = row.table === 'symbol_refs' ? this.updateCallTarget
            : row.table === 'type_refs' ? this.updateTypeTarget : this.updateRelationshipTarget;
          statement.run(resolved, row.method, row.id, this.layer, this.generation);
          row.boundId = resolved;
        } else if (row.boundId !== undefined) {
          const statement = row.table === 'symbol_refs' ? this.clearCallTarget
            : row.table === 'type_refs' ? this.clearTypeTarget : this.clearRelationshipTarget;
          statement.run(row.id, row.boundId, this.layer, this.generation);
          row.boundId = undefined;
        }
      }
      for (const pending of parents ?? []) {
        if (resolved !== undefined) {
          this.updateSymbolParent.run(resolved, pending.id, this.layer, this.generation);
          pending.boundId = resolved;
        } else if (pending.boundId !== undefined) {
          this.clearSymbolParent.run(pending.id, pending.boundId, this.layer, this.generation);
          pending.boundId = undefined;
        }
      }
      if (imports?.length) {
        const row = resolved === undefined ? undefined : this.findSymbol.get(resolved) as StoredSymbol | undefined;
        const target = row ? this.fileId(this.keyForRow(row)) : undefined;
        for (const pending of imports) {
          if (target !== undefined) {
            this.updateImportTarget.run(target, pending.method, pending.id, this.layer, this.generation);
            pending.boundId = target;
          } else if (pending.boundId !== undefined) {
            this.clearImportTarget.run(pending.id, pending.boundId, this.layer, this.generation);
            this.resetImportMethod.run(pending.id, this.layer, this.generation);
            pending.boundId = undefined;
          }
        }
      }
    }
  }

  private requiredFile(file: FileKey): number {
    const id = this.ownFileId(file);
    if (id === undefined) throw new Error(`Fact file is not indexed: ${file.path}`);
    return id;
  }

  private ownFileId(file: FileKey): number | undefined {
    const row = this.findFile.get(this.absolutePath(file), file.branch, this.layer, this.generation) as { id: number } | undefined;
    return row?.id ?? (this.options.legacyPaths && this.layer === 'baseline' && this.generation === 0
      ? this.effectiveFile(file)?.id : undefined);
  }

  private edgeId(key: EdgeKey): number | undefined {
    const fileId = this.ownFileId(key.file);
    if (fileId === undefined || !Number.isSafeInteger(key.occurrence) || key.occurrence < 0) return undefined;
    if (key.providerId) {
      const registered = this.edgeKeys.get(JSON.stringify(['provider', fileToken(key.file), key.kind, key.providerId]));
      if (registered !== undefined) return registered;
      if (!key.position) return undefined;
    }
    if (key.position) {
      const registered = this.edgeKeys.get(JSON.stringify([edgeToken(key.file, key.kind, key.position), key.occurrence]));
      if (registered !== undefined) return registered;
    }
    const statement = key.kind === 'call' ? this.findCall : key.kind === 'type' ? this.findType : this.findRelationship;
    const row = statement.get({
      fileId, positioned: key.position ? 1 : 0, line: key.position?.line ?? null,
      character: key.position?.character ?? null, occurrence: key.occurrence, layer: this.layer, generation: this.generation,
    }) as { id: number } | undefined;
    return row?.id;
  }

  registerEdgeKey(key: EdgeKey, id: number): void {
    this.assertBranch(key.file.branch);
    if (key.providerId) this.edgeKeys.set(JSON.stringify(['provider', fileToken(key.file), key.kind, key.providerId]), id);
    if (key.position) this.edgeKeys.set(JSON.stringify([edgeToken(key.file, key.kind, key.position), key.occurrence]), id);
  }

  private enrich(fact: EnrichmentFact): void {
    if (fact.key.kind === 'local' || fact.key.kind === 'provider') {
      const id = this.ownSymbolId(fact.key);
      if (id === undefined) return;
      if (fact.data.resolvedTypeSignature !== undefined) this.updateSymbolSignature.run(fact.data.resolvedTypeSignature, id, this.layer, this.generation);
      if (fact.data.resolvedReturnType !== undefined) this.updateSymbolReturn.run(fact.data.resolvedReturnType, id, this.layer, this.generation);
      if (fact.data.definition) this.updateSymbolDefinition.run(definitionParams(id, fact.data.definition, this.layer, this.generation, this.options.rootDir, this.options.legacyPaths));
      return;
    }
    const id = this.edgeId(fact.key);
    if (id === undefined) return;
    if (fact.key.kind === 'call') {
      if (fact.data.resolvedTypeSignature !== undefined) this.updateCallSignature.run(fact.data.resolvedTypeSignature, id, this.layer, this.generation);
      if (fact.data.resolvedReturnType !== undefined) this.updateCallReturn.run(fact.data.resolvedReturnType, id, this.layer, this.generation);
      if (fact.data.definition) this.updateCallDefinition.run(definitionParams(id, fact.data.definition, this.layer, this.generation, this.options.rootDir, this.options.legacyPaths));
    } else if (fact.key.kind === 'type') {
      if (fact.data.resolvedTypeSignature !== undefined) this.updateTypeSignature.run(fact.data.resolvedTypeSignature, id, this.layer, this.generation);
      if (fact.data.definition) this.updateTypeDefinition.run(definitionParams(id, fact.data.definition, this.layer, this.generation, this.options.rootDir, this.options.legacyPaths));
    } else if (fact.data.definition) {
      this.updateRelationshipDefinition.run(definitionParams(id, fact.data.definition, this.layer, this.generation, this.options.rootDir, this.options.legacyPaths));
    }
  }
}

export function createFactStore(db: Database.Database, layer: string, generation: number, options?: FactStoreOptions): SqliteFactStore {
  return new SqliteFactStore(db, layer, generation, options);
}

/** Apply provider facts in bounded synchronous transactions without spanning awaits. */
export function applyFactBatch(
  store: FactStore, batch: FactBatch, transaction?: <T>(work: () => T) => T,
): void {
  const files = batch.files ?? [];
  const symbols = batch.symbols ?? [];
  const edges = batch.edges ?? [];
  const imports = batch.imports ?? [];
  const enrichments = batch.enrichments ?? [];
  const ordinaryEdges = edges.filter(edge => edge.kind !== 'dispatch');
  const dispatch = edges.filter(edge => edge.kind === 'dispatch');
  const total = files.length + symbols.length + edges.length + imports.length + enrichments.length;
  const apply = (part: FactBatch): void => {
    const write = (): void => {
      if (store instanceof SqliteFactStore) store.applyWithFallback(part, files.length === 1 ? files[0]!.file : undefined);
      else store.apply(part);
    };
    if (transaction) transaction(write);
    else if (store instanceof SqliteFactStore) store.transaction(write);
    else write();
  };
  if (total <= 200) {
    if (total > 0) apply({ ...batch, ...(batch.edges && { edges: [...ordinaryEdges, ...dispatch] }) });
    return;
  }
  if (!(store instanceof SqliteFactStore)) { apply(batch); return; }
  if (files.length === 1) {
    apply({ files, symbols: symbols.slice(0, 199) });
  } else {
    for (let offset = 0; offset < files.length; offset += 200) apply({ files: files.slice(offset, offset + 200) });
    for (let offset = 0; offset < symbols.length; offset += 200) apply({ symbols: symbols.slice(offset, offset + 200) });
  }
  if (files.length === 1) {
    for (let offset = 199; offset < symbols.length; offset += 200) apply({ symbols: symbols.slice(offset, offset + 200) });
  }
  for (let offset = 0; offset < ordinaryEdges.length; offset += 200) apply({ edges: ordinaryEdges.slice(offset, offset + 200) });
  for (let offset = 0; offset < dispatch.length; offset += 200) apply({ edges: dispatch.slice(offset, offset + 200) });
  for (let offset = 0; offset < imports.length; offset += 200) apply({ imports: imports.slice(offset, offset + 200) });
  for (let offset = 0; offset < enrichments.length; offset += 200) apply({ enrichments: enrichments.slice(offset, offset + 200) });
}

export { SqliteFactStore as SQLiteFactStore };

const pipelineStores = new WeakMap<PipelineFactContext['run'], SqliteFactStore>();

/** Share a single run-local fact store without changing the legacy stage context shape. */
export function getPipelineFactStore(context: PipelineFactContext): SqliteFactStore {
  let store = pipelineStores.get(context.run);
  if (!store) {
    store = new SqliteFactStore(context.db, context.run.kind, context.run.generation, {
      rootDir: context.walkerConfig.rootDir, branch: context.run.branch, requeueTargets: true,
      ...(context.run.kind === 'overlay' && {
        staleSymbolIds: (id) => context.run.delta?.stale([id]),
        staleSymbols: ({ id, key }) => context.run.delta?.staleSymbol(id, key),
      }),
    });
    pipelineStores.set(context.run, store);
  }
  return store;
}

function fileToken(file: FileKey): string { return JSON.stringify([file.branch, file.path]); }
function providerToken(key: Extract<SymbolKey, { kind: 'provider' }>): string { return JSON.stringify(['provider', key.provider, key.id]); }
function symbolToken(key: SymbolKey): string {
  if (key.kind === 'provider') return key.file ? JSON.stringify(['provider', key.provider, key.id, fileToken(key.file)]) : providerToken(key);
  return JSON.stringify(['local', fileToken(key.file), key.name, key.symbolKind, key.selection.line, key.selection.character, key.parent ? symbolToken(key.parent) : null]);
}
function symbolDependencyTokens(key: SymbolKey): string[] {
  const tokens = [symbolToken(key)];
  if (key.kind === 'local' && key.parent) tokens.push(...symbolDependencyTokens(key.parent));
  return tokens;
}
function symbolFile(key: SymbolKey): FileKey | undefined { return key.file; }
function edgeToken(file: FileKey, kind: EdgeKey['kind'], position: { line: number; character: number }): string {
  return JSON.stringify([fileToken(file), kind, position.line, position.character]);
}

function spanNeedsRepair(symbol: StoredSymbol): boolean {
  return symbol.start_line < 0 || symbol.end_line < symbol.start_line
    || (symbol.end_line === symbol.start_line && MULTILINE_KINDS.has(symbol.kind));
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

function definitionParams(id: number, definition: NonNullable<EnrichmentFact['data']['definition']>, layer: string, generation: number, rootDir?: string, legacy = false): Record<string, unknown> {
  return {
    id, layer, generation, uriSet: definition.uri !== undefined ? 1 : 0, uri: definition.uri ?? null,
    pathSet: definition.path !== undefined ? 1 : 0,
    path: definition.path === undefined ? null : rootDir ? legacy ? resolve(rootDir, definition.path) : canonicalDefinitionPath(rootDir, definition.path) : definition.path,
    positionSet: definition.position !== undefined ? 1 : 0,
    line: definition.position?.line ?? null, character: definition.position?.character ?? null,
  };
}

function normalizeDefinitionPath(path: string | null | undefined, rootDir?: string, legacy = false): string | null | undefined {
  if (!path || !rootDir) return path;
  if (legacy) return isAbsolute(path) ? path : resolve(rootDir, path);
  try { return canonicalDefinitionPath(rootDir, path); } catch { return path; }
}

function canonicalDefinitionPath(rootDir: string, path: string): string {
  return resolve(realpathSync(rootDir), repoPath(rootDir, path));
}

function defaultSelection(declaration: SymbolDeclaration): SymbolDeclaration {
  if (declaration.key.kind !== 'local') return declaration;
  return {
    ...declaration,
    selectionLine: declaration.selectionLine === undefined ? declaration.key.selection.line : declaration.selectionLine,
    selectionCharacter: declaration.selectionCharacter === undefined ? declaration.key.selection.character : declaration.selectionCharacter,
  };
}

function declarationKey(declaration: SymbolDeclaration, file?: FileKey): SymbolKey {
  if (declaration.key.kind === 'local' && declaration.parent) return { ...declaration.key, parent: declaration.parent };
  if (declaration.key.kind === 'provider' && !declaration.key.file && file) return { ...declaration.key, file };
  return declaration.key;
}
