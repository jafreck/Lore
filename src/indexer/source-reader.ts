import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { FileKey, SourceReader, SourceSnapshot } from '../services/contracts.js';
import { repoPath } from '../services/keys.js';

interface PipelineSourceContext {
  walkerConfig: { rootDir: string };
  run: { branch: string };
  sourceCache: Map<string, string>;
}

export interface SourceReaderOptions {
  branch?: string;
  maxBytes?: number;
  /** Compatibility bridge for legacy stages that still read a path-to-text map. */
  cache?: Map<string, string>;
}

const DEFAULT_SOURCE_BUDGET = 512 * 1024 * 1024;

/** A run-owned, byte-bounded source cache that can reload evicted physical files. */
export class RunSourceReader implements SourceReader {
  private readonly snapshots = new Map<string, SourceSnapshot>();
  private readonly seen = new Set<string>();
  private bytes = 0;
  private readonly maxBytes: number;

  constructor(private readonly rootDir: string, private readonly options: SourceReaderOptions = {}) {
    const maxBytes = options.maxBytes ?? DEFAULT_SOURCE_BUDGET;
    if (!Number.isFinite(maxBytes) || maxBytes < 0) throw new Error('Source budget must be finite and nonnegative');
    this.maxBytes = maxBytes;
  }

  get(file: FileKey): SourceSnapshot | undefined {
    if (this.options.branch !== undefined && file.branch !== this.options.branch) return undefined;
    const absolutePath = this.absolutePath(file);
    const cacheKey = this.cacheKey(file, absolutePath);
    const cached = this.snapshots.get(cacheKey);
    if (cached) {
      this.snapshots.delete(cacheKey);
      this.snapshots.set(cacheKey, cached);
      return cached;
    }
    const legacy = this.options.cache?.get(absolutePath);
    if (legacy !== undefined && !this.seen.has(cacheKey)) return this.set(file, legacy);
    let source: string;
    try {
      source = readFileSync(absolutePath, 'utf8');
    } catch {
      return legacy === undefined ? undefined : this.set(file, legacy);
    }
    return this.set(file, source);
  }

  /** Seed a provider-supplied source without a second physical read. */
  set(file: FileKey, source: string): SourceSnapshot {
    if (this.options.branch !== undefined && file.branch !== this.options.branch) {
      throw new Error(`Source belongs to a different branch: ${file.branch}`);
    }
    const absolutePath = this.absolutePath(file);
    const cacheKey = this.cacheKey(file, absolutePath);
    this.seen.add(cacheKey);
    const old = this.snapshots.get(cacheKey);
    if (old) {
      this.bytes -= old.sizeBytes;
      this.snapshots.delete(cacheKey);
    }
    const sizeBytes = Buffer.byteLength(source, 'utf8');
    while (this.bytes + sizeBytes > this.maxBytes && this.snapshots.size > 0) {
      const oldest = this.snapshots.keys().next().value;
      if (oldest === undefined) break;
      const evicted = this.snapshots.get(oldest)!;
      this.bytes -= evicted.sizeBytes;
      this.snapshots.delete(oldest);
    }
    const snapshot = {
      key: file,
      source,
      hash: createHash('sha256').update(source).digest('hex'),
      sizeBytes,
    };
    this.snapshots.set(cacheKey, snapshot);
    this.bytes += sizeBytes;
    this.options.cache?.set(absolutePath, source);
    return snapshot;
  }

  clear(): void {
    this.snapshots.clear();
    this.seen.clear();
    this.bytes = 0;
  }

  get currentBytesUsed(): number { return this.bytes; }

  private absolutePath(file: FileKey): string {
    return resolve(realpathSync(this.rootDir), repoPath(this.rootDir, file.path));
  }

  private cacheKey(file: FileKey, absolutePath: string): string {
    return JSON.stringify([file.branch, absolutePath]);
  }
}

export function createSourceReader(rootDir: string, options?: SourceReaderOptions): RunSourceReader {
  return new RunSourceReader(rootDir, options);
}

const pipelineReaders = new WeakMap<PipelineSourceContext['run'], RunSourceReader>();

export function getPipelineSourceReader(context: PipelineSourceContext): RunSourceReader {
  let reader = pipelineReaders.get(context.run);
  if (!reader) {
    reader = new RunSourceReader(context.walkerConfig.rootDir, { branch: context.run.branch, cache: context.sourceCache });
    pipelineReaders.set(context.run, reader);
  }
  return reader;
}
