import type { Database } from '../db/read-only.js';
import { getArchitecture } from '../queries/architecture.js';
import { getCohesion } from '../queries/cohesion.js';
import { getMetrics } from '../queries/metrics.js';
import { getStructure } from '../queries/structure.js';
import type { ArchitectureService } from './contracts.js';

export class SqliteArchitectureService implements ArchitectureService {
  #db: Database.Database;

  constructor(db: Database.Database) { this.#db = db; }

  analyze: ArchitectureService['analyze'] = (args = {}) => getArchitecture(this.#db, args);
  cohesion: ArchitectureService['cohesion'] = (args = {}) => getCohesion(this.#db, args);
  structure: ArchitectureService['structure'] = (args) => getStructure(this.#db, args);
  metrics: ArchitectureService['metrics'] = (args = {}) => getMetrics(this.#db, args);
}
