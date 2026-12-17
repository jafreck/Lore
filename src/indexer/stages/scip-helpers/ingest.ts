/**
 * @module indexer/stages/scip-helpers/ingest
 *
 * SCIP language detection and virtual dispatch materialization.
 *
 * Ref classification uses SCIP `syntaxKind` plus descriptor suffixes from
 * `symbol-kinds.ts`.
 */

import { pathToFileURL } from 'node:url';
import type { Database } from '../../../db/schema.js';
import type { getLogger } from '../../../logger.js';
import {
  detectLanguageForPath,
  type CFamilyLanguageEvidence,
} from '../../../discovery/walker.js';
import type { SymbolInformation as ScipSymbolInformation } from '../../../scip/scip_pb.js';
import { IndexWriter } from '../../fact-writer.js';
import {
  extractNameFromScipSymbol,
  extractParentTypeSymbol,
  extractMethodDescriptor,
} from './symbol-kinds.js';

// ─── SCIP language detection ────────────────────────────────────────────────

const SCIP_LANG_MAP: Record<string, string> = {
  typescript: 'typescript',
  typescriptreact: 'typescript',
  javascript: 'javascript',
  javascriptreact: 'javascript',
  python: 'python',
  java: 'java',
  scala: 'scala',
  kotlin: 'kotlin',
  rust: 'rust',
  c: 'c',
  'c++': 'cpp',
  cpp: 'cpp',
  'c#': 'csharp',
  csharp: 'csharp',
  visualbasic: 'csharp',
  ruby: 'ruby',
  php: 'php',
  go: 'go',
  dart: 'dart',
};

/**
 * Determine the Lore language for a SCIP document.
 *
 * Many SCIP indexers (including scip-typescript) leave the `language` field
 * blank.  When that happens, infer from the file extension.
 */
export function inferLoreLanguage(
  scipLanguage: string,
  relativePath: string,
  cFamilyEvidence?: CFamilyLanguageEvidence,
): string | null {
  if (scipLanguage) {
    const mapped = SCIP_LANG_MAP[scipLanguage.toLowerCase()];
    if (mapped === 'c' || mapped === 'cpp') {
      // `.c`, `.cc`, `.cpp`, `.hpp`, etc. are authoritative. Plain `.h` is
      // ambiguous and uses SCIP plus nearest project evidence instead.
      return detectLanguageForPath(relativePath, undefined, {
        scipLanguage: mapped,
        cFamilyEvidence,
      }) ?? mapped;
    }
    if (mapped) return mapped;
  }

  return detectLanguageForPath(relativePath, undefined, { cFamilyEvidence }) ?? null;
}

// ─── Virtual dispatch materialization ─────────────────────────────────────────

/**
 * Materialize virtual dispatch edges in `symbol_refs`.
 *
 * For each `implements` relationship between types (concrete → interface),
 * matches methods by name and inserts `virtual_dispatch` call edges so
 * that callers of interface methods are also recorded as callers of the
 * corresponding concrete implementations.
 *
 * Uses a bulk SQL approach: builds a temp table of (interface_method_id →
 * concrete_method_id) mappings, then does a single INSERT ... SELECT to
 * copy all caller edges at once.
 *
 * Returns the number of edges inserted.
 */
export function materializeVirtualDispatch(
  db: Database.Database,
  scipToLoreId: Map<string, number>,
  symbolInfoMap: Map<string, ScipSymbolInformation>,
  symbolDefinitions: Map<string, { filePath: string; line: number; character: number }>,
  layer: string,
  generation: number,
  log: ReturnType<typeof getLogger>,
): number {
  // Step 1: Build a map from type SCIP symbol → method SCIP symbols
  const typeToMethods = new Map<string, string[]>();
  for (const scipSymbol of scipToLoreId.keys()) {
    // Only methods (symbols ending with `().` that live inside a type `#`)
    if (!/\(\+?\d*\)\.$/.test(scipSymbol)) continue;
    const parentType = extractParentTypeSymbol(scipSymbol);
    if (!parentType) continue;
    let methods = typeToMethods.get(parentType);
    if (!methods) { methods = []; typeToMethods.set(parentType, methods); }
    methods.push(scipSymbol);
  }

  // Step 2: Collect implements relationships from SCIP SymbolInformation
  const implementsPairs: Array<{ concreteTypeScip: string; interfaceTypeScip: string }> = [];
  for (const [scipSymbol, info] of symbolInfoMap) {
    for (const rel of info.relationships) {
      if (rel.isImplementation && rel.symbol) {
        implementsPairs.push({ concreteTypeScip: scipSymbol, interfaceTypeScip: rel.symbol });
      }
    }
  }

  if (implementsPairs.length === 0) return 0;

  // Step 3: Build the method mapping in-memory
  type MethodMapping = {
    interfaceMethodId: number;
    concreteMethodId: number;
    concreteName: string;
    concreteDefUri: string | null;
    concreteDefPath: string | null;
    concreteDefLine: number | null;
    concreteDefChar: number | null;
  };
  const mappings: MethodMapping[] = [];

  for (const { concreteTypeScip, interfaceTypeScip } of implementsPairs) {
    const interfaceMethods = typeToMethods.get(interfaceTypeScip);
    const concreteMethods = typeToMethods.get(concreteTypeScip);
    if (!interfaceMethods || !concreteMethods) continue;

    const concreteByDescriptor = new Map<string, string>();
    for (const cm of concreteMethods) {
      const desc = extractMethodDescriptor(cm);
      if (desc) concreteByDescriptor.set(desc, cm);
    }

    for (const im of interfaceMethods) {
      const desc = extractMethodDescriptor(im);
      if (!desc) continue;
      const concreteScip = concreteByDescriptor.get(desc);
      if (!concreteScip) continue;

      const interfaceMethodId = scipToLoreId.get(im);
      const concreteMethodId = scipToLoreId.get(concreteScip);
      if (!interfaceMethodId || !concreteMethodId) continue;

      const concreteName = extractNameFromScipSymbol(concreteScip);
      const concreteDef = symbolDefinitions.get(concreteScip);

      mappings.push({
        interfaceMethodId,
        concreteMethodId,
        concreteName,
        concreteDefUri: concreteDef ? pathToFileURL(concreteDef.filePath).toString() : null,
        concreteDefPath: concreteDef?.filePath ?? null,
        concreteDefLine: concreteDef?.line ?? null,
        concreteDefChar: concreteDef?.character ?? null,
      });
    }
  }

  if (mappings.length === 0) return 0;

  // Step 4: Bulk insert using a temp table + INSERT ... SELECT
  const edgesInserted = db.transaction(() => new IndexWriter(db, layer, generation).virtualDispatch(mappings))();

  if (edgesInserted > 0) {
    log.indexing('scip-indexer: virtual dispatch edges materialized', {
      implementsPairs: implementsPairs.length,
      methodMappings: mappings.length,
      edgesInserted,
    });
  }

  return edgesInserted;
}
