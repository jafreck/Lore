/**
 * @module config/units-config
 *
 * Strict reader and merger for the optional `.lore.config` `"units"` section.
 * Only supports root-relative `exclude` globs and per-unit/language/ecosystem
 * validation `tiers`. Repository config never grants execution authority or
 * arbitrary filesystem paths.
 */

import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { parseLoreConfigSection, type RawLoreConfig } from './lore-config.js';

export type ProjectUnitTier = 'required' | 'best-effort';

export interface UnitsSettingsOverrides {
  exclude?: string[];
  tiers?: Record<string, ProjectUnitTier>;
}

const UnitTierSchema = z.enum(['required', 'best-effort']);

const RelativeGlobSchema = z
  .string()
  .trim()
  .min(1)
  .refine(
    (value) =>
      !isAbsolute(value)
      && !value.startsWith('/')
      && !value.includes('\\')
      && !/^[A-Za-z]:/u.test(value)
      && !value.split('/').includes('..'),
    { message: 'must be a root-relative POSIX glob without "..", backslashes, or leading "/"' },
  );

const UnitsConfigSchema = z
  .object({
    exclude: z.array(RelativeGlobSchema).optional(),
    tiers: z.record(z.string().trim().min(1), UnitTierSchema).optional(),
  })
  .strict();

/** Load the optional `units` section from `<rootDir>/.lore.config`. */
export function loadUnitsSettingsFromLoreConfig(
  rootDir: string,
  rawConfig?: RawLoreConfig | null,
): UnitsSettingsOverrides | undefined {
  return parseLoreConfigSection(rootDir, 'units', UnitsConfigSchema, rawConfig);
}

/**
 * Merge repository-configured and explicit unit settings.
 * `exclude` arrays are unioned (deduplicated); `tiers` entries from `explicit`
 * take precedence over `configured`.
 */
export function mergeUnitsSettings(
  configured?: UnitsSettingsOverrides,
  explicit?: UnitsSettingsOverrides,
): UnitsSettingsOverrides | undefined {
  if (configured === undefined && explicit === undefined) return undefined;

  const merged: UnitsSettingsOverrides = {};
  if (configured?.exclude !== undefined || explicit?.exclude !== undefined) {
    merged.exclude = [
      ...new Set([...(configured?.exclude ?? []), ...(explicit?.exclude ?? [])]),
    ];
  }
  if (configured?.tiers !== undefined || explicit?.tiers !== undefined) {
    merged.tiers = {
      ...(configured?.tiers ?? {}),
      ...(explicit?.tiers ?? {}),
    };
  }
  return merged;
}
