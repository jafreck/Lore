/**
 * @module cli/args
 *
 * Shared argument parsing utilities and usage text for the Lore CLI.
 */

import {
  parseValidationProfile,
  type IndexCoverageThresholds,
  type IndexValidationPolicy,
} from '../validation/config.js';
import type { IndexExecutionOptions } from '../execution-policy.js';
import { EXT_TO_LANG, type WalkerConfig } from '../discovery/walker.js';
import { canonicalScopeRequest, type ScipScope } from '../scip/scope.js';

// ─── Usage ────────────────────────────────────────────────────────────────────

export function usage(): never {
  console.error(
    `Usage:
  lore index --root <dir> --db <path> [--include <glob>] [--exclude <glob>] [--language <lang>] [--embeddings|--no-embeddings] [--embedding-model <id>] [--history] [provider flags] [execution flags]
                         Index a codebase into a knowledge-base SQLite file
  lore doctor --db <path> [--root <dir>] [--validation-profile <profile>] [--json]
                         Validate index completeness, integrity, provenance, and freshness
  lore mcp --root <dir> [--watch|--poll] [walker flags] [execution flags]  Start the Lore MCP server, auto-indexing if no DB exists yet
  lore mcp --db <path> [--root <dir> --watch|--poll] [execution flags]  Start the Lore MCP server with a pre-indexed DB
  lore refresh --db <path> --root <dir> [walker flags] [--embeddings|--no-embeddings] [--embedding-model <id>] [--history] [provider flags] [execution flags]  Run an incremental index update and exit
  lore refresh --db <path> --root <dir> --watch [--embeddings|--no-embeddings] [--embedding-model <id>] Watch for file changes and refresh automatically
  lore refresh --db <path> --root <dir> --poll [--embeddings|--no-embeddings] [--embedding-model <id>]  Poll for file changes and refresh automatically
  lore hooks --db <path> --root <dir> [--history] [--history-depth <n>] [--history-all] [--lsp|--no-lsp] [--scip|--no-scip] [execution flags]
                         Install git hooks for automatic refresh on commit/merge/checkout/rewrite
  lore analyze --db <path> [--mode <mode>] [--edge-kinds <kind>] [--branch <name>] [--max-lines <n>]
                         Run graph analysis on the knowledge-base (cycles, components, clusters, summary)
  lore install-scip [--language <lang>] [--list]
                         Install SCIP indexers for richer code intelligence (auto-downloads missing indexers)

Options:
  --root <dir>             Root directory to index (required for index, refresh)
  --db <path>              Path to a Lore knowledge-base SQLite file (required for index, refresh; optional for mcp)
  --embedding-model <id>   Embedding model identifier (default: onnx-community/Qwen3-Embedding-0.6B-ONNX)
  --embeddings             Enable embedding generation for index/refresh work
  --no-embeddings          Disable embedding generation, including persisted model reuse
  --history                Enable git history ingestion
  --history-depth <n>      Limit commit ingestion to the most recent N commits
  --history-all            Explicitly traverse all refs (already the history default)
  --include <glob>         Glob pattern for files to include (repeatable)
  --exclude <glob>         Glob pattern for paths to exclude (repeatable)
  --language <lang>        Language name to filter by, e.g. typescript (repeatable)
  --watch                  Enable fs-event watch mode (low-latency, may miss events on some platforms)
  --poll                   Enable polling mode (reliable but higher CPU/IO cost)
  --http                   Serve MCP over Streamable HTTP instead of stdio (mcp subcommand)
  --port <n>               TCP port for --http mode (default: 0 for ephemeral port)
  --lsp / --no-lsp         Force-enable/disable index-time LSP support (enabled by default)
  --lsp-supplementation / --no-lsp-supplementation  Enable/disable baseline LSP fallback only (live overlays are independent)
  --scip / --no-scip       Force-enable/disable index-time SCIP indexing (enabled by default)
  --scip-scope-language <lang>  Host SCIP scope language (repeatable; index/doctor/validate)
  --scip-scope-unit <unit>  Host SCIP scope project unit (repeatable; index/doctor/validate)
  --scip-scope-include <glob>  Host SCIP scope include (repeatable; intersects walker selection)
  --scip-scope-exclude <glob>  Host SCIP scope exclusion (repeatable; no execution grant)
  --allow-subprocess-execution  Allow built-in SCIP indexers and LSP servers (default: off)
  --allow-build-execution  Allow SCIP to run configure/build tools; also permits SCIP indexer execution
  --allow-custom-indexer-commands  Honor custom SCIP command/args/cwd from .lore.config
  --allow-custom-lsp-commands  Honor custom LSP command/args/cwd from .lore.config
  --allow-auto-install     Allow automatic SCIP indexer download/install (default: off)
  --allow-command-cwd <dir>  Add a host-approved custom command cwd root (repeatable)
  --allow-external-build-root <dir>  Approve an out-of-tree compilation/build root (repeatable)
  --validation-profile <profile>  Validation profile: standard, strict, migration-grade
  --required <glob>        Require matching indexed files to contain symbols (repeatable)
  --min-symbol-coverage <rate>  Minimum selected-file symbol coverage from 0 to 1
  --min-call-resolution-rate <rate>  Minimum call resolution rate from 0 to 1
  --min-type-resolution-rate <rate>  Minimum type resolution rate from 0 to 1
  --min-import-resolution-rate <rate>  Minimum import resolution rate from 0 to 1
  --json                   Emit machine-readable JSON (doctor/validate)
  --log-level <level>      Log level: debug, info, warn, error, silent (default: info)
  --log-file <path>        Path to the structured log file (default: lore.log next to the DB)
  --help, -h               Show this help message`,
  );
  process.exit(1);
}

