import type { ProjectUnit } from '../../discovery/units.js';
import type { EdgeKey, FileKey, SymbolKey } from '../../services/contracts.js';
import type { StoragePosition } from '../../source-coordinates.js';

export interface LspExistingSymbol {
  key: SymbolKey;
  path: string;
  name: string;
  kind: string;
  parent?: SymbolKey;
  parentChain: readonly string[];
  signature: string | null;
  range: { startLine: number; startCharacter: number | null; endLine: number; endCharacter: number | null };
  selectionLine: number | null;
  selectionCharacter: number | null;
}

export interface LspFileState {
  key: FileKey;
  language: string;
  symbols: readonly LspExistingSymbol[];
}

export interface LspEnrichmentTarget {
  key: SymbolKey | EdgeKey;
  line: number;
  character: number;
}

/** Optional read port for the built-in LSP provider; no SQLite identifiers cross it. */
export interface LspStructuralReader {
  file(file: FileKey): LspFileState | undefined;
  targets(file: FileKey): readonly LspEnrichmentTarget[];
  findCallee(file: FileKey, name: string, kind: string, position: StoragePosition): SymbolKey | undefined;
}

export interface LspUnitLookup {
  (file: string): ProjectUnit | undefined;
}
