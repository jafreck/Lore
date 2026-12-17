import {
  DEFAULT_LSP_MAX_CONCURRENT_SERVERS,
  DEFAULT_LSP_SUPPLEMENTATION_FILE_CONCURRENCY,
  DEFAULT_LSP_SUPPLEMENTATION_MAX_FILES,
  type EffectiveLspSettings,
} from '../../src/lsp/config.js';
import {
  DEFAULT_SCIP_CONCURRENCY,
  type EffectiveScipSettings,
} from '../../src/scip/config.js';

export function effectiveScipSettings(
  overrides: Partial<EffectiveScipSettings> = {},
): EffectiveScipSettings {
  return {
    enabled: true,
    timeoutMs: 120_000,
    concurrency: DEFAULT_SCIP_CONCURRENCY,
    allowIndexerExecution: false,
    allowBuildExecution: false,
    allowAutoInstall: false,
    allowedCwdRoots: [],
    indexers: {},
    indexDir: null,
    ...overrides,
  };
}

export function effectiveLspSettings(
  overrides: Partial<EffectiveLspSettings> = {},
): EffectiveLspSettings {
  return {
    enabled: true,
    requestTimeoutMs: 1_000,
    maxConcurrentServers: DEFAULT_LSP_MAX_CONCURRENT_SERVERS,
    allowServerExecution: false,
    allowedCwdRoots: [],
    servers: {},
    supplementation: {
      maxFiles: DEFAULT_LSP_SUPPLEMENTATION_MAX_FILES,
      fileConcurrency: DEFAULT_LSP_SUPPLEMENTATION_FILE_CONCURRENCY,
      strict: false,
    },
    ...overrides,
  };
}