// ─── Strict, schema-driven argument parsing ───────────────────────────────────

export type CliSubcommand =
  | 'index'
  | 'mcp'
  | 'refresh'
  | 'hooks'
  | 'analyze'
  | 'install-scip'
  | 'doctor'
  | 'validate';

interface CliOptionSchema {
  kind: 'boolean' | 'value';
  repeatable?: boolean;
  validate?: (value: string) => string | undefined;
}

interface CliCommandSchema {
  options: Readonly<Record<string, CliOptionSchema>>;
  conflicts?: readonly (readonly string[])[];
}

export interface ParsedCliArgs {
  readonly command: CliSubcommand;
  readonly raw: readonly string[];
  has(name: string): boolean;
  value(name: string): string | undefined;
  values(name: string): readonly string[];
  /** Parse an integer option value (already schema-validated by `parseCliArgs`). */
  int(name: string): number | undefined;
  /** Parse a [0, 1] rate option value (already schema-validated by `parseCliArgs`). */
  rate(name: string): number | undefined;
}

export class CliArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliArgumentError';
  }
}

const booleanOption = Object.freeze({ kind: 'boolean' as const });
const valueOption = Object.freeze({ kind: 'value' as const });
const repeatableValueOption = Object.freeze({ kind: 'value' as const, repeatable: true });

const choices = (...allowed: string[]) => (value: string): string | undefined =>
  allowed.includes(value) ? undefined : `must be one of: ${allowed.join(', ')}`;
const positiveInteger = (value: string): string | undefined =>
  Number.isInteger(Number(value)) && Number(value) > 0 ? undefined : 'must be a positive integer';
const nonNegativeInteger = (value: string): string | undefined =>
  Number.isInteger(Number(value)) && Number(value) >= 0 ? undefined : 'must be a non-negative integer';
const rate = (value: string): string | undefined => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1
    ? undefined
    : 'must be a number from 0 to 1';
};

const COMMON_OPTIONS = {
  '--help': booleanOption,
  '-h': booleanOption,
  '--log-level': { kind: 'value', validate: choices('debug', 'info', 'warn', 'error', 'silent') },
  '--log-file': valueOption,
} satisfies Record<string, CliOptionSchema>;

