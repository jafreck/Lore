import * as path from 'node:path';
import type {
  EdgeFact, EdgeKey, FactBatch, FactStore, FileKey, SymbolDeclaration, SymbolKey, Target,
} from '../services/contracts.js';
import type { LspExistingSymbol, LspStructuralReader } from './providers/lsp-state.js';
import { stableKey } from './providers/facts.js';
import { createFileDeleter, IndexWriter } from './fact-writer.js';
import { getPipelineFactStore, SqliteFactStore } from './fact-store.js';
import { getOverlayDelta } from './run-state.js';
import { reconcileEffectiveTargets } from '../resolution/effective-targets.js';
import { legacyAbsolutePath, legacyFileKey, type PipelineContext } from './legacy-paths.js';

const legacyStores = new WeakMap<PipelineContext['run'], SqliteFactStore | LegacyFactAdapter>();

export function legacyFactStore(context: PipelineContext, writerFactory?: () => IndexWriter): SqliteFactStore | LegacyFactAdapter {
  if (context.stagePorts?.facts instanceof SqliteFactStore) return context.stagePorts.facts;
  if (typeof context.db?.prepare === 'function') {
    if (context.stagePorts?.facts) return getPipelineFactStore(context);
    let store = legacyStores.get(context.run);
    if (!store) {
      const promoted = context.run.kind === 'baseline' && context.run.generation === 0
        ? context.db.prepare('SELECT generation FROM baseline_generations WHERE branch = ?').get(context.run.branch) as { generation: number } | undefined
        : undefined;
      store = new SqliteFactStore(context.db, context.run.kind, promoted?.generation ?? context.run.generation, {
        rootDir: context.walkerConfig.rootDir, branch: context.run.branch, legacyPaths: true, requeueTargets: true,
        unitRowIds: context.run.scope.unitRowIds,
        ...(context.run.kind === 'overlay' && {
          staleSymbolIds: id => getOverlayDelta(context).stale([id]),
          staleSymbols: ({ id, key }) => getOverlayDelta(context).staleSymbol(id, key),
        }),
      });
      legacyStores.set(context.run, store);
    }
    return store;
  }
  let store = legacyStores.get(context.run);
  if (!store) {
    store = new LegacyFactAdapter(context, writerFactory);
    legacyStores.set(context.run, store);
  }
  return store;
}


type SymbolRow = {
  id: number; file_id: number; name: string; kind: string; start_line: number; start_character: number | null;
  end_line: number; end_character: number | null; selection_line: number | null; selection_character: number | null;
  signature: string | null; parent_symbol_id: number | null;
};

/** Synthetic compatibility adapter for legacy tests without a database; production uses SqliteFactStore. */
export class LegacyFactAdapter implements FactStore {
  private readonly symbols = new Map<string, number>();
  private readonly symbolKeys = new Map<number, SymbolKey>();
  private writer?: IndexWriter;

  constructor(private readonly context: PipelineContext, private readonly writerFactory?: () => IndexWriter) {}

  apply(batch: FactBatch): void {
    const writer = this.writer ??= this.writerFactory?.() ?? new IndexWriter(
      this.context.db, this.context.run.kind, this.context.run.generation,
      { requeueTargets: this.context.run.kind === 'overlay', staleSymbolIds: id => {
        if (this.context.run.kind === 'overlay') getOverlayDelta(this.context).stale([id]);
      } },
    );
    const run = (operation: () => void): void => {
      if (this.context.db.inTransaction) operation();
      else this.context.db.transaction(operation)();
    };
    const chunks = <T>(items: readonly T[] | undefined, operation: (item: T) => void): void => {
      if (!items?.length) return;
      for (let offset = 0; offset < items.length; offset += 200) {
        const part = items.slice(offset, offset + 200);
        run(() => { for (const item of part) operation(item); });
      }

    };
    chunks(batch.files, fact => {
      const { file, unit, ...data } = fact;
      const unitId = unit ? this.context.run.scope.unitRowIds?.get(unit) ?? null : null;
      this.forgetFile(file);
      writer.replaceFile({ ...data, path: legacyAbsolutePath(this.context.walkerConfig.rootDir, file),
        branch: file.branch, unitId });
    });
    chunks(batch.symbols, fact => this.symbol(writer, fact));
    chunks(batch.imports, fact => {
      const file = this.fileId(fact.file);
      if (file === undefined) throw new Error(`Unknown fact file: ${fact.file.path}`);
      const target = fact.target?.kind === 'file' ? this.fileId(fact.target.key) : undefined;
      const existing = this.context.db.prepare('SELECT id FROM file_imports WHERE file_id = ? AND raw_import = ?')
        .get(file, fact.raw) as { id: number } | undefined;
      if (target !== undefined) {
        if (existing && fact.method === 'scip_definition') writer.resolveScipImport(file, fact.raw, target);
        else if (!existing) writer.import(file, { ...fact, targetId: target });
      } else if (!existing) writer.import(file, { ...fact, targetId: null });
    });
    chunks(batch.edges?.filter((fact): fact is Exclude<EdgeFact, { kind: 'dispatch' }> => fact.kind !== 'dispatch'),
      fact => this.edge(writer, fact));
    const dispatch = batch.edges?.filter((fact): fact is Extract<EdgeFact, { kind: 'dispatch' }> => fact.kind === 'dispatch') ?? [];
    for (let offset = 0; offset < dispatch.length; offset += 200) {
      const mappings = dispatch.slice(offset, offset + 200).flatMap(fact => {
        const interfaceMethodId = this.symbolId(fact.interfaceMethod);
        const concreteMethodId = this.symbolId(fact.concreteMethod);
        return interfaceMethodId === undefined || concreteMethodId === undefined ? [] : [{
          ...fact.data, interfaceMethodId, concreteMethodId, concreteDefPath: this.storagePath(fact.data.concreteDefPath),
        }];
      });
      if (mappings.length > 0) run(() => { writer.virtualDispatch(mappings); });
    }
    chunks(batch.enrichments, fact => this.enrichment(fact));
  }

