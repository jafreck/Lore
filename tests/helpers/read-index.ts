import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import type { Database } from '../../src/db/read-only.js';
import type { ReadIndex, ReadIndexOptions } from '../../src/services/contracts.js';
import { openReadIndex } from '../../src/services/read-index.js';

const directories: string[] = [];
const handles: ReadIndex[] = [];

afterAll(() => {
  for (const read of handles.splice(0)) read.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** Open a disk-backed read handle for a fixture, snapshotting in-memory databases. */
export function readIndexForTest(db: Database.Database, options?: ReadIndexOptions): ReadIndex {
  let path = db.name;
  if (path === ':memory:' || path === '') {
    const directory = mkdtempSync(join(process.cwd(), '.lore-read-test-'));
    directories.push(directory);
    path = join(directory, 'index.db');
    writeFileSync(path, db.serialize());
  }
  const read = openReadIndex(path, options);
  handles.push(read);
  return read;
}