const EXECUTION_OPTIONS = {
  '--allow-subprocess-execution': booleanOption,
  '--allow-build-execution': booleanOption,
  '--allow-custom-indexer-commands': booleanOption,
  '--allow-custom-lsp-commands': booleanOption,
  '--allow-auto-install': booleanOption,
  '--allow-command-cwd': repeatableValueOption,
  '--allow-external-build-root': repeatableValueOption,
} satisfies Record<string, CliOptionSchema>;

const WALKER_OPTIONS = {
  '--include': repeatableValueOption,
  '--exclude': repeatableValueOption,
  '--language': repeatableValueOption,
} satisfies Record<string, CliOptionSchema>;

const PROVIDER_OPTIONS = {
  '--lsp': booleanOption,
  '--no-lsp': booleanOption,
  '--scip': booleanOption,
  '--no-scip': booleanOption,
} satisfies Record<string, CliOptionSchema>;

const LSP_SUPPLEMENTATION_OPTIONS = {
  '--lsp-supplementation': booleanOption,
  '--no-lsp-supplementation': booleanOption,
} satisfies Record<string, CliOptionSchema>;

const SCIP_SCOPE_OPTIONS = {
  '--scip-scope-language': repeatableValueOption,
  '--scip-scope-unit': repeatableValueOption,
  '--scip-scope-include': repeatableValueOption,
  '--scip-scope-exclude': repeatableValueOption,
} satisfies Record<string, CliOptionSchema>;

const HISTORY_OPTIONS = {
  '--history': booleanOption,
  '--history-depth': { kind: 'value', validate: positiveInteger },
  '--history-all': booleanOption,
} satisfies Record<string, CliOptionSchema>;

const VALIDATION_THRESHOLD_FLAGS: ReadonlyArray<readonly [
  cliName: string,
  policyName: keyof IndexCoverageThresholds,
  kind: 'count' | 'rate',
]> = [
  ['--min-files', 'minFiles', 'count'],
  ['--min-symbols', 'minSymbols', 'count'],
  ['--min-call-refs', 'minCallRefs', 'count'],
  ['--min-type-refs', 'minTypeRefs', 'count'],
  ['--min-imports', 'minImports', 'count'],
  ['--min-symbol-coverage', 'minSymbolCoverage', 'rate'],
  ['--min-call-resolution-rate', 'minCallResolutionRate', 'rate'],
  ['--min-type-resolution-rate', 'minTypeResolutionRate', 'rate'],
  ['--min-import-resolution-rate', 'minImportResolutionRate', 'rate'],
  ['--max-symbol-less-files', 'maxSymbolLessFiles', 'count'],
  ['--max-invalid-spans', 'maxInvalidSpans', 'count'],
  ['--max-duplicate-symbols', 'maxDuplicateSymbols', 'count'],
  ['--max-unresolved-internal-refs', 'maxUnresolvedInternalRefs', 'count'],
];

const VALIDATION_OPTIONS: Record<string, CliOptionSchema> = {
  '--validation-profile': {
    kind: 'value',
    validate: choices('standard', 'strict', 'migration-grade'),
  },
  '--profile': {
    kind: 'value',
    validate: choices('standard', 'strict', 'migration-grade'),
  },
  '--required': repeatableValueOption,
  ...Object.fromEntries(
    VALIDATION_THRESHOLD_FLAGS.map(([cliName, , kind]) => [
      cliName,
      { kind: 'value', validate: kind === 'rate' ? rate : nonNegativeInteger },
    ]),
  ),
  '--max-baseline-age-seconds': { kind: 'value', validate: nonNegativeInteger },
  '--max-dirty-files': { kind: 'value', validate: nonNegativeInteger },
};

const DOCTOR_VALIDATE_SCHEMA: CliCommandSchema = {
  options: {
    ...COMMON_OPTIONS,
    ...WALKER_OPTIONS,
    ...SCIP_SCOPE_OPTIONS,
    ...VALIDATION_OPTIONS,
    '--db': valueOption,
    '--root': valueOption,
    '--branch': valueOption,
    '--max-samples': { kind: 'value', validate: nonNegativeInteger },
    '--json': booleanOption,
  },
};

