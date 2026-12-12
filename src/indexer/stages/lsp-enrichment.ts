/**
 * @module indexer/stages/lsp-enrichment
 *
 * Pipeline stage: enrich symbols, symbol_refs, type_refs, and
 * symbol_relationships with LSP-derived metadata (definition_path,
 * definition_line, resolved_type_signature, etc.).
 *
 * ## Data written
 *
 * - `symbols.resolved_type_signature`, `resolved_return_type`,
 *   `definition_uri`, `definition_path`
 * - `symbol_refs.resolved_type_signature`, `resolved_return_type`,
 *   `definition_uri`, `definition_path`, `definition_line`, `definition_character`
 * - `type_refs.resolved_type_signature`, `definition_uri`,
 *   `definition_path`, `definition_line`, `definition_character`
 * - `symbol_relationships.definition_uri`, `definition_path`,
 *   `definition_line`, `definition_character`
 *
 * ## Data dependency
 *
 * **Must run before `ResolutionStage`.**  The resolution stage reads
 * `definition_path` / `definition_line` columns populated here to perform
 * LSP-based containment resolution.
 */

import * as fs from 'node:fs';
import type { PipelineContext, PipelineStage } from '../pipeline.js';
import type { Database } from '../../db/schema.js';
import { DEFAULT_LSP_MAX_CONCURRENT_SERVERS } from '../../lsp/config.js';
import { LspEnrichmentCoordinator, type LspClientFactory } from '../../lsp/enrichment.js';
import type { LspProjectUnitInfo, LspProjectUnitsContext } from './lsp-supplementation.js';

/** Number of files enriched concurrently per LSP request batch. */
const FILE_CONCURRENCY = 3;

interface EnrichmentServerGroup {
  groupKey: string;
  languages: Set<string>;
  representativeLanguage: string;
  unitRoot: string | undefined;
  unitKey: string | undefined;
  files: Array<{ path: string; language: string }>;
}

/**
 * Enriches indexed artefacts with LSP-derived metadata.
 *
 * Manages the lifecycle of an `LspEnrichmentCoordinator` per pipeline run.
 * The coordinator is started during `execute()` and disposed in `dispose()`.
 */
export class LspEnrichmentStage implements PipelineStage {
  readonly name = 'lsp-enrichment';

  private coordinator: LspEnrichmentCoordinator | null = null;

  constructor(
    private readonly clientFactory?: LspClientFactory,
    private readonly processEnv?: NodeJS.ProcessEnv,
  ) {}

  async execute(context: PipelineContext, _mode: 'build' | 'update'): Promise<void> {
    if (!context.lsp?.enabled || context.files.length === 0 || context.layer === 'overlay') {
      context.sourceCache.clear();
      return;
    }

    const fileToUnit = getProjectUnits(context)?.fileToUnit;

    // In baseline builds, SCIP is primary. LSP still enriches files in
    // languages that SCIP did not source or cover.
    const scipSourced = context.scipSourcedLanguages;
    const scipCovered = context.scipCoveredLanguages;
    const sourcedFiles = context.scipSourcedFiles;
    const nonScipFiles = context.files.filter((file) => {
      if (fileToUnit?.get(file.path)?.lspEnabled === false) return false;
      if (context.lspEnrichedFiles?.has(file.path)) return false;
      if (sourcedFiles) return !sourcedFiles.has(file.path);
      return !(scipSourced?.has(file.language) || scipCovered?.has(file.language));
    });
    if (nonScipFiles.length === 0) {
      context.sourceCache.clear();
      return;
    }

    const coordinator = this.clientFactory || this.processEnv
      ? new LspEnrichmentCoordinator(
          context.lsp,
          context.walkerConfig.rootDir,
          this.clientFactory,
          this.processEnv,
        )
      : new LspEnrichmentCoordinator(context.lsp, context.walkerConfig.rootDir);
    this.coordinator = coordinator;

    await preCacheFiles(nonScipFiles, context.sourceCache);

    const serverGroups = groupEnrichmentFiles(
      nonScipFiles,
      coordinator,
      context.walkerConfig.rootDir,
      fileToUnit,
    );
    const maxConcurrentServers = positiveInteger(
      context.lsp.maxConcurrentServers,
      DEFAULT_LSP_MAX_CONCURRENT_SERVERS,
      16,
    );

    await mapWithConcurrency(
      serverGroups,
      maxConcurrentServers,
      async (group) => {
        try {
          await coordinator.start(group.languages, group.unitRoot, group.unitKey);
          await enrichProjectRefs(
            context.db,
            context.branch,
            group.files,
            coordinator,
            context.sourceCache,
            group.unitRoot,
            group.unitKey,
          );
        } finally {
          if (typeof coordinator.disposeUnitServer === 'function') {
            await coordinator.disposeUnitServer(group.representativeLanguage, group.unitRoot);
          }
        }
      },
    );

    // sourceCache is no longer needed — release memory.
    context.sourceCache.clear();
  }

