/**
 * @module scip/compdb-parse
 *
 * Pure parsing utilities for compilation databases: command tokenization,
 * bounded response-file expansion, compiler include-path extraction,
 * language inference, and trie-indexed directory include-path lookup.
 */

import { basename, dirname, isAbsolute, resolve } from 'node:path';

// ─── Types & limits ───────────────────────────────────────────────────────────

export interface CompilationCommandEntry {
  filePath: string;
  workingDirectory: string;
  arguments: string[];
  includePaths: string[];
  /** Language selected by compiler flags, driver, or translation-unit suffix. */
  language: 'c' | 'cpp' | 'unknown';
  /** Per-entry response-file expansion result and resource use. */
  responseFiles: ResponseFileExpansion;
}

export interface ResponseFileExpansion {
  status: 'complete' | 'degraded';
  /** Response-file operands consumed, including cached replays. */
  filesRead: number;
  /** Response-file content bytes consumed, including cached replays. */
  bytesRead: number;
  expandedTokens: number;
  expandedBytes: number;
  /** Reasons an original `@file` operand was retained instead of expanded. */
  diagnostics: string[];
}

export interface ResponseFileLimits {
  maxBytesPerFile: number;
  maxTotalBytesPerEntry: number;
  maxFilesPerEntry: number;
  maxDepth: number;
  maxExpandedTokensPerEntry: number;
  maxExpandedBytesPerEntry: number;
}

export interface CompilationIncludePaths {
  byFile: Map<string, string[]>;
  entries: Array<{ filePath: string; includePaths: string[] }>;
  /** Precomputed longest-common-directory lookup used for non-TU headers. */
  directoryIndex?: CompilationDirectoryIndexNode;
}

export interface CompilationDirectoryIndexNode {
  children: Map<string, CompilationDirectoryIndexNode>;
  candidateCount: number;
  commonIncludePaths: readonly string[] | null;
}

/** Injectable I/O seam for testing. */
export interface CompdbIO {
  existsSync: (p: string) => boolean;
  /** Read UTF-8 text, rejecting content larger than `maxBytes` when supplied. */
  readFileSync: (p: string, maxBytes?: number) => string;
  mkdirSync: (p: string, opts?: { recursive: boolean }) => void;
  execFileAsync: (cmd: string, args: string[], opts?: Record<string, unknown>) => Promise<{ stdout: string; stderr: string }>;
}

export type CompdbReadIO = Pick<CompdbIO, 'existsSync' | 'readFileSync'>;

export const MAX_COMPDB_BYTES = 128 * 1024 * 1024;
export const DEFAULT_RESPONSE_FILE_LIMITS: Readonly<ResponseFileLimits> = Object.freeze({
  maxBytesPerFile: 1024 * 1024,
  maxTotalBytesPerEntry: 8 * 1024 * 1024,
  maxFilesPerEntry: 32,
  maxDepth: 4,
  maxExpandedTokensPerEntry: 100_000,
  maxExpandedBytesPerEntry: 8 * 1024 * 1024,
});
export const MAX_DIAGNOSTIC_WARNINGS = 50;

// ─── Tokenization ─────────────────────────────────────────────────────────────

interface TokenizationResult {
  tokens: string[];
  warnings: string[];
}

/** Tokenize a compiler command without invoking a shell or expanding variables. */
export function tokenizeCompilerCommand(command: string): string[] {
  return tokenizeCommandLine(command).tokens;
}

function tokenizeCommandLine(command: string): TokenizationResult {
  const tokens: string[] = [];
  const warnings: string[] = [];
  let token = '';
  let tokenStarted = false;
  let quote: 'single' | 'double' | null = null;

  const finishToken = (): void => {
    if (!tokenStarted) return;
    tokens.push(token);
    token = '';
    tokenStarted = false;
  };

  for (let i = 0; i < command.length; i++) {
    const char = command[i]!;
    const next = command[i + 1];

    if (quote === 'single') {
      if (char === "'") quote = null;
      else token += char;
      continue;
    }

    if (quote === 'double') {
      if (char === '"') {
        quote = null;
      } else if (char === '\\' && (next === '"' || next === '\\')) {
        token += next;
        i++;
      } else {
        token += char;
      }
      continue;
    }

    if (/\s/u.test(char)) {
      finishToken();
    } else if (char === "'") {
      quote = 'single';
      tokenStarted = true;
    } else if (char === '"') {
      quote = 'double';
      tokenStarted = true;
    } else if (char === '\\' && next === '\n') {
      i++;
    } else if (char === '\\' && next !== undefined && (/\s/u.test(next) || next === '"' || next === "'" || next === '\\')) {
      token += next;
      tokenStarted = true;
      i++;
    } else {
      token += char;
      tokenStarted = true;
    }
  }

  if (quote) warnings.push(`unterminated ${quote}-quoted argument`);
  finishToken();
  return { tokens, warnings };
}

