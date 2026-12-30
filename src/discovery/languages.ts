/**
 * @module discovery/languages
 *
 * Canonical registry of source code languages recognized during workspace walk
 * and manifest-based unit discovery.
 */

export interface LanguageDescriptor {
  readonly id: string;
  readonly ecosystem: string;
  readonly extensions: readonly string[];
  readonly manifests?: readonly string[];
}

export const LANGUAGES: readonly LanguageDescriptor[] = Object.freeze([
  { id: 'ada',        ecosystem: 'ada',      extensions: ['.ads', '.adb', '.ada'], manifests: ['alire.toml', '.gpr'] },
  { id: 'bash',       ecosystem: 'bash',     extensions: ['.sh', '.bash', '.zsh'] },
  { id: 'c',          ecosystem: 'c-family', extensions: ['.c', '.h'], manifests: ['compile_commands.json', 'CMakeLists.txt', 'meson.build', 'Makefile'] },
  { id: 'cpp',        ecosystem: 'c-family', extensions: ['.cpp', '.cc', '.cxx', '.c++', '.C', '.h', '.hpp', '.hh', '.hxx', '.h++', '.inl', '.ipp'], manifests: ['compile_commands.json', 'CMakeLists.txt', 'meson.build', 'Makefile'] },
  { id: 'csharp',     ecosystem: 'dotnet',   extensions: ['.cs'], manifests: ['.sln', '.slnx', '.csproj'] },
  { id: 'dart',       ecosystem: 'dart',     extensions: ['.dart'], manifests: ['pubspec.yaml'] },
  { id: 'elixir',     ecosystem: 'elixir',   extensions: ['.ex', '.exs'], manifests: ['mix.exs'] },
  { id: 'elm',        ecosystem: 'elm',      extensions: ['.elm'], manifests: ['elm.json'] },
  { id: 'erlang',     ecosystem: 'erlang',   extensions: ['.erl', '.hrl'], manifests: ['rebar.config', 'build_info.json', 'erlang.mk'] },
  { id: 'go',         ecosystem: 'go',       extensions: ['.go'], manifests: ['go.mod'] },
  { id: 'haskell',    ecosystem: 'haskell',  extensions: ['.hs'], manifests: ['stack.yaml', 'cabal.project'] },
  { id: 'java',       ecosystem: 'jvm',      extensions: ['.java'], manifests: ['settings.gradle.kts', 'settings.gradle', 'pom.xml', 'build.gradle.kts', 'build.gradle'] },
  { id: 'javascript', ecosystem: 'js-ts',    extensions: ['.js', '.jsx', '.mjs', '.cjs'], manifests: ['jsconfig.json', 'tsconfig.json', 'package.json'] },
  { id: 'julia',      ecosystem: 'julia',    extensions: ['.jl'], manifests: ['Project.toml'] },
  { id: 'kotlin',     ecosystem: 'jvm',      extensions: ['.kt', '.kts'], manifests: ['settings.gradle.kts', 'settings.gradle', 'build.gradle.kts', 'build.gradle', 'pom.xml'] },
  { id: 'lua',        ecosystem: 'lua',      extensions: ['.lua'] },
  { id: 'objc',       ecosystem: 'c-family', extensions: ['.m', '.mm', '.h'], manifests: ['compile_commands.json', 'CMakeLists.txt', 'Package.swift'] },
  { id: 'ocaml',      ecosystem: 'ocaml',    extensions: ['.ml', '.mli'], manifests: ['dune-project'] },
  { id: 'php',        ecosystem: 'php',      extensions: ['.php'], manifests: ['composer.json'] },
  { id: 'python',     ecosystem: 'python',   extensions: ['.py'], manifests: ['pyproject.toml', 'pyrightconfig.json', 'setup.cfg', 'setup.py'] },
  { id: 'ruby',       ecosystem: 'ruby',     extensions: ['.rb'], manifests: ['Gemfile', '.gemspec'] },
  { id: 'rust',       ecosystem: 'rust',     extensions: ['.rs'], manifests: ['Cargo.toml'] },
  { id: 'scala',      ecosystem: 'jvm',      extensions: ['.scala', '.sc'], manifests: ['build.sbt', 'pom.xml', 'build.gradle'] },
  { id: 'swift',      ecosystem: 'swift',    extensions: ['.swift'], manifests: ['Package.swift'] },
  { id: 'typescript', ecosystem: 'js-ts',    extensions: ['.ts', '.tsx', '.mts', '.cts'], manifests: ['tsconfig.json', 'package.json'] },
  { id: 'zig',        ecosystem: 'zig',      extensions: ['.zig'], manifests: ['build.zig'] },
]);

