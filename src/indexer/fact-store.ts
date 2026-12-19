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
}

const MULTILINE_KINDS = new Set(['class', 'constructor', 'enum', 'function', 'interface', 'method', 'struct']);

/** Prepared SQLite ownership for logical facts and the legacy numeric writer. */
export class SqliteFactStore implements FactStore {
  private readonly writer: IndexWriter;
  private readonly deleteFacts: (fileId: number) => void;
  private readonly findFile;
  private readonly findEffectiveFile;
  private readonly findUnit;
  private readonly findEffectiveUnit;
  private readonly findEffectiveUnits;
  private readonly findSymbol;
  private readonly findLocalSymbol;
  private readonly findSymbolsForFile;
  private readonly updateSymbolParent;
  private readonly updateSymbolSpan;
  private readonly updateSymbolCoordinates;
  private readonly updateImportTarget;
  private readonly markFileDirty;
  private readonly findCall;
  private readonly findType;
  private readonly findRelationship;
  private readonly updateCallTarget;
  private readonly updateTypeTarget;
  private readonly updateRelationshipTarget;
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
  private readonly edgeKeys = new Map<string, number>();
  private readonly pendingTargets = new Map<string, TargetPending[]>();
  private readonly pendingImports = new Map<string, Array<{ id: number; method: string }>>();
  private readonly pendingParents = new Map<string, Array<{ id: number }>>();
  private readonly pendingCalls: Array<Extract<EdgeFact, { kind: 'call' }>> = [];
  private readonly pendingDispatch: Array<Extract<EdgeFact, { kind: 'dispatch' }>> = [];