// ─── Bounded response-file expansion ──────────────────────────────────────────

interface ResponseExpansionState {
  io: CompdbReadIO;
  warnings: string[];
  filesRead: number;
  bytesRead: number;
  stack: Set<string>;
  cache: Map<string, { tokens: string[]; bytes: number }>;
  limits: ResponseFileLimits;
  diagnostics: string[];
  expandedTokens: number;
  expandedBytes: number;
}

class ResponseExpansionLimitError extends Error {}

function expandResponseFiles(
  args: readonly string[],
  workingDirectory: string,
  state: ResponseExpansionState,
  depth = 0,
): string[] {
  const expanded: string[] = [];
  for (const arg of args) {
    if (arg.startsWith('@@')) {
      appendExpandedArgument(expanded, arg.slice(1), state, depth > 0);
      continue;
    }
    if (!arg.startsWith('@') || arg.length === 1) {
      appendExpandedArgument(expanded, arg, state, depth > 0);
      continue;
    }
    if (depth >= state.limits.maxDepth) {
      retainUnexpandedResponseArg(
        expanded,
        arg,
        state,
        `response file nesting exceeds the per-entry depth limit ${state.limits.maxDepth}`,
        depth > 0,
      );
      continue;
    }
    const responsePath = isAbsolute(arg.slice(1))
      ? resolve(arg.slice(1))
      : resolve(workingDirectory, arg.slice(1));
    if (state.stack.has(responsePath)) {
      retainUnexpandedResponseArg(
        expanded,
        arg,
        state,
        `cyclic response file reference: ${responsePath}`,
        depth > 0,
      );
      continue;
    }

    const expandedTokenCheckpoint = state.expandedTokens;
    const expandedByteCheckpoint = state.expandedBytes;
    try {
      if (state.filesRead >= state.limits.maxFilesPerEntry) {
        retainUnexpandedResponseArg(
          expanded,
          arg,
          state,
          `response file count exceeds the per-entry limit ${state.limits.maxFilesPerEntry}`,
          depth > 0,
        );
        continue;
      }

      let cached = state.cache.get(responsePath);
      if (cached) {
        if (state.bytesRead + cached.bytes > state.limits.maxTotalBytesPerEntry) {
          retainUnexpandedResponseArg(
            expanded,
            arg,
            state,
            `response files exceed the ${state.limits.maxTotalBytesPerEntry}-byte per-entry aggregate limit`,
            depth > 0,
          );
          continue;
        }
        state.filesRead++;
        state.bytesRead += cached.bytes;
      } else {
        const remainingBytes = state.limits.maxTotalBytesPerEntry - state.bytesRead;
        if (remainingBytes <= 0) {
          retainUnexpandedResponseArg(
            expanded,
            arg,
            state,
            `response files exceed the ${state.limits.maxTotalBytesPerEntry}-byte per-entry aggregate limit`,
            depth > 0,
          );
          continue;
        }
        const readLimit = Math.min(state.limits.maxBytesPerFile, remainingBytes);
        state.filesRead++;
        const content = readBoundedText(state.io, responsePath, readLimit);
        state.bytesRead += Buffer.byteLength(content, 'utf8');
        const tokenized = tokenizeCommandLine(content);
        for (const warning of tokenized.warnings) {
          pushWarning(state.warnings, `${responsePath}: ${warning}`);
        }
        cached = {
          tokens: tokenized.tokens,
          bytes: Buffer.byteLength(content, 'utf8'),
        };
        state.cache.set(responsePath, cached);
      }
      state.stack.add(responsePath);
      try {
        for (const token of expandResponseFiles(
          cached.tokens,
          workingDirectory,
          state,
          depth + 1,
        )) {
          expanded.push(token);
        }
      } finally {
        state.stack.delete(responsePath);
      }
    } catch (error) {
      state.expandedTokens = expandedTokenCheckpoint;
      state.expandedBytes = expandedByteCheckpoint;
      retainUnexpandedResponseArg(
        expanded,
        arg,
        state,
        error instanceof ResponseExpansionLimitError
          ? error.message
          : `could not read response file ${responsePath}: ${error instanceof Error ? error.message : String(error)}`,
        depth > 0,
      );
    }
  }
  return expanded;
}