  removeFile(file: FileKey): void {
    const id = this.fileId(file);
    if (id === undefined) return;
    createFileDeleter(this.context.db, {
      requeueTargets: true,
      staleSymbolIds: symbol => {
        if (this.context.run.kind === 'overlay') getOverlayDelta(this.context).stale([symbol]);
      },
    })(id);
  }

  reconcileTargets() { return reconcileEffectiveTargets(this.context.db, this.context.run.branch); }

  staleKey(id: number): SymbolKey | undefined {
    return this.symbolKeys.get(id);
  }

  private forgetFile(file: FileKey): void {
    for (const [token, id] of this.symbols) {
      const key = this.symbolKeys.get(id);
      if (key?.file && key.file.branch === file.branch && key.file.path === file.path) {
        this.symbols.delete(token);
        this.symbolKeys.delete(id);
      }
    }
  }

  keyForId(id: number): SymbolKey | undefined {
    const known = this.symbolKeys.get(id);
    if (known) return known;
    const row = this.context.db.prepare(
      `SELECT id, file_id, name, kind, start_line, start_character, end_line, end_character,
              selection_line, selection_character, signature, parent_symbol_id FROM symbols WHERE id = ?`,
    ).get(id) as SymbolRow | undefined;
    if (!row) return undefined;
    const key = this.rowKey(row);
    this.symbolKeys.set(id, key);
    return key;
  }

  fileId(key: FileKey, effective = false): number | undefined {
    const file = legacyAbsolutePath(this.context.walkerConfig.rootDir, key);
    let row = effective
      ? this.context.db.prepare('SELECT id FROM effective_files WHERE path = ? AND branch = ?').get(file, key.branch)
      : this.context.db.prepare('SELECT id FROM files WHERE path = ? AND branch = ? AND layer = ? AND generation = ?')
        .get(file, key.branch, this.context.run.kind, this.context.run.generation);
    if (!row && !effective && this.context.run.kind === 'baseline') {
      row = this.context.db.prepare("SELECT id FROM effective_files WHERE path = ? AND branch = ? AND layer = 'baseline'")
        .get(file, key.branch);
    }
    return (row as { id: number } | undefined)?.id;
  }

  symbolId(key: SymbolKey): number | undefined {
    const known = this.symbols.get(stableKey(key));
    if (known !== undefined) return known;
    if (key.kind === 'provider') return undefined;
    const file = this.fileId(key.file);
    if (file === undefined) return undefined;
    const parent = key.parent ? this.symbolId(key.parent) : null;
    const rows = this.context.db.prepare(
      `SELECT id FROM symbols WHERE file_id = ? AND name = ? AND kind = ? AND parent_symbol_id IS ?
         AND COALESCE(selection_line, start_line) = ? AND COALESCE(selection_character, start_character, 0) = ?
       ORDER BY id`,
    ).all(file, key.name, key.symbolKind, parent ?? null, key.selection.line, key.selection.character) as Array<{ id: number }>;
    if (rows.length !== 1) return undefined;
    const id = rows[0]!.id;
    this.symbols.set(stableKey(key), id);
    this.symbolKeys.set(id, key);
    return id;
  }

