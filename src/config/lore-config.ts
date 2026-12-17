/**
 * @module config/lore-config
 *
 * Shared reader and untrusted-override helpers for repository `.lore.config`
 * files. Repository configuration values are always treated as untrusted
 * requests; host execution grants remain separate and explicit.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

export type RawLoreConfig = Record<string, unknown>;

export interface CommandOverride {
  command?: string;
  args?: string[];
  cwd?: string;
}

/** Shared Zod schema for per-language command/args/cwd overrides in `.lore.config`. */
export const CommandOverrideSchema = z
  .object({
    command: z.string().trim().min(1).optional(),
    args: z.array(z.string()).optional(),
    cwd: z.string().optional(),
  })
  .strict()
  .refine(
    (value) => value.command !== undefined || value.args !== undefined || value.cwd !== undefined,
    { message: 'must provide at least one of "command", "args", or "cwd"' },
  );

/**
 * Read and parse `<rootDir>/.lore.config` once.
 * Returns `null` when the file does not exist.
 */
export function readRawLoreConfig(rootDir: string): RawLoreConfig | null {
  const configPath = join(rootDir, '.lore.config');
  if (!existsSync(configPath)) return null;

  let parsedConfig: unknown;
  try {
    parsedConfig = JSON.parse(readFileSync(configPath, 'utf8')) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid .lore.config: ${message}`);
  }

  if (typeof parsedConfig !== 'object' || parsedConfig === null || Array.isArray(parsedConfig)) {
    throw new Error('Invalid .lore.config: root must be a JSON object');
  }

  return parsedConfig as RawLoreConfig;
}

/**
 * Read and validate one named top-level section from `<rootDir>/.lore.config`.
 * Returns `undefined` when the file or section is absent; throws a formatted
 * error when the section fails schema validation.
 */
export function parseLoreConfigSection<T>(
  rootDir: string,
  sectionKey: string,
  schema: z.ZodType<T>,
  rawConfig?: RawLoreConfig | null,
): T | undefined {
  const parsedConfig = rawConfig !== undefined ? rawConfig : readRawLoreConfig(rootDir);
  if (!parsedConfig || !Object.prototype.hasOwnProperty.call(parsedConfig, sectionKey)) {
    return undefined;
  }

  const parsed = schema.safeParse(parsedConfig[sectionKey]);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(
      `Invalid .lore.config ${sectionKey} settings: ${issue?.path.join('.') ?? sectionKey} ${issue?.message ?? 'invalid value'}`,
    );
  }
  return parsed.data;
}

/**
 * Merge per-language command overrides only when the caller's explicit host
 * grant (`allowCustomCommands`) is true. When false, all untrusted command,
 * args, and cwd overrides are dropped.
 */
export function mergeCommandOverrides<T extends CommandOverride>(
  configOverrides: Partial<Record<string, T>> | undefined,
  explicitOverrides: Partial<Record<string, T>> | undefined,
  allowCustomCommands: boolean,
): Partial<Record<string, T>> {
  if (!allowCustomCommands) return {};

  const merged: Partial<Record<string, T>> = { ...(configOverrides ?? {}) };
  for (const [lang, override] of Object.entries(explicitOverrides ?? {})) {
    const existing = merged[lang];
    if (existing && override) {
      merged[lang] = {
        ...existing,
        ...override,
        command: override.command ?? existing.command,
        args: override.args ?? existing.args,
        ...(override.cwd !== undefined
          ? { cwd: override.cwd }
          : existing.cwd !== undefined
            ? { cwd: existing.cwd }
            : {}),
      };
    } else if (override) {
      merged[lang] = override;
    }
  }
  return merged;
}