  constructor(
    private readonly db: Database.Database,
    private readonly layer: string,
    private readonly generation: number,
    private readonly options: FactStoreOptions = {},
  ) {
    this.writer = new IndexWriter(db, layer, generation, { ...options, requeueTargets: options.requeueTargets ?? false });
    this.deleteFacts = createFileDeleter(db, { requeueTargets: options.requeueTargets ?? true });
    this.findFile = db.prepare('SELECT id, last_hash FROM files WHERE path = ? AND branch = ? AND layer = ? AND generation = ?');
    this.findEffectiveFile = db.prepare('SELECT id, last_hash FROM effective_files WHERE path = ? AND branch = ?');
    this.findUnit = db.prepare('SELECT id FROM project_units WHERE branch = ? AND unit_key = ? AND generation = ?');
    this.findEffectiveUnit = db.prepare('SELECT id FROM effective_project_units WHERE branch = ? AND unit_key = ?');
    this.findEffectiveUnits = db.prepare(
      'SELECT id, unit_key, root_path, ecosystem, manifest_path, tier FROM effective_project_units WHERE branch = ?',
    );
    const symbolColumns = `s.id, s.file_id, s.name, s.kind, s.start_line, s.start_character, s.end_line, s.end_character,
      s.selection_line, s.selection_character, s.parent_symbol_id, f.path, f.branch`;
    this.findSymbol = db.prepare(`SELECT ${symbolColumns} FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.id = ?`);
    this.findSymbolsForFile = db.prepare(`SELECT ${symbolColumns} FROM symbols s JOIN files f ON f.id = s.file_id
      WHERE s.file_id = ? ORDER BY s.id`);
    this.findLocalSymbol = db.prepare(`SELECT s.id FROM symbols s WHERE s.file_id = ? AND s.name = ? AND s.kind = ?
      AND COALESCE(s.selection_line, s.start_line) = ? AND COALESCE(s.selection_character, s.start_character, 0) = ?
      AND s.parent_symbol_id IS ? ORDER BY s.id LIMIT 2`);
    this.updateSymbolParent = db.prepare('UPDATE symbols SET parent_symbol_id = ? WHERE id = ? AND parent_symbol_id IS NULL');
    this.updateSymbolSpan = db.prepare(`UPDATE symbols SET start_line = ?, start_character = COALESCE(?, start_character),
      end_line = ?, end_character = COALESCE(?, end_character),
      selection_line = COALESCE(selection_line, ?), selection_character = COALESCE(selection_character, ?) WHERE id = ?`);
    this.updateSymbolCoordinates = db.prepare(`UPDATE symbols SET start_character = COALESCE(start_character, ?),
      end_character = COALESCE(end_character, ?), selection_line = COALESCE(selection_line, ?),
      selection_character = COALESCE(selection_character, ?) WHERE id = ?`);
    this.updateImportTarget = db.prepare('UPDATE file_imports SET resolved_id = ?, resolution_method = ? WHERE id = ? AND resolved_id IS NULL');
    this.markFileDirty = db.prepare('INSERT OR REPLACE INTO dirty_files (path, branch, dirty_since, overlay_gen) VALUES (?, ?, unixepoch(), ?)');
    this.findCall = db.prepare(`SELECT id FROM symbol_refs WHERE file_id = @fileId AND (@positioned = 0 OR
      (call_line = @line AND COALESCE(call_character, 0) = @character)) ORDER BY id LIMIT 1 OFFSET @occurrence`);
    this.findType = db.prepare(`SELECT id FROM type_refs WHERE file_id = @fileId AND (@positioned = 0 OR
      (ref_line = @line AND COALESCE(ref_character, 0) = @character)) ORDER BY id LIMIT 1 OFFSET @occurrence`);
    this.findRelationship = db.prepare(`SELECT id FROM symbol_relationships WHERE file_id = @fileId AND (@positioned = 0 OR
      (line = @line AND COALESCE(character, 0) = @character)) ORDER BY id LIMIT 1 OFFSET @occurrence`);
    this.updateCallTarget = db.prepare('UPDATE symbol_refs SET callee_id = ?, resolution_method = ? WHERE id = ? AND callee_id IS NULL');
    this.updateTypeTarget = db.prepare('UPDATE type_refs SET type_id = ?, resolution_method = ? WHERE id = ? AND type_id IS NULL');
    this.updateRelationshipTarget = db.prepare('UPDATE symbol_relationships SET target_symbol_id = ?, resolution_method = ? WHERE id = ? AND target_symbol_id IS NULL');
    this.updateSymbolSignature = db.prepare('UPDATE symbols SET resolved_type_signature = ? WHERE id = ?');
    this.updateSymbolReturn = db.prepare('UPDATE symbols SET resolved_return_type = ? WHERE id = ?');
    this.updateSymbolDefinition = db.prepare('UPDATE symbols SET definition_uri = CASE WHEN @uriSet THEN @uri ELSE definition_uri END, definition_path = CASE WHEN @pathSet THEN @path ELSE definition_path END WHERE id = @id');
    this.updateCallSignature = db.prepare('UPDATE symbol_refs SET resolved_type_signature = ? WHERE id = ?');
    this.updateCallReturn = db.prepare('UPDATE symbol_refs SET resolved_return_type = ? WHERE id = ?');
    this.updateCallDefinition = db.prepare(`UPDATE symbol_refs SET definition_uri = CASE WHEN @uriSet THEN @uri ELSE definition_uri END,
      definition_path = CASE WHEN @pathSet THEN @path ELSE definition_path END, definition_line = CASE WHEN @positionSet THEN @line ELSE definition_line END,
      definition_character = CASE WHEN @positionSet THEN @character ELSE definition_character END WHERE id = @id`);
    this.updateTypeSignature = db.prepare('UPDATE type_refs SET resolved_type_signature = ? WHERE id = ?');
    this.updateTypeDefinition = db.prepare(`UPDATE type_refs SET definition_uri = CASE WHEN @uriSet THEN @uri ELSE definition_uri END,
      definition_path = CASE WHEN @pathSet THEN @path ELSE definition_path END, definition_line = CASE WHEN @positionSet THEN @line ELSE definition_line END,
      definition_character = CASE WHEN @positionSet THEN @character ELSE definition_character END WHERE id = @id`);
    this.updateRelationshipDefinition = db.prepare(`UPDATE symbol_relationships SET definition_uri = CASE WHEN @uriSet THEN @uri ELSE definition_uri END,
      definition_path = CASE WHEN @pathSet THEN @path ELSE definition_path END, definition_line = CASE WHEN @positionSet THEN @line ELSE definition_line END,
      definition_character = CASE WHEN @positionSet THEN @character ELSE definition_character END WHERE id = @id`);
  }

