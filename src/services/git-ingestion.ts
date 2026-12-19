import { openDb } from '../db/schema.js';
import { ingestGitHistory } from '../git/history.js';
import { installGitHooks } from '../git/hooks.js';
import type { GitIngestionService } from './contracts.js';

/** Explicit writable Git operations; a read-only index never exposes this service. */
export function createGitIngestionService(dbPath: string, rootDir: string): GitIngestionService {
  return {
    async ingest(options) {
      const db = openDb(dbPath);
      try {
        await ingestGitHistory(db, rootDir, options);
      } finally {
        db.close();
      }
    },
    installHooks(options = {}) {
      return installGitHooks({
        ...options,
        repoRoot: options.repoRoot ?? rootDir,
        rootDir,
        dbPath,
      });
    },
  };
}
