/** Handler for `lore doctor` and its `lore validate` alias. */

import { parseCliArgs, usage, validationPolicyFromArgs, scipScopeFromArgs, walkerConfigFromArgs } from '../args.js';
import {
  loadValidationPolicyFromLoreConfig,
  resolveIndexValidationPolicy,
} from '../../validation/config.js';
import {
  formatIndexHealthReport,
  readRecordedIndexRoot,
  validateIndex,
  type IndexHealthReport,
} from '../../validation/index-health.js';
import type { LoreLogger } from '../../logger.js';
import type { ReadIndex, ReadIndexOptions } from '../../services/contracts.js';
import type { ValidateIndexOptions } from '../../validation/types.js';
import { LoreSchemaCompatibilityError } from '../../db/schema-info.js';

export async function runDoctorCommand(
  args: string[],
  _log: LoreLogger,
): Promise<IndexHealthReport> {
  const parsedArgs = parseCliArgs(args, ['doctor', 'validate']);
  const dbPath = parsedArgs.value('--db');
  if (!dbPath) {
    console.error('Error: --db <path> is required for the doctor subcommand.\n');
    usage();
  }

  const explicitRoot = parsedArgs.value('--root');
  const requestedBranch = parsedArgs.value('--branch');
  const rootDir = explicitRoot ?? readRecordedIndexRoot(dbPath!, requestedBranch);
  const scipScope = scipScopeFromArgs(parsedArgs);
  const configured = rootDir && !scipScope
    ? loadValidationPolicyFromLoreConfig(rootDir) ?? {}
    : {};
  const explicit = validationPolicyFromArgs(parsedArgs, { always: true, includeScope: true }) ?? {};
  const policy = resolveIndexValidationPolicy(configured, explicit);
  const maxSamples = parsedArgs.int('--max-samples');

  const options: ValidateIndexOptions = {
    ...(rootDir && { rootDir }),
    scipScope,
    ...(scipScope && rootDir && ['--include', '--exclude', '--language'].some(flag => parsedArgs.has(flag)) && {
      walkerConfig: walkerConfigFromArgs(parsedArgs, rootDir),
    }),
    ...(requestedBranch && { branch: requestedBranch }),
    policy,
    ...(maxSamples !== undefined && { maxSamples }),
  };
  const report = await validateDoctorIndex(dbPath!, options);
  process.stdout.write(parsedArgs.has('--json')
    ? `${JSON.stringify(report, null, 2)}\n`
    : `${formatIndexHealthReport(report)}\n`);
  if (!report.ok) process.exitCode = 1;
  return report;
}

async function validateDoctorIndex(dbPath: string, options: ValidateIndexOptions): Promise<IndexHealthReport> {
  const queries = await import('../../queries/index.js') as typeof import('../../queries/index.js') & {
    openReadIndex?: (path: string, options?: ReadIndexOptions) => ReadIndex;
  };
  if (queries.openReadIndex) {
    let read: ReadIndex;
    try {
      read = queries.openReadIndex(dbPath);
    } catch (error) {
      if (!(error instanceof LoreSchemaCompatibilityError)) throw error;
      return validateIndex(dbPath, options);
    }
    try {
      return read.health.validate(options);
    } finally {
      read.close();
    }
  }
  return validateIndex(dbPath, options);
}