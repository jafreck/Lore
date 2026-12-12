import {
  buildDependentEffectiveViewsSql,
  EFFECTIVE_VIEW_NAMES,
  type Database,
} from '../db/schema.js';

/**
 * Shadow the persistent effective views on one connection with a hidden
 * baseline generation. SQLite resolves TEMP objects before main-schema
 * objects, so pipeline SQL sees the candidate while every other connection
 * continues to see the currently promoted generation.
 */
export function installStagingEffectiveViews(
  db: Database.Database,
  branch: string,
  generation: number,
): void {
  dropStagingEffectiveViews(db);
  const quotedBranch = db.prepare('SELECT quote(?) AS value').get(branch) as { value: string };
  if (!Number.isSafeInteger(generation) || generation < 0) {
    throw new Error(`Invalid staging generation: ${generation}`);
  }
  db.exec(`
    CREATE TEMP VIEW effective_project_units AS
    SELECT u.* FROM main.project_units u
     WHERE u.branch = ${quotedBranch.value}
       AND u.layer = 'baseline'
       AND u.generation = ${generation};

    CREATE TEMP VIEW effective_files AS
    SELECT f.* FROM main.files f
     WHERE f.branch = ${quotedBranch.value}
       AND f.layer = 'baseline'
       AND f.generation = ${generation};

    ${buildDependentEffectiveViewsSql(true)}
  `);
}

/** Remove connection-local staging views so persistent promotion is observed. */
export function dropStagingEffectiveViews(db: Database.Database): void {
  for (const view of EFFECTIVE_VIEW_NAMES) {
    db.exec(`DROP VIEW IF EXISTS temp.${view}`);
  }
}