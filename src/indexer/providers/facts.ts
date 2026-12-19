import type {
  EdgeFact, FactBatch, FileKey, ImportDeclaration, SourceFact, SymbolDeclaration, SymbolKey, Target,
} from '../../services/contracts.js';
import { createHash } from 'node:crypto';
type SymbolFact = Omit<SymbolDeclaration, 'key' | 'parent'>;
type CallFact = Extract<EdgeFact, { kind: 'call' }>['data'] & { callerId: number; targetId?: number | null };
type TypeFact = Extract<EdgeFact, { kind: 'type' }>['data'] & { symbolId?: number | null; targetId?: number | null };
type RelationshipFact = Extract<EdgeFact, { kind: 'relationship' }>['data'] & { sourceId?: number | null; targetId?: number | null };
type ImportFact = Omit<ImportDeclaration, 'file' | 'target'> & { targetId?: number | null };
type VirtualDispatchMapping = Extract<EdgeFact, { kind: 'dispatch' }>['data'] & { interfaceMethodId: number; concreteMethodId: number };

/** Run-local handles make interpretation independent of SQLite row IDs. */
export class ProviderFactRecorder {
  private readonly files = new Map<number, FileKey>();
  private readonly fileHandles = new Map<string, number>();
  private readonly symbols = new Map<number, SymbolKey>();
  private readonly symbolFiles = new Map<number, number>();
  private readonly symbolHandles = new Map<string, number>();
  private readonly spans: Array<{ id: number; file_id: number; start_line: number; end_line: number }> = [];
  readonly batch: {
    files: SourceFact[];
    symbols: SymbolDeclaration[];
    edges: EdgeFact[];
    imports: ImportDeclaration[];
  } = { files: [], symbols: [], edges: [], imports: [] };

  constructor(private readonly repoPath?: (path: string) => FileKey['path']) {}

  file(key: FileKey, fact: Omit<SourceFact, 'file'>): number {
    const fileKey = stableKey(key);
    let handle = this.fileHandles.get(fileKey);
    if (handle === undefined) {
      handle = this.files.size + 1;
      this.fileHandles.set(fileKey, handle);
      this.files.set(handle, key);
    }
    this.batch.files.push({ ...fact, file: key, hash: fact.hash ?? createHash('sha256').update(fact.source).digest('hex'),
      sizeBytes: fact.sizeBytes ?? Buffer.byteLength(fact.source, 'utf8') });
    return handle;
  }

  symbol(
    fileHandle: number,
    fact: Omit<SymbolFact, 'parentSymbolId'> & { parentSymbolId?: number | null },
    provider: string,
    id: string,
  ): number {
    const file = this.files.get(fileHandle);
    if (!file) throw new Error('Cannot interpret a symbol without its file');
    const key: SymbolKey = { kind: 'provider', provider, id, file };
    const existing = this.symbolHandles.get(stableKey(key));
    if (existing !== undefined) return existing;
    const handle = this.symbols.size + 1;
    this.symbols.set(handle, key);
    this.symbolFiles.set(handle, fileHandle);
    this.symbolHandles.set(stableKey(key), handle);
    this.spans.push({ id: handle, file_id: fileHandle, start_line: fact.startLine, end_line: fact.endLine });
    const { parentSymbolId, ...data } = fact;
    this.batch.symbols.push({
      ...data,
      key,
      ...(parentSymbolId !== undefined && parentSymbolId !== null && { parent: this.symbolKey(parentSymbolId) }),
    });
    return handle;
  }

  localSymbol(fileHandle: number, key: SymbolKey, fact: Omit<SymbolFact, 'parentSymbolId'> & {
    parentSymbolId?: number | null;
  }): number {
    const existing = this.symbolHandles.get(stableKey(key));
    if (existing !== undefined) return existing;
    const handle = this.symbols.size + 1;
    this.symbols.set(handle, key);
    this.symbolFiles.set(handle, fileHandle);
    this.symbolHandles.set(stableKey(key), handle);
    this.spans.push({ id: handle, file_id: fileHandle, start_line: fact.startLine, end_line: fact.endLine });
    const { parentSymbolId, ...data } = fact;
    this.batch.symbols.push({
      ...data, key,
      ...(parentSymbolId !== undefined && parentSymbolId !== null && { parent: this.symbolKey(parentSymbolId) }),
    });
    return handle;
  }

