import { readRawLoreConfig, type RawLoreConfig } from '../config/lore-config.js';
import { loadUnitsSettingsFromLoreConfig, mergeUnitsSettings, type UnitsSettingsOverrides } from '../config/units-config.js';
import { walkFiles, type WalkerConfig } from '../discovery/walker.js';
import { resolveIndexExecutionPolicy, type IndexExecutionOptions, type ResolvedIndexExecutionPolicy } from '../execution-policy.js';
import {
  loadLspSettingsFromLoreConfig, resolveEffectiveLspSettings,
  type EffectiveLspSettings, type LspSettingsOverrides,
} from '../lsp/config.js';
import { discoverCompilationDatabase, type ResponseFileLimits } from '../scip/compdb.js';
import {
  loadScipSettingsFromLoreConfig, resolveEffectiveScipSettings,
  type EffectiveScipSettings, type ScipSettingsOverrides,
} from '../scip/config.js';
import { canonicalScopeRequest, resolveScipScope, type ResolvedScipScope, type ScipScope } from '../scip/scope.js';
import {
  loadValidationPolicyFromLoreConfig, resolveIndexValidationPolicy,
  type IndexValidationPolicy, type ResolvedIndexValidationPolicy, type ValidationProfile,
} from '../validation/config.js';

export interface IndexBuilderOptions {
  history?: boolean | { depth?: number; all?: boolean };
  /** Explicit embedding policy. `false` also disables persisted model reuse. */
  embeddings?: boolean;
  embeddingModel?: string;
  /** `false` disables LSP; an object is merged over repository/default settings. */
  lsp?: boolean | LspSettingsOverrides | EffectiveLspSettings;
  /** `false` disables SCIP; an object is merged over repository/default settings. */
  scip?: boolean | ScipSettingsOverrides | EffectiveScipSettings;
  /** Host-owned file/language scope, intersected with WalkerConfig; grants no execution. */
  scipScope?: ScipScope;
  /** Optional unit discovery overrides (exclusions and validation tiers). */
  units?: UnitsSettingsOverrides;
  /** Host-trusted execution capabilities. Never loaded from `.lore.config`. */
  execution?: IndexExecutionOptions;
  /** Cooperatively cancel indexing between bounded batches and subprocesses. */
  signal?: AbortSignal;
  /** Optional timeout for the complete pipeline run, in milliseconds. */
  pipelineTimeoutMs?: number;
  /** Validate after each completed run; `false` explicitly disables repository policy. */
  validation?: IndexValidationPolicy | ValidationProfile | false;
  /** Compilation response-file budgets, applied independently to each entry. */
  responseFileLimits?: Partial<ResponseFileLimits>;
}

/** Per-call execution options for indexing operations. */
export interface IndexBuilderRunOptions {
  /** Cooperatively cancel this invocation between batches and active subprocesses. */
  signal?: AbortSignal;
  /** @internal Observe the exact run started by this invocation. */
  onRunStarted?: (runId: string) => void;
}

export interface ResolvedIndexBuilderConfiguration {
  lsp: EffectiveLspSettings | null;
  scip: EffectiveScipSettings | null;
  scipScope: ScipScope | null;
  units: UnitsSettingsOverrides | null;
  execution: ResolvedIndexExecutionPolicy;
  validation: ResolvedIndexValidationPolicy | null;
}

/** Lazy, per-instance configuration; failed resolution can be retried. */
export class IndexConfiguration {
  private resolved: ResolvedIndexBuilderConfiguration | null = null;

  constructor(
    private readonly walkerConfig: WalkerConfig,
    private readonly options: IndexBuilderOptions,
  ) {}

