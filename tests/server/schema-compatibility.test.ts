import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CURRENT_LORE_SCHEMA_VERSION } from '../../src/db/schema-info.js';
import { openDb } from '../../src/db/schema.js';
import { openReadIndex } from '../../src/services/read-index.js';
import { createLoreMcpServer } from '../../src/server/server.js';
import { readIndexForTest } from '../helpers/read-index.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('MCP schema compatibility gate', () => {
  it('rejects a newer database before constructing a ready server', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lore-mcp-schema-'));
    tempDirs.push(directory);
    const dbPath = path.join(directory, 'newer.db');
    const raw = new Database(dbPath);
    raw.pragma(`user_version = ${CURRENT_LORE_SCHEMA_VERSION + 1}`);
    raw.close();

    expect(() => openReadIndex(dbPath)).toThrow(/cannot use this database.*newer than supported/u);
  });

  it('rejects an incompatible ReadIndex before registering tools', async () => {
    const db = openDb(':memory:');
    const compatible = readIndexForTest(db);
    try {
      const schema = compatible.health.schema();
      const read = { ...compatible, health: { ...compatible.health, schema: () => ({ ...schema, status: 'newer' as const }) } };
      await expect(createLoreMcpServer(read)).rejects.toThrow(/MCP server cannot use this database.*newer than supported/u);
    } finally { compatible.close(); db.close(); }
  });
});