function retainUnexpandedResponseArg(
  expanded: string[],
  arg: string,
  state: ResponseExpansionState,
  reason: string,
  fromResponseFile: boolean,
): void {
  // Keeping the original operand is deliberate: callers can see that compiler
  // flags remain opaque instead of receiving a silently truncated argv.
  appendExpandedArgument(expanded, arg, state, fromResponseFile);
  if (state.diagnostics.length < MAX_DIAGNOSTIC_WARNINGS) state.diagnostics.push(reason);
  pushWarning(state.warnings, `${reason}; retained ${arg} unexpanded and include flags may be incomplete`);
}

function appendExpandedArgument(
  expanded: string[],
  argument: string,
  state: ResponseExpansionState,
  fromResponseFile: boolean,
): void {
  if (fromResponseFile) {
    const bytes = Buffer.byteLength(argument, 'utf8');
    if (state.expandedTokens >= state.limits.maxExpandedTokensPerEntry) {
      throw new ResponseExpansionLimitError(
        `response-file expansion exceeds the per-entry token limit ${state.limits.maxExpandedTokensPerEntry}`,
      );
    }
    if (state.expandedBytes + bytes > state.limits.maxExpandedBytesPerEntry) {
      throw new ResponseExpansionLimitError(
        `response-file expansion exceeds the ${state.limits.maxExpandedBytesPerEntry}-byte per-entry expanded-output limit`,
      );
    }
    state.expandedTokens++;
    state.expandedBytes += bytes;
  }
  expanded.push(argument);
}

// ─── Entry parsing, include extraction, and language inference ────────────────

function extractIncludePaths(
  args: readonly string[],
  workingDirectory: string,
  warnings: string[],
): string[] {
  const includePaths: string[] = [];
  const add = (value: string | undefined, flag: string): void => {
    if (value === undefined || value.length === 0) {
      pushWarning(warnings, `${flag} has no include-path operand`);
      return;
    }
    const unprefixed = value.startsWith('=') ? value.slice(1) : value;
    if (!unprefixed) {
      pushWarning(warnings, `${flag} has no include-path operand`);
      return;
    }
    const absolute = isAbsolute(unprefixed)
      ? resolve(unprefixed)
      : resolve(workingDirectory, unprefixed);
    if (!includePaths.includes(absolute)) includePaths.push(absolute);
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '-I' || arg === '-iquote' || arg === '-isystem' || /^\/I$/iu.test(arg)) {
      add(args[i + 1], arg);
      if (args[i + 1] !== undefined) i++;
    } else if (arg.startsWith('-iquote') && arg.length > '-iquote'.length) {
      add(arg.slice('-iquote'.length), '-iquote');
    } else if (arg.startsWith('-isystem') && arg.length > '-isystem'.length) {
      add(arg.slice('-isystem'.length), '-isystem');
    } else if (arg.startsWith('-I') && arg.length > 2) {
      add(arg.slice(2), '-I');
    } else {
      const msvc = /^\/I(.+)$/iu.exec(arg);
      if (msvc) add(msvc[1], '/I');
    }
  }
  return includePaths;
}