  private rowKey(row: SymbolRow, visiting = new Set<number>()): SymbolKey {
    const known = this.symbolKeys.get(row.id);
    if (known) return known;
    const file = this.context.db.prepare('SELECT path, branch FROM files WHERE id = ?').get(row.file_id) as
      { path: string; branch: string } | undefined;
    if (!file) throw new Error('Cannot identify a symbol without its file');
    let parent: SymbolKey | undefined;
    if (row.parent_symbol_id !== null && !visiting.has(row.id)) {
      const parentRow = this.context.db.prepare(
        `SELECT id, file_id, name, kind, start_line, start_character, end_line, end_character,
                selection_line, selection_character, signature, parent_symbol_id FROM symbols WHERE id = ?`,
      ).get(row.parent_symbol_id) as SymbolRow | undefined;
      if (parentRow) parent = this.rowKey(parentRow, new Set(visiting).add(row.id));
    }
    return { kind: 'local', file: legacyFileKey(this.context, file.path), name: row.name, symbolKind: row.kind,
      selection: { line: row.selection_line ?? row.start_line, character: row.selection_character ?? row.start_character ?? 0 },
      ...(parent && { parent }) };
  }

  private symbol(writer: IndexWriter, fact: SymbolDeclaration): void {
    const file = fact.key.file;
    if (!file) throw new Error('A symbol declaration requires a file');
    const fileId = this.fileId(file);
    if (fileId === undefined) throw new Error(`Unknown symbol file: ${file.path}`);
    const existing = this.symbolId(fact.key);
    if (existing !== undefined) {
      const row = this.context.db.prepare('SELECT start_line, end_line, kind FROM symbols WHERE id = ?')
        .get(existing) as { start_line: number; end_line: number; kind: string } | undefined;
      if (!row) return;
      const repair = row.start_line < 0 || row.end_line < row.start_line
        || (row.end_line === row.start_line && ['class', 'constructor', 'enum', 'function', 'interface', 'method', 'struct'].includes(row.kind));
      if (repair) {
        this.context.db.prepare(`UPDATE symbols SET start_line = ?, start_character = ?, end_line = ?, end_character = ?,
          selection_line = COALESCE(selection_line, ?), selection_character = COALESCE(selection_character, ?)
          WHERE id = ?`).run(fact.startLine, fact.startCharacter ?? null, fact.endLine, fact.endCharacter ?? null,
          fact.selectionLine ?? null, fact.selectionCharacter ?? null, existing);
      } else {
        this.context.db.prepare(`UPDATE symbols SET start_character = COALESCE(start_character, ?),
          end_character = COALESCE(end_character, ?), selection_line = COALESCE(selection_line, ?),
          selection_character = COALESCE(selection_character, ?) WHERE id = ?`)
          .run(fact.startCharacter ?? null, fact.endCharacter ?? null, fact.selectionLine ?? null, fact.selectionCharacter ?? null, existing);
      }
      return;
    }
    const { key, parent, ...data } = fact;
    const parentId = parent ? this.symbolId(parent) ?? null : null;
    const id = writer.symbol(fileId, { ...data, definitionPath: this.storagePath(data.definitionPath), parentSymbolId: parentId });
    this.symbols.set(stableKey(key), id);
    this.symbolKeys.set(id, key);
  }

  private edge(writer: IndexWriter, edge: Exclude<EdgeFact, { kind: 'dispatch' }>): void {
    const fileId = this.fileId(edge.file);
    if (fileId === undefined) throw new Error(`Unknown edge file: ${edge.file.path}`);
    const source = edge.source ? this.symbolId(edge.source) : undefined;
    const target = this.targetId(edge.target);
    const definition = edge.target.kind === 'name' ? edge.target.definition : undefined;
    const data = { definitionUri: edge.data.definitionUri ?? definition?.uri,
      definitionPath: this.storagePath(edge.data.definitionPath ?? (definition ? legacyAbsolutePath(this.context.walkerConfig.rootDir, {
        branch: edge.file.branch, path: definition.path,
      }) : undefined)),
      definitionLine: edge.data.definitionLine ?? definition?.position?.line,
      definitionCharacter: edge.data.definitionCharacter ?? definition?.position?.character };
    if (edge.kind === 'call') {
      if (source === undefined) throw new Error(`Unknown call source: ${stableKey(edge.source)}`);
      writer.call(fileId, { ...edge.data, ...data, callerId: source, targetId: target ?? null,
        method: edge.data.method ?? (edge.target.kind === 'external' ? 'external_definition' : 'unresolved') });
    } else if (edge.kind === 'type') {
      writer.type(fileId, { ...edge.data, ...data, symbolId: source ?? null, targetId: target ?? null });
    } else {
      writer.relationship(fileId, { ...edge.data, ...data, sourceId: source ?? null, targetId: target ?? null });
    }
  }

  private targetId(target: Target): number | undefined {
    if (target.kind === 'symbol') return this.symbolId(target.key);
    if (target.kind === 'file') return this.fileId(target.key, true);
    return undefined;
  }

  private storagePath(value: string | null | undefined): string | null {
    if (!value) return null;
    return path.isAbsolute(value) ? value : path.resolve(this.context.walkerConfig.rootDir, value);
  }

