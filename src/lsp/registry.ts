import { accessSync, constants } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, isAbsolute, join } from 'node:path';

/**
 * The source languages recognized by Lore's walker and default LSP registry.
 */
export const SUPPORTED_LANGUAGES: readonly string[] = [
  'bash', 'c', 'cpp', 'csharp', 'elixir', 'elm', 'go', 'haskell',
  'java', 'javascript', 'julia', 'kotlin', 'lua', 'objc', 'ocaml',
  'php', 'python', 'ruby', 'rust', 'scala', 'swift', 'typescript', 'zig',
] as const;

export interface LspServerCommand {
  command: string;
  args: string[];
  /** Working directory relative to the project root unless absolute. */
  cwd?: string;
}

export interface ResolvedLspServerCommand extends LspServerCommand {
  language: string;
  available: boolean;
  resolvedPath: string | null;
}

export type LspServerRegistry = Record<string, LspServerCommand>;
export type LspServerRegistryOverrides = Partial<Record<string, Partial<LspServerCommand>>>;

const esmRequire = createRequire(import.meta.url);
// Use Lore's compiler rather than a project-local TypeScript installation on PATH.
const TYPESCRIPT_LSP_ARGS = [
  join(dirname(esmRequire.resolve('typescript/package.json')), 'bin', 'tsc'),
  '--lsp',
  '--stdio',
];

export const DEFAULT_LSP_SERVER_REGISTRY: LspServerRegistry = {
  c: { command: 'clangd', args: [] },
  rust: { command: 'rust-analyzer', args: [] },
  python: { command: 'pyright-langserver', args: ['--stdio'] },
  cpp: { command: 'clangd', args: [] },
  typescript: { command: process.execPath, args: [...TYPESCRIPT_LSP_ARGS] },
  javascript: { command: process.execPath, args: [...TYPESCRIPT_LSP_ARGS] },
  go: { command: 'gopls', args: [] },
  java: { command: 'jdtls', args: [] },
  csharp: { command: 'csharp-ls', args: [] },
  ruby: { command: 'solargraph', args: ['stdio'] },
  php: { command: 'intelephense', args: ['--stdio'] },
  swift: { command: 'sourcekit-lsp', args: [] },
  kotlin: { command: 'kotlin-language-server', args: [] },
  scala: { command: 'metals', args: [] },
  lua: { command: 'lua-language-server', args: [] },
  bash: { command: 'bash-language-server', args: ['start'] },
  elixir: { command: 'elixir-ls', args: [] },
  zig: { command: 'zls', args: [] },
  ocaml: { command: 'ocamllsp', args: [] },
  haskell: { command: 'haskell-language-server-wrapper', args: ['--lsp'] },
  julia: {
    command: 'julia',
    args: ['--startup-file=no', '--history-file=no', '--quiet', '--eval', 'using LanguageServer, SymbolServer; runserver()'],
  },
  elm: { command: 'elm-language-server', args: [] },
  objc: { command: 'clangd', args: [] },
};

export function getDefaultLspServerRegistry(): LspServerRegistry {
  return cloneRegistry(DEFAULT_LSP_SERVER_REGISTRY);
}

export function mergeLspServerRegistry(overrides: LspServerRegistryOverrides = {}): LspServerRegistry {
  const merged = getDefaultLspServerRegistry();

  for (const [language, override] of Object.entries(overrides)) {
    if (!override) continue;
    const base = merged[language];
    if (!base) {
      throw new Error(`Unsupported LSP language override "${language}"`);
    }
    merged[language] = {
      command: override.command ?? base.command,
      args: override.args ?? base.args,
      ...(override.cwd !== undefined ? { cwd: override.cwd } : base.cwd ? { cwd: base.cwd } : {}),
    };
  }

  return merged;
}

export function resolveExecutableOnPath(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!command.trim()) return null;

  if (command.includes('/') || command.includes('\\') || isAbsolute(command)) {
    return isExecutable(command) ? command : null;
  }

  const pathValue = env.PATH ?? '';
  if (!pathValue) return null;

  const pathEntries = pathValue.split(delimiter).filter((entry) => entry.length > 0);
  const extensions = process.platform === 'win32'
    ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter((entry) => entry.length > 0)
    : [''];

  for (const entry of pathEntries) {
    for (const extension of extensions) {
      const candidate = join(entry, process.platform === 'win32' ? `${command}${extension}` : command);
      if (isExecutable(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

export function resolveLspServerRegistry(
  registry: LspServerRegistry = DEFAULT_LSP_SERVER_REGISTRY,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, ResolvedLspServerCommand> {
  const resolvedEntries: Record<string, ResolvedLspServerCommand> = {};
  for (const [language, config] of Object.entries(registry)) {
    const resolvedPath = resolveExecutableOnPath(config.command, env);
    resolvedEntries[language] = {
      language,
      command: config.command,
      args: [...config.args],
      ...(config.cwd !== undefined && { cwd: config.cwd }),
      available: resolvedPath !== null,
      resolvedPath,
    };
  }
  return resolvedEntries;
}

export function getMissingLanguageServerCommands(
  registry: LspServerRegistry = DEFAULT_LSP_SERVER_REGISTRY,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return Object.values(resolveLspServerRegistry(registry, env))
    .filter((entry) => !entry.available)
    .map((entry) => entry.language)
    .sort();
}

export function hasCompleteLanguageCoverage(registry: LspServerRegistry = DEFAULT_LSP_SERVER_REGISTRY): boolean {
  const languages = Object.keys(registry).sort();
  return JSON.stringify(languages) === JSON.stringify([...SUPPORTED_LANGUAGES].sort());
}

function cloneRegistry(registry: LspServerRegistry): LspServerRegistry {
  const cloned: LspServerRegistry = {};
  for (const [language, command] of Object.entries(registry)) {
    cloned[language] = {
      command: command.command,
      args: [...command.args],
      ...(command.cwd !== undefined && { cwd: command.cwd }),
    };
  }
  return cloned;
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
