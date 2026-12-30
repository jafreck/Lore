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
import type { Database } from '../db/schema.js';
import { splitIdentifierTokens } from '../db/tokenize.js';
import { normalizeAllowedLanguages, resolveLanguage } from '../discovery/languages.js';
import { DEFAULT_MAX_FILE_BYTES, countLines, looksBinary } from '../discovery/walker.js';
import type { EdgeKind, SymbolKind } from '../types.js';
import { mergeScipDocumentsWithUnits, mergeSymbolInfo, type MergedScipDocument, type ParsedScipInput } from './documents.js';
import { SourcePositionConverter, needsPositionNormalization, normalizeDocumentPositions } from './positions.js';
import type { CollectedScipIndex } from './runner.js';
import {
  IndexSchema,
  SymbolRole,
  type Document as ScipDocument,
  type SymbolInformation,
} from './scip_pb.js';
import { SymbolSpanIndex, recoverBraceSpan, type SymbolSpan } from './spans.js';
import {
  ADA_BODY_RE,
  ADA_SPEC_RE,
  C_HEADER_RE,
  classifyOccurrenceEdgeKind,
  collectExplicitExports,
  computeSymbolId,
  extractMethodDescriptor,
  extractParentScipSymbol,
  extractParentTypeSymbol,
  extractScipPackage,
  extractSignatureFromDoc,
  extractSymbolName,
  findAdaPrivateSectionLine,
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
  kind: SymbolKind;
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

const C_SOURCE_RE = /\.(?:c|cc|cpp|cxx|c\+\+|m|mm)$/iu;

function definitionPriority(filePath: string): number {
  if (C_SOURCE_RE.test(filePath) || ADA_BODY_RE.test(filePath)) return 0; // prefer concrete implementation over header/spec
  if (C_HEADER_RE.test(filePath) || ADA_SPEC_RE.test(filePath)) return 2;
  return 1;
}

export interface IngestScipOptions {
  /** Return true when a repo-relative POSIX path is excluded by `.gitignore`, `--exclude`, or ignored dirs. */
  isExcluded?: (relPath: string) => boolean;
  /** Optional language filter list (matching `WalkOptions.languages`) for embedded SCIP documents. */
  languages?: readonly string[];
  /** Maximum byte length allowed for embedded SCIP document text. */
  maxFileBytes?: number;
}

/**
 * Decode all collected SCIP buffers and write symbols, edges, and imports
 * directly into `db` (which already contains `units` and `files`).
 */
export function ingestScipIndexes(
  db: Database.Database,
  canonicalRoot: string,
  collected: readonly CollectedScipIndex[],
  options: IngestScipOptions = {},
): IngestStats {
  if (collected.length === 0) {
    return { scipIndexedFiles: 0, symbols: 0, edges: 0, imports: 0 };
  }
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const isExcluded = options.isExcluded;
  const allowedLanguages = normalizeAllowedLanguages(options.languages);

  const symbolInfoMap = new Map<string, SymbolInformation>();
  const recordSymbolInfo = (sym: SymbolInformation): void => {
    if (!sym.symbol || sym.symbol.startsWith('local ')) return;
    const prev = symbolInfoMap.get(sym.symbol);
    symbolInfoMap.set(sym.symbol, prev ? mergeSymbolInfo(prev, sym) : sym);
  };

  // 1. Decode protobufs, collect externalSymbols, resolve SCIP typed ranges (fields 8-11),
  //    & merge documents, then release decoded Index and raw buffer references promptly.
  let mergedDocs: MergedScipDocument[];
  {
    const parsed: ParsedScipInput[] = collected.map((item) => {
      const index = fromBinary(IndexSchema, item.buffer);
      resolveTypedRanges(index);
      for (const ext of index.externalSymbols) {
        recordSymbolInfo(ext);
      }
      return {
        index,
        fallbackProjectRoot: item.fallbackProjectRoot,
        unitId: item.unitId,
      };
    });
    mergedDocs = mergeScipDocumentsWithUnits(parsed, canonicalRoot);
  }
  collected = [];
  if (mergedDocs.length === 0) {
    return { scipIndexedFiles: 0, symbols: 0, edges: 0, imports: 0 };
  }

  // 2. Prepare documents: match against SQLite `files` (only loading `source` when non-UTF-16
  //    position normalization is required, and only adding non-walked files when SCIP embeds
  //    document text so --exclude / .gitignore exclusions are honored). Never retain `source`
  //    or `SourcePositionConverter` across documents.
  const selectFileLanguage = db.prepare('SELECT language FROM files WHERE path = ?');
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
      const existingRow = selectFileLanguage.get(rawDoc.relativePath) as { language: string } | undefined;
      let language: string | null;
      let normalizedDoc = rawDoc;

      if (existingRow) {
        language = existingRow.language;
        markScipIndexed.run(rawDoc.relativePath);
        if (rawDoc.occurrences.length > 0 && needsPositionNormalization(rawDoc, language)) {
          const sourceRow = selectFileSource.get(rawDoc.relativePath) as { source: string } | undefined;
          if (sourceRow) {
            normalizedDoc = normalizeDocumentPositions(rawDoc, sourceRow.source, language);
          }
        }
      } else {
        // Respect walker exclusions (.gitignore / --exclude / ignored dirs): never insert empty ghost files
        // or excluded/oversized/binary embedded documents.
        if (!rawDoc.text || isExcluded?.(rawDoc.relativePath)) {
          continue;
        }
        language = resolveLanguage(rawDoc.language, rawDoc.relativePath, allowedLanguages);
        if (!language) continue;
        const source = rawDoc.text;
        const buf = Buffer.from(source, 'utf8');
        if (buf.byteLength > maxFileBytes || looksBinary(buf)) continue;
        const hash = crypto.createHash('sha256').update(buf).digest('hex');
        const lineCount = countLines(source);
        insertExtraFile.run(rawDoc.relativePath, language, unitId, hash, buf.byteLength, lineCount, source);
        if (rawDoc.occurrences.length > 0 && needsPositionNormalization(rawDoc, language)) {
          normalizedDoc = normalizeDocumentPositions(rawDoc, source, language);
        }
      }

      if (normalizedDoc.text) {
        normalizedDoc = { ...normalizedDoc, text: '' };
      }
      scipIndexedPaths.add(rawDoc.relativePath);
      docs.push({ doc: normalizedDoc, language });
    }
  })();
  mergedDocs.length = 0;

  // 3. Collect merged SymbolInformation and canonical definitions
  const canonicalDefs = new Map<string, CanonicalDefinition>();
  const forwardDecls: Array<{ scipId: string; filePath: string; line: number; col: number; roles: number }> = [];
  const adaSpecDeclsByFile = new Map<string, Array<{ scipId: string; line: number }>>();
  const isSpecOrForward = (d: CanonicalDefinition, other: CanonicalDefinition): boolean =>
    d.isForward || (ADA_SPEC_RE.test(d.filePath) && d.filePath !== other.filePath);

  for (const { doc } of docs) {
    for (const sym of doc.symbols) {
      recordSymbolInfo(sym);
    }

    const isAdaSpec = ADA_SPEC_RE.test(doc.relativePath);
    for (const occ of doc.occurrences) {
      if ((occ.symbolRoles & SymbolRole.Definition) === 0) continue;
      if (!occ.symbol || occ.symbol.startsWith('local ')) continue;
      const def = parseDefinitionOccurrence(doc.relativePath, occ);
      if (isAdaSpec) {
        let list = adaSpecDeclsByFile.get(doc.relativePath);
        if (!list) {
          list = [];
          adaSpecDeclsByFile.set(doc.relativePath, list);
        }
        list.push({ scipId: occ.symbol, line: def.line });
      }
      const prev = canonicalDefs.get(occ.symbol);
      if (!prev || isBetterDefinition(def, prev)) {
        if (prev && isSpecOrForward(prev, def)) {
          forwardDecls.push({
            scipId: occ.symbol,
            filePath: prev.filePath,
            line: prev.line + 1,
            col: prev.character + 1,
            roles: prev.symbolRoles,
          });
        }
        canonicalDefs.set(occ.symbol, def);
      } else if (isSpecOrForward(def, prev)) {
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

  // Classify public vs private Ada specification declarations before Pass 1
  const adaSpecVisibility = new Map<string, boolean>();
  for (const [specPath, entries] of adaSpecDeclsByFile) {
    const row = selectFileSource.get(specPath) as { source: string } | undefined;
    const privateLine = row ? findAdaPrivateSectionLine(row.source) : null;
    for (const { scipId, line } of entries) {
      const isPublic = privateLine === null || line < privateLine;
      if (isPublic || !adaSpecVisibility.has(scipId)) {
        adaSpecVisibility.set(scipId, isPublic);
      }
    }
  }
  adaSpecDeclsByFile.clear();

  // 4. Build canonical symbols in two passes so enclosingSymbol parents always
  //    resolve regardless of descriptor depth or lexicographical order, while
  //    loading each file's source from SQLite at most once in Pass 1.
  const languageByPath = new Map(docs.map((d) => [d.doc.relativePath, d.language]));
  const defsByFile = new Map<string, Array<{ scipId: string; def: CanonicalDefinition }>>();
  for (const [scipId, def] of canonicalDefs) {
    let list = defsByFile.get(def.filePath);
    if (!list) {
      list = [];
      defsByFile.set(def.filePath, list);
    }
    list.push({ scipId, def });
  }
  canonicalDefs.clear();

  const symbolsByScip = new Map<string, IngestedSymbol>();
  const moduleFileByScip = new Map<string, string>();
  const spansByFile = new Map<string, SymbolSpan[]>();
  const declLineByScip = new Map<string, string>();
  const explicitExportsByPath = new Map<string, ReadonlySet<string>>();

  // Pass 1 (per-file loop): construct and register all canonical symbols and their body spans,
  // sharing one SourcePositionConverter per file and dropping `source` immediately after each file.
  for (const [filePath, fileDefs] of defsByFile) {
    const language = languageByPath.get(filePath);
    if (!language) continue;

    let source: string | null = null;
    let fileLineCount = 0;
    let positions: SourcePositionConverter | null = null;
    let fileSpans: SymbolSpan[] | undefined;

    for (const { scipId, def } of fileDefs) {
      const info = symbolInfoMap.get(scipId);
      const sigDocText = info?.signatureDocumentation?.text?.trim() ?? '';
      const firstDoc = info?.documentation[0] ?? '';
      const kind = inferSymbolKind(scipId, (sigDocText || firstDoc).toLowerCase(), info?.kind ?? 0);
      if (kind === 'module') {
        moduleFileByScip.set(scipId, def.filePath);
        continue;
      }
      if (kind === 'parameter') continue;

      if (source === null) {
        const row = selectFileSource.get(filePath) as { source: string } | undefined;
        source = row?.source ?? '';
        fileLineCount = countLines(source);
        positions = new SourcePositionConverter(source);
      }

      // 0-byte / 0-line files cannot contain valid 1-based symbol spans.
      if (fileLineCount === 0) continue;

      const name = info?.displayName || extractSymbolName(scipId);
      const signature = sigDocText
        ? extractSignatureFromDoc(sigDocText)
        : extractSignatureFromDoc(firstDoc);
      const documentation = sigDocText
        ? (info?.documentation.join('\n').trim() || null)
        : (info?.documentation.slice(1).join('\n').trim() || null);

      const maxLine0 = fileLineCount - 1;
      const selLine0 = clampInt(def.line, 0, maxLine0);
      const selChar0 = Math.max(0, def.character);
      let startLine0 = clampInt(def.startLine, 0, selLine0);
      const startChar0 = startLine0 === def.startLine ? Math.max(0, def.startCharacter) : selChar0;
      let endLine0 = clampInt(def.endLine, selLine0, maxLine0);
      let endChar0 = endLine0 === def.endLine ? Math.max(0, def.endSpanCharacter) : selChar0;

      // Recover enclosing body span when SCIP indexer omitted enclosingRange
      if (endLine0 <= startLine0) {
        const recovered = recoverBraceSpan(source, language, kind, selLine0, selChar0, positions!);
        if (recovered && recovered.endLine > endLine0) {
          startLine0 = clampInt(recovered.startLine, 0, selLine0);
          endLine0 = clampInt(recovered.endLine, selLine0, maxLine0);
          endChar0 = Math.max(0, recovered.endCharacter);
        }
      }

      if (startLine0 === endLine0 && endChar0 < startChar0) {
        endChar0 = startChar0;
      }

      // Prefer the declaration line (selLine0) over enclosingRange start so decorators/attributes
      // or doc comments on startLine0 do not hide `export` / `pub` / `public`.
      declLineByScip.set(scipId, getDeclarationContext(positions!, startLine0, selLine0));

      const id = computeSymbolId(scipId);
      const sym: IngestedSymbol = {
        id,
        scipId,
        filePath: def.filePath,
        name,
        qualifiedName: name,
        kind,
        parentId: null,
        startLine: startLine0 + 1,
        startCol: startChar0 + 1,
        endLine: endLine0 + 1,
        endCol: Math.max(1, endChar0 + 1),
        selectionLine: selLine0 + 1,
        selectionCol: selChar0 + 1,
        signature,
        documentation,
        isExported: false,
      };
      symbolsByScip.set(scipId, sym);

      if (!fileSpans) {
        fileSpans = [];
        spansByFile.set(filePath, fileSpans);
      }
      fileSpans.push({ id, startLine: sym.startLine, endLine: sym.endLine });
    }

    if (source !== null) {
      explicitExportsByPath.set(filePath, collectExplicitExports(language, source));
    }
  }
  defsByFile.clear();

  // Preserve deterministic order by scipId across Pass 2 and Step 5 SQLite inserts
  const orderedSymbols = [...symbolsByScip.values()].sort((a, b) =>
    a.scipId < b.scipId ? -1 : a.scipId > b.scipId ? 1 : 0,
  );

  // Pass 2: resolve parent links, cycle-safe qualified names, and export visibility
  // using only the compact per-symbol declaration lines and explicit export sets.
  const emptyExports: ReadonlySet<string> = new Set();
  const parentByScip = new Map<string, IngestedSymbol | null>();
  for (const sym of orderedSymbols) {
    const info = symbolInfoMap.get(sym.scipId);
    const parentSym = resolveParentSymbol(sym.scipId, info, symbolsByScip);
    parentByScip.set(sym.scipId, parentSym);
    sym.parentId = parentSym?.id ?? null;
  }

  for (const sym of orderedSymbols) {
    const parts: string[] = [sym.name];
    const visited = new Set<string>([sym.scipId]);
    let cur = parentByScip.get(sym.scipId) ?? null;
    while (cur && !visited.has(cur.scipId)) {
      visited.add(cur.scipId);
      parts.push(cur.name);
      cur = parentByScip.get(cur.scipId) ?? null;
    }
    parts.reverse();
    sym.qualifiedName = parts.join('.');

    sym.isExported = inferIsExported({
      language: languageByPath.get(sym.filePath)!,
      name: sym.name,
      kind: sym.kind,
      hasParent: sym.parentId !== null,
      sourceLine: declLineByScip.get(sym.scipId) ?? '',
      signature: sym.signature,
      filePath: sym.filePath,
      explicitExports: explicitExportsByPath.get(sym.filePath) ?? emptyExports,
      scipId: sym.scipId,
      declaredInSpec: adaSpecVisibility.get(sym.scipId),
    });
  }
  declLineByScip.clear();
  explicitExportsByPath.clear();
  parentByScip.clear();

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
      line, col, roles
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertImport = db.prepare(`
    INSERT INTO file_imports (source_file, target_file, raw_specifier, external_package, line)
    VALUES (?, ?, ?, ?, ?)
  `);

  let edgeCount = 0;
  let importCount = 0;

  db.transaction(() => {
    for (const sym of orderedSymbols) {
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
    for (const sym of orderedSymbols) {
      const info = symbolInfoMap.get(sym.scipId);
      if (!info) continue;
      for (const rel of info.relationships) {
        if (!rel.symbol || rel.symbol.startsWith('local ') || rel.symbol === sym.scipId) continue;
        const target = symbolsByScip.get(rel.symbol);
        const extMeta = target ? null : resolveExternalTargetInfo(rel.symbol);
        const targetId = target?.id ?? computeSymbolId(rel.symbol);
        const targetName = target?.name ?? extMeta!.name;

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
    for (const sym of orderedSymbols) {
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
        fwd.line,
        fwd.col,
        fwd.roles,
      );
      edgeCount++;
    }

    // 5d. Reference & Import occurrences across every document
    const selectFileLineCount = db.prepare('SELECT line_count FROM files WHERE path = ?');
    for (const { doc } of docs) {
      const fileLineCount = (selectFileLineCount.get(doc.relativePath) as { line_count: number } | undefined)?.line_count ?? 0;
      if (fileLineCount === 0) continue;

      const spanIndex = new SymbolSpanIndex(spansByFile.get(doc.relativePath) ?? []);
      const seenOccEdges = new Set<string>();

      for (const occ of doc.occurrences) {
        if (!occ.symbol || occ.symbol.startsWith('local ')) continue;
        if ((occ.symbolRoles & SymbolRole.Definition) !== 0) continue;

        const line1 = clampInt((occ.range[0] ?? 0) + 1, 1, fileLineCount);
        const col1 = Math.max(1, (occ.range[1] ?? 0) + 1);
        const isImport = (occ.symbolRoles & SymbolRole.Import) !== 0;

        const target = symbolsByScip.get(occ.symbol);
        const targetModuleFile = target ? null : (moduleFileByScip.get(occ.symbol) ?? null);
        const extMeta = target ? null : resolveExternalTargetInfo(occ.symbol);
        const targetId = target?.id ?? computeSymbolId(occ.symbol);
        const targetName = target?.name ?? extMeta!.name;

        if (isImport) {
          if (target) {
            addFileImport(doc.relativePath, target.filePath, target.filePath, null, line1);
          } else if (targetModuleFile) {
            addFileImport(doc.relativePath, targetModuleFile, targetModuleFile, null, line1);
          } else {
            const pkg = extractScipPackage(occ.symbol);
            addFileImport(doc.relativePath, null, pkg ?? targetName, pkg, line1);
          }
        }

        const sourceId = isImport ? null : spanIndex.find(line1);
        const kind = classifyOccurrenceEdgeKind(occ.symbol, occ.syntaxKind, target?.kind ?? extMeta?.kind, isImport);
        if (sourceId === targetId) {
          const isDeclarationToken =
            target !== undefined &&
            doc.relativePath === target.filePath &&
            line1 === target.selectionLine &&
            col1 === target.selectionCol;
          if (kind !== 'call' || isDeclarationToken) continue;
        }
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

  // Ensure enclosingRange always contains the selection range (`startLine <= line <= endLine`).
  // Some indexers (e.g. scip-typescript on multi-line typed arrow exports) emit enclosingRange
  // starting on the RHS line after the declaration identifier.
  if (startLine > line || (startLine === line && startCharacter > character)) {
    startLine = line;
    startCharacter = character;
  }
  if (endLine < line || (endLine === line && endSpanCharacter < endCharacter)) {
    endLine = line;
    endSpanCharacter = endCharacter;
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
  if (info?.enclosingSymbol && info.enclosingSymbol !== scipId) {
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

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  const n = Math.trunc(value);
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

function getDeclarationContext(positions: SourcePositionConverter, startLine0: number, defLine0: number): string {
  const defLine = positions.lineText(defLine0);
  if (defLine && defLine.trim()) return defLine;
  const startLine = positions.lineText(startLine0);
  return startLine ?? '';
}

/**
 * Resolve SCIP typed range fields (`typedRange` / `typedEnclosingRange`,
 * proto fields 8-11) into `occ.range` and `occ.enclosingRange` so indexers
 * emitting typed ranges (e.g. `scip-go` >= 0.2.10) work transparently alongside
 * legacy indexers. Per the SCIP spec, typed ranges take precedence over the
 * deprecated repeated int32 fields.
 */
function resolveTypedRanges(index: { documents: readonly ScipDocument[] }): void {
  for (const doc of index.documents) {
    for (const occ of doc.occurrences) {
      if (occ.typedRange.case === 'singleLineRange') {
        const { line, startCharacter, endCharacter } = occ.typedRange.value;
        occ.range = [line, startCharacter, endCharacter];
      } else if (occ.typedRange.case === 'multiLineRange') {
        const { startLine, startCharacter, endLine, endCharacter } = occ.typedRange.value;
        occ.range = [startLine, startCharacter, endLine, endCharacter];
      }
      if (occ.typedEnclosingRange.case === 'singleLineEnclosingRange') {
        const { line, startCharacter, endCharacter } = occ.typedEnclosingRange.value;
        occ.enclosingRange = [line, startCharacter, endCharacter];
      } else if (occ.typedEnclosingRange.case === 'multiLineEnclosingRange') {
        const { startLine, startCharacter, endLine, endCharacter } = occ.typedEnclosingRange.value;
        occ.enclosingRange = [startLine, startCharacter, endLine, endCharacter];
      }
    }
  }
}
