/** LSP settings resolution with host-only execution capability gates. */

import { z } from 'zod';
import {
  CommandOverrideSchema,
  mergeCommandOverrides,
  readRawLoreConfig,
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
export const DEFAULT_LSP_SUPPLEMENTATION_MAX_FILES = 500;
export const DEFAULT_LSP_SUPPLEMENTATION_FILE_CONCURRENCY = 4;

export interface LspSupplementationSettings {
  maxFiles: number;
  fileConcurrency: number;
  /** Require a complete plan; in particular, fail instead of truncating at maxFiles. */
  strict: boolean;
}

export interface EffectiveLspSettings {
  enabled: boolean;
  requestTimeoutMs: number;
  /** Host-authorized permission to start configured language servers. */
  allowServerExecution: boolean;
  /** Additional host-approved roots for custom command working directories. */
  allowedCwdRoots: readonly string[];
  servers: LspServerRegistry;
  /** Optional for compatibility with programmatic callers that construct settings directly. */
  supplementation?: LspSupplementationSettings;
}

export interface LspSettingsOverrides {
  enabled?: boolean;
  requestTimeoutMs?: number;
  servers?: LspServerRegistryOverrides;
  supplementation?: Partial<LspSupplementationSettings>;
}

const LspSchema = z
  .object({
    enabled: z.boolean().optional(),
    timeoutMs: z.number().int().positive().optional(),
    servers: z.record(z.string(), CommandOverrideSchema).optional(),
    supplementation: z.object({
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
  const parsedConfig = rawConfig !== undefined ? rawConfig : readRawLoreConfig(rootDir);
  if (!parsedConfig || !Object.prototype.hasOwnProperty.call(parsedConfig, 'lsp')) {
    return {};
  }

  const lspParse = LspSchema.safeParse(parsedConfig.lsp);
  if (!lspParse.success) {
    const issue = lspParse.error.issues[0];
    throw new Error(`Invalid .lore.config lsp settings: ${issue?.path.join('.') ?? 'lsp'} ${issue?.message ?? 'invalid value'}`);
  }

  const lsp = lspParse.data;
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
    allowServerExecution: execution.allowLspExecution,
    allowedCwdRoots: execution.allowedCwdRoots,
    servers: mergedServers,
    supplementation,
  };
}
