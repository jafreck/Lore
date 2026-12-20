/**
 * @module cli/commands/hooks-cmd
 *
 * Handler for the `lore hooks` subcommand.
 */

import {
  parseCliArgs,
  usage,
  explicitLspEnabled,
  explicitScipEnabled,
  explicitLspSupplementation,
  executionOptionsFromArgs,
} from '../args.js';
import { resolve } from 'node:path';
import { realpathSync } from 'node:fs';
import type { LoreLogger } from '../../logger.js';

export async function runHooksCommand(args: string[], _log: LoreLogger): Promise<void> {
  const parsedArgs = parseCliArgs(args, 'hooks');
  const dbPath = parsedArgs.value('--db');
  const rootDir = parsedArgs.value('--root');

  if (!dbPath || !rootDir) {
    console.error('Error: --db <path> and --root <dir> are required for the hooks subcommand.\n');
    usage();
    return;
  }

  const historyEnabled = parsedArgs.has('--history');
  const historyAll = parsedArgs.has('--history-all');
  const historyDepth = parsedArgs.int('--history-depth');
  const lspEnabled = explicitLspEnabled(parsedArgs);
  const lspSupplementationEnabled = explicitLspSupplementation(parsedArgs);
  const scipEnabled = explicitScipEnabled(parsedArgs);

  const { createGitIngestionService } = await import('../../services/git-ingestion.js');
  const cliEntry = process.argv[1];
  if (!cliEntry) throw new Error('Cannot determine the current Lore CLI executable');
  const pinnedCliEntry = realpathSync(resolve(cliEntry));
  const git = createGitIngestionService(dbPath, rootDir);
  const result = git.installHooks({
    includeHistory: historyEnabled,
    historyDepth,
    historyAll,
    lspEnabled,
    lspSupplementationEnabled,
    scipEnabled,
    execution: executionOptionsFromArgs(parsedArgs),
    loreCommand: [process.execPath, pinnedCliEntry],
  });

  process.stderr.write(
    JSON.stringify({
      level: 'info',
      source: 'cli',
      message: 'git hooks installed',
      rootDir,
      hooks: result.installed,
    }) + '\n',
  );
}