  async resolve(): Promise<ResolvedIndexBuilderConfiguration> {
    if (this.resolved) return this.resolved;

    let rawConfigLoaded = false;
    let rawConfig: RawLoreConfig | null = null;
    const getRawConfig = (): RawLoreConfig | null => {
      if (!rawConfigLoaded) {
        rawConfig = readRawLoreConfig(this.walkerConfig.rootDir);
        rawConfigLoaded = true;
      }
      return rawConfig;
    };

    const execution = resolveIndexExecutionPolicy(this.options.execution);
    const lsp = this.options.lsp === false
      ? null
      : resolveEffectiveLspSettings(
          loadLspSettingsFromLoreConfig(this.walkerConfig.rootDir, getRawConfig()),
          toLspOverrides(this.options.lsp),
          this.options.execution,
        );
    const scip = this.options.scip === false
      ? null
      : resolveEffectiveScipSettings(
          loadScipSettingsFromLoreConfig(this.walkerConfig.rootDir, getRawConfig()),
          toScipOverrides(this.options.scip),
          this.options.execution,
        );
    const scipScope = this.options.scipScope ? canonicalScopeRequest(this.options.scipScope) : null;
    const units = mergeUnitsSettings(
      loadUnitsSettingsFromLoreConfig(this.walkerConfig.rootDir, getRawConfig()),
      this.options.units,
    ) ?? null;
    const configuredValidation = this.options.validation === false || scipScope !== null
      ? undefined
      : loadValidationPolicyFromLoreConfig(this.walkerConfig.rootDir, getRawConfig());
    const explicitValidation = typeof this.options.validation === 'string'
      ? { profile: this.options.validation }
      : this.options.validation === false || this.options.validation === undefined
        ? {}
        : this.options.validation;
    const validation = this.options.validation === false
      ? null
      : configuredValidation !== undefined || this.options.validation !== undefined
        ? resolveIndexValidationPolicy(configuredValidation, explicitValidation)
        : null;

    this.resolved = { lsp, scip, scipScope, units, execution, validation };
    return this.resolved;
  }

  async resolveRunScipScope(
    configuration: ResolvedIndexBuilderConfiguration,
  ): Promise<ResolvedScipScope | undefined> {
    if (!configuration.scipScope) return undefined;
    return resolveScipScope(this.walkerConfig, configuration.scipScope, await walkFiles(this.walkerConfig, {
      compilationDatabase: discoverCompilationDatabase(this.walkerConfig.rootDir, undefined, {
        approvedExternalRoots: configuration.execution.allowedCwdRoots,
        responseFileLimits: this.options.responseFileLimits,
      }).database,
    }), { unitConfig: configuration.units ?? undefined });
  }
}

function toLspOverrides(value: IndexBuilderOptions['lsp']): LspSettingsOverrides {
  if (value === undefined) return {};
  if (typeof value === 'boolean') return { enabled: value };
  return {
    ...(value.enabled !== undefined && { enabled: value.enabled }),
    ...(value.requestTimeoutMs !== undefined && { requestTimeoutMs: value.requestTimeoutMs }),
    ...(value.maxConcurrentServers !== undefined && { maxConcurrentServers: value.maxConcurrentServers }),
    ...(value.servers !== undefined && { servers: value.servers }),
    ...(value.supplementation !== undefined && { supplementation: value.supplementation }),
  };
}

function toScipOverrides(value: IndexBuilderOptions['scip']): ScipSettingsOverrides {
  if (value === undefined) return {};
  if (typeof value === 'boolean') return { enabled: value };
  return {
    ...(value.enabled !== undefined && { enabled: value.enabled }),
    ...(value.timeoutMs !== undefined && { timeoutMs: value.timeoutMs }),
    ...('timeoutMsExplicit' in value && value.timeoutMsExplicit !== undefined && {
      timeoutMsExplicit: value.timeoutMsExplicit,
    }),
    ...(value.allowBuildExecution !== undefined && {
      allowBuildExecution: value.allowBuildExecution,
    }),
    ...('autoInstall' in value && value.autoInstall !== undefined && {
      autoInstall: value.autoInstall,
    }),
    ...(value.indexers !== undefined && { indexers: value.indexers }),
    ...(value.indexDir !== undefined && { indexDir: value.indexDir }),
  };
}
