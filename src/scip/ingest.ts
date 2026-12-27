/**
 * @module scip/ingest
 *
 * Pure SCIP -> SQLite ingestion.
 *
 * Decodes SCIP protobuf indexes, rebases & merges documents to canonical
 * repo-relative POSIX paths, normalizes position encodings, extracts symbols
 * with deterministic content-addressed IDs and 1-based coordinates, builds
 * unified directed edges (calls, references, type_refs, implements, extends,
 * overrides, virtual dispatch, imports), and derives file-level imports.
 */

import * as crypto from 'node:crypto';
import { fromBinary } from '@bufbuild/protobuf';
import { BinaryReader, WireType } from '@bufbuild/protobuf/wire';
import type { Database } from '../db/schema.js';
import { splitIdentifierTokens } from '../db/tokenize.js';
import { resolveLanguage } from '../discovery/languages.js';
import type { EdgeKind } from '../types.js';
import { mergeScipDocumentsWithUnits, mergeSymbolInfo, type ParsedScipInput } from './documents.js';
import { normalizeDocumentPositions } from './positions.js';
import type { CollectedScipIndex } from './runner.js';
import {
  IndexSchema,
  SymbolRole,
  type Document as ScipDocument,
  type SymbolInformation,
} from './scip_pb.js';
import { SymbolSpanIndex, recoverBraceSpan, type SymbolSpan } from './spans.js';
import {
  classifyOccurrenceEdgeKind,
  collectExplicitExports,
  computeSymbolId,
  descriptorDepth,
  extractMethodDescriptor,
  extractParentScipSymbol,
  extractParentTypeSymbol,
  extractScipPackage,
  extractSignatureFromDoc,
  extractSymbolName,
  inferIsExported,
  inferSymbolKind,
} from './symbols.js';

export interface IngestStats {
  scipIndexedFiles: number;
  symbols: number;
  edges: number;
  imports: number;
}

interface CanonicalDefinition {
  filePath: string;
  line: number;          // 0-based during ingestion
  character: number;
  endCharacter: number;
  startLine: number;
  startCharacter: number;
  endLine: number;
  endSpanCharacter: number;
  isForward: boolean;
  symbolRoles: number;
}

interface IngestedSymbol {
  id: string;
  scipId: string;
  filePath: string;
  name: string;
  qualifiedName: string;
  kind: string;
  parentId: string | null;
  startLine: number;     // 1-based
  startCol: number;
  endLine: number;
  endCol: number;
  selectionLine: number;
  selectionCol: number;
  signature: string | null;
  documentation: string | null;
  isExported: boolean;
}

export interface KnownIngestFile {
  language: string;
  source?: string;
}

const EMPTY_EXPORTS: ReadonlySet<string> = new Set();

const C_HEADER_RE = /\.(?:h|hh|hpp|hxx|h\+\+|inl)$/iu;
const C_SOURCE_RE = /\.(?:c|cc|cpp|cxx|c\+\+|m|mm)$/iu;

function definitionPriority(filePath: string): number {
  if (C_SOURCE_RE.test(filePath)) return 0; // prefer concrete implementation over header
  if (C_HEADER_RE.test(filePath)) return 2;
  return 1;
}

/**
 * Decode all collected SCIP buffers and write symbols, edges, and imports
 * directly into `db` (which already contains `units` and `files`).
 * When `filesByPath` (or its `source` field) is omitted, file language/source
 * are loaded on demand from SQLite without retaining every file's source in RAM.
 */
