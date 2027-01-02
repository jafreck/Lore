import { createRequire } from 'node:module';
import {
  AmbiguousSymbolError, CommunityNotFoundError, FileNotFoundError, InvalidPartitionError, LoreError,
  LoreIndexingError, LoreSchemaError, SymbolNotFoundError, type LoreErrorCode,
} from './errors.js';
import type { IndexResult, PartitionDiagnostic, SymbolCandidate, UnitRecord } from './types.js';

type Failure = { message: string } & (
  | { code: 'AMBIGUOUS_SYMBOL'; candidates: SymbolCandidate[] }
  | { code: 'INDEXING_FAILED'; failedUnits: UnitRecord[] }
  | { code: 'INVALID_PARTITION'; diagnostics: PartitionDiagnostic[] }
  | { code: Exclude<LoreErrorCode, 'AMBIGUOUS_SYMBOL' | 'INDEXING_FAILED' | 'INVALID_PARTITION'> }
);
type Outcome<T> = { value: T extends Reader ? T : string; error?: never } | { error: string };

export interface Reader {
  query<T>(operation: string, args: unknown, token?: Cancellation): Promise<Outcome<T>>;
  querySync<T>(operation: string, args: unknown): Outcome<T>;
  scan<T>(operation: string, args: unknown, size: number, token: Cancellation): Scan<T>;
  close(): void;
}

interface Scan<T> {
  next(stop: boolean): Promise<Outcome<T[] | null>>;
  nextSync(stop: boolean): Outcome<T[] | null>;
}

interface Cancellation { cancel(): void }

export const native: {
  openIndex(path: string): Promise<Outcome<Reader>>;
  openIndexSync(path: string): Outcome<Reader>;
  Cancellation: new () => Cancellation;
  buildIndex(input: unknown, token: Cancellation, progress?: (message: string | null) => void): Promise<Outcome<IndexResult>>;
} = createRequire(import.meta.url)('./lore.node');

function exactInteger(_: string, value: unknown): unknown {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) {
    invalid('Analysis result exceeds the safe integer range');
  }
  return value;
}

export function unwrap<T>(result: Outcome<T>, exact = false): T {
  if (result.error === undefined) {
    const { value } = result;
    return typeof value === 'string' ? JSON.parse(value, exact ? exactInteger : undefined) : value as T;
  }
  const error: Failure = JSON.parse(result.error, exactInteger);
  const { message, code } = error;
  switch (code) {
    case 'AMBIGUOUS_SYMBOL': throw new AmbiguousSymbolError(message, error.candidates);
    case 'INDEXING_FAILED': throw new LoreIndexingError(message, error.failedUnits);
    case 'INVALID_PARTITION': throw new InvalidPartitionError(message, error.diagnostics);
    case 'SYMBOL_NOT_FOUND': throw new SymbolNotFoundError(message);
    case 'FILE_NOT_FOUND': throw new FileNotFoundError(message);
    case 'COMMUNITY_NOT_FOUND': throw new CommunityNotFoundError(message);
    case 'SCHEMA_INCOMPATIBLE': throw new LoreSchemaError(message);
    default: throw new LoreError(message, code);
  }
}

export function invalid(message: string): never {
  throw new LoreError(message, 'INVALID_ARGUMENT');
}

// JS undefined means omitted. Preserve explicit null for unbounded Rust options.
export function input(value: unknown, depth = 0): unknown {
  if (depth > 10) invalid('Option nesting is too deep');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (Number.isSafeInteger(value)) return value;
  if (Array.isArray(value)) return value.map(item => input(item, depth + 1));
  if (typeof value !== 'object') invalid('Expected a string, boolean, safe integer, array or object');
  return Object.fromEntries(Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .map(([key, item]) => [key, input(item, depth + 1)]));
}
