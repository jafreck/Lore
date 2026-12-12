/** Configuration and profile resolution for index-health validation. */

import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { parseLoreConfigSection, type RawLoreConfig } from '../config/lore-config.js';
import { RESOLUTION_METHODS, RESOLVED_METHODS, type ResolutionMethod } from '../resolution/resolution-method.js';

export const VALIDATION_PROFILES = ['standard', 'strict', 'migration-grade'] as const;
export type ValidationProfile = (typeof VALIDATION_PROFILES)[number];

export interface RequiredIndexSymbol {
  name: string;
  path?: string;
  kind?: string;
}

export interface RequiredIndexCall {
  caller: RequiredIndexSymbol;
  callee: RequiredIndexSymbol;
  resolutionMethod?: ResolutionMethod;
}

/** Thresholds apply to the selected index as a whole or to one language. */
export interface IndexCoverageThresholds {
  minFiles?: number;
  minSymbols?: number;
  minCallRefs?: number;
  minTypeRefs?: number;
  minImports?: number;
  minSymbolCoverage?: number;
  minCallResolutionRate?: number;
  minTypeResolutionRate?: number;
  minImportResolutionRate?: number;
  maxSymbolLessFiles?: number;
  maxInvalidSpans?: number;
  maxDuplicateSymbols?: number;
  maxUnresolvedInternalRefs?: number;
}

export interface IndexValidationPolicy {
  profile?: ValidationProfile;
  /** Relative-path globs selecting files to validate. Defaults to every indexed file. */
  includeGlobs?: string[];
  /** Relative-path globs removed from the selected set. */
  excludeGlobs?: string[];
  /** Each glob must match, and every matching file must contain a symbol. */
  requiredGlobs?: string[];
  requiredSymbols?: RequiredIndexSymbol[];
  requiredCalls?: RequiredIndexCall[];
  thresholds?: IndexCoverageThresholds;
  /** Threshold overrides keyed by Lore language name. */
  languages?: Record<string, IndexCoverageThresholds>;
  /** Threshold overrides keyed by project unit key (e.g. "go:services/api"). */
  units?: Record<string, IndexCoverageThresholds>;
  /** Languages whose structural coverage is required (all others default to best-effort when specified). */
  requiredLanguages?: string[];
  /** Languages whose structural coverage is best-effort (missing symbols emit warnings instead of errors). */
  bestEffortLanguages?: string[];
  requireStructuralIndex?: boolean;
  requireValidSpans?: boolean;
  requireIndexerSuccess?: boolean;
  requireProvenance?: boolean;
  /** Require executed C/C++ SCIP compiler diagnostics (rejecting precomputed-only or unverified native baselines). */
  requireExecutedCompilerDiagnostics?: boolean;
  failOnWarnings?: boolean;
  maxBaselineAgeSeconds?: number;
  maxDirtyFiles?: number;
}

export interface ResolvedIndexValidationPolicy extends IndexValidationPolicy {
  profile: ValidationProfile;
  includeGlobs: string[];
  excludeGlobs: string[];
  requiredGlobs: string[];
  thresholds: IndexCoverageThresholds;
  languages: Record<string, IndexCoverageThresholds>;
  units: Record<string, IndexCoverageThresholds>;
  requireStructuralIndex: boolean;
  requireValidSpans: boolean;
  requireIndexerSuccess: boolean;
  requireProvenance: boolean;
  requireExecutedCompilerDiagnostics: boolean;
  failOnWarnings: boolean;
}

const RateSchema = z.number().min(0).max(1);
const CountSchema = z.number().int().min(0);
const RequiredSymbolSchema = z.object({
  name: z.string().min(1),
  path: z.string().min(1).refine(value => !isAbsolute(value) && !value.includes('\\')
    && !/^[A-Za-z]:/u.test(value) && !value.split('/').includes('..'), 'must be a root-relative file path')
    .transform(value => value.replace(/^(\.\/)+/u, '')).optional(),
  kind: z.string().min(1).optional(),
}).strict();
const RequiredCallSchema = z.object({
  caller: RequiredSymbolSchema,
  callee: RequiredSymbolSchema,
  resolutionMethod: z.enum(RESOLUTION_METHODS).refine(value => RESOLVED_METHODS.has(value),
    'must identify a resolved internal call').optional(),
}).strict();
const ThresholdSchema = z.object({
  minFiles: CountSchema.optional(),
  minSymbols: CountSchema.optional(),
  minCallRefs: CountSchema.optional(),
  minTypeRefs: CountSchema.optional(),
  minImports: CountSchema.optional(),
  minSymbolCoverage: RateSchema.optional(),
  minCallResolutionRate: RateSchema.optional(),
  minTypeResolutionRate: RateSchema.optional(),
  minImportResolutionRate: RateSchema.optional(),
  maxSymbolLessFiles: CountSchema.optional(),
  maxInvalidSpans: CountSchema.optional(),
  maxDuplicateSymbols: CountSchema.optional(),
  maxUnresolvedInternalRefs: CountSchema.optional(),
}).strict();