  private enrichment(fact: NonNullable<FactBatch['enrichments']>[number]): void {
    const data = fact.data;
    const definitionPath = data.definition?.path ? legacyAbsolutePath(this.context.walkerConfig.rootDir, {
      branch: this.context.run.branch, path: data.definition.path,
    }) : null;
    if (!('kind' in fact.key) || fact.key.kind === 'provider' || fact.key.kind === 'local') {
      const id = this.symbolId(fact.key as SymbolKey);
      if (id === undefined) return;
      const updates: string[] = [];
      const values: Array<string | number | null> = [];
      if (data.resolvedTypeSignature !== undefined) { updates.push('resolved_type_signature = ?'); values.push(data.resolvedTypeSignature); }
      if (data.resolvedReturnType !== undefined) { updates.push('resolved_return_type = ?'); values.push(data.resolvedReturnType); }
      if (data.definition !== undefined) {
        updates.push('definition_uri = ?', 'definition_path = ?');
        values.push(data.definition.uri ?? null, definitionPath);
      }
      if (updates.length > 0) this.context.db.prepare(`UPDATE symbols SET ${updates.join(', ')} WHERE id = ?`).run(...values, id);
      return;
    }
    const key = fact.key as EdgeKey;
    const id = this.edgeId(key);
    if (id === undefined) return;
    const updates: string[] = [];
    const values: Array<string | number | null> = [];
    if (key.kind !== 'relationship' && data.resolvedTypeSignature !== undefined) {
      updates.push('resolved_type_signature = ?'); values.push(data.resolvedTypeSignature);
    }
    if (key.kind === 'call' && data.resolvedReturnType !== undefined) {
      updates.push('resolved_return_type = ?'); values.push(data.resolvedReturnType);
    }
    if (data.definition !== undefined) {
      updates.push('definition_uri = ?', 'definition_path = ?', 'definition_line = ?', 'definition_character = ?');
      values.push(data.definition.uri ?? null, definitionPath, data.definition.position?.line ?? null,
        data.definition.position?.character ?? null);
    }
    if (updates.length === 0) return;
    if (key.kind === 'call') {
      this.context.db.prepare(`UPDATE symbol_refs SET ${updates.join(', ')} WHERE id = ?`).run(...values, id);
    } else if (key.kind === 'type') {
      this.context.db.prepare(`UPDATE type_refs SET ${updates.join(', ')} WHERE id = ?`).run(...values, id);
    } else {
      this.context.db.prepare(`UPDATE symbol_relationships SET ${updates.join(', ')} WHERE id = ?`).run(...values, id);
    }
  }

  private edgeId(key: EdgeKey): number | undefined {
    const file = this.fileId(key.file, true);
    if (file === undefined) return undefined;
    const table = key.kind === 'call' ? 'symbol_refs' : key.kind === 'type' ? 'type_refs' : 'symbol_relationships';
    const [line, character] = key.kind === 'call' ? ['call_line', 'call_character']
      : key.kind === 'type' ? ['ref_line', 'ref_character'] : ['line', 'character'];
    const rows = this.context.db.prepare(`SELECT id FROM ${table} WHERE file_id = ? AND ${line} IS ?
      AND COALESCE(${character}, 0) IS ? ORDER BY id`).all(file, key.position?.line ?? null, key.position?.character ?? null) as Array<{ id: number }>;
    return rows[key.occurrence]?.id;
  }
}


/** Adapts effective facts for baseline planning and LSP enrichment without exposing row IDs. */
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
      const callRows = db.prepare(`SELECT sr.id, sr.call_line, sr.call_character FROM effective_symbol_refs sr
        JOIN effective_symbols s ON s.id = sr.caller_id JOIN effective_files f ON f.id = s.file_id
        WHERE f.path = ? AND f.branch = ? ORDER BY sr.id`).all(legacyAbsolutePath(context.walkerConfig.rootDir, key), branch) as
        Array<{ id: number; call_line: number; call_character: number | null }>;
      const typeRows = db.prepare(`SELECT tr.id, tr.ref_line, tr.ref_character FROM effective_type_refs tr
        JOIN effective_files f ON f.id = tr.file_id WHERE f.path = ? AND f.branch = ? ORDER BY tr.id`)
        .all(legacyAbsolutePath(context.walkerConfig.rootDir, key), branch) as
        Array<{ id: number; ref_line: number; ref_character: number | null }>;
      const relRows = db.prepare(`SELECT sr.id, sr.line, sr.character FROM effective_symbol_relationships sr
        JOIN effective_files f ON f.id = sr.file_id WHERE f.path = ? AND f.branch = ? AND sr.line IS NOT NULL ORDER BY sr.id`)
        .all(legacyAbsolutePath(context.walkerConfig.rootDir, key), branch) as
        Array<{ id: number; line: number; character: number | null }>;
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