  apply(batch: FactBatch): void {
    for (const file of batch.files ?? []) this.writeSource(file);
    const fallbackFile = batch.files?.length === 1 ? batch.files[0]!.file : undefined;
    const declarations = new Map<string, SymbolDeclaration>();
    for (const symbol of batch.symbols ?? []) declarations.set(symbolToken(symbol.key), symbol);
    const visiting = new Set<string>();
    const write = (declaration: SymbolDeclaration): void => {
      const token = symbolToken(declaration.key);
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
      if (declarations.has(symbolToken(symbol.key))) write(symbol);
    }

    const dispatch: VirtualDispatchMapping[] = [];
    for (const edge of batch.edges ?? []) {
      if (edge.kind === 'dispatch') {
        const mapping = this.dispatchMapping(edge);
        if (mapping) dispatch.push(mapping);
        else this.pendingDispatch.push(edge);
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
    this.flushPending();
  }

  removeFile(file: FileKey): void {
    const absolutePath = this.absolutePath(file);
    const existing = this.findFile.get(absolutePath, file.branch, this.layer, this.generation) as { id: number } | undefined;
    const effective = this.effectiveFile(file);
    if (this.layer === 'overlay' && effective && effective.id !== existing?.id) this.collectStale(effective.id);
    if (existing) this.deleteFileId(existing.id);
    if (this.layer === 'overlay') this.markFileDirty.run(absolutePath, file.branch, this.generation);
  }

  reconcileTargets(): EffectiveTargetReconciliation {
    return reconcileEffectiveTargets(this.db, this.options.branch);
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
    if (key.kind === 'provider') {
      if (key.file) {
        const id = this.providerFiles.get(providerToken(key))?.get(fileToken(key.file));
        if (id !== undefined && this.findSymbol.get(id)) return id;
      }

      const ids = this.providerGlobal.get(providerToken(key));
      const live = [...(ids ?? [])].filter((id) => {
        const row = this.findSymbol.get(id) as StoredSymbol | undefined;
        return row && (!key.file || fileToken(this.keyForRow(row)) === fileToken(key.file));
      });
      if (live.length === 1) return live[0];
      return undefined;
    }
    const fileId = this.fileId(key.file);
    if (fileId === undefined) return undefined;
    const parent = key.parent ? this.symbolId(key.parent) : null;
    if (key.parent && parent === undefined) return undefined;
    const matches = this.findLocalSymbol.all(fileId, key.name, key.symbolKind, key.selection.line, key.selection.character, parent) as Array<{ id: number }>;
    if (matches.length === 1) return matches[0]!.id;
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
    return persistProjectUnits(this.db, branch, this.generation, units);
  }

  numericFile(fact: FileFact): number {
    return this.writer.file(fact);
  }

  numericReplaceFile(fact: FileFact): number {
    return this.writer.replaceFile(fact);
  }

  numericSymbol(fileId: number, fact: SymbolFact): number {
    return this.writer.symbol(fileId, fact);
  }

  numericCall(fileId: number, fact: CallFact): number {
    return this.writer.call(fileId, fact);
  }

  numericType(fileId: number, fact: TypeFact): number {
    return this.writer.type(fileId, fact);
  }

  numericRelationship(fileId: number, fact: RelationshipFact): number {
    return this.writer.relationship(fileId, fact);
  }

  numericImport(fileId: number, fact: ImportFact): number {
    return this.writer.import(fileId, fact);
  }

  numericResolveScipImport(fileId: number, raw: string, targetId: number): void {
    this.writer.resolveScipImport(fileId, raw, targetId);
  }

  virtualDispatch(mappings: readonly VirtualDispatchMapping[]): number {
    return this.writer.virtualDispatch(mappings);
  }

  private absolutePath(file: FileKey): string {
    if (this.options.legacyPaths && this.options.rootDir) {
      return isAbsolute(file.path) ? file.path : resolve(this.options.rootDir, file.path);
    }
    return this.options.rootDir
      ? resolve(realpathSync(this.options.rootDir), repoPath(this.options.rootDir, file.path))
      : file.path;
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
    if (!this.options.staleSymbolIds && !this.options.staleSymbols) return;
    const rows = this.findSymbolsForFile.all(fileId) as StoredSymbol[];
    for (const row of rows) {
      this.options.staleSymbolIds?.(row.id);
      if (this.options.staleSymbols) {
        const key = this.localKey(row);
        if (key) {
          this.symbolKeys.set(row.id, key);
          this.options.staleSymbols({ id: row.id, key });
        }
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
    return { branch: row.branch, path: (path === '' ? '.' : path === '..' || path.startsWith('../') ? row.path : path) as FileKey['path'] };
  }

  private registerSymbol(key: SymbolKey, id: number): void {
    this.symbolKeys.set(id, key);
    if (key.kind === 'provider') {
      const token = providerToken(key);
      if (key.file) {
        let files = this.providerFiles.get(token);
        if (!files) { files = new Map(); this.providerFiles.set(token, files); }
        files.set(fileToken(key.file), id);
      }
      let ids = this.providerGlobal.get(token);
      if (!ids) { ids = new Set(); this.providerGlobal.set(token, ids); }
      ids.add(id);
    }
    this.flushSymbolTargets(key, id);
    const tokens = new Set([symbolToken(key)]);
    if (key.kind === 'provider') tokens.add(providerToken(key));
    for (const token of tokens) {
      for (const pending of this.pendingParents.get(token) ?? []) {
        this.updateSymbolParent.run(id, pending.id);
      }
      this.pendingParents.delete(token);
    }
  }

  private writeSymbol(declaration: SymbolDeclaration, fallbackFile?: FileKey): number {
    const known = this.symbolId(declaration.key);
    if (known !== undefined) {
      this.reconcileSymbolSpan(known, declaration);
      this.registerSymbol(declaration.key, known);
      return known;
    }
    const parent = declaration.parent ?? (declaration.key.kind === 'local' ? declaration.key.parent : undefined);
    const file = symbolFile(declaration.key) ?? (parent && symbolFile(parent)) ?? fallbackFile
      ?? (declaration.definitionPath && this.options.rootDir && this.options.branch
        ? this.definitionFile(declaration.definitionPath, this.options.branch) : undefined);
    if (!file) throw new Error('Symbol declarations require a file key');
    const fileId = this.ownFileId(file);
    if (fileId === undefined) throw new Error(`Symbol file is not indexed: ${file.path}`);
    const parentId = parent ? this.symbolId(parent) : null;
    const id = this.numericSymbol(fileId, {
      ...declaration,
      definitionPath: normalizeDefinitionPath(declaration.definitionPath, this.options.rootDir, this.options.legacyPaths),
      parentSymbolId: parentId ?? null,
    });
    if (parent && parentId === undefined) {
      const token = symbolToken(parent);
      const pending = this.pendingParents.get(token) ?? [];
      pending.push({ id });
      this.pendingParents.set(token, pending);
    }
    this.registerSymbol(declaration.key, id);
    if (declaration.key.kind === 'provider' && !declaration.key.file) this.registerSymbol({ ...declaration.key, file }, id);
    return id;
  }

  private definitionFile(path: string, branch: string): FileKey | undefined {
    if (!this.options.rootDir) return undefined;
    if (this.options.legacyPaths) return this.keyForRow({ path, branch });
    try { return { branch, path: repoPath(this.options.rootDir, path) }; } catch { return undefined; }
  }

  /** Reconcile LSP spans without replacing authoritative multiline SCIP spans. */
  reconcileSymbolSpan(id: number, declaration: Pick<SymbolFact, 'startLine' | 'startCharacter' | 'endLine' | 'endCharacter' | 'selectionLine' | 'selectionCharacter'>): void {
    const current = this.findSymbol.get(id) as StoredSymbol | undefined;
    if (!current) return;
    if (spanNeedsRepair(current)) {
      this.updateSymbolSpan.run(declaration.startLine, declaration.startCharacter ?? null, declaration.endLine,
        declaration.endCharacter ?? null, declaration.selectionLine ?? null, declaration.selectionCharacter ?? null, id);
    } else {
      this.updateSymbolCoordinates.run(declaration.startCharacter ?? null, declaration.endCharacter ?? null,
        declaration.selectionLine ?? null, declaration.selectionCharacter ?? null, id);
    }
  }

  private writeCall(edge: Extract<EdgeFact, { kind: 'call' }>): void {
    const fileId = this.requiredFile(edge.file);
    const source = this.symbolId(edge.source);
    if (source === undefined) {
      this.pendingCalls.push(edge);
      return;
    }
    const target = this.target(edge.target, edge.data, edge.file.branch);
    const id = this.numericCall(fileId, { ...edge.data, ...target.fact,
      definitionPath: normalizeDefinitionPath(target.fact.definitionPath, this.options.rootDir, this.options.legacyPaths),
      callerId: source, targetId: target.id ?? null });
    if (target.key) this.addPendingTarget(target.key, { table: 'symbol_refs', column: 'callee_id', id, method: edge.data.method ?? 'unresolved' });
  }

  private writeType(edge: Extract<EdgeFact, { kind: 'type' }>): void {
    const fileId = this.requiredFile(edge.file);
    const source = edge.source ? this.symbolId(edge.source) : undefined;
    const target = this.target(edge.target, edge.data, edge.file.branch);
    const id = this.numericType(fileId, { ...edge.data, ...target.fact,
      definitionPath: normalizeDefinitionPath(target.fact.definitionPath, this.options.rootDir, this.options.legacyPaths),
      symbolId: source ?? null, targetId: target.id ?? null });
    if (target.key) this.addPendingTarget(target.key, { table: 'type_refs', column: 'type_id', id, method: edge.data.method ?? 'unresolved' });
  }

  private writeRelationship(edge: Extract<EdgeFact, { kind: 'relationship' }>): void {
    const fileId = this.requiredFile(edge.file);
    const source = edge.source ? this.symbolId(edge.source) : undefined;
    const target = this.target(edge.target, edge.data, edge.file.branch);
    const id = this.numericRelationship(fileId, { ...edge.data, ...target.fact,
      definitionPath: normalizeDefinitionPath(target.fact.definitionPath, this.options.rootDir, this.options.legacyPaths),
      sourceId: source ?? null, targetId: target.id ?? null });
    if (target.key) this.addPendingTarget(target.key, { table: 'symbol_relationships', column: 'target_symbol_id', id, method: edge.data.method ?? 'unresolved' });
  }

  private dispatchMapping(edge: Extract<EdgeFact, { kind: 'dispatch' }>): VirtualDispatchMapping | undefined {
    const interfaceMethodId = this.symbolId(edge.interfaceMethod);
    const concreteMethodId = this.symbolId(edge.concreteMethod);
    if (interfaceMethodId === undefined || concreteMethodId === undefined) return undefined;
    return { ...edge.data, interfaceMethodId, concreteMethodId };
  }

  private writeImport(fact: NonNullable<FactBatch['imports']>[number]): void {
    const fileId = this.requiredFile(fact.file);
    let target: FileKey | undefined;
    if (fact.target?.kind === 'file') target = fact.target.key;
    else if (fact.target?.kind === 'symbol') {
      target = symbolFile(fact.target.key);
      if (!target) {
        const symbolId = this.symbolId(fact.target.key);
        const row = symbolId === undefined ? undefined : this.findSymbol.get(symbolId) as StoredSymbol | undefined;
        if (row) target = this.keyForRow(row);
      }
    }
    else if (fact.target?.kind === 'name' && fact.target.definition?.path) {
      target = { branch: fact.file.branch, path: fact.target.definition.path };
    }
    const id = target ? this.fileId(target) : undefined;
    const importId = this.numericImport(fileId, { ...fact, targetId: id ?? null,
      method: fact.method ?? (fact.target?.kind === 'external' ? 'external_definition' : undefined) });
    if (target && id === undefined) {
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
      const id = this.symbolId(target.key);
      if (id === undefined && data.method && data.method !== 'unresolved') fact.method = 'unresolved';
      return { id, ...(id === undefined && { key: target.key }), fact };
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
  }

  private flushSymbolTargets(key: SymbolKey, id: number): void {
    const tokens = new Set([symbolToken(key)]);
    if (key.kind === 'provider') tokens.add(providerToken(key));
    for (const token of tokens) {
      const pending = this.pendingTargets.get(token) ?? [];
      for (const row of pending) {
        const statement = row.table === 'symbol_refs' ? this.updateCallTarget
          : row.table === 'type_refs' ? this.updateTypeTarget : this.updateRelationshipTarget;
        statement.run(id, row.method, row.id);
      }
      this.pendingTargets.delete(token);
    }
  }

  private flushImports(file: FileKey, id: number): void {
    const token = fileToken(file);
    for (const pending of this.pendingImports.get(token) ?? []) {
      this.updateImportTarget.run(id, pending.method, pending.id);
    }
    this.pendingImports.delete(token);
  }

  private flushPending(): void {
    for (let index = 0; index < this.pendingCalls.length;) {
      const edge = this.pendingCalls[index]!;
      if (this.symbolId(edge.source) === undefined) { index++; continue; }
      this.pendingCalls.splice(index, 1);
      this.writeCall(edge);
    }
    for (let index = 0; index < this.pendingDispatch.length;) {
      const edge = this.pendingDispatch[index]!;
      const mapping = this.dispatchMapping(edge);
      if (!mapping) { index++; continue; }
      this.pendingDispatch.splice(index, 1);
      this.virtualDispatch([mapping]);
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
    const fileId = this.fileId(key.file);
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
      character: key.position?.character ?? null, occurrence: key.occurrence,
    }) as { id: number } | undefined;
    return row?.id;
  }

  registerEdgeKey(key: EdgeKey, id: number): void {
    if (key.providerId) this.edgeKeys.set(JSON.stringify(['provider', fileToken(key.file), key.kind, key.providerId]), id);
    if (key.position) this.edgeKeys.set(JSON.stringify([edgeToken(key.file, key.kind, key.position), key.occurrence]), id);
  }

  private enrich(fact: EnrichmentFact): void {
    if (fact.key.kind === 'local' || fact.key.kind === 'provider') {
      const id = this.symbolId(fact.key);
      if (id === undefined) return;
      if (fact.data.resolvedTypeSignature !== undefined) this.updateSymbolSignature.run(fact.data.resolvedTypeSignature, id);
      if (fact.data.resolvedReturnType !== undefined) this.updateSymbolReturn.run(fact.data.resolvedReturnType, id);
      if (fact.data.definition) this.updateSymbolDefinition.run(definitionParams(id, fact.data.definition, this.options.rootDir));
      return;
    }
    const id = this.edgeId(fact.key);
    if (id === undefined) return;
    if (fact.key.kind === 'call') {
      if (fact.data.resolvedTypeSignature !== undefined) this.updateCallSignature.run(fact.data.resolvedTypeSignature, id);
      if (fact.data.resolvedReturnType !== undefined) this.updateCallReturn.run(fact.data.resolvedReturnType, id);
      if (fact.data.definition) this.updateCallDefinition.run(definitionParams(id, fact.data.definition, this.options.rootDir));
    } else if (fact.key.kind === 'type') {
      if (fact.data.resolvedTypeSignature !== undefined) this.updateTypeSignature.run(fact.data.resolvedTypeSignature, id);
      if (fact.data.definition) this.updateTypeDefinition.run(definitionParams(id, fact.data.definition, this.options.rootDir));
    } else if (fact.data.definition) {
      this.updateRelationshipDefinition.run(definitionParams(id, fact.data.definition, this.options.rootDir));
    }
  }
}

export function createFactStore(db: Database.Database, layer: string, generation: number, options?: FactStoreOptions): SqliteFactStore {
  return new SqliteFactStore(db, layer, generation, options);
}

/** Apply provider facts in bounded synchronous transactions without spanning awaits. */
export function applyFactBatch(db: Database.Database, store: FactStore, batch: FactBatch): void {
  const files = batch.files ?? [];
  const symbols = batch.symbols ?? [];
  const edges = batch.edges ?? [];
  const imports = batch.imports ?? [];
  const enrichments = batch.enrichments ?? [];
  const total = files.length + symbols.length + edges.length + imports.length + enrichments.length;
  const apply = (part: FactBatch): void => {
    if (db.inTransaction) store.apply(part);
    else db.transaction(() => store.apply(part))();
  };
  if (total <= 200) { if (total > 0) apply(batch); return; }
  const fallback = files.length === 1 ? files[0]!.file : undefined;
  const normalized = fallback ? symbols.map(symbol => symbol.key.kind === 'provider' && !symbol.key.file
    ? { ...symbol, key: { ...symbol.key, file: fallback } } : symbol) : symbols;
  if (files.length === 1) {
    apply({ files, symbols: normalized.slice(0, 199) });
  } else {
    for (let offset = 0; offset < files.length; offset += 200) apply({ files: files.slice(offset, offset + 200) });
    for (let offset = 0; offset < normalized.length; offset += 200) apply({ symbols: normalized.slice(offset, offset + 200) });
  }
  if (files.length === 1) {
    for (let offset = 199; offset < normalized.length; offset += 200) apply({ symbols: normalized.slice(offset, offset + 200) });
  }
  for (let offset = 0; offset < edges.length; offset += 200) apply({ edges: edges.slice(offset, offset + 200) });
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

function definitionParams(id: number, definition: NonNullable<EnrichmentFact['data']['definition']>, rootDir?: string): Record<string, unknown> {
  return {
    id, uriSet: definition.uri !== undefined ? 1 : 0, uri: definition.uri ?? null,
    pathSet: definition.path !== undefined ? 1 : 0,
    path: definition.path === undefined ? null : rootDir ? resolve(rootDir, definition.path) : definition.path,
    positionSet: definition.position !== undefined ? 1 : 0,
    line: definition.position?.line ?? null, character: definition.position?.character ?? null,
  };
}

function normalizeDefinitionPath(path: string | null | undefined, rootDir?: string, legacy = false): string | null | undefined {
  if (!path || !rootDir || isAbsolute(path)) return path;
  if (legacy) return resolve(rootDir, path);
  try { return resolve(realpathSync(rootDir), repoPath(rootDir, path)); } catch { return path; }
}