const PROVIDER_CONFLICTS = [
  ['--lsp', '--no-lsp'],
  ['--scip', '--no-scip'],
  ['--lsp-supplementation', '--no-lsp-supplementation'],
  ['--no-lsp', '--lsp-supplementation'],
] as const;

const COMMAND_SCHEMAS: Readonly<Record<CliSubcommand, CliCommandSchema>> = {
  index: {
    options: {
      ...COMMON_OPTIONS,
      ...EXECUTION_OPTIONS,
      ...WALKER_OPTIONS,
      ...SCIP_SCOPE_OPTIONS,
      ...PROVIDER_OPTIONS,
      ...LSP_SUPPLEMENTATION_OPTIONS,
      ...HISTORY_OPTIONS,
      ...VALIDATION_OPTIONS,
      '--root': valueOption,
      '--db': valueOption,
      '--embeddings': booleanOption,
      '--no-embeddings': booleanOption,
      '--embedding-model': valueOption,
    },
    conflicts: [
      ...PROVIDER_CONFLICTS,
      ['--embeddings', '--no-embeddings'],
      ['--embedding-model', '--no-embeddings'],
    ],
  },
  refresh: {
    options: {
      ...COMMON_OPTIONS,
      ...EXECUTION_OPTIONS,
      ...WALKER_OPTIONS,
      ...PROVIDER_OPTIONS,
      ...LSP_SUPPLEMENTATION_OPTIONS,
      ...HISTORY_OPTIONS,
      '--root': valueOption,
      '--db': valueOption,
      '--watch': booleanOption,
      '--poll': booleanOption,
      '--embeddings': booleanOption,
      '--no-embeddings': booleanOption,
      '--embedding-model': valueOption,
    },
    conflicts: [
      ...PROVIDER_CONFLICTS,
      ['--watch', '--poll'],
      ['--embeddings', '--no-embeddings'],
      ['--embedding-model', '--no-embeddings'],
    ],
  },
  mcp: {
    options: {
      ...COMMON_OPTIONS,
      ...EXECUTION_OPTIONS,
      ...WALKER_OPTIONS,
      ...PROVIDER_OPTIONS,
      ...LSP_SUPPLEMENTATION_OPTIONS,
      '--root': valueOption,
      '--db': valueOption,
      '--watch': booleanOption,
      '--poll': booleanOption,
      '--http': booleanOption,
      '--port': { kind: 'value', validate: nonNegativeInteger },
    },
    conflicts: [...PROVIDER_CONFLICTS, ['--watch', '--poll']],
  },
  hooks: {
    options: {
      ...COMMON_OPTIONS,
      ...EXECUTION_OPTIONS,
      ...PROVIDER_OPTIONS,
      ...LSP_SUPPLEMENTATION_OPTIONS,
      ...HISTORY_OPTIONS,
      '--root': valueOption,
      '--db': valueOption,
    },
    conflicts: PROVIDER_CONFLICTS,
  },
  analyze: {
    options: {
      ...COMMON_OPTIONS,
      '--db': valueOption,
      '--mode': { kind: 'value', validate: choices('cycles', 'components', 'clusters', 'summary') },
      '--edge-kinds': { kind: 'value', validate: choices('call', 'type', 'both') },
      '--branch': valueOption,
      '--max-lines': { kind: 'value', validate: positiveInteger },
    },
  },
  'install-scip': {
    options: {
      ...COMMON_OPTIONS,
      '--language': repeatableValueOption,
      '--list': booleanOption,
    },
  },
  doctor: DOCTOR_VALIDATE_SCHEMA,
  validate: DOCTOR_VALIDATE_SCHEMA,
};

