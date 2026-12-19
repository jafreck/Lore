import { createGitIngestionService as createCanonicalGitIngestionService } from '../git/service.js';
import type { GitIngestionService } from './contracts.js';

/** Positional compatibility adapter over the canonical Git ingestion service. */
export function createGitIngestionAdapter(dbPath: string, rootDir: string): GitIngestionService {
  return createCanonicalGitIngestionService({ dbPath, rootDir });
}

export { createGitIngestionAdapter as createGitIngestionService };
