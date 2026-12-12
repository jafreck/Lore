/**
 * @module languages/registry
 *
 * Canonical language registry shared across discovery, SCIP, LSP, metrics,
 * resolution, storage, validation, and serving layers.
 *
 * This module has zero internal dependencies so any layer can import it
 * without introducing import cycles or violating layer boundaries.
 */

export type LanguageEcosystem =
  | 'js-ts'
  | 'c-family'
  | 'jvm'
  | 'python'
  | 'go'
  | 'rust'
  | 'dotnet'
  | 'ruby'
  | 'php'
  | 'swift'
  | 'dart'
  | 'idl'
  | string;

export type CommentStyle = 'slash' | 'hash' | 'dash' | 'ocaml';

export interface LanguageDescriptor {
  readonly id: string;
  readonly ecosystem: LanguageEcosystem;
  readonly extensions: readonly string[];
  readonly commentStyle: CommentStyle;
  readonly indentNesting?: boolean;
  readonly keywordLogic?: boolean;
  readonly defaultTier: 'required' | 'best-effort';
  readonly manifestFiles?: readonly string[];
}

export const LANGUAGE_REGISTRY: readonly LanguageDescriptor[] = Object.freeze([
  {
    id: 'typescript',
    ecosystem: 'js-ts',
    extensions: ['.ts', '.tsx'],
    commentStyle: 'slash',
    defaultTier: 'required',
    manifestFiles: ['tsconfig.json', 'package.json'],
  },
  {
    id: 'javascript',
    ecosystem: 'js-ts',
    extensions: ['.js', '.jsx', '.mjs', '.cjs'],
    commentStyle: 'slash',
    defaultTier: 'required',
    manifestFiles: ['jsconfig.json', 'tsconfig.json', 'package.json'],
  },
  {
    id: 'c',
    ecosystem: 'c-family',
    extensions: ['.c', '.h'],
    commentStyle: 'slash',
    defaultTier: 'required',
    manifestFiles: ['compile_commands.json', 'CMakeLists.txt', 'meson.build', 'configure.ac', 'Makefile'],
  },
  {
    id: 'cpp',
    ecosystem: 'c-family',
    extensions: ['.C', '.cpp', '.cc', '.cxx', '.c++', '.hpp', '.hh', '.hxx', '.h++'],
    commentStyle: 'slash',
    defaultTier: 'required',
    manifestFiles: ['compile_commands.json', 'CMakeLists.txt', 'meson.build', 'configure.ac', 'Makefile'],
  },
  {
    id: 'objc',
    ecosystem: 'c-family',
    extensions: ['.m', '.mm'],
    commentStyle: 'slash',
    defaultTier: 'required',
    manifestFiles: ['compile_commands.json', 'CMakeLists.txt', 'Package.swift'],
  },
  {
    id: 'java',
    ecosystem: 'jvm',
    extensions: ['.java'],
    commentStyle: 'slash',
    defaultTier: 'required',
    manifestFiles: ['pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'],
  },
  {
    id: 'kotlin',
    ecosystem: 'jvm',
    extensions: ['.kt', '.kts'],
    commentStyle: 'slash',
    defaultTier: 'required',
    manifestFiles: ['settings.gradle.kts', 'settings.gradle', 'build.gradle.kts', 'build.gradle', 'pom.xml'],
  },
  {
    id: 'scala',
    ecosystem: 'jvm',
    extensions: ['.scala', '.sc'],
    commentStyle: 'slash',
    defaultTier: 'required',
    manifestFiles: ['build.sbt', 'pom.xml', 'build.gradle'],
  },
  {
    id: 'python',
    ecosystem: 'python',
    extensions: ['.py'],
    commentStyle: 'hash',
    indentNesting: true,
    keywordLogic: true,
    defaultTier: 'required',
    manifestFiles: ['pyproject.toml', 'pyrightconfig.json', 'setup.cfg', 'setup.py', 'requirements.txt'],
  },
  {
    id: 'go',
    ecosystem: 'go',
    extensions: ['.go'],
    commentStyle: 'slash',
    defaultTier: 'required',
    manifestFiles: ['go.work', 'go.mod'],
  },
  {
    id: 'rust',
    ecosystem: 'rust',
    extensions: ['.rs'],
    commentStyle: 'slash',
    defaultTier: 'required',
    manifestFiles: ['Cargo.toml'],
  },
  {
    id: 'csharp',
    ecosystem: 'dotnet',
    extensions: ['.cs'],
    commentStyle: 'slash',
    defaultTier: 'required',
    manifestFiles: ['.sln', '.csproj'],
  },
  {
    id: 'ruby',
    ecosystem: 'ruby',
    extensions: ['.rb'],
    commentStyle: 'hash',
    keywordLogic: true,
    defaultTier: 'required',
    manifestFiles: ['Gemfile'],
  },
  {
    id: 'php',
    ecosystem: 'php',
    extensions: ['.php'],
    commentStyle: 'slash',
    defaultTier: 'required',
    manifestFiles: ['composer.json'],
  },
  {
    id: 'swift',
    ecosystem: 'swift',
    extensions: ['.swift'],
    commentStyle: 'slash',
    defaultTier: 'required',
    manifestFiles: ['Package.swift'],
  },
  {
    id: 'dart',
    ecosystem: 'dart',
    extensions: ['.dart'],
    commentStyle: 'slash',
    defaultTier: 'required',
    manifestFiles: ['pubspec.yaml'],
  },
  {
    id: 'zig',
    ecosystem: 'zig',
    extensions: ['.zig'],
    commentStyle: 'slash',
    defaultTier: 'required',
    manifestFiles: ['build.zig'],
  },
  {
    id: 'elixir',
    ecosystem: 'elixir',
    extensions: ['.ex', '.exs'],
    commentStyle: 'hash',
    keywordLogic: true,
    defaultTier: 'required',
    manifestFiles: ['mix.exs'],
  },
  {
    id: 'lua',
    ecosystem: 'lua',
    extensions: ['.lua'],
    commentStyle: 'dash',
    keywordLogic: true,
    defaultTier: 'required',
  },
  {
    id: 'bash',
    ecosystem: 'bash',
    extensions: ['.sh', '.bash', '.zsh'],
    commentStyle: 'hash',
    defaultTier: 'required',
  },
  {
    id: 'ocaml',
    ecosystem: 'ocaml',
    extensions: ['.ml', '.mli'],
    commentStyle: 'ocaml',
    defaultTier: 'required',
    manifestFiles: ['dune-project'],
  },
  {
    id: 'haskell',
    ecosystem: 'haskell',
    extensions: ['.hs'],
    commentStyle: 'dash',
    indentNesting: true,
    defaultTier: 'required',
    manifestFiles: ['stack.yaml', 'cabal.project'],
  },
  {
    id: 'julia',
    ecosystem: 'julia',
    extensions: ['.jl'],
    commentStyle: 'hash',
    defaultTier: 'required',
    manifestFiles: ['Project.toml'],
  },
  {
    id: 'elm',
    ecosystem: 'elm',
    extensions: ['.elm'],
    commentStyle: 'dash',
    indentNesting: true,
    defaultTier: 'required',
    manifestFiles: ['elm.json'],
  },
]);

