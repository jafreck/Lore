import type { UnitsSettingsOverrides } from '../config/units-config.js';
import type { IndexExecutionOptions, ResolvedIndexExecutionPolicy } from '../execution-policy.js';
import type { EffectiveLspSettings, LspSettingsOverrides } from '../lsp/config.js';
import type { ResponseFileLimits } from '../scip/compdb.js';
import type { EffectiveScipSettings, ScipSettingsOverrides } from '../scip/config.js';
import type { ScipScope } from '../scip/scope.js';
import type { IndexValidationPolicy, ResolvedIndexValidationPolicy, ValidationProfile } from '../validation/config.js';

export interface IndexBuilderOptions {
  history?: boolean | { depth?: number; all?: boolean };
  embeddings?: boolean;
  embeddingModel?: string;
  lsp?: boolean | LspSettingsOverrides | EffectiveLspSettings;
  scip?: boolean | ScipSettingsOverrides | EffectiveScipSettings;
  scipScope?: ScipScope;
  units?: UnitsSettingsOverrides;
  execution?: IndexExecutionOptions;
  signal?: AbortSignal;
  pipelineTimeoutMs?: number;
  validation?: IndexValidationPolicy | ValidationProfile | false;
  responseFileLimits?: Partial<ResponseFileLimits>;
}

export interface IndexBuilderRunOptions {
  signal?: AbortSignal;
  /** @internal Observe the exact run belonging to this invocation. */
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
