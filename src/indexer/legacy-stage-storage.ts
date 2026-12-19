import type Database from 'better-sqlite3';
import type { ProjectUnit } from '../discovery/units.js';
import type { FileKey, RepoPath } from '../services/contracts.js';
import { IndexWriter, type VirtualDispatchMapping } from './fact-writer.js';
import {
  planLspSupplementation, type BaselineSupplementationOptions, type BaselineSupplementationPlan,
} from './providers/lsp-planning.js';
import type { LspFileState } from './providers/lsp-state.js';

/** Legacy LSP planning adapter: SQL and numeric file IDs stay in storage. */
export function planBaselineLspSupplementation(
  db: Database.Database,
  branch: string,
  files: ReadonlyArray<{ path: string; language: string }>,
  scipSourcedFiles: ReadonlySet<string> | undefined,
  options: BaselineSupplementationOptions,
  fileToUnit?: ReadonlyMap<string, ProjectUnit>,
): BaselineSupplementationPlan {
  const states = new Map<string, LspFileState>();
  const rows = db.prepare(`SELECT f.id AS file_id, f.path, f.language, s.id AS symbol_id, s.kind, s.start_line, s.end_line
    FROM effective_files f LEFT JOIN effective_symbols s ON s.file_id = f.id
    WHERE f.branch = ? AND f.layer = 'baseline' ORDER BY f.path, s.id`).all(branch) as Array<{
      file_id: number; path: string; language: string; symbol_id: number | null; kind: string | null;
      start_line: number | null; end_line: number | null;
    }>;
  const ids = new Map<string, number>();
  for (const row of rows) {
    const key: FileKey = { branch, path: row.path as RepoPath };
    const state = states.get(row.path) ?? { key, language: row.language, symbols: [] };
    ids.set(row.path, row.file_id);
    if (row.symbol_id !== null) {
      (state.symbols as Array<LspFileState['symbols'][number]>).push({
        key: { kind: 'provider', provider: 'legacy', id: String(row.symbol_id), file: key },
        path: row.path, name: '', kind: row.kind ?? '', parentChain: [], signature: null,
        range: { startLine: row.start_line!, startCharacter: null, endLine: row.end_line!, endCharacter: null },
        selectionLine: null, selectionCharacter: null,
      });
    }
    states.set(row.path, state);
  }
  const plan = planLspSupplementation(files, states, scipSourcedFiles, options, fileToUnit);
  for (const file of [...plan.files, ...plan.skippedFiles]) file.fileId = ids.get(file.path);
  return plan;
}

/** Preserve the legacy standalone transaction; the numeric writer owns the SQL. */
export function materializeVirtualDispatchMappings(
  db: Database.Database,
  mappings: readonly VirtualDispatchMapping[],
  layer: string,
  generation: number,
): number {
  if (mappings.length === 0) return 0;
  return db.transaction(() => new IndexWriter(db, layer, generation).virtualDispatch(mappings))();
}