export function ingestScipIndexes(
  db: Database.Database,
  canonicalRoot: string,
  collected: readonly CollectedScipIndex[],
  filesByPath?: ReadonlyMap<string, KnownIngestFile>,
): IngestStats {
  if (collected.length === 0) {
    return { scipIndexedFiles: 0, symbols: 0, edges: 0, imports: 0 };
  }

  // 1. Decode protobufs, hydrate SCIP typed ranges (fields 8-11), & merge documents
  const parsed: ParsedScipInput[] = collected.map((item) => {
    const index = fromBinary(IndexSchema, item.buffer, { readUnknownFields: true });
    hydrateTypedRanges(index);
    return {
      index,
      fallbackProjectRoot: item.fallbackProjectRoot,
      unitId: item.unitId,
    };
  });
  const mergedDocs = mergeScipDocumentsWithUnits(parsed, canonicalRoot);
  if (mergedDocs.length === 0) {
    return { scipIndexedFiles: 0, symbols: 0, edges: 0, imports: 0 };
  }

  // 2. Prepare documents: match against discovered files (only adding non-walked files when
  //    SCIP embeds document text so --exclude / .gitignore exclusions are honored) and
  //    normalize UTF-8/UTF-32 positions to UTF-16.
  const selectFileByPath = db.prepare('SELECT language, source FROM files WHERE path = ?');
  const selectFileSource = db.prepare('SELECT source FROM files WHERE path = ?');
  const insertExtraFile = db.prepare(`
    INSERT OR IGNORE INTO files (path, language, unit_id, hash, mtime_ms, size_bytes, line_count, source, scip_indexed)
    VALUES (?, ?, ?, ?, 0, ?, ?, ?, 1)
  `);
  const markScipIndexed = db.prepare('UPDATE files SET scip_indexed = 1 WHERE path = ?');

  const docs: Array<{ doc: ScipDocument; language: string }> = [];
  const scipIndexedPaths = new Set<string>();

  db.transaction(() => {
    for (const { doc: rawDoc, unitId } of mergedDocs) {
      const dbFile = filesByPath
        ? undefined
        : (selectFileByPath.get(rawDoc.relativePath) as { language: string; source: string } | undefined);
      const knownFile = filesByPath?.get(rawDoc.relativePath) ?? dbFile;
      if (!knownFile && !rawDoc.text) {
        // Respect walker exclusions (.gitignore / --exclude): never insert empty ghost files.
        continue;
      }
      const language = knownFile?.language ?? resolveLanguage(rawDoc.language, rawDoc.relativePath);
      if (!language) continue;
      const source = knownFile
        ? (knownFile.source
          ?? (selectFileSource.get(rawDoc.relativePath) as { source: string } | undefined)?.source
          ?? '')
        : (rawDoc.text ?? '');
      if (!knownFile) {
        const buf = Buffer.from(source, 'utf8');
        const hash = crypto.createHash('sha256').update(buf).digest('hex');
        const lineCount = source.length === 0 ? 0 : source.split('\n').length - (source.endsWith('\n') ? 1 : 0);
        insertExtraFile.run(rawDoc.relativePath, language, unitId, hash, buf.byteLength, lineCount, source);
      } else {
        markScipIndexed.run(rawDoc.relativePath);
      }
      scipIndexedPaths.add(rawDoc.relativePath);
      const normalized = normalizeDocumentPositions(rawDoc, source, language);
      docs.push({
        doc: normalized.text ? { ...normalized, text: '' } : normalized,
        language,
      });
    }
  })();

  // 3. Collect merged SymbolInformation (including index.externalSymbols) and canonical definitions
  const symbolInfoMap = new Map<string, SymbolInformation>();
  const canonicalDefs = new Map<string, CanonicalDefinition>();
  const forwardDecls: Array<{ scipId: string; filePath: string; line: number; col: number; roles: number }> = [];

  const recordSymbolInfo = (sym: SymbolInformation): void => {
    if (!sym.symbol || sym.symbol.startsWith('local ')) return;
    const prev = symbolInfoMap.get(sym.symbol);
    symbolInfoMap.set(sym.symbol, prev ? mergeSymbolInfo(prev, sym) : sym);
  };

  for (const { index } of parsed) {
    for (const ext of index.externalSymbols) {
      recordSymbolInfo(ext);
    }
  }

  for (const { doc } of docs) {
    for (const sym of doc.symbols) {
      recordSymbolInfo(sym);
    }

    for (const occ of doc.occurrences) {
      if ((occ.symbolRoles & SymbolRole.Definition) === 0) continue;
      if (!occ.symbol || occ.symbol.startsWith('local ')) continue;
      const def = parseDefinitionOccurrence(doc.relativePath, occ);
      const prev = canonicalDefs.get(occ.symbol);
      if (!prev || isBetterDefinition(def, prev)) {
        if (prev && prev.isForward) {
          forwardDecls.push({
            scipId: occ.symbol,
            filePath: prev.filePath,
            line: prev.line + 1,
            col: prev.character + 1,
            roles: prev.symbolRoles,
          });
        }
        canonicalDefs.set(occ.symbol, def);
      } else if (def.isForward) {
        forwardDecls.push({
          scipId: occ.symbol,
          filePath: def.filePath,
          line: def.line + 1,
          col: def.character + 1,
          roles: def.symbolRoles,
        });
      }
    }
  }

  // 4. Build canonical symbols sorted shallowest-first so parents precede children.
  //    Group definitions by file first so each file's source is loaded on demand from
  //    SQLite at most once without holding every file's source text in RAM.
  const docLangByPath = new Map(docs.map((d) => [d.doc.relativePath, d.language]));
  const explicitExportsByPath = new Map<string, ReadonlySet<string>>();
  const defsByFile = new Map<string, Array<{ scipId: string; def: CanonicalDefinition }>>();
  for (const [scipId, def] of canonicalDefs) {
    if (!docLangByPath.has(def.filePath)) continue;
    let list = defsByFile.get(def.filePath);
    if (!list) {
      list = [];
      defsByFile.set(def.filePath, list);
    }
    list.push({ scipId, def });
  }

  interface PreparedSymbol {
    def: CanonicalDefinition;
    language: string;
    name: string;
    kind: string;
    signature: string | null;
    documentation: string | null;
    startLine0: number;
    startChar0: number;
    endLine0: number;
    endChar0: number;
    sourceLine: string;
  }

  const preparedByScip = new Map<string, PreparedSymbol>();
  for (const [filePath, fileDefs] of defsByFile) {
    const language = docLangByPath.get(filePath)!;
    let fileSource: string | undefined;
    const getFileSource = (): string => {
      if (fileSource === undefined) {
        fileSource = filesByPath?.get(filePath)?.source
          ?? (selectFileSource.get(filePath) as { source: string } | undefined)?.source
          ?? '';
      }
      return fileSource;
    };

    for (const { scipId, def } of fileDefs) {
      const info = symbolInfoMap.get(scipId);
      const firstDoc = info?.documentation[0] ?? '';
      const kind = inferSymbolKind(scipId, firstDoc.toLowerCase(), info?.kind ?? 0);
      if (kind === 'parameter' || kind === 'module') continue;

      const source = getFileSource();
      if (!explicitExportsByPath.has(filePath)) {
        explicitExportsByPath.set(filePath, collectExplicitExports(language, source));
      }

      const name = info?.displayName || extractSymbolName(scipId);
      const signature = extractSignatureFromDoc(firstDoc);
      const documentation = info?.documentation.slice(1).join('\n').trim() || null;

      let startLine0 = def.startLine;
      const startChar0 = def.startCharacter;
      let endLine0 = def.endLine;
      let endChar0 = def.endSpanCharacter;

      // Recover enclosing body span when SCIP indexer omitted enclosingRange
      if (endLine0 <= startLine0) {
        const recovered = recoverBraceSpan(source, language, kind, def.line, def.character);
        if (recovered && recovered.endLine > endLine0) {
          startLine0 = recovered.startLine;
          endLine0 = recovered.endLine;
          endChar0 = recovered.endCharacter;
        }
      }

      // Prefer the declaration line (def.line) over enclosingRange start so decorators/attributes
      // or doc comments on startLine0 do not hide `export` / `pub` / `public`.
      const sourceLine = getDeclarationContext(source, startLine0, def.line);

      preparedByScip.set(scipId, {
        def,
        language,
        name,
        kind,
        signature,
        documentation,
        startLine0,
        startChar0,
        endLine0,
        endChar0,
        sourceLine,
      });
    }
  }

  const orderedScipIds = [...preparedByScip.keys()].sort((a, b) =>
    descriptorDepth(a) - descriptorDepth(b) || (a < b ? -1 : a > b ? 1 : 0),
  );

  const symbolsByScip = new Map<string, IngestedSymbol>();
  const spansByFile = new Map<string, SymbolSpan[]>();

  for (const scipId of orderedScipIds) {
    const prep = preparedByScip.get(scipId)!;
    const { def } = prep;
    const info = symbolInfoMap.get(scipId);
    const parentSym = resolveParentSymbol(scipId, info, symbolsByScip);
    const qualifiedName = parentSym ? `${parentSym.qualifiedName}.${prep.name}` : prep.name;
    const isExported = inferIsExported({
      language: prep.language,
      name: prep.name,
      kind: prep.kind,
      hasParent: parentSym !== null,
      sourceLine: prep.sourceLine,
      signature: prep.signature,
      filePath: def.filePath,
      explicitExports: explicitExportsByPath.get(def.filePath) ?? EMPTY_EXPORTS,
    });

    const id = computeSymbolId(scipId);
    const sym: IngestedSymbol = {
      id,
      scipId,
      filePath: def.filePath,
      name: prep.name,
      qualifiedName,
      kind: prep.kind,
      parentId: parentSym?.id ?? null,
      startLine: prep.startLine0 + 1,
      startCol: prep.startChar0 + 1,
      endLine: prep.endLine0 + 1,
      endCol: Math.max(1, prep.endChar0 + 1),
      selectionLine: def.line + 1,
      selectionCol: def.character + 1,
      signature: prep.signature,
      documentation: prep.documentation,
      isExported,
    };
    symbolsByScip.set(scipId, sym);

    let fileSpans = spansByFile.get(def.filePath);
    if (!fileSpans) {
      fileSpans = [];
      spansByFile.set(def.filePath, fileSpans);
    }
    fileSpans.push({ id, startLine: sym.startLine, endLine: sym.endLine });
  }

  // 5. Write symbols, edges, and file_imports in a single fast transaction
  const insertSymbol = db.prepare(`
    INSERT OR REPLACE INTO symbols (
      id, scip_id, file_path, name, qualified_name, tokens, kind, parent_id,
      start_line, start_col, end_line, end_col, selection_line, selection_col,
      signature, documentation, is_exported
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertEdge = db.prepare(`
    INSERT INTO edges (
      kind, source_id, source_file, target_id, target_name, target_scip_id,
      target_is_external, line, col, roles
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertImport = db.prepare(`
    INSERT INTO file_imports (source_file, target_file, raw_specifier, external_package, line)
    VALUES (?, ?, ?, ?, ?)
  `);

  let edgeCount = 0;
  let importCount = 0;

  db.transaction(() => {
    for (const sym of symbolsByScip.values()) {
      const tokens = splitIdentifierTokens(`${sym.name} ${sym.qualifiedName}`);
      insertSymbol.run(
        sym.id, sym.scipId, sym.filePath, sym.name, sym.qualifiedName, tokens, sym.kind, sym.parentId,
        sym.startLine, sym.startCol, sym.endLine, sym.endCol, sym.selectionLine, sym.selectionCol,
        sym.signature, sym.documentation, sym.isExported ? 1 : 0,
      );
    }

    const seenImports = new Set<string>();
    const addFileImport = (
      sourceFile: string,
      targetFile: string | null,
      rawSpecifier: string,
      externalPackage: string | null,
      line: number | null,
    ): void => {
      if (targetFile === sourceFile) return;
      const key = `${sourceFile}\0${targetFile ?? ''}\0${externalPackage ?? rawSpecifier}`;
      if (seenImports.has(key)) return;
      seenImports.add(key);
      insertImport.run(sourceFile, targetFile, rawSpecifier, externalPackage, line);
      importCount++;
    };

    const resolveExternalTargetInfo = (scipSymbol: string): { name: string; kind?: string } => {
      const extInfo = symbolInfoMap.get(scipSymbol);
      const name = extInfo?.displayName || extractSymbolName(scipSymbol);
      const kind = extInfo?.kind ? inferSymbolKind(scipSymbol, (extInfo.documentation[0] ?? '').toLowerCase(), extInfo.kind) : undefined;
      return { name, kind };
    };

    // 5a. SymbolInformation relationships (implements / extends / overrides / type_ref)
    const implementsTypePairs: Array<{ concreteScip: string; ifaceScip: string }> = [];
    const seenOverrides = new Set<string>();
    for (const sym of symbolsByScip.values()) {
      const info = symbolInfoMap.get(sym.scipId);
      if (!info) continue;
      for (const rel of info.relationships) {
        if (!rel.symbol || rel.symbol.startsWith('local ') || rel.symbol === sym.scipId) continue;
        const target = symbolsByScip.get(rel.symbol);
        const extMeta = target ? null : resolveExternalTargetInfo(rel.symbol);
        const targetId = target?.id ?? computeSymbolId(rel.symbol);
        const targetName = target?.name ?? extMeta!.name;
        const isExt = target ? 0 : 1;

        let kind: EdgeKind | null = null;
        if (rel.isImplementation) {
          if (sym.kind === 'method') {
            kind = 'overrides';
          } else if ((target?.kind ?? extMeta?.kind) === 'class') {
            kind = 'extends';
          } else {
            kind = 'implements';
          }
          if (sym.kind !== 'method') {
            implementsTypePairs.push({ concreteScip: sym.scipId, ifaceScip: rel.symbol });
          }
        } else if (rel.isTypeDefinition) {
          kind = 'type_ref';
        }
        if (!kind) continue;

        if (kind === 'overrides') {
          const overrideKey = `${sym.id}\0${targetId}`;
          if (seenOverrides.has(overrideKey)) continue;
          seenOverrides.add(overrideKey);
        }

        insertEdge.run(
          kind,
          sym.id,
          sym.filePath,
          targetId,
          targetName,
          target ? null : rel.symbol,
          isExt,
          sym.selectionLine,
          sym.selectionCol,
          0,
        );
        edgeCount++;
        if (target && target.filePath !== sym.filePath) {
          addFileImport(sym.filePath, target.filePath, target.filePath, null, sym.selectionLine);
        }
      }
    }

    // 5b. Virtual dispatch: link concrete methods -> interface methods as `overrides`
    const methodsByType = new Map<string, IngestedSymbol[]>();
    for (const sym of symbolsByScip.values()) {
      if (sym.kind !== 'method') continue;
      const parentType = extractParentTypeSymbol(sym.scipId);
      if (!parentType) continue;
      const list = methodsByType.get(parentType) ?? [];
      list.push(sym);
      methodsByType.set(parentType, list);
    }
    for (const { concreteScip, ifaceScip } of implementsTypePairs) {
      const ifaceMethods = methodsByType.get(ifaceScip);
      const concreteMethods = methodsByType.get(concreteScip);
      if (!ifaceMethods || !concreteMethods) continue;
      const concreteByDesc = new Map<string, IngestedSymbol>();
      for (const m of concreteMethods) {
        const desc = extractMethodDescriptor(m.scipId);
        if (desc) concreteByDesc.set(desc, m);
      }
      for (const ifaceMethod of ifaceMethods) {
        const desc = extractMethodDescriptor(ifaceMethod.scipId);
        if (!desc) continue;
        const concrete = concreteByDesc.get(desc);
        if (!concrete) continue;
        const key = `${concrete.id}\0${ifaceMethod.id}`;
        if (seenOverrides.has(key)) continue;
        seenOverrides.add(key);
        insertEdge.run(
          'overrides',
          concrete.id,
          concrete.filePath,
          ifaceMethod.id,
          ifaceMethod.name,
          null,
          0,
          concrete.selectionLine,
          concrete.selectionCol,
          0,
        );
        edgeCount++;
      }
    }

    // 5c. Forward declarations (C/C++ headers) recorded as reference edges to canonical definition
    for (const fwd of forwardDecls) {
      const target = symbolsByScip.get(fwd.scipId);
      if (!target) continue;
      insertEdge.run(
        'reference',
        null,
        fwd.filePath,
        target.id,
        target.name,
        null,
        0,
        fwd.line,
        fwd.col,
        fwd.roles,
      );
      edgeCount++;
    }

    // 5d. Reference & Import occurrences across every document
    for (const { doc } of docs) {
      const spanIndex = new SymbolSpanIndex(spansByFile.get(doc.relativePath) ?? []);
      const seenOccEdges = new Set<string>();

      for (const occ of doc.occurrences) {
        if (!occ.symbol || occ.symbol.startsWith('local ')) continue;
        if ((occ.symbolRoles & SymbolRole.Definition) !== 0) continue;

        const line1 = (occ.range[0] ?? 0) + 1;
        const col1 = (occ.range[1] ?? 0) + 1;
        const isImport = (occ.symbolRoles & SymbolRole.Import) !== 0;

        const target = symbolsByScip.get(occ.symbol);
        const extMeta = target ? null : resolveExternalTargetInfo(occ.symbol);
        const targetId = target?.id ?? computeSymbolId(occ.symbol);
        const targetName = target?.name ?? extMeta!.name;
        const isExt = target ? 0 : 1;

        if (isImport) {
          if (target) {
            addFileImport(doc.relativePath, target.filePath, target.filePath, null, line1);
          } else {
            const pkg = extractScipPackage(occ.symbol);
            addFileImport(doc.relativePath, null, pkg ?? targetName, pkg, line1);
          }
        }

        const sourceId = isImport ? null : spanIndex.find(line1);
        if (sourceId === targetId) continue;

        const kind = classifyOccurrenceEdgeKind(occ.symbol, occ.syntaxKind, target?.kind ?? extMeta?.kind, isImport);
        const dedupeKey = `${kind}\0${sourceId ?? ''}\0${targetId}\0${line1}\0${col1}`;
        if (seenOccEdges.has(dedupeKey)) continue;
        seenOccEdges.add(dedupeKey);

        insertEdge.run(
          kind,
          sourceId,
          doc.relativePath,
          targetId,
          targetName,
          target ? null : occ.symbol,
          isExt,
          line1,
          col1,
          occ.symbolRoles,
        );
        edgeCount++;

        if (target && target.filePath !== doc.relativePath) {
          addFileImport(doc.relativePath, target.filePath, target.filePath, null, line1);
        }
      }
    }
  })();

  return {
    scipIndexedFiles: scipIndexedPaths.size,
    symbols: symbolsByScip.size,
    edges: edgeCount,
    imports: importCount,
  };
}

function parseDefinitionOccurrence(
  filePath: string,
  occ: { range: readonly number[]; enclosingRange: readonly number[]; symbolRoles: number },
): CanonicalDefinition {
  const line = occ.range[0] ?? 0;
  const character = occ.range[1] ?? 0;
  const endCharacter = occ.range.length >= 4 ? (occ.range[3] ?? character) : (occ.range[2] ?? character);

  let startLine = line;
  let startCharacter = character;
  let endLine = line;
  let endSpanCharacter = endCharacter;
  if (occ.enclosingRange.length >= 4) {
    startLine = occ.enclosingRange[0] ?? line;
    startCharacter = occ.enclosingRange[1] ?? character;
    endLine = occ.enclosingRange[2] ?? line;
    endSpanCharacter = occ.enclosingRange[3] ?? endCharacter;
  } else if (occ.enclosingRange.length === 3) {
    startLine = occ.enclosingRange[0] ?? line;
    startCharacter = occ.enclosingRange[1] ?? character;
    endLine = startLine;
    endSpanCharacter = occ.enclosingRange[2] ?? endCharacter;
  }

  return {
    filePath,
    line,
    character,
    endCharacter,
    startLine,
    startCharacter,
    endLine,
    endSpanCharacter,
    isForward: (occ.symbolRoles & SymbolRole.ForwardDefinition) !== 0,
    symbolRoles: occ.symbolRoles,
  };
}

function isBetterDefinition(candidate: CanonicalDefinition, current: CanonicalDefinition): boolean {
  if (candidate.isForward !== current.isForward) return !candidate.isForward;
  const pDiff = definitionPriority(candidate.filePath) - definitionPriority(current.filePath);
  if (pDiff !== 0) return pDiff < 0;
  if (candidate.filePath !== current.filePath) return candidate.filePath < current.filePath;
  if (candidate.line !== current.line) return candidate.line < current.line;
  return candidate.character < current.character;
}

function resolveParentSymbol(
  scipId: string,
  info: SymbolInformation | undefined,
  symbolsByScip: ReadonlyMap<string, IngestedSymbol>,
): IngestedSymbol | null {
  if (info?.enclosingSymbol) {
    const direct = symbolsByScip.get(info.enclosingSymbol);
    if (direct) return direct;
  }
  let parent = extractParentScipSymbol(scipId);
  while (parent) {
    const hit = symbolsByScip.get(parent);
    if (hit) return hit;
    parent = extractParentScipSymbol(parent);
  }
  return null;
}

function getDeclarationContext(source: string, startLine0: number, defLine0: number): string {
  const defLine = getLine(source, defLine0);
  if (defLine && defLine.trim()) return defLine;
  const startLine = getLine(source, startLine0);
  return startLine ?? '';
}

function getLine(source: string, line0: number): string | null {
  if (line0 < 0) return null;
  let cur = 0;
  let start = 0;
  while (cur < line0) {
    const nl = source.indexOf('\n', start);
    if (nl < 0) return null;
    start = nl + 1;
    cur++;
  }
  const end = source.indexOf('\n', start);
  const raw = end < 0 ? source.slice(start) : source.slice(start, end);
  return raw.endsWith('\r') ? raw.slice(0, -1) : raw;
}

/**
 * Hydrate SCIP typed range fields (`single_line_range` = 8, `multi_line_range` = 9,
 * `single_line_enclosing_range` = 10, `multi_line_enclosing_range` = 11) into
 * `occ.range` and `occ.enclosingRange` so indexers emitting the newer typed
 * encoding (e.g. `scip-go` >= 0.2.10) work transparently alongside legacy indexers.
 * Per the SCIP spec, typed ranges take precedence over deprecated repeated int32 fields.
 */
function hydrateTypedRanges(index: { documents: readonly ScipDocument[] }): void {
  for (const doc of index.documents) {
    for (const occ of doc.occurrences) {
      const unknown = occ.$unknown;
      if (!unknown || unknown.length === 0) continue;
      for (const field of unknown) {
        if (field.wireType !== WireType.LengthDelimited) continue;
        if (field.no === 8 || field.no === 10) {
          const decoded = decodeSingleLineRange(field.data);
          if (field.no === 8) occ.range = decoded;
          else occ.enclosingRange = decoded;
        } else if (field.no === 9 || field.no === 11) {
          const decoded = decodeMultiLineRange(field.data);
          if (field.no === 9) occ.range = decoded;
          else occ.enclosingRange = decoded;
        }
      }
    }
  }
}

function decodeSingleLineRange(raw: Uint8Array): number[] {
  const payload = new BinaryReader(raw).bytes();
  const r = new BinaryReader(payload);
  let line = 0;
  let startChar = 0;
  let endChar = 0;
  while (r.pos < r.len) {
    const [no, wt] = r.tag();
    if (wt === WireType.Varint) {
      const val = r.int32();
      if (no === 1) line = val;
      else if (no === 2) startChar = val;
      else if (no === 3) endChar = val;
    } else {
      r.skip(wt);
    }
  }
  return [line, startChar, endChar];
}

function decodeMultiLineRange(raw: Uint8Array): number[] {
  const payload = new BinaryReader(raw).bytes();
  const r = new BinaryReader(payload);
  let startLine = 0;
  let startChar = 0;
  let endLine = 0;
  let endChar = 0;
  while (r.pos < r.len) {
    const [no, wt] = r.tag();
    if (wt === WireType.Varint) {
      const val = r.int32();
      if (no === 1) startLine = val;
      else if (no === 2) startChar = val;
      else if (no === 3) endLine = val;
      else if (no === 4) endChar = val;
    } else {
      r.skip(wt);
    }
  }
  return [startLine, startChar, endLine, endChar];
}