export function parseCompilationEntry(
  value: unknown,
  index: number,
  compdbPath: string,
  io: CompdbReadIO,
  warnings: string[],
  responseFileLimits: ResponseFileLimits,
): CompilationCommandEntry | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    pushWarning(warnings, `entry ${index} is not an object`);
    return null;
  }

  const raw = value as Record<string, unknown>;
  if (typeof raw.file !== 'string' || raw.file.trim().length === 0) {
    pushWarning(warnings, `entry ${index} has no file path`);
    return null;
  }
  if (raw.directory !== undefined && typeof raw.directory !== 'string') {
    pushWarning(warnings, `entry ${index} has a non-string directory`);
    return null;
  }

  const compdbDirectory = dirname(compdbPath);
  const directoryValue = typeof raw.directory === 'string' && raw.directory.trim().length > 0
    ? raw.directory
    : compdbDirectory;
  const workingDirectory = isAbsolute(directoryValue)
    ? resolve(directoryValue)
    : resolve(compdbDirectory, directoryValue);
  const filePath = isAbsolute(raw.file) ? resolve(raw.file) : resolve(workingDirectory, raw.file);

  let args: string[] | null = null;
  if (raw.arguments !== undefined) {
    if (Array.isArray(raw.arguments) && raw.arguments.length > 0 && raw.arguments.every(arg => typeof arg === 'string')) {
      args = [...raw.arguments] as string[];
    } else {
      pushWarning(warnings, `entry ${index} has invalid arguments; trying command`);
    }
  }
  if (!args && typeof raw.command === 'string' && raw.command.trim().length > 0) {
    const tokenized = tokenizeCommandLine(raw.command);
    args = tokenized.tokens;
    for (const warning of tokenized.warnings) {
      pushWarning(warnings, `entry ${index}: ${warning}`);
    }
  }
  if (!args || args.length === 0) {
    pushWarning(warnings, `entry ${index} has neither usable arguments nor command`);
    return null;
  }

  const responseState: ResponseExpansionState = {
    io,
    warnings,
    filesRead: 0,
    bytesRead: 0,
    stack: new Set(),
    cache: new Map(),
    limits: responseFileLimits,
    diagnostics: [],
    expandedTokens: 0,
    expandedBytes: 0,
  };
  const expandedArgs = expandResponseFiles(args, workingDirectory, responseState);
  return {
    filePath,
    workingDirectory,
    arguments: expandedArgs,
    includePaths: extractIncludePaths(expandedArgs, workingDirectory, warnings),
    language: inferCompilationLanguage(filePath, expandedArgs),
    responseFiles: {
      status: responseState.diagnostics.length > 0 ? 'degraded' : 'complete',
      filesRead: responseState.filesRead,
      bytesRead: responseState.bytesRead,
      expandedTokens: responseState.expandedTokens,
      expandedBytes: responseState.expandedBytes,
      diagnostics: responseState.diagnostics,
    },
  };
}

/** Infer the language mode selected for one compilation-database entry. */
export function inferCompilationLanguage(
  filePath: string,
  args: readonly string[],
): 'c' | 'cpp' | 'unknown' {
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!;
    const explicit = argument === '-x' ? args[index + 1]
      : argument.startsWith('-x') && argument.length > 2 ? argument.slice(2)
        : argument.startsWith('--language=') ? argument.slice('--language='.length)
          : undefined;
    if (explicit) {
      const normalized = explicit.toLowerCase();
      if (normalized === 'c' || normalized === 'c-header') return 'c';
      if (normalized === 'c++' || normalized === 'c++-header'
        || normalized === 'objective-c++') return 'cpp';
    }
    if (/^\/TC(?:$|[^/])/iu.test(argument)) return 'c';
    if (/^\/TP(?:$|[^/])/iu.test(argument)) return 'cpp';
  }

  const compiler = basename(args[0] ?? '').toLowerCase();
  if (compiler.includes('++') || compiler === 'cl.exe' && args.some((arg) => /^\/TP/u.test(arg))) {
    return 'cpp';
  }

  const extension = filePath.slice(filePath.lastIndexOf('.'));
  if (extension === '.C') return 'cpp';
  switch (extension.toLowerCase()) {
    case '.c': return 'c';
    case '.cc':
    case '.cpp':
    case '.cxx':
    case '.c++': return 'cpp';
    default: return 'unknown';
  }
}

export function readBoundedText(io: CompdbReadIO, filePath: string, maxBytes: number): string {
  const value = io.readFileSync(filePath, maxBytes);
  const byteLength = Buffer.byteLength(value, 'utf8');
  if (byteLength > maxBytes) {
    throw new Error(`${basename(filePath)} exceeds the ${maxBytes}-byte read limit`);
  }
  return value;
}

export function resolveResponseFileLimits(
  overrides: Partial<ResponseFileLimits> | undefined,
): ResponseFileLimits {
  const limits: ResponseFileLimits = {
    ...DEFAULT_RESPONSE_FILE_LIMITS,
    ...overrides,
  };
  for (const key of [
    'maxBytesPerFile',
    'maxTotalBytesPerEntry',
    'maxFilesPerEntry',
    'maxExpandedTokensPerEntry',
    'maxExpandedBytesPerEntry',
  ] as const) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] < 1) {
      throw new Error(`responseFileLimits.${key} must be a positive safe integer`);
    }
  }
  if (!Number.isSafeInteger(limits.maxDepth) || limits.maxDepth < 0) {
    throw new Error('responseFileLimits.maxDepth must be a non-negative safe integer');
  }
  return limits;
}