/** Parse and validate a complete CLI argv vector, including its subcommand. */
export function parseCliArgs(
  args: readonly string[],
  expectedCommand?: CliSubcommand | readonly CliSubcommand[],
): ParsedCliArgs {
  const command = args[0];
  if (!command || !Object.prototype.hasOwnProperty.call(COMMAND_SCHEMAS, command)) {
    throw new CliArgumentError(command ? `unknown subcommand: ${command}` : 'a subcommand is required');
  }
  const typedCommand = command as CliSubcommand;
  const expected = expectedCommand === undefined
    ? undefined
    : Array.isArray(expectedCommand) ? expectedCommand : [expectedCommand];
  if (expected && !expected.includes(typedCommand)) {
    throw new CliArgumentError(`expected subcommand ${expected.join(' or ')}, received ${typedCommand}`);
  }

  const schema = COMMAND_SCHEMAS[typedCommand];
  const parsed = new Map<string, string[]>();
  for (let index = 1; index < args.length; index++) {
    const token = args[index]!;
    const option = schema.options[token];
    if (!option) {
      throw new CliArgumentError(
        token.startsWith('-') ? `unknown option for ${typedCommand}: ${token}` : `unexpected argument for ${typedCommand}: ${token}`,
      );
    }
    const prior = parsed.get(token);
    if (prior && !option.repeatable) {
      throw new CliArgumentError(`option ${token} may only be provided once`);
    }
    if (option.kind === 'boolean') {
      parsed.set(token, ['true']);
      continue;
    }

    const value = args[index + 1];
    if (value === undefined || value.length === 0 || value.startsWith('-')) {
      throw new CliArgumentError(`option ${token} requires a value`);
    }
    const validationError = option.validate?.(value);
    if (validationError) throw new CliArgumentError(`${token} ${validationError}`);
    if (prior) prior.push(value);
    else parsed.set(token, [value]);
    index++;
  }

  for (const group of schema.conflicts ?? []) {
    const selected = group.filter((name) => parsed.has(name));
    if (selected.length > 1) {
      throw new CliArgumentError(`${selected.join(' and ')} cannot be used together`);
    }
  }

  const getValue = (name: string): string | undefined => parsed.get(name)?.[0];

  return {
    command: typedCommand,
    raw: [...args],
    has: (name) => parsed.has(name),
    value: getValue,
    values: (name) => parsed.get(name) ?? [],
    int: (name) => parseOptionalInt(getValue(name), name),
    rate: (name) => parseOptionalRate(getValue(name), name),
  };
}

function parseOptionalInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new CliArgumentError(`${name} must be a non-negative integer`);
  }
  return value;
}

function parseOptionalRate(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new CliArgumentError(`${name} must be a number from 0 to 1`);
  }
  return value;
}

/** Build the optional history configuration from `--history`, `--history-depth`, and `--history-all`. */
export function historyOptionFromArgs(
  args: CliArgSource,
): { depth?: number; all?: boolean } | undefined {
  const enabled = hasOption(args, '--history');
  const all = hasOption(args, '--history-all');
  const depthRaw = optionValue(args, '--history-depth');
  let depth: number | undefined;
  if (depthRaw !== undefined) {
    const parsed = Number(depthRaw);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new CliArgumentError('--history-depth must be a positive integer');
    }
    depth = parsed;
  }
  if (!enabled && !all && depth === undefined) return undefined;
  return {
    ...(depth !== undefined && { depth }),
    ...(all && { all: true }),
  };
}

type CliArgSource = ParsedCliArgs | readonly string[];

function isParsedCliArgs(args: CliArgSource): args is ParsedCliArgs {
  return typeof (args as Partial<ParsedCliArgs>).has === 'function';
}

function optionValues(args: CliArgSource, name: string): readonly string[] {
  if (isParsedCliArgs(args)) return args.values(name);
  const results: string[] = [];
  for (let index = 0; index < args.length - 1; index++) {
    if (args[index] === name) results.push(args[index + 1]!);
  }
  return results;
}

function optionValue(args: CliArgSource, name: string): string | undefined {
  return optionValues(args, name)[0];
}

function hasOption(args: CliArgSource, name: string): boolean {
  return isParsedCliArgs(args) ? args.has(name) : args.includes(name);
}

