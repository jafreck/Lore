/**
 * @module indexer/scip/config
 *
 * Configuration for the SCIP enrichment pipeline stage.
 *
 * Settings are loaded from `.lore.config` under the `"scip"` key, with
 * the same layering as LSP config: file settings ← explicit overrides.
 * Execution capabilities are resolved exclusively from the separate,
 * host-supplied `IndexExecutionOptions` argument.
 */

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
import type { ScipIndexerRegistry, ScipIndexerRegistryOverrides } from './registry.js';
import { mergeScipIndexerRegistry } from './registry.js';

// ─── Effective settings ───────────────────────────────────────────────────────

export const DEFAULT_SCIP_ENABLED = true;
export const DEFAULT_SCIP_TIMEOUT_MS = 120_000; // 2 minutes per indexer run
export const DEFAULT_SCIP_C_FAMILY_TIMEOUT_MS = 600_000; // 10 minutes
export const DEFAULT_SCIP_CONCURRENCY = 2;
export const MIN_SCIP_CONCURRENCY = 1;
export const MAX_SCIP_CONCURRENCY = 16;

export interface EffectiveScipSettings {
  enabled: boolean;
  /** Per-indexer execution timeout in milliseconds. */
  timeoutMs: number;
  /** False only when timeoutMs came from Lore's default rather than configuration. */
  timeoutMsExplicit?: boolean;
  /** Maximum number of SCIP indexer invocations to run concurrently (1..16). */
  concurrency?: number;
  /** Host-authorized permission to start configured SCIP indexers. */
  allowIndexerExecution: boolean;
  /** Host-authorized permission to run configure/build tools. */
  allowBuildExecution: boolean;
  /** Host-authorized permission to download or install missing indexers. */
  allowAutoInstall: boolean;
  /** Host-approved roots for custom cwd, compdb paths, and precomputed SCIP data. */
  allowedCwdRoots: readonly string[];
  /** Merged indexer registry (defaults + overrides). */
  indexers: ScipIndexerRegistry;
  /**
   * Optional path to a directory containing pre-computed SCIP index files.
    * It must remain under the project or a host-approved root. If set, Lore
    * reads `<dir>/<language>.scip` instead of running indexers.
   */
  indexDir: string | null;
}

export interface ScipSettingsOverrides {
  enabled?: boolean;
  timeoutMs?: number;
  /** Internal provenance retained when adapting EffectiveScipSettings. */
  timeoutMsExplicit?: boolean;
  /** Maximum number of SCIP indexer invocations to run concurrently (1..16). */
  concurrency?: number;
  /** Repository request only; cannot grant build execution without host permission. */
  allowBuildExecution?: boolean;
  /** Repository request only; cannot grant installation without host permission. */
  autoInstall?: boolean;
  indexers?: ScipIndexerRegistryOverrides;
  indexDir?: string | null;
}

// ─── Zod schema for .lore.config → scip section ──────────────────────────────

const ScipSchema = z
  .object({
    enabled: z.boolean().optional(),
    timeoutMs: z.number().int().positive().optional(),
    concurrency: z.number().int().min(MIN_SCIP_CONCURRENCY).max(MAX_SCIP_CONCURRENCY).optional(),
    allowBuildExecution: z.boolean().optional(),
    autoInstall: z.boolean().optional(),
    indexDir: z.string().optional(),
    indexers: z.record(z.string(), CommandOverrideSchema).optional(),
  })
  .strict();

function normalizeScipConcurrency(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_SCIP_CONCURRENCY;
  return Math.max(MIN_SCIP_CONCURRENCY, Math.min(MAX_SCIP_CONCURRENCY, Math.trunc(value)));
}

// ─── Config loaders ───────────────────────────────────────────────────────────

export function loadScipSettingsFromLoreConfig(
  rootDir: string,
  rawConfig?: RawLoreConfig | null,
): ScipSettingsOverrides {
  const scip = parseLoreConfigSection(rootDir, 'scip', ScipSchema, rawConfig);
  if (!scip) return {};

  return {
    ...(scip.enabled !== undefined && { enabled: scip.enabled }),
    ...(scip.timeoutMs !== undefined && { timeoutMs: scip.timeoutMs }),
    ...(scip.concurrency !== undefined && { concurrency: scip.concurrency }),
    ...(scip.allowBuildExecution !== undefined && { allowBuildExecution: scip.allowBuildExecution }),
    ...(scip.autoInstall !== undefined && { autoInstall: scip.autoInstall }),
    ...(scip.indexDir !== undefined && { indexDir: scip.indexDir }),
    ...(scip.indexers && { indexers: scip.indexers as ScipIndexerRegistryOverrides }),
  };
}

export function resolveEffectiveScipSettings(
  configSettings: ScipSettingsOverrides = {},
  explicitOverrides: ScipSettingsOverrides = {},
  trustedExecution: IndexExecutionOptions = {},
): EffectiveScipSettings {
  const execution = resolveIndexExecutionPolicy(trustedExecution);
  // Command/argument/cwd changes are inert unless the host explicitly trusts
  // custom SCIP commands.
  const mergedOverrides = mergeCommandOverrides(
    configSettings.indexers,
    explicitOverrides.indexers,
    execution.allowCustomIndexerCommands,
  );

  return {
    enabled: explicitOverrides.enabled ?? configSettings.enabled ?? DEFAULT_SCIP_ENABLED,
    timeoutMs: explicitOverrides.timeoutMs ?? configSettings.timeoutMs ?? DEFAULT_SCIP_TIMEOUT_MS,
    timeoutMsExplicit: explicitOverrides.timeoutMsExplicit
      ?? (explicitOverrides.timeoutMs !== undefined || configSettings.timeoutMs !== undefined),
    concurrency: normalizeScipConcurrency(
      explicitOverrides.concurrency ?? configSettings.concurrency,
    ),
    allowIndexerExecution: execution.allowIndexerExecution,
    allowBuildExecution:
      execution.allowBuildExecution
      && (explicitOverrides.allowBuildExecution ?? configSettings.allowBuildExecution ?? true),
    allowAutoInstall:
      execution.allowAutoInstall
      && (explicitOverrides.autoInstall ?? configSettings.autoInstall ?? true),
    allowedCwdRoots: execution.allowedCwdRoots,
    indexers: mergeScipIndexerRegistry(mergedOverrides),
    indexDir: explicitOverrides.indexDir ?? configSettings.indexDir ?? null,
  };
}
