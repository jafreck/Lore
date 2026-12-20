import { realpathSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import type { Database } from '../db/schema.js';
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
import { DispatchFacts, type DispatchEdge } from './fact-store-dispatch.js';
import { prepareFactSql } from './fact-store-sql.js';
import { effectiveUnits } from './fact-store-units.js';
import {
  assertBranch, assertSymbolBranch, declarationKey, defaultSelection, fileToken, providerToken,
  symbolDependencyTokens, symbolFile, symbolToken,
} from './fact-store-keys.js';

export type { FileDeleterOptions } from './fact-writer.js';

export interface FactStoreOptions extends FileDeleterOptions {
  rootDir?: string;
  branch?: string;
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

interface TargetPending {
  kind: EdgeKey['kind'];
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
interface PendingCall { edge: CallEdge; done: boolean }

const MULTILINE_KINDS = new Set(['class', 'constructor', 'enum', 'function', 'interface', 'method', 'struct']);

/** Prepared SQLite ownership for logical facts and the legacy numeric writer. */
export class SqliteFactStore implements FactStore {
  private readonly writer: IndexWriter;
  private readonly deleteFacts: (fileId: number) => void;
  private readonly sql;

  private readonly providerGlobal = new Map<string, Set<number>>();
  private readonly symbolKeys = new Map<number, SymbolKey>();
  private readonly providerKeysById = new Map<number, Set<string>>();
  /** Run-local identities also cover children whose parent is not yet resolvable. */
  private readonly declarationIds = new Map<string, number>();
  private readonly declarationKeysById = new Map<number, Set<string>>();
  private readonly changedSymbolTokens = new Set<string>();
  private readonly unresolvedLocalTokens = new Set<string>();
  private readonly pendingTargets = new Map<string, TargetPending[]>();
  private readonly pendingImports = new Map<string, Array<{ id: number; method: string }>>();
  private readonly pendingSymbolImports = new Map<string, SymbolImportPending[]>();
  private readonly pendingParents = new Map<string, ParentPending[]>();
  private readonly pendingCalls = new Map<string, Set<PendingCall>>();
  private readonly dispatch: DispatchFacts;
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
    this.dispatch = new DispatchFacts(db, layer, generation);
    this.sql = prepareFactSql(db);
  }

  apply(batch: FactBatch): void {
    const fallbackFile = batch.files?.length === 1 ? batch.files[0]!.file : undefined;
    this.applyWithFallback(batch, fallbackFile);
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
        const result = this.queueDispatch(edge);
        if (result.mapping) dispatch.push(result.mapping);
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
    const existing = this.sql.file.get(absolutePath, file.branch, this.layer, this.generation) as { id: number } | undefined;
    const effective = this.effectiveFile(file);
    if (this.layer === 'overlay' && effective && effective.id !== existing?.id) this.collectStale(effective.id);
    if (existing) this.deleteFileId(existing.id);
    if (this.layer === 'overlay') this.sql.dirty.run(absolutePath, file.branch, this.generation);
    this.flushChanged();
  }

  reconcileTargets(): EffectiveTargetReconciliation {
    const result = reconcileEffectiveTargets(this.db, this.options.branch);
    for (const token of this.unresolvedLocalTokens) this.changedSymbolTokens.add(token);
    this.flushChanged();
    return result;
  }

  effectiveFile(file: FileKey): { id: number; hash: string | null } | undefined {
    const row = this.sql.effectiveFile.get(this.absolutePath(file), file.branch) as { id: number; last_hash: string | null } | undefined;
    return row && { id: row.id, hash: row.last_hash };
  }

  fileId(file: FileKey, effective = false): number | undefined {
    if (effective) return this.effectiveFile(file)?.id;
    const path = this.absolutePath(file);
    const own = this.sql.file.get(path, file.branch, this.layer, this.generation) as { id: number } | undefined;
    if (own) return own.id;
    if (this.layer === 'overlay') return this.effectiveFile(file)?.id;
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
    if (remembered !== undefined) {
      const row = this.sql.symbol.get(remembered) as StoredSymbol | undefined;
      if (row && this.isCurrentSymbol(row)) return remembered;
      this.declarationIds.delete(symbolToken(key));
    }
    if (key.kind === 'provider') {
      const ids = this.providerGlobal.get(providerToken(key));
      const live = [...(ids ?? [])].filter((id) => {
        const row = this.sql.symbol.get(id) as StoredSymbol | undefined;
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
      ? this.sql.ownLocal.all(fileId, key.name, key.symbolKind, key.selection.line, key.selection.character, parent, this.layer, this.generation)
      : this.sql.local.all(fileId, key.name, key.symbolKind, key.selection.line, key.selection.character, parent)) as Array<{ id: number }>;
    if (matches.length === 1) return matches[0]!.id;
    if (matches.length === 0 && !ownOnly && this.layer === 'overlay') {
      const effective = this.effectiveFile(key.file);
      if (effective && effective.id !== fileId) {
        const fallback = this.sql.local.all(effective.id, key.name, key.symbolKind, key.selection.line,
          key.selection.character, parent) as Array<{ id: number }>;
        if (fallback.length === 1) return fallback[0]!.id;
      }
    }
    return undefined;
  }

  keyForId(id: number): SymbolKey | undefined {
    const known = this.symbolKeys.get(id);
    if (known) return known;
    const row = this.sql.symbol.get(id) as StoredSymbol | undefined;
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
    return effectiveUnits(realpathSync(rootDir), files, this.sql.effectiveUnits.all(branch) as Parameters<typeof effectiveUnits>[2]);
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
    const existing = this.sql.file.get(fact.path, fact.branch, this.layer, this.generation) as { id: number } | undefined;
    if (existing) this.collectStale(existing.id);
    const id = this.writer.replaceFile(fact);
    this.flushChanged();
    return id;
  }

  numericSymbol(fileId: number, fact: SymbolFact): number {
    this.assertOwnFileId(fileId);
    const id = this.writer.symbol(fileId, fact);
    const row = this.sql.symbol.get(id) as StoredSymbol | undefined;
    const key = row ? this.localKey(row) : undefined;
    if (key) {
      this.markSymbolChanged(key);
      this.flushChanged();
    }
    return id;
  }

  numericCall(fileId: number, fact: CallFact): number {
    this.assertOwnFileId(fileId);
    const id = this.writer.call(fileId, fact);
    if (fact.targetId !== undefined && fact.targetId !== null) {
      this.notifyDispatchTarget(fact.targetId);
      this.flushChanged();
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
    return this.writer.virtualDispatch(mappings);
  }

  private absolutePath(file: FileKey): string {
    this.assertBranch(file.branch);
    return this.options.rootDir
      ? resolve(realpathSync(this.options.rootDir), repoPath(this.options.rootDir, file.path))
      : file.path;
  }

  private assertBranch(branch: string): void {
    assertBranch(branch, this.options.branch);
  }

  private assertSymbolBranch(key: SymbolKey): void {
    assertSymbolBranch(key, this.options.branch);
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
    const file = this.sql.fileById.get(fileId) as { branch: string; layer: string; generation: number } | undefined;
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
    const own = this.sql.file.get(path, file.branch, this.layer, this.generation) as { id: number } | undefined;
    const effective = this.effectiveFile(file);
    if (this.layer === 'overlay' && effective && effective.id !== own?.id) this.collectStale(effective.id);
    if (own) this.deleteFileId(own.id);
    const unitId = fact.unit ? this.unitRowId(file.branch, fact.unit) : null;
    const id = this.numericFile({ path, branch: file.branch, language: fact.language, source: fact.source,
      hash: fact.hash, sizeBytes: fact.sizeBytes, unitId });
    if (this.layer === 'overlay') this.sql.dirty.run(path, file.branch, this.generation);
    this.flushImports(file, id);
  }

  private unitRowId(branch: string, key: string): number | null {
    const provided = this.options.unitRowIds?.get(key);
    if (provided !== undefined) return provided;
    const row = (this.layer === 'overlay' ? this.sql.effectiveUnit.get(branch, key) : this.sql.unit.get(branch, key, this.generation)) as { id: number } | undefined;
    return row?.id ?? null;
  }

  private deleteFileId(fileId: number): void {
    this.collectStale(fileId);
    this.deleteFacts(fileId);
  }

  private collectStale(fileId: number): void {
    if (!this.options.staleSymbolIds && !this.options.staleSymbols
      && this.pendingTargets.size === 0 && this.pendingParents.size === 0 && this.pendingSymbolImports.size === 0
      && this.pendingCalls.size === 0 && this.dispatch.size === 0 && this.providerKeysById.size === 0
      && this.declarationKeysById.size === 0) return;
    const rows = this.sql.symbolsForFile.all(fileId) as StoredSymbol[];
    for (const row of rows) {
      this.options.staleSymbolIds?.(row.id);
      for (const key of this.dispatch.invalidate(row.id)) {
        this.markSymbolChanged(key);
        if (key.kind === 'local') this.unresolvedLocalTokens.add(symbolToken(key));
      }
      const local = this.localKey(row);
      if (local) {
        this.symbolKeys.set(row.id, local);
        if (this.options.staleSymbols) this.options.staleSymbols({ id: row.id, key: local });
        this.markSymbolChanged(local);
      }
      for (const token of this.declarationKeysById.get(row.id) ?? []) {
        this.changedSymbolTokens.add(token);
        if (this.declarationIds.get(token) === row.id) this.declarationIds.delete(token);
      }
      this.declarationKeysById.delete(row.id);
      for (const token of this.providerKeysById.get(row.id) ?? []) {
        this.changedSymbolTokens.add(token);
        const ids = this.providerGlobal.get(token);
        ids?.delete(row.id);
        if (ids?.size === 0) this.providerGlobal.delete(token);
      }
      this.providerKeysById.delete(row.id);
    }
  }

  private markSymbolChanged(key: SymbolKey): void {
    this.changedSymbolTokens.add(symbolToken(key));
    if (key.kind === 'provider') this.changedSymbolTokens.add(providerToken(key));
  }

  private notifyDispatchTarget(id: number): void {
    const row = this.sql.symbol.get(id) as StoredSymbol | undefined;
    if (!row) return;
    const local = this.localKey(row);
    const tokens = new Set<string>();
    if (local) tokens.add(symbolToken(local));
    for (const token of this.declarationKeysById.get(id) ?? []) tokens.add(token);
    for (const token of this.providerKeysById.get(id) ?? []) tokens.add(token);
    for (const token of this.dispatch.notify([...tokens])) this.changedSymbolTokens.add(token);
  }

  private localKey(row: StoredSymbol, seen = new Set<number>()): SymbolKey | undefined {
    if (seen.has(row.id)) return undefined;
    const next = new Set(seen).add(row.id);
    const parent = row.parent_symbol_id === null ? undefined : this.sql.symbol.get(row.parent_symbol_id) as StoredSymbol | undefined;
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
    const root = realpathSync(this.options.rootDir);
    const path = relative(root, row.path).split(sep).join('/');
    return { branch: row.branch, path: (path || '.') as FileKey['path'] };
  }

  private registerSymbol(key: SymbolKey, id: number, changed = true): void {
    this.symbolKeys.set(id, key);
    if (key.kind === 'provider') {
      const token = providerToken(key);
      let keys = this.providerKeysById.get(id);
      if (!keys) { keys = new Set(); this.providerKeysById.set(id, keys); }
      keys.add(token);
      if (key.file) keys.add(symbolToken(key));
      let ids = this.providerGlobal.get(token);
      if (!ids) { ids = new Set(); this.providerGlobal.set(token, ids); }
      if (!ids.has(id)) changed = true;
      ids.add(id);
    }
    if (changed) this.markSymbolChanged(key);
  }

  private rememberDeclaration(key: SymbolKey, id: number, original?: SymbolKey): void {
    if (key.kind !== 'local') return;
    const keys = this.declarationKeysById.get(id) ?? new Set<string>();
    this.declarationKeysById.set(id, keys);
    for (const candidate of original ? [key, original] : [key]) {
      const token = symbolToken(candidate);
      this.declarationIds.set(token, id);
      keys.add(token);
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
      definitionPath: normalizeDefinitionPath(declaration.definitionPath, this.options.rootDir),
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
    try { return { branch, path: repoPath(this.options.rootDir, path) }; } catch { return undefined; }
  }

  /** Reconcile LSP spans without replacing authoritative multiline SCIP spans. */
  reconcileSymbolSpan(id: number, declaration: Pick<SymbolFact, 'startLine' | 'startCharacter' | 'endLine' | 'endCharacter' | 'selectionLine' | 'selectionCharacter'>): void {
    const current = this.sql.symbol.get(id) as StoredSymbol | undefined;
    if (!current || !this.isCurrentSymbol(current)) return;
    if (spanNeedsRepair(current)) {
      this.sql.span.run(declaration.startLine, declaration.startCharacter ?? null, declaration.endLine,
        declaration.endCharacter ?? null, declaration.selectionLine ?? null, declaration.selectionCharacter ?? null,
        id, this.layer, this.generation);
    } else {
      this.sql.coordinates.run(declaration.startCharacter ?? null, declaration.endCharacter ?? null,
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
      definitionPath: normalizeDefinitionPath(target.fact.definitionPath, this.options.rootDir),
      callerId: source, targetId: target.id ?? null });
    if (target.key) this.addPendingTarget(target.key, { kind: 'call', id,
      method: edge.data.method ?? 'unresolved', key: target.key, ...(target.id !== undefined && { boundId: target.id }) });
  }

  private writeType(edge: Extract<EdgeFact, { kind: 'type' }>): void {
    const fileId = this.requiredFile(edge.file);
    if (edge.source) this.assertSymbolBranch(edge.source);
    const source = edge.source ? this.symbolId(edge.source) : undefined;
    const target = this.target(edge.target, edge.data, edge.file.branch);
    const id = this.numericType(fileId, { ...edge.data, ...target.fact,
      definitionPath: normalizeDefinitionPath(target.fact.definitionPath, this.options.rootDir),
      symbolId: source ?? null, targetId: target.id ?? null });
    if (target.key) this.addPendingTarget(target.key, { kind: 'type', id,
      method: edge.data.method ?? 'unresolved', key: target.key, ...(target.id !== undefined && { boundId: target.id }) });
  }

  private writeRelationship(edge: Extract<EdgeFact, { kind: 'relationship' }>): void {
    const fileId = this.requiredFile(edge.file);
    if (edge.source) this.assertSymbolBranch(edge.source);
    const source = edge.source ? this.symbolId(edge.source) : undefined;
    const target = this.target(edge.target, edge.data, edge.file.branch);
    const id = this.numericRelationship(fileId, { ...edge.data, ...target.fact,
      definitionPath: normalizeDefinitionPath(target.fact.definitionPath, this.options.rootDir),
      sourceId: source ?? null, targetId: target.id ?? null });
    if (target.key) this.addPendingTarget(target.key, { kind: 'relationship', id,
      method: edge.data.method ?? 'unresolved', key: target.key, ...(target.id !== undefined && { boundId: target.id }) });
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
        const row = symbolId === undefined ? undefined : this.sql.symbol.get(symbolId) as StoredSymbol | undefined;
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
      this.sql.importTarget.run(id, pending.method, pending.id, this.layer, this.generation);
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

  private queueDispatch(edge: DispatchEdge): { mapping?: VirtualDispatchMapping } {
    this.assertSymbolBranch(edge.interfaceMethod);
    this.assertSymbolBranch(edge.concreteMethod);
    const result = this.dispatch.add(edge, (key) => this.symbolId(key));
    for (const key of result.unresolved) if (key.kind === 'local') this.unresolvedLocalTokens.add(symbolToken(key));
    return result;
  }

  private flushPending(changed: readonly string[]): void {
    const resolutions = new Map<string, number | undefined>();
    const resolve = (key: SymbolKey): number | undefined => {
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
    }
    const dispatch = this.dispatch.flush(changed, resolve);
    for (const key of dispatch.unresolved) if (key.kind === 'local') this.unresolvedLocalTokens.add(symbolToken(key));
    for (const key of dispatch.resolved) if (key.kind === 'local') this.unresolvedLocalTokens.delete(symbolToken(key));
    if (dispatch.mappings.length > 0) this.virtualDispatch(dispatch.mappings);
  }

  private flushChanged(): void {
    if (this.applying > 0 || this.flushing || this.changedSymbolTokens.size === 0) return;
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
          this.sql.edges[row.kind].set.run(resolved, row.method, row.id, this.layer, this.generation);
          row.boundId = resolved;
        } else if (row.boundId !== undefined) {
          this.sql.edges[row.kind].clear.run(row.id, row.boundId, this.layer, this.generation);
          row.boundId = undefined;
        }
      }
      for (const pending of parents ?? []) {
        if (resolved !== undefined) {
          this.sql.parent.run(resolved, pending.id, this.layer, this.generation);
          pending.boundId = resolved;
        } else if (pending.boundId !== undefined) {
          this.sql.clearParent.run(pending.id, pending.boundId, this.layer, this.generation);
          pending.boundId = undefined;
        }
      }
      if (imports?.length) {
        const row = resolved === undefined ? undefined : this.sql.symbol.get(resolved) as StoredSymbol | undefined;
        const target = row ? this.fileId(this.keyForRow(row)) : undefined;
        for (const pending of imports) {
          if (target !== undefined) {
            this.sql.importTarget.run(target, pending.method, pending.id, this.layer, this.generation);
            pending.boundId = target;
          } else if (pending.boundId !== undefined) {
            this.sql.clearImport.run(pending.id, pending.boundId, this.layer, this.generation);
            this.sql.resetImport.run(pending.id, this.layer, this.generation);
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
    const row = this.sql.file.get(this.absolutePath(file), file.branch, this.layer, this.generation) as { id: number } | undefined;
    return row?.id;
  }

  private edgeId(key: EdgeKey): number | undefined {
    const fileId = this.ownFileId(key.file);
    if (fileId === undefined || !Number.isSafeInteger(key.occurrence) || key.occurrence < 0) return undefined;
    if (key.providerId && !key.position) return undefined;
    const row = this.sql.edges[key.kind].find.get({
      fileId, positioned: key.position ? 1 : 0, line: key.position?.line ?? null,
      character: key.position?.character ?? null, occurrence: key.occurrence, layer: this.layer, generation: this.generation,
    }) as { id: number } | undefined;
    return row?.id;
  }

  private enrich(fact: EnrichmentFact): void {
    if (fact.key.kind === 'local' || fact.key.kind === 'provider') {
      const id = this.ownSymbolId(fact.key);
      if (id === undefined) return;
      if (fact.data.resolvedTypeSignature !== undefined) this.sql.symbolSignature.run(fact.data.resolvedTypeSignature, id, this.layer, this.generation);
      if (fact.data.resolvedReturnType !== undefined) this.sql.symbolReturn.run(fact.data.resolvedReturnType, id, this.layer, this.generation);
      if (fact.data.definition) this.sql.symbolDefinition.run(definitionParams(id, fact.data.definition, this.layer, this.generation, this.options.rootDir));
      return;
    }
    const id = this.edgeId(fact.key);
    if (id === undefined) return;
    if (fact.key.kind === 'call' && fact.data.resolvedReturnType !== undefined) this.sql.callReturn.run(fact.data.resolvedReturnType, id, this.layer, this.generation);
    if (fact.key.kind !== 'relationship' && fact.data.resolvedTypeSignature !== undefined) this.sql.edges[fact.key.kind].signature?.run(fact.data.resolvedTypeSignature, id, this.layer, this.generation);
    if (fact.data.definition) this.sql.edges[fact.key.kind].definition.run(definitionParams(id, fact.data.definition, this.layer, this.generation, this.options.rootDir));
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

function spanNeedsRepair(symbol: StoredSymbol): boolean {
  return symbol.start_line < 0 || symbol.end_line < symbol.start_line
    || (symbol.end_line === symbol.start_line && MULTILINE_KINDS.has(symbol.kind));
}

function definitionParams(id: number, definition: NonNullable<EnrichmentFact['data']['definition']>, layer: string, generation: number, rootDir?: string): Record<string, unknown> {
  return {
    id, layer, generation, uriSet: definition.uri !== undefined ? 1 : 0, uri: definition.uri ?? null,
    pathSet: definition.path !== undefined ? 1 : 0,
    path: definition.path === undefined ? null : rootDir ? canonicalDefinitionPath(rootDir, definition.path) : definition.path,
    positionSet: definition.position !== undefined ? 1 : 0,
    line: definition.position?.line ?? null, character: definition.position?.character ?? null,
  };
}

function normalizeDefinitionPath(path: string | null | undefined, rootDir?: string): string | null | undefined {
  if (!path || !rootDir) return path;
  try { return canonicalDefinitionPath(rootDir, path); } catch { return path; }
}

function canonicalDefinitionPath(rootDir: string, path: string): string {
  return resolve(realpathSync(rootDir), repoPath(rootDir, path));
}