  async dispose(): Promise<void> {
    if (this.coordinator) {
      await this.coordinator.dispose();
      this.coordinator = null;
    }
  }
}

function getProjectUnits(
  context: PipelineContext & { projectUnits?: LspProjectUnitsContext },
): LspProjectUnitsContext | undefined {
  return context.projectUnits;
}

function groupEnrichmentFiles(
  files: ReadonlyArray<{ path: string; language: string }>,
  coordinator: LspEnrichmentCoordinator,
  rootDir: string,
  fileToUnit: ReadonlyMap<string, LspProjectUnitInfo> | undefined,
): EnrichmentServerGroup[] {
  const groups = new Map<string, EnrichmentServerGroup>();
  for (const file of files) {
    const unit = fileToUnit?.get(file.path);
    if (unit?.lspEnabled === false) continue;
    const unitRoot = unit?.absRootPath;
    const unitKey = unit?.id;
    const groupKey = typeof coordinator.getServerGroupKey === 'function'
      ? coordinator.getServerGroupKey(file.language, unitRoot)
      : `${file.language}\0${unitRoot ?? rootDir}`;
    let group = groups.get(groupKey);
    if (!group) {
      group = {
        groupKey,
        languages: new Set([file.language]),
        representativeLanguage: file.language,
        unitRoot,
        unitKey,
        files: [],
      };
      groups.set(groupKey, group);
    } else {
      group.languages.add(file.language);
      if (!group.unitKey && unitKey) group.unitKey = unitKey;
    }
    group.files.push(file);
  }
  return [...groups.values()];
}

async function mapWithConcurrency<T, R>(
  values: readonly T[],
  requestedConcurrency: number,
  mapper: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (values.length === 0) return [];
  const concurrency = Math.max(1, Math.min(Math.floor(requestedConcurrency), values.length));
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= values.length) return;
      results[index] = await mapper(values[index]!, index);
    }
  });
  await Promise.all(workers);
  return results;
}

function positiveInteger(
  value: number | undefined,
  fallback: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) return fallback;
  return Math.min(Math.floor(value), maximum);
}

// ─── Cache pre-population ──────────────────────────────────────────────────────

/**
 * Pre-populate `sourceCache` for any files not already cached, using async
 * I/O batched in groups of 50 to avoid blocking the event loop.
 */
async function preCacheFiles(
  files: Array<{ path: string; language: string }>,
  sourceCache: Map<string, string> | undefined,
): Promise<void> {
  if (!sourceCache) return;
  const uncachedFiles = files.filter(f => !sourceCache.has(f.path));
  if (uncachedFiles.length === 0) return;
  const BATCH_SIZE = 50;
  for (let i = 0; i < uncachedFiles.length; i += BATCH_SIZE) {
    const batch = uncachedFiles.slice(i, i + BATCH_SIZE);
    const results = await Promise.allSettled(
      batch.map(async (f) => {
        const content = await fs.promises.readFile(f.path, 'utf8');
        return { path: f.path, content };
      }),
    );
    for (const r of results) {
      if (r.status === 'fulfilled') {
        sourceCache.set(r.value.path, r.value.content);
      }
    }
  }
}

// ─── Enrichment logic ─────────────────────────────────────────────────────────────────

/**
 * Enrich symbols, call refs, type refs, and relationships for every file in
 * the context with LSP-derived metadata.
 */
