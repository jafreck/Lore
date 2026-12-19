/**
 * @module indexer/stages/scip-helpers/ingest
 *
 * SCIP language detection and virtual dispatch materialization.
 *
 * Ref classification uses SCIP `syntaxKind` plus descriptor suffixes from
 * `symbol-kinds.ts`.
 */

import type Database from 'better-sqlite3';
import type { getLogger } from '../../../logger.js';
import type { SymbolInformation as ScipSymbolInformation } from '../../../scip/scip_pb.js';
import { materializeVirtualDispatchMappings } from '../../legacy-stage-storage.js';
import { collectVirtualDispatchMappings } from './dispatch.js';

// ─── SCIP language detection ────────────────────────────────────────────────

export { inferLoreLanguage } from './language.js';

// ─── Virtual dispatch materialization ─────────────────────────────────────────

/**
 * Materialize virtual dispatch edges in `symbol_refs`.
 *
 * For each `implements` relationship between types (concrete → interface),
 * matches methods by name and inserts `virtual_dispatch` call edges so
 * that callers of interface methods are also recorded as callers of the
 * corresponding concrete implementations.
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
  const { implementsPairs, mappings } = collectVirtualDispatchMappings(scipToLoreId, symbolInfoMap, symbolDefinitions);
  if (mappings.length === 0) return 0;

  const edgesInserted = materializeVirtualDispatchMappings(db, mappings, layer, generation);

  if (edgesInserted > 0) {
    log.indexing('scip-indexer: virtual dispatch edges materialized', {
      implementsPairs,
      methodMappings: mappings.length,
      edgesInserted,
    });
  }

  return edgesInserted;
}
