import type { Database } from '../db/read-only.js';
import type { EmbeddingProvider } from '../embeddings/embedder.js';
import type { QueryEmbedding } from '../embeddings/query-cache.js';
import { getBlame } from '../queries/blame.js';
import { getHistoryWithEmbedding } from '../queries/history.js';
import type { BlameArgs } from '../queries/types.js';
import type { BlameHistoryResult, BlameOwnershipResult, BlameResult } from '../queries/blame.js';
import type { GitService } from './contracts.js';

export class SqliteGitService implements GitService {
  #db: Database.Database;

  constructor(
    db: Database.Database,
    private readonly embedder: EmbeddingProvider | undefined,
    private readonly embed: QueryEmbedding,
    private readonly checkoutRoot?: string,
  ) { this.#db = db; }

  history: GitService['history'] = (args) => getHistoryWithEmbedding(this.#db, args, this.embedder, this.embed);

  blame(args: BlameArgs & { mode: 'history' }): Promise<BlameHistoryResult>;
  blame(args: BlameArgs & { mode: 'ownership' }): Promise<BlameOwnershipResult>;
  blame(args: BlameArgs & { mode?: 'blame' }): Promise<BlameResult>;
  blame(args: BlameArgs): Promise<BlameResult | BlameHistoryResult | BlameOwnershipResult>;
  async blame(args: BlameArgs): Promise<BlameResult | BlameHistoryResult | BlameOwnershipResult> {
    const result = await getBlame(this.#db, args, { checkoutRoot: this.checkoutRoot });
    if (args.mode === 'history' && 'mode' in result && result.mode === 'history') return result;
    if (args.mode === 'ownership' && 'mode' in result && result.mode === 'ownership') return result;
    if ((!args.mode || args.mode === 'blame') && !('mode' in result)) return result;
    throw new Error(`Unexpected Git blame result for mode ${args.mode ?? 'blame'}`);
  }
}
