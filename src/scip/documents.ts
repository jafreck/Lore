/**
 * @module scip/documents
 *
 * Rebase SCIP documents from per-index `metadata.projectRoot` to canonical
 * repo-relative POSIX paths and deterministically merge duplicate documents
 * (e.g. shared headers or overlapping monorepo SCIP indexes).
 */

import * as fs from 'node:fs';
import { basename, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPathInside, toPosixRelative } from '../discovery/walker.js';
import type {
  Document as ScipDocument,
  Index as ScipIndex,
  Occurrence,
  Relationship,
  SymbolInformation,
} from './scip_pb.js';

export interface ParsedScipInput {
  index: ScipIndex;
  fallbackProjectRoot: string;
  unitId?: string;
}

export interface MergedScipDocument {
  doc: ScipDocument;
  unitId: string | null;
}

/**
 * Resolve every document across `inputs` to a canonical repo-relative POSIX
 * path inside `canonicalRoot`, dropping out-of-root documents, merging
 * duplicates deterministically, and returning the originating `unitId` (if any)
 * for each canonical document.
 */
export function mergeScipDocumentsWithUnits(
  inputs: readonly ParsedScipInput[],
  canonicalRoot: string,
): MergedScipDocument[] {
  const grouped = new Map<string, { docs: ScipDocument[]; unitId: string | null }>();

  for (const { index, fallbackProjectRoot, unitId } of inputs) {
    const projectRoot = resolveProjectRoot(index.metadata?.projectRoot ?? '', canonicalRoot, fallbackProjectRoot);
    for (const doc of index.documents) {
      const normalized = rebaseDocument(doc, projectRoot, canonicalRoot);
      if (!normalized) continue;
      let entry = grouped.get(normalized.relativePath);
      if (!entry) {
        entry = { docs: [], unitId: unitId ?? null };
        grouped.set(normalized.relativePath, entry);
      } else if (!entry.unitId && unitId) {
        entry.unitId = unitId;
      }
      entry.docs.push(normalized);
    }
  }

  const paths = [...grouped.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return paths.map((relPath) => {
    const entry = grouped.get(relPath)!;
    return {
      doc: entry.docs.length === 1 ? entry.docs[0]! : unionDocuments(entry.docs),
      unitId: entry.unitId,
    };
  });
}

function rebaseDocument(
  doc: ScipDocument,
  projectRoot: string,
  canonicalRoot: string,
): ScipDocument | null {
  const portable = doc.relativePath.replace(/\\/gu, '/').replace(/^(?:\.\/)+/u, '').replace(/\/+/gu, '/');
  const parts = portable.split('/');
  if (!portable || isAbsolute(portable) || parts.some((p) => !p || p === '.' || p === '..')) {
    return null;
  }
  const lexical = resolve(projectRoot, ...parts);
  if (!isPathInside(projectRoot, lexical)) return null;
  const canonical = safeRealpath(lexical);
  if (!isPathInside(canonicalRoot, canonical)) return null;

  const relPath = toPosixRelative(canonicalRoot, canonical);
  if (!relPath) return null;
  return relPath === doc.relativePath ? doc : { ...doc, relativePath: relPath };
}

function resolveProjectRoot(
  metadataRoot: string,
  canonicalRoot: string,
  fallbackProjectRoot: string,
): string {
  const fallback = safeRealpath(fallbackProjectRoot);
  const safeFallback = isPathInside(canonicalRoot, fallback) ? fallback : canonicalRoot;
  if (!metadataRoot) return safeFallback;

  const decoded = decodeProjectRoot(metadataRoot);
  if (!decoded) return safeFallback;
  const absMeta = safeRealpath(isAbsolute(decoded) ? decoded : resolve(safeFallback, decoded));
  if (isPathInside(canonicalRoot, absMeta)) return absMeta;

  // Handle relocated precomputed SCIP indexes (including cross-OS POSIX <-> Windows paths)
  // by rebasing on workspace basename.
  const wsName = basename(canonicalRoot);
  const components = decoded.split(/[\\/]+/u).filter(Boolean);
  const anchor = components.lastIndexOf(wsName);
  if (anchor >= 0) {
    const suffix = components.slice(anchor + 1);
    const rebased = safeRealpath(resolve(canonicalRoot, ...suffix));
    if (isPathInside(canonicalRoot, rebased)) return rebased;
  }
  const leaf = components[components.length - 1];
  if (leaf) {
    const child = resolve(canonicalRoot, leaf);
    if (fs.existsSync(child)) return safeRealpath(child);
  }
  return safeFallback;
}

function decodeProjectRoot(raw: string): string | null {
  if (!raw.trim()) return null;
  if (raw.startsWith('file://')) {
    try {
      return fileURLToPath(raw);
    } catch {
      // Cross-OS file:// URI (e.g. macOS/Linux file:///tmp/... decoded on Windows):
      // preserve decoded pathname so basename rebasing still recovers subdirectory suffixes.
      try {
        return decodeURIComponent(new URL(raw).pathname) || null;
      } catch {
        return null;
      }
    }
  }
  return raw;
}

function unionDocuments(docs: readonly ScipDocument[]): ScipDocument {
  const first = docs[0]!;
  const symbolMap = new Map<string, SymbolInformation>();
  const occMap = new Map<string, Occurrence>();
  let language = first.language;
  let text = first.text;

  for (const doc of docs) {
    if (!language && doc.language) language = doc.language;
    if (!text && doc.text) text = doc.text;

    for (const sym of doc.symbols) {
      if (!sym.symbol) continue;
      const existing = symbolMap.get(sym.symbol);
      if (!existing) {
        symbolMap.set(sym.symbol, sym);
      } else {
        symbolMap.set(sym.symbol, mergeSymbolInfo(existing, sym));
      }
    }

    for (const occ of doc.occurrences) {
      const key = `${occ.symbol}\0${occ.range.join(',')}\0${occ.symbolRoles}`;
      const existing = occMap.get(key);
      if (!existing || (occ.enclosingRange.length > existing.enclosingRange.length)) {
        occMap.set(key, occ);
      }
    }
  }

  return {
    ...first,
    language,
    text,
    symbols: [...symbolMap.values()],
    occurrences: [...occMap.values()],
  };
}

export function mergeSymbolInfo(a: SymbolInformation, b: SymbolInformation): SymbolInformation {
  const relMap = new Map<string, Relationship>();
  for (const rel of [...a.relationships, ...b.relationships]) {
    if (!rel.symbol) continue;
    const prev = relMap.get(rel.symbol);
    relMap.set(rel.symbol, prev ? {
      ...prev,
      isReference: prev.isReference || rel.isReference,
      isImplementation: prev.isImplementation || rel.isImplementation,
      isTypeDefinition: prev.isTypeDefinition || rel.isTypeDefinition,
      isDefinition: prev.isDefinition || rel.isDefinition,
    } : rel);
  }
  return {
    ...a,
    displayName: a.displayName || b.displayName,
    kind: a.kind || b.kind,
    enclosingSymbol: a.enclosingSymbol || b.enclosingSymbol,
    documentation: a.documentation.length >= b.documentation.length ? a.documentation : b.documentation,
    signatureDocumentation: a.signatureDocumentation?.text ? a.signatureDocumentation : b.signatureDocumentation,
    relationships: [...relMap.values()],
  };
}

function safeRealpath(p: string): string {
  try { return fs.realpathSync(p); } catch { return resolve(p); }
}
