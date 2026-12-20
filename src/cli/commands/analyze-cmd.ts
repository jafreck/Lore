/**
 * @module cli/commands/analyze-cmd
 *
 * Handler for the `lore analyze` subcommand.
 */

import { parseCliArgs, usage } from '../args.js';
import type { LoreLogger } from '../../logger.js';

export async function runAnalyzeCommand(args: string[], _log: LoreLogger): Promise<void> {
  const parsedArgs = parseCliArgs(args, 'analyze');
  const dbPath = parsedArgs.value('--db');
  if (!dbPath) {
    console.error('Error: --db <path> is required for the analyze subcommand.\n');
    usage();
    return;
  }

  const mode = parsedArgs.value('--mode') ?? 'summary';
  const edgeKinds = (parsedArgs.value('--edge-kinds') ?? 'both') as 'call' | 'type' | 'both';
  const branch = parsedArgs.value('--branch');
  const maxLines = parsedArgs.int('--max-lines');

  const { openReadOnly } = await import('../../db/read-only.js');
  const {
    detectSymbolCycles,
    findConnectedComponents,
    clusterSymbols,
    buildCodebaseSummary,
  } = await import('../../resolution/graph-analysis.js');

  const db = openReadOnly(dbPath);
  try {
    // These raw graph shapes are the CLI contract, distinct from MCP architecture output.
    const opts = { edgeKinds, branch };
    let result: unknown;
    if (mode === 'cycles') {
      result = detectSymbolCycles(db, opts);
    } else if (mode === 'components') {
      result = findConnectedComponents(db, { ...opts, scope: 'symbol' });
    } else if (mode === 'clusters') {
      result = clusterSymbols(db, { ...opts, maxLinesPerCluster: maxLines });
    } else {
      result = buildCodebaseSummary(db, { ...opts, maxLinesPerModule: maxLines });
    }
    console.log(JSON.stringify(result, null, 2));
  } finally {
    db.close();
  }
}
