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

class Queries<Async extends boolean> {
  readonly #reader: Reader;
  readonly #async: Async;

  constructor(reader: Reader, async: Async) {
    this.#reader = reader;
    this.#async = async;
  }

  protected read<R>(op: string, args: () => unknown): ReadResult<Async, R> {
    // Validate inside the async function so invalid inputs also reject the promise.
    const run = async () => unwrap(await this.#reader.query<R>(op, input(args())));
    return (this.#async ? run() : unwrap(this.#reader.querySync<R>(op, input(args())))) as ReadResult<Async, R>;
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
  close(): void { this.#reader.close(); }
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