  symbolKey(handle: number): SymbolKey {
    const key = this.symbols.get(handle);
    if (!key) throw new Error('Unknown provider-local symbol');
    return key;
  }

  fileKey(handle: number): FileKey {
    const key = this.files.get(handle);
    if (!key) throw new Error('Unknown provider-local file');
    return key;
  }

  symbolSpans(): Iterable<{ id: number; file_id: number; start_line: number; end_line: number }> {
    return this.spans;
  }

  call(fileHandle: number, fact: CallFact): void {
    const { callerId, targetId, ...data } = fact;
    this.batch.edges.push({
      kind: 'call', file: this.fileKey(fileHandle), source: this.symbolKey(callerId),
      target: this.target(targetId, data.targetName, data.definitionPath, data.definitionLine, data.definitionCharacter, data.definitionUri, data.method),
      data,
    });
  }

  type(fileHandle: number, fact: TypeFact): void {
    const { symbolId, targetId, ...data } = fact;
    this.batch.edges.push({
      kind: 'type', file: this.fileKey(fileHandle),
      ...(symbolId !== undefined && symbolId !== null && { source: this.symbolKey(symbolId) }),
      target: this.target(targetId, data.name, data.definitionPath, data.definitionLine, data.definitionCharacter, data.definitionUri, data.method),
      data,
    });
  }

  relationship(fileHandle: number, fact: RelationshipFact): void {
    const { sourceId, targetId, ...data } = fact;
    this.batch.edges.push({
      kind: 'relationship', file: this.fileKey(fileHandle),
      ...(sourceId !== undefined && sourceId !== null && { source: this.symbolKey(sourceId) }),
      target: this.target(targetId, data.targetName, data.definitionPath, data.definitionLine, data.definitionCharacter, data.definitionUri, data.method),
      data,
    });
  }

  import(fileHandle: number, fact: ImportFact): void {
    const { targetId, ...data } = fact;
    const target = targetId === undefined || targetId === null ? undefined : { kind: 'file' as const, key: this.fileKey(targetId) };
    this.batch.imports.push({ ...data, file: this.fileKey(fileHandle), ...(target && { target }) });
  }

  resolveScipImport(fileHandle: number, raw: string, targetId: number): void {
    const file = this.fileKey(fileHandle);
    const existing = this.batch.imports.find(item => stableKey(item.file) === stableKey(file) && item.raw === raw);
    if (existing) {
      existing.target = { kind: 'file', key: this.fileKey(targetId) };
      existing.method = 'scip_definition';
    }
  }

  virtualDispatch(mappings: readonly VirtualDispatchMapping[]): void {
    for (const mapping of mappings) {
      const { interfaceMethodId, concreteMethodId, ...data } = mapping;
      this.batch.edges.push({
        kind: 'dispatch',
        interfaceMethod: this.symbolKey(interfaceMethodId),
        concreteMethod: this.symbolKey(concreteMethodId),
        data,
      });
    }
  }

  result(): FactBatch { return this.batch; }

  private target(
    id: number | null | undefined,
    name: string,
    path: string | null | undefined,
    line: number | null | undefined,
    character: number | null | undefined,
    uri: string | null | undefined,
    method: string | undefined,
  ): Target {
    if (id !== undefined && id !== null) return { kind: 'symbol', key: this.symbolKey(id) };
    if (method === 'external_definition') return { kind: 'external', name };
    const definition = this.repoPath && path ? definitionPath(path, this.repoPath) : undefined;
    return { kind: 'name', name, ...(definition && {
      definition: { path: definition, ...(uri && { uri }),
        ...(line !== undefined && line !== null && character !== undefined && character !== null
          && { position: { line, character } }) },
    }) };
  }
}

/** Path keys are canonicalized by the stage/workspace port before reaching a recorder. */
export function stableKey(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? '';
  if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`;
  return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableKey(entry)}`).join(',')}}`;
}

/** Convert the legacy absolute definition to a port path only when it is inside the workspace. */
export function definitionPath(
  path: string | null | undefined,
  repoPath: (path: string) => FileKey['path'],
): FileKey['path'] | undefined {
  if (!path) return undefined;
  try { return repoPath(path); } catch { return undefined; }
}
