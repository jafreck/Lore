import { create, toBinary } from '@bufbuild/protobuf';
import {
  type Document,
  DocumentSchema,
  type Index,
  IndexSchema,
  MetadataSchema,
  type Occurrence,
  OccurrenceSchema,
  PositionEncoding,
  type Relationship,
  RelationshipSchema,
  type SymbolInformation,
  SymbolInformationSchema,
  SymbolRole,
  ToolInfoSchema,
} from '../../src/scip/scip_pb.js';

export { PositionEncoding, SymbolRole };

export interface OccurrenceInit {
  range: number[];
  symbol: string;
  symbolRoles?: number;
  enclosingRange?: number[];
  syntaxKind?: number;
}

export interface RelationshipInit {
  symbol: string;
  isImplementation?: boolean;
  isTypeDefinition?: boolean;
  isDefinition?: boolean;
  isReference?: boolean;
}

export interface SymbolInfoInit {
  symbol: string;
  documentation?: string[];
  displayName?: string;
  kind?: number;
  enclosingSymbol?: string;
  relationships?: RelationshipInit[];
}

export interface DocumentInit {
  relativePath: string;
  language?: string;
  text?: string;
  positionEncoding?: PositionEncoding;
  occurrences?: OccurrenceInit[];
  symbols?: SymbolInfoInit[];
}

export interface MetadataInit {
  projectRoot: string;
  toolInfo?: { name?: string; version?: string; arguments?: string[] };
}

function makeOccurrence(init: OccurrenceInit): Occurrence {
  return create(OccurrenceSchema, {
    range: init.range,
    symbol: init.symbol,
    symbolRoles: init.symbolRoles ?? 0,
    enclosingRange: init.enclosingRange ?? [],
    syntaxKind: init.syntaxKind ?? 0,
  });
}

function makeRelationship(init: RelationshipInit): Relationship {
  return create(RelationshipSchema, {
    symbol: init.symbol,
    isImplementation: init.isImplementation ?? false,
    isTypeDefinition: init.isTypeDefinition ?? false,
    isDefinition: init.isDefinition ?? false,
    isReference: init.isReference ?? false,
  });
}

function makeSymbolInfo(init: SymbolInfoInit): SymbolInformation {
  return create(SymbolInformationSchema, {
    symbol: init.symbol,
    documentation: init.documentation ?? [],
    displayName: init.displayName ?? '',
    kind: init.kind ?? 0,
    enclosingSymbol: init.enclosingSymbol ?? '',
    relationships: (init.relationships ?? []).map(makeRelationship),
  });
}

function makeDocument(init: DocumentInit): Document {
  return create(DocumentSchema, {
    relativePath: init.relativePath,
    language: init.language ?? '',
    text: init.text ?? '',
    positionEncoding: init.positionEncoding ?? PositionEncoding.UnspecifiedPositionEncoding,
    occurrences: (init.occurrences ?? []).map(makeOccurrence),
    symbols: (init.symbols ?? []).map(makeSymbolInfo),
  });
}

export function buildScipIndex(
  documents: DocumentInit[],
  meta?: MetadataInit,
  externalSymbols: SymbolInfoInit[] = [],
): Index {
  return create(IndexSchema, {
    metadata: meta
      ? create(MetadataSchema, {
          projectRoot: meta.projectRoot,
          toolInfo: meta.toolInfo
            ? create(ToolInfoSchema, {
                name: meta.toolInfo.name ?? '',
                version: meta.toolInfo.version ?? '',
                arguments: meta.toolInfo.arguments ?? [],
              })
            : undefined,
        })
      : undefined,
    documents: documents.map(makeDocument),
    externalSymbols: externalSymbols.map(makeSymbolInfo),
  });
}

export function buildScipBuffer(
  documents: DocumentInit[],
  meta?: MetadataInit,
  externalSymbols: SymbolInfoInit[] = [],
): Uint8Array {
  return toBinary(IndexSchema, buildScipIndex(documents, meta, externalSymbols));
}
