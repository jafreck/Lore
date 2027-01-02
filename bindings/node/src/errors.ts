import type { PartitionDiagnostic, SymbolCandidate, UnitRecord } from './types.js';

export type LoreErrorCode =
  | 'INVALID_ARGUMENT' | 'INVALID_PARTITION' | 'CANCELLED' | 'SYMBOL_NOT_FOUND' | 'AMBIGUOUS_SYMBOL'
  | 'FILE_NOT_FOUND' | 'COMMUNITY_NOT_FOUND' | 'SCHEMA_INCOMPATIBLE'
  | 'INDEXING_FAILED' | 'IO_ERROR' | 'STORAGE_ERROR' | 'JSON_ERROR';

export class LoreError extends Error {
  readonly code: LoreErrorCode;

  constructor(message: string, code: LoreErrorCode) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

export class SymbolNotFoundError extends LoreError {
  constructor(message: string) { super(message, 'SYMBOL_NOT_FOUND'); }
}

export class InvalidPartitionError extends LoreError {
  readonly diagnostics: readonly PartitionDiagnostic[];

  constructor(message: string, diagnostics: readonly PartitionDiagnostic[]) {
    super(message, 'INVALID_PARTITION');
    this.diagnostics = diagnostics;
  }
}

export class AmbiguousSymbolError extends LoreError {
  readonly candidates: readonly SymbolCandidate[];

  constructor(message: string, candidates: readonly SymbolCandidate[]) {
    super(message, 'AMBIGUOUS_SYMBOL');
    this.candidates = candidates;
  }
}

export class FileNotFoundError extends LoreError {
  constructor(message: string) { super(message, 'FILE_NOT_FOUND'); }
}

export class CommunityNotFoundError extends LoreError {
  constructor(message: string) { super(message, 'COMMUNITY_NOT_FOUND'); }
}

export class LoreSchemaError extends LoreError {
  constructor(message: string) { super(message, 'SCHEMA_INCOMPATIBLE'); }
}

export class LoreIndexingError extends LoreError {
  readonly failedUnits: readonly UnitRecord[];

  constructor(message: string, failedUnits: readonly UnitRecord[]) {
    super(message, 'INDEXING_FAILED');
    this.failedUnits = failedUnits;
  }
}
