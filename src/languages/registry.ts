/**
 * @module languages/registry
 *
 * Canonical registry of source code languages recognized by Lore.
 * Zero internal dependencies so every layer can share one source of truth.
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
  | 'zig'
  | 'elixir'
  | 'lua'
  | 'bash'
  | 'ocaml'
  | 'haskell'
  | 'julia'
  | 'elm';

export type CommentStyle = 'slash' | 'hash' | 'dash' | 'ocaml';

export interface LanguageDescriptor {
  readonly id: string;
  readonly ecosystem: LanguageEcosystem;
  readonly extensions: readonly string[];
  readonly commentStyle: CommentStyle;
  readonly indentNesting?: boolean;
  readonly keywordLogic?: boolean;
  readonly manifestFiles?: readonly string[];
}

export const LANGUAGE_REGISTRY: readonly LanguageDescriptor[] = Object.freeze([
  {
    id: 'bash',
    ecosystem: 'bash',
    extensions: ['.sh', '.bash', '.zsh'],
    commentStyle: 'hash',
  },
  {
    id: 'c',
    ecosystem: 'c-family',
    extensions: ['.c', '.h'],
    commentStyle: 'slash',
    manifestFiles: ['compile_commands.json', 'CMakeLists.txt', 'meson.build', 'configure.ac', 'Makefile'],
  },
  {
    id: 'cpp',
    ecosystem: 'c-family',
    extensions: ['.cpp', '.cc', '.cxx', '.c++', '.C', '.hpp', '.hh', '.hxx', '.h++'],
    commentStyle: 'slash',
    manifestFiles: ['compile_commands.json', 'CMakeLists.txt', 'meson.build', 'configure.ac', 'Makefile'],
  },
  {
    id: 'csharp',
    ecosystem: 'dotnet',
    extensions: ['.cs'],
    commentStyle: 'slash',
    manifestFiles: ['.sln', '.csproj'],
  },
  {
    id: 'dart',
    ecosystem: 'dart',
    extensions: ['.dart'],
    commentStyle: 'slash',
    manifestFiles: ['pubspec.yaml'],
  },
  {
    id: 'elixir',
    ecosystem: 'elixir',
    extensions: ['.ex', '.exs'],
    commentStyle: 'hash',
    keywordLogic: true,
    manifestFiles: ['mix.exs'],
  },
  {
    id: 'elm',
    ecosystem: 'elm',
    extensions: ['.elm'],
    commentStyle: 'dash',
    manifestFiles: ['elm.json'],
  },
  {
    id: 'go',
    ecosystem: 'go',
    extensions: ['.go'],
    commentStyle: 'slash',
    manifestFiles: ['go.mod'],
  },
  {
    id: 'haskell',
    ecosystem: 'haskell',
    extensions: ['.hs'],
    commentStyle: 'dash',
    manifestFiles: ['stack.yaml', 'cabal.project'],
  },
  {
    id: 'java',
    ecosystem: 'jvm',
    extensions: ['.java'],
    commentStyle: 'slash',
    manifestFiles: ['settings.gradle.kts', 'settings.gradle', 'pom.xml', 'build.gradle.kts', 'build.gradle'],
  },
  {
    id: 'javascript',
    ecosystem: 'js-ts',
    extensions: ['.js', '.jsx', '.mjs', '.cjs'],
    commentStyle: 'slash',
    manifestFiles: ['jsconfig.json', 'tsconfig.json', 'package.json'],
  },
  {
    id: 'julia',
    ecosystem: 'julia',
    extensions: ['.jl'],
    commentStyle: 'hash',
    manifestFiles: ['Project.toml'],
  },
  {
    id: 'kotlin',
    ecosystem: 'jvm',
    extensions: ['.kt', '.kts'],
    commentStyle: 'slash',
    manifestFiles: ['settings.gradle.kts', 'settings.gradle', 'build.gradle.kts', 'build.gradle', 'pom.xml'],
  },
  {
    id: 'lua',
    ecosystem: 'lua',
    extensions: ['.lua'],
    commentStyle: 'dash',
    keywordLogic: true,
  },
  {
    id: 'objc',
    ecosystem: 'c-family',
    extensions: ['.m', '.mm'],
    commentStyle: 'slash',
    manifestFiles: ['compile_commands.json', 'CMakeLists.txt', 'Package.swift'],
  },
  {
    id: 'ocaml',
    ecosystem: 'ocaml',
    extensions: ['.ml', '.mli'],
    commentStyle: 'ocaml',
    manifestFiles: ['dune-project'],
  },
  {
    id: 'php',
    ecosystem: 'php',
    extensions: ['.php'],
    commentStyle: 'slash',
    manifestFiles: ['composer.json'],
  },
  {
    id: 'python',
    ecosystem: 'python',
    extensions: ['.py'],
    commentStyle: 'hash',
    indentNesting: true,
    keywordLogic: true,
    manifestFiles: ['pyproject.toml', 'pyrightconfig.json', 'setup.cfg', 'setup.py'],
  },
  {
    id: 'ruby',
    ecosystem: 'ruby',
    extensions: ['.rb'],
    commentStyle: 'hash',
    keywordLogic: true,
    manifestFiles: ['Gemfile'],
  },
  {
    id: 'rust',
    ecosystem: 'rust',
    extensions: ['.rs'],
    commentStyle: 'slash',
    manifestFiles: ['Cargo.toml'],
  },
  {
    id: 'scala',
    ecosystem: 'jvm',
    extensions: ['.scala', '.sc'],
    commentStyle: 'slash',
    manifestFiles: ['build.sbt', 'pom.xml', 'build.gradle'],
  },
  {
    id: 'swift',
    ecosystem: 'swift',
    extensions: ['.swift'],
    commentStyle: 'slash',
    manifestFiles: ['Package.swift'],
  },
  {
    id: 'typescript',
    ecosystem: 'js-ts',
    extensions: ['.ts', '.tsx', '.mts', '.cts'],
    commentStyle: 'slash',
    manifestFiles: ['tsconfig.json', 'package.json'],
  },
  {
    id: 'zig',
    ecosystem: 'zig',
    extensions: ['.zig'],
    commentStyle: 'slash',
    manifestFiles: ['build.zig'],
  },
]);

export const LANGUAGE_BY_ID: ReadonlyMap<string, LanguageDescriptor> = new Map(
  LANGUAGE_REGISTRY.map((descriptor) => [descriptor.id, descriptor]),
);

const extToLangEntries: Record<string, string> = {};
for (const descriptor of LANGUAGE_REGISTRY) {
  for (const ext of descriptor.extensions) {
    extToLangEntries[ext] = descriptor.id;
  }
}

export const CODE_EXT_TO_LANG: Readonly<Record<string, string>> = Object.freeze(extToLangEntries);

export const SUPPORTED_CODE_LANGUAGES: readonly string[] = Object.freeze(
  LANGUAGE_REGISTRY.map((descriptor) => descriptor.id).sort(),
);

export function getLanguageDescriptor(language: string): LanguageDescriptor | undefined {
  return LANGUAGE_BY_ID.get(language);
}

export function getLanguageEcosystem(language: string): string {
  return LANGUAGE_BY_ID.get(language)?.ecosystem ?? language;
}

const LANGUAGES_BY_ECOSYSTEM: ReadonlyMap<string, readonly string[]> = (() => {
  const grouped = new Map<string, string[]>();
  for (const descriptor of LANGUAGE_REGISTRY) {
    const list = grouped.get(descriptor.ecosystem) ?? [];
    list.push(descriptor.id);
    grouped.set(descriptor.ecosystem, list);
  }
  return new Map([...grouped.entries()].map(([eco, langs]) => [eco, Object.freeze(langs.sort())]));
})();

export function getLanguagesInEcosystem(language: string): readonly string[] {
  const ecosystem = getLanguageEcosystem(language);
  return LANGUAGES_BY_ECOSYSTEM.get(ecosystem) ?? [language];
}
