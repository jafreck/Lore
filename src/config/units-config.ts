/**
 * @module config/units-config
 *
 * Configuration parser for the `.lore.config` `"units"` section.
 *
 * Repository configuration values are untrusted requests; path fields are
 * strictly validated to reject absolute paths, backslashes, and `..`
 * traversal segments.
 */

import { z } from 'zod';
import { parseLoreConfigSection, type RawLoreConfig } from './lore-config.js';

export type ProjectUnitTier = 'required' | 'best-effort';

export interface UnitConfigEntry {
  id?: string;
  root: string;
  ecosystem: string;
  tier?: ProjectUnitTier;
  scip?: { enabled?: boolean; compdbPath?: string };
  lsp?: { enabled?: boolean };
}

export interface UnitsSettingsOverrides {
  discovery?: 'auto' | 'manual';
  include?: UnitConfigEntry[];
  exclude?: string[];
  tiers?: Record<string, ProjectUnitTier>;
}

const ProjectUnitTierSchema = z.enum(['required', 'best-effort']);

function isSafeRepoRelativePath(value: string): boolean {
  if (value.length === 0) return false;
  if (value.includes('\0') || value.includes('\\')) return false;
  if (value.startsWith('/') || /^[a-zA-Z]:/u.test(value)) return false;
  const segments = value.split('/');
  if (segments.some((segment) => segment === '..')) return false;
  return true;
}

const SafeRelativePathSchema = z
  .string()
  .trim()
  .min(1, 'must be a non-empty relative path')
  .refine(
    isSafeRepoRelativePath,
    'must be a repository-relative POSIX path without absolute prefixes, backslashes, or ".." segments',
  );

const UnitScipConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    compdbPath: SafeRelativePathSchema.optional(),
  })
  .strict();

const UnitLspConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
  })
  .strict();

const UnitConfigEntrySchema = z
  .object({
    id: z.string().trim().min(1).optional(),
    root: SafeRelativePathSchema,
    ecosystem: z.string().trim().min(1),
    tier: ProjectUnitTierSchema.optional(),
    scip: UnitScipConfigSchema.optional(),
    lsp: UnitLspConfigSchema.optional(),
  })
  .strict();

const UnitsSchema = z
  .object({
    discovery: z.enum(['auto', 'manual']).optional(),
    include: z.array(UnitConfigEntrySchema).optional(),
    exclude: z.array(z.string().trim().min(1)).optional(),
    tiers: z.record(z.string().trim().min(1), ProjectUnitTierSchema).optional(),
  })
  .strict();

/**
 * Load and validate the `"units"` section from `<rootDir>/.lore.config`.
 * Returns `undefined` when `.lore.config` or its `"units"` section is absent.
 */
export function loadUnitsSettingsFromLoreConfig(
  rootDir: string,
  rawConfig?: RawLoreConfig | null,
): UnitsSettingsOverrides | undefined {
  const units = parseLoreConfigSection(rootDir, 'units', UnitsSchema, rawConfig);
  if (!units) return undefined;

  return {
    ...(units.discovery !== undefined && { discovery: units.discovery }),
    ...(units.include !== undefined && { include: units.include }),
    ...(units.exclude !== undefined && { exclude: units.exclude }),
    ...(units.tiers !== undefined && { tiers: units.tiers }),
  };
}

/**
 * Merge repository `.lore.config` unit settings with explicit programmatic
 * overrides. Returns `undefined` when neither side provides overrides.
 */
export function mergeUnitsSettings(
  configSettings?: UnitsSettingsOverrides,
  explicitOverrides?: UnitsSettingsOverrides,
): UnitsSettingsOverrides | undefined {
  if (!configSettings && !explicitOverrides) return undefined;

  const discovery = explicitOverrides?.discovery ?? configSettings?.discovery;
  const include = explicitOverrides?.include ?? configSettings?.include;
  const exclude = explicitOverrides?.exclude ?? configSettings?.exclude;
  const tiers = configSettings?.tiers || explicitOverrides?.tiers
    ? { ...(configSettings?.tiers ?? {}), ...(explicitOverrides?.tiers ?? {}) }
    : undefined;

  return {
    ...(discovery !== undefined && { discovery }),
    ...(include !== undefined && { include }),
    ...(exclude !== undefined && { exclude }),
    ...(tiers !== undefined && { tiers }),
  };
}