const BY_ID = new Map<string, LanguageDescriptor>(LANGUAGES.map((d) => [d.id, d]));

const EXACT_EXT_TO_LANGS = new Map<string, string[]>();
const LOWER_EXT_TO_LANGS = new Map<string, string[]>();
const addExtension = (map: Map<string, string[]>, ext: string, id: string): void => {
  const existing = map.get(ext);
  if (existing) {
    if (!existing.includes(id)) existing.push(id);
  } else {
    map.set(ext, [id]);
  }
};
for (const desc of LANGUAGES) {
  for (const ext of desc.extensions) {
    addExtension(EXACT_EXT_TO_LANGS, ext, desc.id);
    addExtension(LOWER_EXT_TO_LANGS, ext.toLowerCase(), desc.id);
  }
}

/** Return all canonical Lore language IDs matching a file path's extension. */
export function detectLanguages(filePath: string): readonly string[] {
  const dot = filePath.lastIndexOf('.');
  if (dot < 0) return [];
  const ext = filePath.slice(dot);
  return EXACT_EXT_TO_LANGS.get(ext) ?? LOWER_EXT_TO_LANGS.get(ext.toLowerCase()) ?? [];
}

/** Detect canonical Lore language ID from a file path, optionally constrained to `allowedLanguages`. */
export function detectLanguage(filePath: string, allowedLanguages?: ReadonlySet<string> | null): string | null {
  const candidates = detectLanguages(filePath);
  if (candidates.length === 0) return null;
  if (allowedLanguages) {
    return candidates.find((lang) => allowedLanguages.has(lang)) ?? null;
  }
  return candidates[0] ?? null;
}

/** Normalize a caller-provided language filter list into a lowercase lookup set, or `null` when unfiltered. */
export function normalizeAllowedLanguages(languages?: readonly string[]): ReadonlySet<string> | null {
  const normalized = (languages ?? [])
    .map((lang) => lang.trim().toLowerCase())
    .filter(Boolean);
  return normalized.length > 0 ? new Set(normalized) : null;
}

const SCIP_LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
  'c++': 'cpp',
  cxx: 'cpp',
  'c#': 'csharp',
  cs: 'csharp',
  ts: 'typescript',
  tsx: 'typescript',
  typescriptreact: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  javascriptreact: 'javascript',
  py: 'python',
  rs: 'rust',
  rb: 'ruby',
  kt: 'kotlin',
  golang: 'go',
  'objective-c': 'objc',
  'objective-c++': 'objc',
  shell: 'bash',
  sh: 'bash',
  spark: 'ada',
  erl: 'erlang',
};

/** Normalize a SCIP document language string or fall back to file extension, optionally constrained to `allowedLanguages`. */
export function resolveLanguage(
  scipLanguage: string | undefined,
  filePath: string,
  allowedLanguages?: ReadonlySet<string> | null,
): string | null {
  const byExt = detectLanguage(filePath, allowedLanguages);
  if (!scipLanguage) return byExt;
  const norm = scipLanguage.trim().toLowerCase();
  const resolved = BY_ID.has(norm) ? norm : (SCIP_LANGUAGE_ALIASES[norm] ?? null);
  if (resolved && (!allowedLanguages || allowedLanguages.has(resolved))) {
    return resolved;
  }
  return byExt;
}

export function getEcosystem(language: string): string {
  return BY_ID.get(language)?.ecosystem ?? language;
}
