import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openDb } from '../../src/db/schema.js';
import { createGitIngestionService } from '../../src/services/git-ingestion.js';

it('ingests Git explicitly and installs hooks without inheriting execution grants', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lore-service-git-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    writeFileSync(join(root, 'source.ts'), 'export const x = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial'], { cwd: root });
    const dbPath = join(root, 'lore.db');
    const service = createGitIngestionService(dbPath, root);
    expect(existsSync(dbPath)).toBe(false);
    await service.ingest();
    const db = openDb(dbPath);
    try {
      expect(db.prepare('SELECT COUNT(*) AS count FROM commits').get()).toEqual({ count: 1 });
    } finally { db.close(); }
    const result = service.installHooks({ loreCommand: ['lore'] });
    expect(result.installed).toHaveLength(4);
    expect(existsSync(join(root, '.git', 'hooks', 'post-commit'))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