export async function enrichProjectRefs(
  db: Database.Database,
  branch: string,
  files: Array<{ path: string; language: string }>,
  coordinator: LspEnrichmentCoordinator,
  sourceCache?: Map<string, string>,
  unitRoot?: string,
  unitKey?: string,
): Promise<void> {

  const selectSymbols = db.prepare(
    `SELECT s.id, s.name, s.signature,
            COALESCE(s.selection_line, s.start_line) AS query_line,
            COALESCE(s.selection_character, s.start_character, 0) AS query_character
    FROM effective_symbols s
    JOIN effective_files f ON f.id = s.file_id
     WHERE f.path = ? AND f.branch = ?
     ORDER BY s.id`,
  );
  const selectCallRefs = db.prepare(
    `SELECT sr.id, sr.call_line, sr.call_character
    FROM effective_symbol_refs sr
    JOIN effective_symbols s ON s.id = sr.caller_id
    JOIN effective_files f ON f.id = s.file_id
     WHERE f.path = ? AND f.branch = ?
     ORDER BY sr.id`,
  );
  const selectTypeRefs = db.prepare(
    `SELECT tr.id, tr.ref_line, tr.ref_character
    FROM effective_type_refs tr
    JOIN effective_files f ON f.id = tr.file_id
     WHERE f.path = ? AND f.branch = ?
     ORDER BY tr.id`,
  );
  const selectRelationships = db.prepare(
    `SELECT sr.id, sr.line, sr.character
    FROM effective_symbol_relationships sr
    JOIN effective_files f ON f.id = sr.file_id
     WHERE f.path = ? AND f.branch = ? AND sr.line IS NOT NULL
     ORDER BY sr.id`,
  );
  const updateSymbol = db.prepare(
    `UPDATE symbols
     SET resolved_type_signature = ?, resolved_return_type = ?, definition_uri = ?, definition_path = ?
     WHERE id = ?`,
  );
  const updateCallRef = db.prepare(
    `UPDATE symbol_refs
     SET resolved_type_signature = ?, resolved_return_type = ?, definition_uri = ?, definition_path = ?, definition_line = ?, definition_character = ?
     WHERE id = ?`,
  );
  const updateTypeRef = db.prepare(
    `UPDATE type_refs
     SET resolved_type_signature = ?, definition_uri = ?, definition_path = ?, definition_line = ?, definition_character = ?
     WHERE id = ?`,
  );
  const updateRelationship = db.prepare(
    `UPDATE symbol_relationships
     SET definition_uri = ?, definition_path = ?, definition_line = ?, definition_character = ?
     WHERE id = ?`,
  );

  interface TaggedTarget {
    table: 'symbol' | 'callRef' | 'typeRef' | 'relationship';
    rowId: number;
    line: number;
    character: number;
    name?: string;
    signature?: string | null;
  }

  const runInTransaction = db.transaction((updates: Array<() => void>) => {
    for (const fn of updates) fn();
  });

  async function processFile(file: { path: string; language: string }): Promise<Array<() => void>> {
    if (!file || !fs.existsSync(file.path)) return [];
    let source: string;
    const cached = sourceCache?.get(file.path);
    if (cached !== undefined) {
      source = cached;
    } else {
      try {
        source = fs.readFileSync(file.path, 'utf8');
      } catch {
        return [];
      }
    }

    const tagged: TaggedTarget[] = [];

    const symbols = selectSymbols.all(file.path, branch) as Array<{
      id: number;
      name: string;
      signature: string | null;
      query_line: number;
      query_character: number;
    }>;
    for (const s of symbols) {
      tagged.push({
        table: 'symbol',
        rowId: s.id,
        line: s.query_line,
        character: s.query_character,
        name: s.name,
        signature: s.signature,
      });
    }

    const callRefs = selectCallRefs.all(file.path, branch) as Array<{
      id: number;
      call_line: number;
      call_character: number | null;
    }>;
    for (const cr of callRefs) {
      tagged.push({ table: 'callRef', rowId: cr.id, line: cr.call_line, character: cr.call_character ?? 0 });
    }

    const typeRefs = selectTypeRefs.all(file.path, branch) as Array<{
      id: number;
      ref_line: number;
      ref_character: number | null;
    }>;
    for (const tr of typeRefs) {
      tagged.push({ table: 'typeRef', rowId: tr.id, line: tr.ref_line, character: tr.ref_character ?? 0 });
    }

    const relationships = selectRelationships.all(file.path, branch) as Array<{
      id: number;
      line: number;
      character: number | null;
    }>;
    for (const r of relationships) {
      tagged.push({ table: 'relationship', rowId: r.id, line: r.line, character: r.character ?? 0 });
    }

    if (tagged.length === 0) return [];

    const metadata = await coordinator.enrich({
      filePath: file.path,
      language: file.language,
      source,
      targets: tagged.map(t => ({ line: t.line, character: t.character })),
      ...(unitRoot !== undefined && { unitRoot }),
      ...(unitKey !== undefined && { unitKey }),
    });

    const updates: Array<() => void> = [];
    for (let i = 0; i < tagged.length; i++) {
      const tag = tagged[i]!;
      const m = metadata[i];
      if (!m) continue;
      switch (tag.table) {
        case 'symbol':
          updates.push(() => {
            updateSymbol.run(
              m.resolvedTypeSignature,
              m.resolvedReturnType,
              m.definitionUri,
              m.definitionPath,
              tag.rowId,
            );
          });
          break;
        case 'callRef':
          updates.push(() => {
            updateCallRef.run(
              m.resolvedTypeSignature,
              m.resolvedReturnType,
              m.definitionUri,
              m.definitionPath,
              m.definitionLine,
              m.definitionCharacter,
              tag.rowId,
            );
          });
          break;
        case 'typeRef':
          updates.push(() => {
            updateTypeRef.run(
              m.resolvedTypeSignature,
              m.definitionUri,
              m.definitionPath,
              m.definitionLine,
              m.definitionCharacter,
              tag.rowId,
            );
          });
          break;
        case 'relationship':
          updates.push(() => {
            updateRelationship.run(
              m.definitionUri,
              m.definitionPath,
              m.definitionLine,
              m.definitionCharacter,
              tag.rowId,
            );
          });
          break;
      }
    }
    return updates;
  }

  for (let i = 0; i < files.length; i += FILE_CONCURRENCY) {
    const batch = files.slice(i, i + FILE_CONCURRENCY);
    const batchResults = await Promise.all(batch.map(file => processFile(file)));
    const allUpdates = batchResults.flat();
    if (allUpdates.length > 0) runInTransaction(allUpdates);
  }
}