const ValidationSchema = z.object({
  profile: z.enum(VALIDATION_PROFILES).optional(),
  includeGlobs: z.array(z.string().min(1)).optional(),
  excludeGlobs: z.array(z.string().min(1)).optional(),
  requiredGlobs: z.array(z.string().min(1)).optional(),
  requiredSymbols: z.array(RequiredSymbolSchema).optional(),
  requiredCalls: z.array(RequiredCallSchema).optional(),
  thresholds: ThresholdSchema.optional(),
  languages: z.record(z.string(), ThresholdSchema).optional(),
  units: z.record(z.string(), ThresholdSchema).optional(),
  requiredLanguages: z.array(z.string().min(1)).optional(),
  bestEffortLanguages: z.array(z.string().min(1)).optional(),
  requireStructuralIndex: z.boolean().optional(),
  requireValidSpans: z.boolean().optional(),
  requireIndexerSuccess: z.boolean().optional(),
  requireProvenance: z.boolean().optional(),
  requireExecutedCompilerDiagnostics: z.boolean().optional(),
  failOnWarnings: z.boolean().optional(),
  maxBaselineAgeSeconds: CountSchema.optional(),
  maxDirtyFiles: CountSchema.optional(),
}).strict();

/** Load the optional `validation` section from a repository `.lore.config`. */
export function loadValidationPolicyFromLoreConfig(
  rootDir: string,
  rawConfig?: RawLoreConfig | null,
): IndexValidationPolicy | undefined {
  return parseLoreConfigSection(rootDir, 'validation', ValidationSchema, rawConfig);
}

/**
 * Resolve profile defaults and merge repository settings with explicit
 * overrides. Arrays supplied by the explicit policy replace configured arrays;
 * threshold maps are merged field-by-field.
 */
export function resolveIndexValidationPolicy(
  configured: IndexValidationPolicy = {},
  explicit: IndexValidationPolicy = {},
): ResolvedIndexValidationPolicy {
  const profile = explicit.profile ?? configured.profile ?? 'standard';
  const strict = profile === 'strict' || profile === 'migration-grade';
  const migrationGrade = profile === 'migration-grade';
  const requiredSymbols = explicit.requiredSymbols ?? configured.requiredSymbols;
  const requiredCalls = explicit.requiredCalls ?? configured.requiredCalls;
  const requiredLanguages = explicit.requiredLanguages ?? configured.requiredLanguages;
  const bestEffortLanguages = explicit.bestEffortLanguages ?? configured.bestEffortLanguages;
  const mergedLanguages: Record<string, IndexCoverageThresholds> = {};
  for (const language of new Set([
    ...Object.keys(configured.languages ?? {}),
    ...Object.keys(explicit.languages ?? {}),
  ])) {
    mergedLanguages[language] = {
      ...(configured.languages?.[language] ?? {}),
      ...(explicit.languages?.[language] ?? {}),
    };
  }
  const mergedUnits: Record<string, IndexCoverageThresholds> = {};
  for (const unitKey of new Set([
    ...Object.keys(configured.units ?? {}),
    ...Object.keys(explicit.units ?? {}),
  ])) {
    mergedUnits[unitKey] = {
      ...(configured.units?.[unitKey] ?? {}),
      ...(explicit.units?.[unitKey] ?? {}),
    };
  }

  return {
    profile,
    includeGlobs: explicit.includeGlobs ?? configured.includeGlobs ?? ['**/*'],
    excludeGlobs: explicit.excludeGlobs ?? configured.excludeGlobs ?? [],
    requiredGlobs: explicit.requiredGlobs ?? configured.requiredGlobs ?? [],
    ...(requiredSymbols !== undefined && { requiredSymbols: z.array(RequiredSymbolSchema).parse(requiredSymbols) }),
    ...(requiredCalls !== undefined && { requiredCalls: z.array(RequiredCallSchema).parse(requiredCalls) }),
    thresholds: {
      ...(strict ? { maxSymbolLessFiles: 0 } : {}),
      ...(configured.thresholds ?? {}),
      ...(explicit.thresholds ?? {}),
    },
    languages: mergedLanguages,
    units: mergedUnits,
    ...(requiredLanguages !== undefined && { requiredLanguages: [...requiredLanguages] }),
    ...(bestEffortLanguages !== undefined && { bestEffortLanguages: [...bestEffortLanguages] }),
    requireStructuralIndex:
      explicit.requireStructuralIndex
      ?? configured.requireStructuralIndex
      ?? strict,
    requireValidSpans:
      explicit.requireValidSpans
      ?? configured.requireValidSpans
      ?? strict,
    requireIndexerSuccess:
      explicit.requireIndexerSuccess
      ?? configured.requireIndexerSuccess
      ?? strict,
    requireProvenance:
      explicit.requireProvenance
      ?? configured.requireProvenance
      ?? migrationGrade,
    requireExecutedCompilerDiagnostics:
      explicit.requireExecutedCompilerDiagnostics
      ?? configured.requireExecutedCompilerDiagnostics
      ?? false,
    failOnWarnings:
      explicit.failOnWarnings
      ?? configured.failOnWarnings
      ?? false,
    ...(explicit.maxBaselineAgeSeconds !== undefined
      ? { maxBaselineAgeSeconds: explicit.maxBaselineAgeSeconds }
      : configured.maxBaselineAgeSeconds !== undefined
        ? { maxBaselineAgeSeconds: configured.maxBaselineAgeSeconds }
        : {}),
    ...(explicit.maxDirtyFiles !== undefined
      ? { maxDirtyFiles: explicit.maxDirtyFiles }
      : configured.maxDirtyFiles !== undefined
        ? { maxDirtyFiles: configured.maxDirtyFiles }
        : {}),
  };
}

export function parseValidationProfile(value: string | undefined): ValidationProfile | undefined {
  if (value === undefined) return undefined;
  if ((VALIDATION_PROFILES as readonly string[]).includes(value)) {
    return value as ValidationProfile;
  }
  throw new Error(
    `unknown validation profile "${value}"; expected ${VALIDATION_PROFILES.join(', ')}`,
  );
}