export const IDL_LANGUAGE_REGISTRY: readonly LanguageDescriptor[] = Object.freeze([
  {
    id: 'protobuf',
    ecosystem: 'idl',
    extensions: ['.proto'],
    commentStyle: 'slash',
    defaultTier: 'best-effort',
  },
  {
    id: 'graphql',
    ecosystem: 'idl',
    extensions: ['.graphql', '.gql'],
    commentStyle: 'hash',
    defaultTier: 'best-effort',
  },
  {
    id: 'wit',
    ecosystem: 'idl',
    extensions: ['.wit'],
    commentStyle: 'slash',
    defaultTier: 'best-effort',
  },
]);

function buildExtensionMap(descriptors: readonly LanguageDescriptor[]): Record<string, string> {
  const map: Record<string, string> = {};
  for (const descriptor of descriptors) {
    for (const ext of descriptor.extensions) {
      map[ext] = descriptor.id;
    }
  }
  return Object.freeze(map);
}

export const LANGUAGE_BY_ID: ReadonlyMap<string, LanguageDescriptor> = new Map(
  [...LANGUAGE_REGISTRY, ...IDL_LANGUAGE_REGISTRY].map((descriptor) => [descriptor.id, descriptor]),
);

export const CODE_EXT_TO_LANG: Record<string, string> = buildExtensionMap(LANGUAGE_REGISTRY);

export const IDL_EXT_TO_LANG: Record<string, string> = buildExtensionMap(IDL_LANGUAGE_REGISTRY);

export const SUPPORTED_CODE_LANGUAGES: readonly string[] = Object.freeze(
  [...new Set(LANGUAGE_REGISTRY.map((descriptor) => descriptor.id))].sort(),
);

export function getLanguageDescriptor(language: string): LanguageDescriptor | undefined {
  return LANGUAGE_BY_ID.get(language);
}

export function getLanguageEcosystem(language: string): LanguageEcosystem {
  return LANGUAGE_BY_ID.get(language)?.ecosystem ?? language;
}

export function areLanguagesCompatible(left: string, right: string): boolean {
  return getLanguageEcosystem(left) === getLanguageEcosystem(right);
}

export function isIdlLanguage(language: string): boolean {
  return LANGUAGE_BY_ID.get(language)?.ecosystem === 'idl';
}