function intOption(args: CliArgSource, name: string): number | undefined {
  return isParsedCliArgs(args) ? args.int(name) : parseOptionalInt(optionValue(args, name), name);
}

function rateOption(args: CliArgSource, name: string): number | undefined {
  return isParsedCliArgs(args) ? args.rate(name) : parseOptionalRate(optionValue(args, name), name);
}

function explicitToggle(args: CliArgSource, onFlag: string, offFlag: string): boolean | undefined {
  const enabled = hasOption(args, onFlag);
  const disabled = hasOption(args, offFlag);
  if (enabled && disabled) throw new CliArgumentError(`${onFlag} and ${offFlag} cannot be used together`);
  return enabled ? true : disabled ? false : undefined;
}

export function explicitLspEnabled(args: CliArgSource): boolean | undefined {
  return explicitToggle(args, '--lsp', '--no-lsp');
}

export function explicitScipEnabled(args: CliArgSource): boolean | undefined {
  return explicitToggle(args, '--scip', '--no-scip');
}

export function explicitLspSupplementation(args: CliArgSource): boolean | undefined {
  return explicitToggle(args, '--lsp-supplementation', '--no-lsp-supplementation');
}

export function lspOptionsFromArgs(args: CliArgSource): boolean | { enabled?: boolean; supplementation: { enabled: boolean } } | undefined {
  const enabled = explicitLspEnabled(args);
  const supplementation = explicitLspSupplementation(args);
  if (supplementation === undefined) return enabled;
  if (enabled === false) return false;
  return { ...(enabled !== undefined && { enabled }), supplementation: { enabled: supplementation } };
}

/** Shared execution/provider/history/embedding options used by index and refresh commands. */
export function commonIndexOptionsFromArgs(args: ParsedCliArgs): {
  execution: IndexExecutionOptions;
  lsp?: ReturnType<typeof lspOptionsFromArgs>;
  scip?: boolean;
  history?: { depth?: number; all?: boolean };
  embeddingModel?: string;
} {
  const lsp = lspOptionsFromArgs(args);
  const scip = explicitScipEnabled(args);
  const history = historyOptionFromArgs(args);
  const embeddingModel = args.value('--embedding-model');
  return {
    execution: executionOptionsFromArgs(args),
    ...(lsp !== undefined && { lsp }),
    ...(scip !== undefined && { scip }),
    ...(history && { history }),
    ...(embeddingModel && { embeddingModel }),
  };
}

export function scipScopeFromArgs(args: CliArgSource): ScipScope | undefined {
  const languages = optionValues(args, '--scip-scope-language');
  const units = optionValues(args, '--scip-scope-unit');
  const includeGlobs = optionValues(args, '--scip-scope-include');
  const excludeGlobs = optionValues(args, '--scip-scope-exclude');
  if (
    languages.length === 0
    && units.length === 0
    && includeGlobs.length === 0
    && excludeGlobs.length === 0
  ) return undefined;
  if (hasOption(args, '--no-scip')) throw new CliArgumentError('--no-scip cannot be used together with SCIP scope flags');
  try {
    return canonicalScopeRequest({
      ...(languages.length > 0 && { languages }),
      ...(units.length > 0 && { units }),
      ...(includeGlobs.length > 0 && { includeGlobs }),
      ...(excludeGlobs.length > 0 && { excludeGlobs }),
    });
  } catch (error) {
    throw new CliArgumentError(error instanceof Error ? error.message : String(error));
  }
}

/** Parse host-trusted execution flags. Repository config never contributes here. */
export function executionOptionsFromArgs(args: CliArgSource): IndexExecutionOptions {
  const allowedCwdRoots = [
    ...optionValues(args, '--allow-command-cwd'),
    ...optionValues(args, '--allow-external-build-root'),
  ];
  return {
    ...(hasOption(args, '--allow-subprocess-execution') && { allowSubprocessExecution: true }),
    ...(hasOption(args, '--allow-build-execution') && { allowBuildExecution: true }),
    ...(hasOption(args, '--allow-custom-indexer-commands') && {
      allowCustomIndexerCommands: true,
    }),
    ...(hasOption(args, '--allow-custom-lsp-commands') && { allowCustomLspCommands: true }),
    ...(hasOption(args, '--allow-auto-install') && { allowAutoInstall: true }),
    ...(allowedCwdRoots.length > 0 && { allowedCwdRoots }),
  };
}

