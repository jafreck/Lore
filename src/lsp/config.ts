/** LSP settings resolution with host-only execution capability gates. */

import { z } from 'zod';
import {
  CommandOverrideSchema,
  mergeCommandOverrides,
  parseLoreConfigSection,
  type RawLoreConfig,
} from '../config/lore-config.js';
import {
  resolveIndexExecutionPolicy,
  type IndexExecutionOptions,
} from '../execution-policy.js';
import {
  type LspServerRegistry,
  type LspServerRegistryOverrides,
  mergeLspServerRegistry,
  SUPPORTED_LANGUAGES,
} from './registry.js';

export const DEFAULT_LSP_ENABLED = true;
export const DEFAULT_LSP_REQUEST_TIMEOUT_MS = 5000;
export const DEFAULT_LSP_MAX_CONCURRENT_SERVERS = 2;
export const DEFAULT_LSP_SUPPLEMENTATION_MAX_FILES = 500;
export const DEFAULT_LSP_SUPPLEMENTATION_FILE_CONCURRENCY = 4;

export interface LspSupplementationSettings {
  /** Baseline fallback/repair only; live overlays remain independent. Defaults to true. */
  enabled?: boolean;
  maxFiles: number;
  fileConcurrency: number;
  /** Require a complete plan; in particular, fail instead of truncating at maxFiles. */
  strict: boolean;
}

export interface EffectiveLspSettings {
  enabled: boolean;
  requestTimeoutMs: number;
  maxConcurrentServers: number;
  /** Host-authorized permission to start configured language servers. */
  allowServerExecution: boolean;
  /** Additional host-approved roots for custom command working directories. */
  allowedCwdRoots: readonly string[];
  servers: LspServerRegistry;
  supplementation: LspSupplementationSettings;
}

export interface LspSettingsOverrides {
  enabled?: boolean;
  requestTimeoutMs?: number;
  maxConcurrentServers?: number;
  servers?: LspServerRegistryOverrides;
  supplementation?: Partial<LspSupplementationSettings>;
}

const LspSchema = z
  .object({
    enabled: z.boolean().optional(),
    timeoutMs: z.number().int().positive().optional(),
    maxConcurrentServers: z.number().int().min(1).max(16).optional(),
    servers: z.record(z.string(), CommandOverrideSchema).optional(),
    supplementation: z.object({
      enabled: z.boolean().optional(),
      maxFiles: z.number().int().positive().optional(),
      fileConcurrency: z.number().int().min(1).max(64).optional(),
      strict: z.boolean().optional(),
    }).strict().optional(),
  })
  .strict();

export function loadLspSettingsFromLoreConfig(
  rootDir: string,
  rawConfig?: RawLoreConfig | null,
): LspSettingsOverrides {
  const lsp = parseLoreConfigSection(rootDir, 'lsp', LspSchema, rawConfig);
  if (!lsp) return {};

  if (lsp.servers) {
    for (const language of Object.keys(lsp.servers)) {
      if (!SUPPORTED_LANGUAGES.includes(language)) {
        throw new Error(`Invalid .lore.config lsp settings: unsupported language "${language}"`);
      }
    }
  }

  return {
    ...(lsp.enabled !== undefined && { enabled: lsp.enabled }),
    ...(lsp.timeoutMs !== undefined && { requestTimeoutMs: lsp.timeoutMs }),
    ...(lsp.maxConcurrentServers !== undefined && { maxConcurrentServers: lsp.maxConcurrentServers }),
    ...(lsp.servers && { servers: lsp.servers }),
    ...(lsp.supplementation && { supplementation: lsp.supplementation }),
  };
}

export function resolveEffectiveLspSettings(
  configSettings: LspSettingsOverrides = {},
  explicitOverrides: LspSettingsOverrides = {},
  trustedExecution: IndexExecutionOptions = {},
): EffectiveLspSettings {
  const execution = resolveIndexExecutionPolicy(trustedExecution);
  // Repository command/argument/cwd requests cannot become executable unless
  // the host explicitly authorizes custom LSP commands.
  const mergedServerOverrides = mergeCommandOverrides(
    configSettings.servers,
    explicitOverrides.servers,
    execution.allowCustomLspCommands,
  );
  const mergedServers = mergeLspServerRegistry(mergedServerOverrides);
  const supplementation: LspSupplementationSettings = {
    enabled: explicitOverrides.supplementation?.enabled
      ?? configSettings.supplementation?.enabled
      ?? true,
    maxFiles:
      explicitOverrides.supplementation?.maxFiles
      ?? configSettings.supplementation?.maxFiles
      ?? DEFAULT_LSP_SUPPLEMENTATION_MAX_FILES,
    fileConcurrency:
      explicitOverrides.supplementation?.fileConcurrency
      ?? configSettings.supplementation?.fileConcurrency
      ?? DEFAULT_LSP_SUPPLEMENTATION_FILE_CONCURRENCY,
    strict:
      explicitOverrides.supplementation?.strict
      ?? configSettings.supplementation?.strict
      ?? false,
  };

  return {
    enabled: explicitOverrides.enabled ?? configSettings.enabled ?? DEFAULT_LSP_ENABLED,
    requestTimeoutMs:
      explicitOverrides.requestTimeoutMs
      ?? configSettings.requestTimeoutMs
      ?? DEFAULT_LSP_REQUEST_TIMEOUT_MS,
    maxConcurrentServers:
      explicitOverrides.maxConcurrentServers
      ?? configSettings.maxConcurrentServers
      ?? DEFAULT_LSP_MAX_CONCURRENT_SERVERS,
    allowServerExecution: execution.allowLspExecution,
    allowedCwdRoots: execution.allowedCwdRoots,
    servers: mergedServers,
    supplementation,
  };
}
