import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { FileKey, SourceReader, SourceSnapshot } from '../services/contracts.js';
import { repoPath } from '../services/keys.js';
import { ByteBudgetLRU } from './byte-budget-lru.js';

interface PipelineSourceContext {
  walkerConfig: { rootDir: string };
  run: { branch: string };
  sourceCache: Map<string, string>;
}

export interface SourceReaderOptions {
  branch?: string;
  maxBytes?: number;
  cache?: ByteBudgetLRU;
}

const DEFAULT_SOURCE_BUDGET = 512 * 1024 * 1024;

/** A run-owned, byte-bounded source cache that can reload evicted physical files. */
export class RunSourceReader implements SourceReader {
  private readonly cache: ByteBudgetLRU;

  constructor(private readonly rootDir: string, private readonly options: SourceReaderOptions = {}) {
    const maxBytes = options.maxBytes ?? DEFAULT_SOURCE_BUDGET;
    if (!Number.isFinite(maxBytes) || maxBytes < 0) throw new Error('Source budget must be finite and nonnegative');
    this.cache = options.cache ?? new ByteBudgetLRU(maxBytes);
  }

  get(file: FileKey): SourceSnapshot | undefined {
    if (this.options.branch !== undefined && file.branch !== this.options.branch) return undefined;
    const absolutePath = this.absolutePath(file);
    const cached = this.cache.get(absolutePath);
    if (cached !== undefined) return snapshot(file, cached);
    let source: string;
    try {
      source = readFileSync(absolutePath, 'utf8');
    } catch {
      return undefined;
    }
    return this.set(file, source);
  }

  /** Seed a provider-supplied source without a second physical read. */
  set(file: FileKey, source: string): SourceSnapshot {
    if (this.options.branch !== undefined && file.branch !== this.options.branch) {
      throw new Error(`Source belongs to a different branch: ${file.branch}`);
    }
    const absolutePath = this.absolutePath(file);
    this.cache.set(absolutePath, source);
    return snapshot(file, source);
  }

  clear(): void {
    this.cache.clear();
  }

  get currentBytesUsed(): number { return this.cache.currentBytesUsed; }

  private absolutePath(file: FileKey): string {
    return resolve(realpathSync(this.rootDir), repoPath(this.rootDir, file.path));
  }
}

function snapshot(key: FileKey, source: string): SourceSnapshot {
  return { key, source, sizeBytes: Buffer.byteLength(source, 'utf8'), hash: createHash('sha256').update(source).digest('hex') };
}

export function createSourceReader(rootDir: string, options?: SourceReaderOptions): RunSourceReader {
  return new RunSourceReader(rootDir, options);
}

const pipelineReaders = new WeakMap<PipelineSourceContext['run'], RunSourceReader>();

export function getPipelineSourceReader(context: PipelineSourceContext): RunSourceReader {
  let reader = pipelineReaders.get(context.run);
  if (!reader) {
    const cache = context.sourceCache instanceof ByteBudgetLRU ? context.sourceCache : new ByteBudgetLRU();
    if (cache !== context.sourceCache) {
      for (const [path, source] of context.sourceCache) cache.set(path, source);
      context.sourceCache.clear();
      context.sourceCache = cache;
    }
    reader = new RunSourceReader(context.walkerConfig.rootDir, { branch: context.run.branch, cache });
    pipelineReaders.set(context.run, reader);
  }
  return reader;
}