/** Build the exact walker scope shared by index, refresh, watch, poll, and MCP live refresh. */
export function walkerConfigFromArgs(args: CliArgSource, rootDir: string): WalkerConfig {
  const includeGlobs = [...optionValues(args, '--include')];
  const excludeGlobs = [...optionValues(args, '--exclude')];
  const languageNames = optionValues(args, '--language');
  const extensions: string[] = [];
  for (const language of languageNames) {
    const languageExtensions = LANG_TO_EXTS[language];
    if (!languageExtensions) {
      throw new CliArgumentError(
        `unknown language "${language}"; known languages: ${Object.keys(LANG_TO_EXTS).join(', ')}`,
      );
    }
    extensions.push(...languageExtensions);
  }
  return {
    rootDir,
    ...(includeGlobs.length > 0 && { includeGlobs }),
    ...(excludeGlobs.length > 0 && { excludeGlobs }),
    ...(extensions.length > 0 && { extensions: [...new Set(extensions)] }),
  };
}

export interface ValidationArgsOptions {
  /** Always return a policy, even when no validation-specific flag is present. */
  always?: boolean;
  /** Reuse index/doctor --include and --exclude flags as the validation scope. */
  includeScope?: boolean;
}

/** Build explicit validation policy overrides from CLI flags. */
export function validationPolicyFromArgs(
  args: CliArgSource,
  options: ValidationArgsOptions = {},
): IndexValidationPolicy | undefined {
  const profileRaw = optionValue(args, '--validation-profile') ?? optionValue(args, '--profile');
  const requiredGlobs = [...optionValues(args, '--required')];
  const thresholds: IndexCoverageThresholds = {};
  let hasNumericFlag = false;
  for (const [cliName, policyName, kind] of VALIDATION_THRESHOLD_FLAGS) {
    const parsed = kind === 'rate' ? rateOption(args, cliName) : intOption(args, cliName);
    if (parsed === undefined) continue;
    thresholds[policyName] = parsed;
    hasNumericFlag = true;
  }
  const maxBaselineAgeSeconds = intOption(args, '--max-baseline-age-seconds');
  const maxDirtyFiles = intOption(args, '--max-dirty-files');
  const requested = options.always === true
    || profileRaw !== undefined
    || requiredGlobs.length > 0
    || hasNumericFlag
    || maxBaselineAgeSeconds !== undefined
    || maxDirtyFiles !== undefined;
  if (!requested) return undefined;

  const includeGlobs = options.includeScope ? [...optionValues(args, '--include')] : [];
  const excludeGlobs = options.includeScope ? [...optionValues(args, '--exclude')] : [];
  return {
    ...(profileRaw !== undefined && { profile: parseValidationProfile(profileRaw) }),
    ...(includeGlobs.length > 0 && { includeGlobs }),
    ...(excludeGlobs.length > 0 && { excludeGlobs }),
    ...(requiredGlobs.length > 0 && { requiredGlobs }),
    ...(Object.keys(thresholds).length > 0 && { thresholds }),
    ...(maxBaselineAgeSeconds !== undefined && { maxBaselineAgeSeconds }),
    ...(maxDirtyFiles !== undefined && { maxDirtyFiles }),
  };
}
/** Language-to-extension map derived from the walker registry to prevent drift. */
export const LANG_TO_EXTS: Readonly<Record<string, readonly string[]>> = Object.freeze(
  Object.fromEntries(
    [...new Set(Object.values(EXT_TO_LANG))].sort().map((language) => [
      language,
      Object.entries(EXT_TO_LANG)
        .filter(([, candidate]) => candidate === language)
        .map(([extension]) => extension)
        .sort(),
    ]),
  ),
);
