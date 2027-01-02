import { types } from 'node:util';
import { LoreError } from './errors.js';
import { input, invalid, native, unwrap, type Reader } from './native.js';
import type * as T from './types.js';

export * from './errors.js';
export type * from './types.js';

function options<O extends object>(value: O): O {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('Expected an options object');
  return value;
}

function selector(ref: T.SymbolRef) {
  if (typeof ref === 'string') return { name: ref };
  const { id, name } = options(ref);
  if ((id === undefined) === (name === undefined)) invalid('Specify exactly one of id or name');
  return ref;
}

function target(symbol?: T.SymbolRef, file?: string, symbolId?: string) {
  if ([symbol, file, symbolId].filter(x => x !== undefined).length !== 1) {
    invalid('Specify exactly one symbol or file');
  }
  if (file !== undefined) return { file };
  return { symbol: symbol !== undefined ? selector(symbol) : { id: symbolId } };
}

type ReadResult<Async extends boolean, R> = Async extends true ? Promise<R> : R;

function checkSignal(signal?: AbortSignal): void {
  if (signal !== undefined && !(signal instanceof AbortSignal)) invalid('signal must be an AbortSignal');
  if (signal?.aborted) throw new LoreError('Read cancelled', 'CANCELLED');
}

// Abort or close must also release the native cursor if a visitor never settles.
async function visitBatch<R, Async extends boolean>(signal: AbortSignal, visit: T.BatchVisitor<R, Async>, batch: R[]) {
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(new LoreError('Scan cancelled', 'CANCELLED'));
  });
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([cancelled, Promise.resolve().then(() => visit(batch))]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

class Queries<Async extends boolean> {
  readonly #reader: Reader;
  readonly #async: Async;
  readonly #closed = new AbortController();

  constructor(reader: Reader, async: Async) {
    this.#reader = reader;
    this.#async = async;
  }

  protected read<R>(op: string, args: () => unknown, opts?: T.ReadOptions): ReadResult<Async, R> {
    // Validate inside the async function so invalid inputs also reject the promise.
    const run = async () => {
      const value = input(args());
      const signal = opts === undefined ? undefined : options(opts).signal;
      checkSignal(signal);
      if (!signal) return unwrap<R>(await this.#reader.query<R>(op, value), opts !== undefined);
      const token = new native.Cancellation();
      const cancel = () => token.cancel();
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const result = await this.#reader.query<R>(op, value, token);
        checkSignal(signal);
        return unwrap<R>(result, true);
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    };
    if (this.#async) return run() as ReadResult<Async, R>;
    if (opts !== undefined) checkSignal(options(opts).signal);
    return unwrap<R>(this.#reader.querySync<R>(op, input(args())), opts !== undefined) as ReadResult<Async, R>;
  }

  snapshotFingerprint(opts: T.ReadOptions = {}) {
    return this.read<string>('snapshotFingerprint', () => null, opts);
  }
  resolveScope(scope: T.Scope, opts: T.ReadOptions = {}) {
    return this.read<T.Membership>('resolveScope', () => scope, opts);
  }
  resolveCommunities(ids: readonly string[], opts: T.ReadOptions = {}) {
    return this.read<Record<string, T.Membership>>('resolveCommunities', () => ids, opts);
  }
  declarations(scope: T.Scope, opts: T.DeclarationOptions = {}) {
    return this.read<T.Declaration[]>('declarations', () => {
      const { topLevel = false } = options(opts);
      return [scope, topLevel];
    }, opts);
  }
  validatePartition(groups: T.Partition, opts: T.ReadOptions = {}) {
    return this.read<T.PartitionDiagnostic[]>('validatePartition', () => groups, opts);
  }
  resolvePartition(groups: T.Partition, opts: T.ReadOptions = {}) {
    type Wire = { groups: [string, T.Membership][]; coverage: T.Coverage };
    const report = this.read<Wire>('resolvePartition', () => groups, opts);
    const convert = ({ groups, coverage }: Wire): T.PartitionReport => ({ groups: new Map(groups), coverage });
    return (types.isPromise(report) ? report.then(convert) : convert(report)) as ReadResult<Async, T.PartitionReport>;
  }
  ownerOf(groups: T.Partition, symbolId: string, opts: T.ReadOptions = {}) {
    return this.read<string | null>('ownerOf', () => [groups, symbolId], opts);
  }
  ownerAt(groups: T.Partition, path: string, line: number, opts: T.ReadOptions = {}) {
    return this.read<string | null>('ownerAt', () => [groups, path, line], opts);
  }
  /** Use a snapshot for a graph and its evidence to observe the same generation. */
  dependencyGraph(request: T.DependencyRequest, opts: T.ReadOptions = {}) {
    return this.read<T.DependencyGraph>('dependencyGraph', () => request, opts);
  }
  dependencyEvidence(request: T.DependencyRequest, pair: T.DependencyPair, opts: T.EvidenceOptions = {}) {
    return this.read<T.EvidenceResult>('dependencyEvidence', () => {
      const { limit = 256 } = options(opts);
      return [[request, pair], limit];
    }, opts);
  }

  #scan<R>(op: string, args: unknown, visit: T.BatchVisitor<R, Async>, opts: T.ScanOptions): ReadResult<Async, void> {
    const start = () => {
      const { batchSize = 256, signal } = options(opts);
      if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 0xffff_ffff) {
        invalid('batchSize must be a positive 32-bit integer');
      }
      if (typeof visit !== 'function') invalid('Expected a batch visitor');
      const value = input(args);
      checkSignal(signal);
      if (this.#closed.signal.aborted) invalid('Closed Lore reader');
      const stop = signal ? AbortSignal.any([signal, this.#closed.signal]) : this.#closed.signal;
      const token = new native.Cancellation();
      const scan = this.#reader.scan<R>(op, value, batchSize, token);
      const abort = () => token.cancel();
      stop.addEventListener('abort', abort, { once: true });
      return { scan, stop, cleanup: () => stop.removeEventListener('abort', abort) };
    };
    const run = async () => {
      const { scan, stop, cleanup } = start();
      let done = false;
      try {
        for (;;) {
          const batch = unwrap<R[] | null>(await scan.next(false), true);
          done = batch === null;
          checkSignal(stop);
          if (!batch) return;
          const result = await visitBatch(stop, visit, batch);
          checkSignal(stop);
          if (result === false) return;
        }
      } finally {
        cleanup();
        if (!done) await scan.next(true);
      }
    };
    if (this.#async) return run() as ReadResult<Async, void>;
    const { scan, stop, cleanup } = start();
    let done = false;
    try {
      for (;;) {
        const batch = unwrap<R[] | null>(scan.nextSync(false), true);
        done = batch === null;
        if (!batch) break;
        const result = visit(batch);
        if (types.isPromise(result)) {
          result.catch(() => {});
          invalid('Synchronous scans require a synchronous visitor');
        }
        checkSignal(stop);
        if (result === false) break;
      }
    } finally {
      cleanup();
      if (!done) scan.nextSync(true);
    }
    return undefined as ReadResult<Async, void>;
  }

  /** A scan reserves its pinned snapshot until completion; nested reads on it reject. */
  scanSymbols(filter: T.SymbolFilter, visit: T.BatchVisitor<T.SymbolRecord, Async>, opts: T.ScanOptions = {}) {
    return this.#scan('symbols', filter, visit, opts);
  }
  scanEdges(filter: T.EdgeFilter, visit: T.BatchVisitor<T.EdgeRecord, Async>, opts: T.ScanOptions = {}) {
    return this.#scan('edges', filter, visit, opts);
  }
  scanDependencyEvidence(request: T.DependencyRequest, pair: T.DependencyPair,
    visit: T.BatchVisitor<T.DependencyEvidence, Async>, opts: T.ScanOptions = {}) {
    return this.#scan('evidence', [request, pair], visit, opts);
  }

  status() { return this.read<T.StatusResult>('status', () => null); }
  overview(opts: T.OverviewOptions = {}) {
    return this.read<T.OverviewResult>('overview', () => options(opts));
  }
  listFiles(opts: T.ListFilesOptions = {}) {
    return this.read<T.FileRecord[]>('listFiles', () => options(opts));
  }
  listFileImports(opts: T.ListFileImportsOptions = {}) {
    return this.read<T.FileImportRecord[]>('listFileImports', () => options(opts));
  }
  fileGraph(opts: T.FileGraphOptions = {}) {
    return this.read<T.FileGraphResult>('fileGraph', () => options(opts));
  }
  search(opts: T.SearchOptions | string) {
    return this.read<T.SearchResult>('search', () => {
      if (typeof opts === 'string') return { query: opts };
      if (typeof options(opts).query !== 'string') invalid('query must be a string');
      return opts;
    });
  }
  inspectSymbol(ref: T.SymbolRef, opts: T.InspectSymbolOptions = {}) {
    return this.read<T.SymbolInspection>('inspectSymbol', () => [selector(ref), options(opts)]);
  }
  inspectFile(path: string) {
    return this.read<T.FileInspection>('inspectFile', () => path);
  }
  relations(opts: T.RelationsOptions) {
    return this.read<T.RelationsResult>('relations', () => {
      const { symbol, file, ...rest } = options(opts);
      return { ...rest, target: target(symbol, file) };
    });
  }
  trace(opts: T.TraceOptions) {
    return this.read<T.TraceResult>('trace', () => {
      const { from, to, ...rest } = options(opts);
      return { ...rest, from: selector(from), to: to === undefined ? undefined : selector(to) };
    });
  }
  source(opts: T.SourceOptions) {
    return this.read<T.SourceResult>('source', () => {
      const { symbol, symbolId, path, ...rest } = options(opts);
      return { ...rest, target: target(symbol, path, symbolId) };
    });
  }
  communityGraph(opts: T.CommunityGraphOptions = {}) {
    return this.read<T.CommunityGraphResult>('communityGraph', () => options(opts));
  }
  resolveCommunity(id: string, opts: T.ResolveCommunityOptions = {}) {
    return this.read<T.CommunityResolution>('resolveCommunity', () => [id, options(opts)]);
  }
  symbol(id: string) {
    return this.read<T.SymbolRecord | null>('symbol', () => id);
  }
  symbolsById(ids: readonly string[]) {
    return this.read<Array<T.SymbolRecord | null>>('symbolsById', () => ids);
  }
  resolveSymbol(ref: T.SymbolRef) {
    return this.read<T.SymbolRecord>('resolveSymbol', () => selector(ref));
  }
  file(path: string) {
    return this.read<T.FileRecord | null>('file', () => path);
  }
  callers(ref: T.SymbolRef) {
    return this.read<T.RelationsResult>('callers', () => selector(ref));
  }
  callees(ref: T.SymbolRef) {
    return this.read<T.RelationsResult>('callees', () => selector(ref));
  }
  shortestPath(from: T.SymbolRef, to: T.SymbolRef) {
    return this.read<T.TraceResult>('shortestPath', () => [selector(from), selector(to)]);
  }
  callTree(from: T.SymbolRef) {
    return this.read<T.TraceResult>('callTree', () => selector(from));
  }
  close(): void {
    this.#closed.abort();
    this.#reader.close();
  }
  [Symbol.dispose](): void { this.close(); }
}

export type Snapshot = Queries<true>;
export type SyncSnapshot = Queries<false>;

function path(dbPath: string): string {
  if (typeof dbPath !== 'string' || !dbPath) invalid('dbPath must be a nonempty string');
  return dbPath;
}

/** Each read uses the latest published generation unless you pin a snapshot. */
export class Index extends Queries<true> {
  private constructor(reader: Reader) { super(reader, true); }

  static async open(dbPath: string): Promise<Index> {
    return new Index(unwrap(await native.openIndex(path(dbPath))));
  }

  static openSync(dbPath: string): LoreIndex { return openLore(dbPath); }

  async snapshot(): Promise<Snapshot> {
    return new Queries(await this.read<Reader>('snapshot', () => null), true);
  }
}

/** Explicitly synchronous facade. All reads block the calling thread. */
export class LoreIndex extends Queries<false> {
  constructor(dbPath: string) {
    super(unwrap(native.openIndexSync(path(dbPath))), false);
  }

  snapshot(): SyncSnapshot {
    return new Queries(this.read<Reader>('snapshot', () => null), false);
  }
}

export function openLore(dbPath: string): LoreIndex { return new LoreIndex(dbPath); }

/** Live indexing runs external tools by default. Pass runIndexers: false for untrusted checkouts. */
export async function indexCodebase(opts: T.IndexOptions): Promise<T.IndexResult> {
  const { signal, onProgress, runIndexers, ...build } = options(opts);
  if (typeof build.rootDir !== 'string' || !build.rootDir) invalid('rootDir must be a nonempty string');
  if (signal !== undefined && !(signal instanceof AbortSignal)) invalid('signal must be an AbortSignal');
  if (signal?.aborted) throw new LoreError('Indexing cancelled', 'CANCELLED');
  if (onProgress !== undefined && typeof onProgress !== 'function') invalid('onProgress must be a function');
  const token = new native.Cancellation();
  const abort = () => token.cancel();
  let callbacks = Promise.resolve();
  let finish!: (callbacks: Promise<void>) => void;
  const drained = onProgress && new Promise<void>(resolve => { finish = resolve; });
  let failure: { cause: unknown } | undefined;
  const progress = onProgress && ((message: string | null) => {
    // The native end marker closes the queue, not necessarily the last callback.
    if (message === null) return finish(callbacks);
    callbacks = callbacks.then(async () => {
      if (failure) return;
      try {
        await onProgress(message);
      } catch (cause) {
        failure = { cause };
        abort();
      }
    });
  });
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const result = await native.buildIndex(input({ ...build, runIndexers }), token, progress);
    await drained;
    if (failure) throw failure.cause;
    return unwrap(result);
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}