export function pushWarning(warnings: string[], warning: string): void {
  if (warnings.length < MAX_DIAGNOSTIC_WARNINGS) warnings.push(warning);
}

// ─── Include-path directory trie ──────────────────────────────────────────────

export function buildIncludePathIndex(entries: readonly CompilationCommandEntry[]): CompilationIncludePaths {
  const byFile = new Map<string, string[]>();
  for (const entry of entries) {
    const paths = byFile.get(entry.filePath) ?? [];
    for (const includePath of entry.includePaths) {
      if (!paths.includes(includePath)) paths.push(includePath);
    }
    byFile.set(entry.filePath, paths);
  }
  const mergedEntries = [...byFile].map(([filePath, includePaths]) => ({ filePath, includePaths }));
  const directoryIndex = createCompilationDirectoryNode();
  for (const entry of mergedEntries) {
    addCompilationDirectory(
      directoryIndex,
      portablePathComponents(dirname(entry.filePath)),
      entry.includePaths,
    );
  }
  return { byFile, entries: mergedEntries, directoryIndex };
}

export function emptyCompilationIncludePaths(): CompilationIncludePaths {
  return {
    byFile: new Map(),
    entries: [],
    directoryIndex: createCompilationDirectoryNode(),
  };
}

/**
 * Find include paths for a translation unit or the uniquely equivalent
 * nearest compilation directory. Loaded databases use a trie lookup bounded
 * by source path depth; the linear branch supports older injected fixtures.
 */
export function compilationIncludePathsForFile(
  compilationPaths: CompilationIncludePaths,
  fromFile: string,
): readonly string[] | null {
  const exact = compilationPaths.byFile.get(fromFile);
  if (exact !== undefined) return exact;

  if (compilationPaths.directoryIndex) {
    let node = compilationPaths.directoryIndex;
    for (const segment of portablePathComponents(dirname(fromFile))) {
      const child = node.children.get(segment);
      if (!child) break;
      node = child;
    }
    return node.commonIncludePaths;
  }

  const sourceSegments = portablePathComponents(dirname(fromFile));
  let best: readonly string[] | null = null;
  let bestScore = -1;
  let ambiguous = false;
  for (const entry of compilationPaths.entries) {
    const score = commonPathPrefixLength(
      sourceSegments,
      portablePathComponents(dirname(entry.filePath)),
    );
    if (score > bestScore) {
      best = entry.includePaths;
      bestScore = score;
      ambiguous = false;
    } else if (score === bestScore && best && !samePathList(best, entry.includePaths)) {
      ambiguous = true;
    }
  }
  return ambiguous ? null : best;
}

function createCompilationDirectoryNode(): CompilationDirectoryIndexNode {
  return {
    children: new Map(),
    candidateCount: 0,
    commonIncludePaths: null,
  };
}

function addCompilationDirectory(
  root: CompilationDirectoryIndexNode,
  segments: readonly string[],
  includePaths: readonly string[],
): void {
  let node = root;
  recordCompilationDirectory(node, includePaths);
  for (const segment of segments) {
    let child = node.children.get(segment);
    if (!child) {
      child = createCompilationDirectoryNode();
      node.children.set(segment, child);
    }
    node = child;
    recordCompilationDirectory(node, includePaths);
  }
}

function recordCompilationDirectory(
  node: CompilationDirectoryIndexNode,
  includePaths: readonly string[],
): void {
  if (node.candidateCount === 0) {
    node.commonIncludePaths = includePaths;
  } else if (node.commonIncludePaths && !samePathList(node.commonIncludePaths, includePaths)) {
    node.commonIncludePaths = null;
  }
  node.candidateCount++;
}

function portablePathComponents(filePath: string): string[] {
  return filePath.replace(/\\/gu, '/').split('/').filter(component => component && component !== '.');
}

function commonPathPrefixLength(left: readonly string[], right: readonly string[]): number {
  const limit = Math.min(left.length, right.length);
  let score = 0;
  while (score < limit && left[score] === right[score]) score++;
  return score;
}

function samePathList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
