/**
 * @module indexer/stages/scip-helpers/ingest
 *
 * SCIP language detection and virtual dispatch materialization.
 *
 * Ref classification uses SCIP `syntaxKind` plus descriptor suffixes from
 * `symbol-kinds.ts`.
 */

import type { Database } from '../../../db/schema.js';
import type { getLogger } from '../../../logger.js';
import type { SymbolInformation as ScipSymbolInformation } from '../../../scip/scip_pb.js';
import { IndexWriter } from '../../fact-writer.js';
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
  const { implementsPairs, mappings } = collectVirtualDispatchMappings(scipToLoreId, symbolInfoMap, symbolDefinitions);
  if (mappings.length === 0) return 0;

  // Step 4: Bulk insert using a temp table + INSERT ... SELECT
  const edgesInserted = db.transaction(() => new IndexWriter(db, layer, generation).virtualDispatch(mappings))();

  if (edgesInserted > 0) {
    log.indexing('scip-indexer: virtual dispatch edges materialized', {
      implementsPairs,
      methodMappings: mappings.length,
      edgesInserted,
    });
  }

  return edgesInserted;
}
