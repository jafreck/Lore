import type { Database } from '../db/read-only.js';
import { inspectLoreSchema } from '../db/schema-info.js';
import { validateIndex } from '../validation/index-health.js';
import { readFreshness, readRunReport } from '../validation/queries.js';
import type { IndexHealthReport, ValidateIndexOptions } from '../validation/types.js';
import type { Freshness, HealthService, RunReport } from './contracts.js';

export class SqliteHealthService implements HealthService {
  #db: Database.Database;

  constructor(db: Database.Database) { this.#db = db; }

  schema: HealthService['schema'] = () => inspectLoreSchema(this.#db);

  freshness(scope?: Parameters<HealthService['freshness']>[0]): Freshness {
    return {
      scope: scope?.branch === undefined ? { kind: 'database' } : { kind: 'branch', branch: scope.branch },
      ...readFreshness(this.#db, scope?.branch),
    };
  }

  validate(options: ValidateIndexOptions = {}): IndexHealthReport {
    return validateIndex(this.#db, options);
  }

  run(runId: string): RunReport | undefined {
    return readRunReport(this.#db, runId);
  }
}
