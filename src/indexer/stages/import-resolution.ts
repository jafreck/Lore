/**
 * @module indexer/stages/import-resolution
 *
 * Pipeline stage: resolve raw import strings to file IDs (internal) or
 * external package names. Populates `file_imports.resolved_id` and
 * `external_deps` rows.
 */

import {
  throwIfPipelineCancelled,
  type PipelineContext,
  type PipelineStage,
} from '../pipeline.js';
import {
  ImportResolver,
  type ImportResolveContext,
  type ResolverUnitContext,
} from '../../resolution/resolver.js';
import { realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  compilationIncludePathsForFile,
  discoverCompilationDatabase,
  type CompilationIncludePaths,
} from '../../scip/compdb.js';
import {
  addDirectoryConsensus,
  createDirectoryConsensusNode,
  lookupDirectoryConsensus,
  portablePathComponents,
  type DirectoryConsensusNode,
} from '../../path-trie.js';

const SOURCE_BATCH_SIZE = 128;
const IMPORT_BATCH_SIZE = 512;
const PATH_SCOPE_BATCH_SIZE = 128;

const NON_C_SOURCE_IMPORT_LANGUAGES = [
  'typescript',
  'javascript',
  'python',
  'go',
  'rust',
  'java',
  'kotlin',
  'scala',
  'objc',
] as const;

const NON_C_SOURCE_IMPORT_LANGUAGE_SQL = NON_C_SOURCE_IMPORT_LANGUAGES
  .map(lang => `'${lang}'`)
  .join(', ');

/** Extract literal C/C++ include directives. Macro-computed includes are skipped. */
export function extractCIncludes(source: string): string[] {
  const includes: string[] = [];
  const seen = new Set<string>();
  // Backslash-newline splicing precedes comment removal in C translation.
  const visibleSource = maskCComments(source.replace(/\\\r?\n/gu, ''));
  const directive = /^[\t ]*#[\t ]*include[\t ]*(?:"([^"\r\n]+)"|<([^>\r\n]+)>)[\t ]*$/gmu;
  for (let match = directive.exec(visibleSource); match; match = directive.exec(visibleSource)) {
    const quoted = match[1];
    const angled = match[2];
    if (quoted === undefined && angled === undefined) continue;
    const rawImport = angled !== undefined ? `<${angled}>` : quoted!;
    if (seen.has(rawImport)) continue;
    seen.add(rawImport);
    includes.push(rawImport);
  }
  return includes;
}

/**
 * Lightweight deterministic import extraction directly from source text.
 * Used for C/C++ includes and for non-SCIP / LSP-only files that have zero
 * existing rows in `effective_file_imports`.
 */
export function extractSourceImports(source: string, language: string): string[] {
  switch (language) {
    case 'c':
    case 'cpp':
      return extractCIncludes(source);
    case 'objc':
      return extractObjCIncludes(source);
    case 'typescript':
    case 'javascript':
      return extractJsTsImports(source);
    case 'python':
      return extractPythonImports(source);
    case 'go':
      return extractGoImports(source);
    case 'rust':
      return extractRustImports(source);
    case 'java':
    case 'kotlin':
    case 'scala':
      return extractJvmImports(source, language);
    default:
      return [];
  }
}

function extractObjCIncludes(source: string): string[] {
  const includes: string[] = [];
  const seen = new Set<string>();
  const visibleSource = maskCComments(source.replace(/\\\r?\n/gu, ''));
  const directive = /^[\t ]*#[\t ]*(?:include|import)[\t ]*(?:"([^"\r\n]+)"|<([^>\r\n]+)>)[\t ]*$/gmu;
  for (let match = directive.exec(visibleSource); match; match = directive.exec(visibleSource)) {
    const quoted = match[1];
    const angled = match[2];
    if (quoted === undefined && angled === undefined) continue;
    const rawImport = angled !== undefined ? `<${angled}>` : quoted!;
    if (seen.has(rawImport)) continue;
    seen.add(rawImport);
    includes.push(rawImport);
  }
  return includes;
}

function extractJsTsImports(source: string): string[] {
  const masked = maskSlashComments(source, { backtickStrings: true });
  const results: string[] = [];
  const seen = new Set<string>();
  const add = (spec: string | undefined): void => {
    if (!spec || seen.has(spec)) return;
    seen.add(spec);
    results.push(spec);
  };

  // Static `import ... from '...'` (default, named, namespace, type, multi-line)
  const importFromRe =
    /(?:^|[;\r\n])[\t ]*import\s+(?:type\s+)?[A-Za-z0-9_$,\s*{}]+?\s+from\s*['"]([^'"\r\n]+)['"]/gu;
  for (const m of masked.matchAll(importFromRe)) add(m[1]);

  // Side-effect `import '...'`
  const sideEffectRe = /(?:^|[;\r\n])[\t ]*import[\t ]+['"]([^'"\r\n]+)['"]/gu;
  for (const m of masked.matchAll(sideEffectRe)) add(m[1]);

  // Re-export `export ... from '...'`
  const exportFromRe =
    /(?:^|[;\r\n])[\t ]*export\s+(?:type\s+)?(?:\*(?:\s+as\s+[A-Za-z0-9_$]+)?|\{[A-Za-z0-9_$,\s]*\})\s+from\s*['"]([^'"\r\n]+)['"]/gu;
  for (const m of masked.matchAll(exportFromRe)) add(m[1]);

  // CommonJS `require('...')`
  const requireRe = /(?<!\.)\brequire\s*\(\s*['"]([^'"\r\n]+)['"]\s*\)/gu;
  for (const m of masked.matchAll(requireRe)) add(m[1]);

  // Dynamic `import('...')`
  const dynamicImportRe = /(?<!\.)\bimport\s*\(\s*['"]([^'"\r\n]+)['"]/gu;
  for (const m of masked.matchAll(dynamicImportRe)) add(m[1]);

  return results;
}

function extractPythonImports(source: string): string[] {
  const masked = maskPythonCommentsAndTripleStrings(source);
  const results: string[] = [];
  const seen = new Set<string>();
  const add = (spec: string): void => {
    if (!spec || seen.has(spec)) return;
    seen.add(spec);
    results.push(spec);
  };

  // `from .rel import x` and `from a.b import c`
  const fromImportRe =
    /^[\t ]*from[\t ]+(\.+[A-Za-z0-9_.]*|[A-Za-z_][A-Za-z0-9_.]*)[\t ]+import[\t ]+(\([^)]*\)|[^\r\n;]+)/gmu;
  for (const m of masked.matchAll(fromImportRe)) {
    const mod = m[1]?.trim();
    const namesClause = m[2]?.trim() ?? '';
    if (!mod) continue;
    if (/^\.+$/u.test(mod)) {
      // Bare-dot relative import like `from . import utils, models`
      const inner = namesClause.replace(/^\(|\)$/gu, '');
      let emitted = false;
      for (const rawPart of inner.split(',')) {
        const part = rawPart.trim();
        if (!part) continue;
        if (part === '*') {
          add(mod);
          emitted = true;
          continue;
        }
        const ident = part.split(/\s+as\s+/u)[0]?.trim();
        if (ident && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(ident)) {
          add(`${mod}${ident}`);
          emitted = true;
        }
      }
      if (!emitted) add(mod);
    } else {
      add(mod);
    }
  }

  // `import a.b` and `import a.b as ab, c.d`
  const importRe = /^[\t ]*import[\t ]+([^\r\n;]+)/gmu;
  for (const m of masked.matchAll(importRe)) {
    const clause = m[1];
    if (!clause) continue;
    for (const rawPart of clause.split(',')) {
      const mod = rawPart.trim().split(/\s+as\s+/u)[0]?.trim();
      if (mod && /^[A-Za-z_][A-Za-z0-9_.]*$/u.test(mod)) {
        add(mod);
      }
    }
  }

  return results;
}

function extractGoImports(source: string): string[] {
  const masked = maskSlashComments(source, { backtickStrings: true, rawBacktickStrings: true });
  const results: string[] = [];
  const seen = new Set<string>();
  const add = (spec: string | undefined): void => {
    if (!spec || seen.has(spec)) return;
    seen.add(spec);
    results.push(spec);
  };

  // Grouped `import ( "pkg1"\n alias "pkg2" )`
  const groupedRe = /\bimport\s*\(([\s\S]*?)\)/gu;
  for (const groupMatch of masked.matchAll(groupedRe)) {
    const body = groupMatch[1] ?? '';
    const entryRe =
      /(?:^|[\r\n;])[\t ]*(?:(?:_|\.|[A-Za-z_][A-Za-z0-9_]*)[\t ]+)?(?:"([^"\r\n]+)"|`([^`\r\n]+)`)/gu;
    for (const entryMatch of body.matchAll(entryRe)) {
      add(entryMatch[1] ?? entryMatch[2]);
    }
  }

  // Single `import "pkg"` or `import alias "pkg"`
  const singleRe =
    /(?:^|[\r\n;])[\t ]*import[\t ]+(?:(?:_|\.|[A-Za-z_][A-Za-z0-9_]*)[\t ]+)?(?:"([^"\r\n]+)"|`([^`\r\n]+)`)/gu;
  for (const m of masked.matchAll(singleRe)) {
    add(m[1] ?? m[2]);
  }

  return results;
}

function extractRustImports(source: string): string[] {
  const masked = maskSlashComments(source, { nestedBlockComments: true, rustRawStrings: true });
  const results: string[] = [];
  const seen = new Set<string>();
  const add = (spec: string): void => {
    if (!spec || seen.has(spec)) return;
    seen.add(spec);
    results.push(spec);
  };

  // `use foo::bar;` and grouped `use foo::{bar, baz};`
  const useRe = /(?:^|[;\r\n{])[\t ]*(?:pub(?:\s*\([^)]*\))?\s+)?use\s+([^;]+);/gu;
  for (const m of masked.matchAll(useRe)) {
    const tree = m[1]?.trim();
    if (!tree) continue;
    for (const expanded of expandRustUseTree(tree)) {
      add(expanded);
    }
  }

  // External module declarations `mod baz;` (skips inline `mod baz { ... }`)
  const modRe = /(?:^|[;\r\n{])[\t ]*(?:pub(?:\s*\([^)]*\))?\s+)?mod[\t ]+([A-Za-z_][A-Za-z0-9_]*)[\t ]*;/gu;
  for (const m of masked.matchAll(modRe)) {
    const modName = m[1];
    if (modName) add(`self::${modName}`);
  }

  return results;
}

function expandRustUseTree(rawTree: string): string[] {
  const tree = rawTree.trim().replace(/^::/u, '');
  if (!tree) return [];

  const braceStart = tree.indexOf('{');
  if (braceStart === -1) {
    const withoutAlias = tree.replace(/\s+as\s+[A-Za-z0-9_]+$/u, '').trim();
    const cleaned = withoutAlias.replace(/::\*$/u, '').replace(/\s+/gu, '');
    if (!cleaned || cleaned === '*') return [];
    return [cleaned];
  }

  const prefix = tree.slice(0, braceStart).replace(/::\s*$/u, '').replace(/\s+/gu, '');
  const braceEnd = tree.lastIndexOf('}');
  if (braceEnd <= braceStart) return [];

  const inner = tree.slice(braceStart + 1, braceEnd);
  const items = splitTopLevelCommas(inner);
  const out: string[] = [];

  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (trimmed === 'self' || /^self\s+as\s+/u.test(trimmed)) {
      if (prefix) out.push(prefix);
      continue;
    }
    if (trimmed === '*') {
      if (prefix) out.push(prefix);
      continue;
    }
    const subPaths = expandRustUseTree(trimmed);
    for (const sub of subPaths) {
      out.push(prefix ? `${prefix}::${sub}` : sub);
    }
  }

  return out;
}

function splitTopLevelCommas(input: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (ch === '{') depth++;
    else if (ch === '}' && depth > 0) depth--;
    else if (ch === ',' && depth === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function extractJvmImports(source: string, language: 'java' | 'kotlin' | 'scala'): string[] {
  const masked = maskSlashComments(source, {});
  const results: string[] = [];
  const seen = new Set<string>();
  const add = (spec: string): void => {
    if (!spec || seen.has(spec)) return;
    seen.add(spec);
    results.push(spec);
  };

  const importRe = /^[\t ]*import[\t ]+(?:static[\t ]+)?([^\r\n;]+)/gmu;
  for (const m of masked.matchAll(importRe)) {
    const rawClause = m[1]?.trim();
    if (!rawClause) continue;

    // Scala grouped imports: `import scala.math.{PI, sqrt}` or `import pkg.{A => B, C}`
    const braceStart = rawClause.indexOf('{');
    if (language === 'scala' && braceStart !== -1) {
      const braceEnd = rawClause.indexOf('}', braceStart);
      if (braceEnd === -1) continue;
      const prefix = rawClause.slice(0, braceStart).replace(/\.\s*$/u, '').trim();
      const body = rawClause.slice(braceStart + 1, braceEnd);
      for (const part of body.split(',')) {
        const cleaned = part
          .trim()
          .split(/\s*(?:=>|\bas\b)\s*/u)[0]
          ?.trim();
        if (!cleaned || cleaned === '_' || cleaned === '*') continue;
        if (/^[A-Za-z_][A-Za-z0-9_]*$/u.test(cleaned)) {
          add(prefix ? `${prefix}.${cleaned}` : cleaned);
        }
      }
      continue;
    }

    // Strip Kotlin / Scala `as Alias`
    const target = rawClause.split(/\s+as\s+/u)[0]?.trim() ?? '';
    if (!target) continue;

    if (target.endsWith('.*') || target.endsWith('._')) {
      const stripped = target.slice(0, -2);
      const lastSeg = stripped.split('.').at(-1) ?? '';
      // Keep class-level wildcard imports (e.g. `com.example.Foo.*` -> `com.example.Foo`),
      // skip package-level wildcard imports (e.g. `java.util.*`, `scala.collection._`).
      if (/^[A-Z]/u.test(lastSeg) && /^[A-Za-z_][A-Za-z0-9_.]*$/u.test(stripped)) {
        add(stripped);
      }
      continue;
    }

    if (/^[A-Za-z_][A-Za-z0-9_.]*$/u.test(target)) {
      add(target);
    }
  }

  return results;
}

interface SlashCommentMaskOptions {
  readonly backtickStrings?: boolean;
  readonly rawBacktickStrings?: boolean;
  readonly nestedBlockComments?: boolean;
  readonly rustRawStrings?: boolean;
}

/**
 * Replace `//` and `/* ... *\/` comments with spaces while preserving line
 * structure and string literals so import specifiers remain intact.
 */
function maskSlashComments(source: string, options: SlashCommentMaskOptions): string {
  const {
    backtickStrings = false,
    rawBacktickStrings = false,
    nestedBlockComments = false,
    rustRawStrings = false,
  } = options;

  let result = '';
  let state:
    | 'code'
    | 'line-comment'
    | 'block-comment'
    | 'double-string'
    | 'single-string'
    | 'backtick-string'
    | 'rust-raw-string' = 'code';
  let escaped = false;
  let blockDepth = 0;
  let rustRawHashes = 0;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (state === 'line-comment') {
      if (ch === '\n' || ch === '\r') {
        result += ch;
        state = 'code';
      } else {
        result += ' ';
      }
      continue;
    }

    if (state === 'block-comment') {
      if (nestedBlockComments && ch === '/' && next === '*') {
        result += '  ';
        i++;
        blockDepth++;
      } else if (ch === '*' && next === '/') {
        result += '  ';
        i++;
        blockDepth--;
        if (blockDepth <= 0) state = 'code';
      } else {
        result += ch === '\n' || ch === '\r' ? ch : ' ';
      }
      continue;
    }

    if (state === 'rust-raw-string') {
      result += ch;
      if (ch === '"') {
        let hashes = 0;
        while (hashes < rustRawHashes && source[i + 1 + hashes] === '#') hashes++;
        if (hashes === rustRawHashes) {
          result += '#'.repeat(hashes);
          i += hashes;
          state = 'code';
        }
      }
      continue;
    }

    if (state === 'double-string' || state === 'single-string' || state === 'backtick-string') {
      result += ch;
      const isRaw = state === 'backtick-string' && rawBacktickStrings;
      if (!isRaw && escaped) {
        escaped = false;
      } else if (!isRaw && ch === '\\') {
        escaped = true;
      } else if (
        (state === 'double-string' && ch === '"')
        || (state === 'single-string' && ch === "'")
        || (state === 'backtick-string' && ch === '`')
      ) {
        state = 'code';
      } else if (
        (state === 'double-string' || state === 'single-string')
        && (ch === '\n' || ch === '\r')
      ) {
        state = 'code';
        escaped = false;
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      result += '  ';
      i++;
      state = 'line-comment';
      continue;
    }

    if (ch === '/' && next === '*') {
      result += '  ';
      i++;
      blockDepth = 1;
      state = 'block-comment';
      continue;
    }

    if (rustRawStrings && (ch === 'r' || (ch === 'b' && next === 'r'))) {
      const start = ch === 'b' ? i + 2 : i + 1;
      let hashes = 0;
      while (source[start + hashes] === '#') hashes++;
      if (source[start + hashes] === '"') {
        const endPrefix = start + hashes;
        result += source.slice(i, endPrefix + 1);
        i = endPrefix;
        rustRawHashes = hashes;
        state = 'rust-raw-string';
        continue;
      }
    }

    result += ch;
    if (ch === '"') state = 'double-string';
    else if (ch === "'" && !rustRawStrings) state = 'single-string';
    else if (ch === '`' && backtickStrings) state = 'backtick-string';
  }

  return result;
}

/**
 * Replace Python `#` comments and triple-quoted strings (`"""..."""`, `'''...'''`)
 * with whitespace while preserving newlines and normal string literals.
 */
function maskPythonCommentsAndTripleStrings(source: string): string {
  let result = '';
  let state: 'code' | 'comment' | 'single' | 'double' | 'triple-single' | 'triple-double' = 'code';
  let escaped = false;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    const next = source[i + 1];
    const next2 = source[i + 2];

    if (state === 'comment') {
      if (ch === '\n' || ch === '\r') {
        result += ch;
        state = 'code';
      } else {
        result += ' ';
      }
      continue;
    }

    if (state === 'triple-single' || state === 'triple-double') {
      const quote = state === 'triple-double' ? '"' : "'";
      if (escaped) {
        result += ch === '\n' || ch === '\r' ? ch : ' ';
        escaped = false;
      } else if (ch === '\\') {
        result += ' ';
        escaped = true;
      } else if (ch === quote && next === quote && next2 === quote) {
        result += '   ';
        i += 2;
        state = 'code';
      } else {
        result += ch === '\n' || ch === '\r' ? ch : ' ';
      }
      continue;
    }

    if (state === 'single' || state === 'double') {
      result += ch;
      if (ch === '\n' || ch === '\r') {
        state = 'code';
        escaped = false;
      } else if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (
        (state === 'double' && ch === '"')
        || (state === 'single' && ch === "'")
      ) {
        state = 'code';
      }
      continue;
    }

    if (ch === '#') {
      result += ' ';
      state = 'comment';
    } else if (ch === '"' && next === '"' && next2 === '"') {
      result += '   ';
      i += 2;
      state = 'triple-double';
    } else if (ch === "'" && next === "'" && next2 === "'") {
      result += '   ';
      i += 2;
      state = 'triple-single';
    } else {
      result += ch;
      if (ch === '"') state = 'double';
      else if (ch === "'") state = 'single';
    }
  }

  return result;
}

/** Replace C/C++ comments with whitespace while preserving strings and lines. */
function maskCComments(source: string): string {
  let result = '';
  let state: 'code' | 'block-comment' | 'line-comment' | 'string' | 'character' = 'code';
  let escaped = false;

  for (let index = 0; index < source.length; index++) {
    const character = source[index]!;
    const next = source[index + 1];
    if (state === 'block-comment') {
      if (character === '*' && next === '/') {
        result += '  ';
        index++;
        state = 'code';
      } else {
        result += character === '\n' || character === '\r' ? character : ' ';
      }
      continue;
    }
    if (state === 'line-comment') {
      if (character === '\n' || character === '\r') {
        result += character;
        state = 'code';
      } else {
        result += ' ';
      }
      continue;
    }
    if (state === 'string' || state === 'character') {
      result += character;
      if (character === '\n' || character === '\r') {
        state = 'code';
        escaped = false;
      } else if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (
        (state === 'string' && character === '"')
        || (state === 'character' && character === "'")
      ) {
        state = 'code';
      }
      continue;
    }

    if (character === '/' && next === '*') {
      result += '  ';
      index++;
      state = 'block-comment';
    } else if (character === '/' && next === '/') {
      result += '  ';
      index++;
      state = 'line-comment';
    } else {
      result += character;
      if (character === '"') state = 'string';
      else if (character === "'") state = 'character';
    }
  }
  return result;
}

interface IndexedPath {
  id: number;
  path: string;
  directorySegments: string[];
}

interface SuffixNode {
  children: Map<string, SuffixNode>;
  candidates: CandidateBucket;
}

interface CandidateBucket {
  ids: number[];
  directoryIndex?: DirectoryConsensusNode<number>;
}

export interface IncludeFallbackMatch {
  id: number;
  path: string;
  resolutionMethod:
    | 'include_basename_unique'
    | 'include_basename_nearest'
    | 'include_suffix_unique'
    | 'include_suffix_nearest';
}

/**
 * Reversed path-component trie used by C/C++ include fallback. Building it is
 * linear in indexed path components; each lookup visits only include-name
 * components plus the matching candidates, instead of scanning every file.
 */
export class IncludePathIndex {
  private readonly candidates = new Map<number, IndexedPath>();
  private readonly basenames = new Map<string, CandidateBucket>();
  private readonly suffixRoot: SuffixNode = {
    children: new Map(),
    candidates: { ids: [] },
  };
  private nodes = 1;

  add(id: number, filePath: string): void {
    const components = portablePathComponents(filePath);
    const name = components.at(-1);
    if (!name || this.candidates.has(id)) return;

    this.candidates.set(id, {
      id,
      path: filePath,
      directorySegments: components.slice(0, -1),
    });
    appendCandidate(this.basenames, name, id);

    let node = this.suffixRoot;
    for (let index = components.length - 1; index >= 0; index--) {
      const component = components[index]!;
      let child = node.children.get(component);
      if (!child) {
        child = { children: new Map(), candidates: { ids: [] } };
        node.children.set(component, child);
        this.nodes++;
      }
      child.candidates.ids.push(id);
      child.candidates.directoryIndex = undefined;
      node = child;
    }
  }

  resolve(fromFile: string, includeName: string): IncludeFallbackMatch | null {
    const components = portablePathComponents(includeName);
    if (components.length === 0 || components.includes('..')) return null;

    const isSuffix = components.length > 1;
    let bucket: CandidateBucket | undefined;
    if (!isSuffix) {
      bucket = this.basenames.get(components[0]!);
    } else {
      let node: SuffixNode | undefined = this.suffixRoot;
      for (let index = components.length - 1; index >= 0 && node; index--) {
        node = node.children.get(components[index]!);
      }
      bucket = node?.candidates;
    }
    if (!bucket || bucket.ids.length === 0) return null;

    const selected = this.selectUniquelyBest(fromFile, bucket);
    if (!selected) return null;
    const unique = bucket.ids.length === 1;
    return {
      id: selected.id,
      path: selected.path,
      resolutionMethod: isSuffix
        ? (unique ? 'include_suffix_unique' : 'include_suffix_nearest')
        : (unique ? 'include_basename_unique' : 'include_basename_nearest'),
    };
  }

  get stats(): { candidates: number; basenames: number; suffixNodes: number } {
    return {
      candidates: this.candidates.size,
      basenames: this.basenames.size,
      suffixNodes: this.nodes,
    };
  }

  private selectUniquelyBest(fromFile: string, bucket: CandidateBucket): IndexedPath | null {
    if (bucket.ids.length === 1) return this.candidates.get(bucket.ids[0]!) ?? null;

    if (!bucket.directoryIndex) {
      const root = createDirectoryConsensusNode<number>();
      for (const id of bucket.ids) {
        const candidate = this.candidates.get(id);
        if (candidate) addDirectoryConsensus(root, candidate.directorySegments, id);
      }
      bucket.directoryIndex = root;
    }

    const soleId = lookupDirectoryConsensus(
      bucket.directoryIndex,
      portablePathComponents(dirname(fromFile)),
    );
    return soleId !== null ? (this.candidates.get(soleId) ?? null) : null;
  }
}

function appendCandidate(index: Map<string, CandidateBucket>, key: string, id: number): void {
  const existing = index.get(key);
  if (existing) {
    existing.ids.push(id);
    existing.directoryIndex = undefined;
  }
  else index.set(key, { ids: [id] });
}

// ─── Stage ────────────────────────────────────────────────────────────────────

/**
 * Resolves raw imports in `file_imports` to internal file IDs (`resolved_id`)
 * or external package names (`external_deps`).
 */
export class ImportResolutionStage implements PipelineStage {
  readonly name = 'import-resolution';

  async execute(context: PipelineContext, _mode: 'build' | 'update'): Promise<void> {
    const { db, branch, walkerConfig, projectUnits, compilationDatabasesByUnit } = context;
    const rootDir = walkerConfig.rootDir;
    const resolver = new ImportResolver();

    const scopePlaceholders = Array.from({ length: PATH_SCOPE_BATCH_SIZE }, () => '?').join(', ');
    const idPlaceholders = Array.from({ length: SOURCE_BATCH_SIZE }, () => '?').join(', ');
    const selectBaselineSources = db.prepare(
      `SELECT id, path, source
       FROM effective_files
       WHERE branch = ? AND language IN ('c', 'cpp') AND id > ?
       ORDER BY id
       LIMIT ?`,
    );
    const selectOverlaySources = db.prepare(
      `SELECT id, path, source
       FROM effective_files
       WHERE branch = ? AND language IN ('c', 'cpp')
         AND layer = 'overlay' AND path IN (${scopePlaceholders})
       ORDER BY id`,
    );
    const selectBaselineNonCSources = db.prepare(
      `SELECT f.id, f.path, f.language, f.source
       FROM effective_files f
       WHERE f.branch = ?
         AND f.language IN (${NON_C_SOURCE_IMPORT_LANGUAGE_SQL})
         AND f.id > ?
         AND NOT EXISTS (
           SELECT 1 FROM effective_file_imports fi WHERE fi.file_id = f.id
         )
       ORDER BY f.id
       LIMIT ?`,
    );
    const selectOverlayNonCSources = db.prepare(
      `SELECT f.id, f.path, f.language, f.source
       FROM effective_files f
       WHERE f.branch = ?
         AND f.language IN (${NON_C_SOURCE_IMPORT_LANGUAGE_SQL})
         AND f.layer = 'overlay'
         AND f.path IN (${scopePlaceholders})
         AND NOT EXISTS (
           SELECT 1 FROM effective_file_imports fi WHERE fi.file_id = f.id
         )
       ORDER BY f.id`,
    );
    const selectExistingImports = db.prepare(
      `SELECT file_id, raw_import
       FROM effective_file_imports
       WHERE file_id IN (${idPlaceholders})`,
    );
    const insertImport = db.prepare(
      'INSERT INTO file_imports (file_id, raw_import, layer, generation) VALUES (?, ?, ?, ?)',
    );
    const insertIncludes = db.transaction((sourceFiles: readonly CSourceRow[]) => {
      const ids = sourceFiles.map(file => file.id);
      const paddedIds = padParameters(ids, SOURCE_BATCH_SIZE, -1);
      const existingImports = new Set(
        (selectExistingImports.all(...paddedIds) as ExistingImportRow[])
          .map(row => `${row.file_id}\0${row.raw_import}`),
      );
      let inserted = 0;
      for (const file of sourceFiles) {
        for (const rawImport of extractCIncludes(file.source)) {
          const key = `${file.id}\0${rawImport}`;
          if (existingImports.has(key)) continue;
          insertImport.run(file.id, rawImport, context.layer, context.generation);
          existingImports.add(key);
          inserted++;
        }
      }
      return inserted;
    });
    const insertSourceImports = db.transaction((sourceFiles: readonly SourceImportRow[]) => {
      let inserted = 0;
      for (const file of sourceFiles) {
        for (const rawImport of extractSourceImports(file.source, file.language)) {
          insertImport.run(file.id, rawImport, context.layer, context.generation);
          inserted++;
        }
      }
      return inserted;
    });

    // scip-clang does not emit SCIP Import-role occurrences. Populate literal
    // include directives from stored source snapshots before resolution. Blob
    // reads are bounded and overlay runs query only files in the current run.
    let includesExtracted = 0;
    let sourceImportsExtracted = 0;
    if (context.layer === 'overlay') {
      const overlayPaths = scopedPaths(context);
      for (let offset = 0; offset < overlayPaths.length; offset += PATH_SCOPE_BATCH_SIZE) {
        throwIfPipelineCancelled(context);
        const pathBatch = overlayPaths.slice(offset, offset + PATH_SCOPE_BATCH_SIZE);
        const parameters = padParameters(pathBatch, PATH_SCOPE_BATCH_SIZE, null);
        const sourceFiles = selectOverlaySources.all(branch, ...parameters) as CSourceRow[];
        if (sourceFiles.length > 0) includesExtracted += insertIncludes(sourceFiles);

        const nonCFiles = selectOverlayNonCSources.all(
          branch,
          ...parameters,
        ) as SourceImportRow[];
        if (nonCFiles.length > 0) sourceImportsExtracted += insertSourceImports(nonCFiles);
      }
    } else {
      let afterId = 0;
      for (;;) {
        throwIfPipelineCancelled(context);
        const sourceFiles = selectBaselineSources.all(
          branch,
          afterId,
          SOURCE_BATCH_SIZE,
        ) as CSourceRow[];
        if (sourceFiles.length === 0) break;
        includesExtracted += insertIncludes(sourceFiles);
        afterId = sourceFiles.at(-1)!.id;
        if (sourceFiles.length < SOURCE_BATCH_SIZE) break;
      }

      // Populate source imports for non-SCIP / LSP-only files that currently
      // have zero rows in `effective_file_imports`.
      let afterNonCId = 0;
      for (;;) {
        throwIfPipelineCancelled(context);
        const nonCFiles = selectBaselineNonCSources.all(
          branch,
          afterNonCId,
          SOURCE_BATCH_SIZE,
        ) as SourceImportRow[];
        if (nonCFiles.length === 0) break;
        sourceImportsExtracted += insertSourceImports(nonCFiles);
        afterNonCId = nonCFiles.at(-1)!.id;
        if (nonCFiles.length < SOURCE_BATCH_SIZE) break;
      }
    }

    // Build exact and suffix indexes in one streaming pass. Only path metadata
    // is retained; source blobs never enter these maps.
    const fileIdByPath = new Map<string, number>();
    const includePathIndex = new IncludePathIndex();
    const selectIndexedPaths = db.prepare(
      'SELECT id, path, language FROM effective_files WHERE branch = ? ORDER BY id',
    );
    let indexedPathCount = 0;
    for (const file of selectIndexedPaths.iterate(branch) as IterableIterator<IndexedFileRow>) {
      fileIdByPath.set(file.path, file.id);
      if (file.language === 'c' || file.language === 'cpp' || file.language === 'objc') {
        includePathIndex.add(file.id, file.path);
      }
      if ((++indexedPathCount & 1023) === 0) throwIfPipelineCancelled(context);
    }

    let compdbLogged = false;
    const compilationPathsCacheByDb = new WeakMap<
      CompilationIncludePaths,
      Map<string, readonly string[] | null>
    >();
    const canonicalPathCache = new Map<string, string | null>();
    const getCompilationIncludePaths = (): CompilationIncludePaths | null => {
      const discovery = context.compilationDatabase
        ?? (context.compilationDatabase = discoverCompilationDatabase(rootDir, undefined, {
          approvedExternalRoots: context.approvedExternalBuildRoots
            ?? context.scip?.allowedCwdRoots
            ?? [],
          responseFileLimits: context.responseFileLimits,
        }));
      if (!compdbLogged) {
        for (const candidate of discovery.candidates) {
          if (candidate.path === discovery.database?.path) continue;
          context.log.indexing('compdb: import resolution ignored unusable candidate', {
            path: candidate.path,
            ...candidate.validation,
          });
        }
        compdbLogged = true;
      }
      return discovery.database?.includePaths ?? null;
    };

    const resolveCompdbForRow = (
      fromFile: string,
      includeName: string,
      unit: ResolverUnitContext | undefined,
    ): { id: number; path: string } | null => {
      const unitIncludePaths = unit
        ? compilationDatabasesByUnit?.get(unit.id)?.database?.includePaths ?? null
        : null;
      if (unitIncludePaths) {
        const hit = resolveFromCompilationIncludes(
          fromFile,
          includeName,
          unitIncludePaths,
          fileIdByPath,
          getPathsBySourceCache(compilationPathsCacheByDb, unitIncludePaths),
          canonicalPathCache,
        );
        if (hit) return hit;
      }

      const repoIncludePaths = getCompilationIncludePaths();
      if (repoIncludePaths && repoIncludePaths !== unitIncludePaths) {
        return resolveFromCompilationIncludes(
          fromFile,
          includeName,
          repoIncludePaths,
          fileIdByPath,
          getPathsBySourceCache(compilationPathsCacheByDb, repoIncludePaths),
          canonicalPathCache,
        );
      }

      return null;
    };

    const updateResolved = db.prepare(
      'UPDATE file_imports SET resolved_id = ?, resolution_method = ? WHERE id = ?',
    );
    const markExternal = db.prepare(
      "UPDATE file_imports SET resolved_id = NULL, resolution_method = 'external_dependency' WHERE id = ?",
    );
    const insertExternalDep = db.prepare(
      `INSERT OR IGNORE INTO external_deps
         (file_id, package, layer, generation)
       VALUES (?, ?, ?, ?)`,
    );
    let internalResolved = 0;
    let externalResolved = 0;
    let heuristicResolved = 0;
    const processImports = db.transaction((rows: readonly UnresolvedImportRow[]) => {
      for (const row of rows) {
        let unit = projectUnits?.fileToUnit.get(row.path);
        if (!unit && projectUnits) {
          const canonical = canonicalPath(row.path, canonicalPathCache);
          if (canonical) unit = projectUnits.fileToUnit.get(canonical);
        }
        const resolveContext: ImportResolveContext | undefined = projectUnits
          ? { unit, allUnits: projectUnits.units }
          : undefined;

        const resolved = resolver.resolve(
          { source: row.raw_import, importedNames: [] },
          row.path,
          rootDir,
          row.language,
          resolveContext,
        );

        if (resolved.resolvedPath) {
          let targetId = fileIdByPath.get(resolved.resolvedPath);
          if (targetId === undefined) {
            const canonical = canonicalPath(resolved.resolvedPath, canonicalPathCache);
            if (canonical) targetId = fileIdByPath.get(canonical);
          }
          if (targetId !== undefined) {
            updateResolved.run(targetId, 'filesystem_exact', row.id);
            internalResolved++;
            continue;
          }
        } else if (row.language === 'c' || row.language === 'cpp' || row.language === 'objc') {
          // Build-system include paths are not represented in the source text.
          const includeName = row.raw_import.replace(/^<|>$/g, '').replace(/\\/g, '/');
          const compileResolved = resolveCompdbForRow(row.path, includeName, unit);
          if (compileResolved) {
            updateResolved.run(compileResolved.id, 'compilation_database', row.id);
            internalResolved++;
            continue;
          }

          const fallback = includePathIndex.resolve(row.path, includeName);
          if (fallback) {
            updateResolved.run(fallback.id, fallback.resolutionMethod, row.id);
            heuristicResolved++;
            continue;
          }

          if (resolved.isExternal && resolved.externalName) {
            insertExternalDep.run(
              row.file_id,
              resolved.externalName,
              context.layer,
              context.generation,
            );
            markExternal.run(row.id);
            externalResolved++;
          }
        } else if (resolved.isExternal && resolved.externalName) {
          insertExternalDep.run(
            row.file_id,
            resolved.externalName,
            context.layer,
            context.generation,
          );
          markExternal.run(row.id);
          externalResolved++;
        }
      }
    });

    const unresolvedSelect = `SELECT fi.id, fi.file_id, fi.raw_import, f.path, f.language
       FROM effective_file_imports fi
       JOIN effective_files f ON f.id = fi.file_id
      WHERE fi.resolved_id IS NULL
        AND fi.resolution_method IN ('unresolved', 'overlay_stale')
        AND f.branch = ?`;
    const selectBaselineImports = db.prepare(
      `${unresolvedSelect} AND fi.id > ? ORDER BY fi.id LIMIT ?`,
    );
    const selectOverlayImports = db.prepare(
      `${unresolvedSelect} AND fi.id > ? ORDER BY fi.id LIMIT ?`,
    );
    let totalUnresolved = 0;
    if (context.layer === 'overlay') {
      let afterId = 0;
      for (;;) {
        throwIfPipelineCancelled(context);
        const rows = selectOverlayImports.all(
          branch,
          afterId,
          IMPORT_BATCH_SIZE,
        ) as UnresolvedImportRow[];
        if (rows.length === 0) break;
        processImports(rows);
        totalUnresolved += rows.length;
        afterId = rows.at(-1)!.id;
        if (rows.length < IMPORT_BATCH_SIZE) break;
      }
    } else {
      let afterId = 0;
      for (;;) {
        throwIfPipelineCancelled(context);
        const rows = selectBaselineImports.all(
          branch,
          afterId,
          IMPORT_BATCH_SIZE,
        ) as UnresolvedImportRow[];
        if (rows.length === 0) break;
        processImports(rows);
        totalUnresolved += rows.length;
        afterId = rows.at(-1)!.id;
        if (rows.length < IMPORT_BATCH_SIZE) break;
      }
    }

    context.log.indexing('imports resolved', {
      totalUnresolved,
      includesExtracted,
      sourceImportsExtracted,
      indexedPaths: fileIdByPath.size,
      includeIndex: includePathIndex.stats,
      internalResolved,
      externalResolved,
      heuristicResolved,
    });
  }
}

interface CSourceRow {
  id: number;
  path: string;
  source: string;
}

interface SourceImportRow {
  id: number;
  path: string;
  language: string;
  source: string;
}

interface ExistingImportRow {
  file_id: number;
  raw_import: string;
}

interface IndexedFileRow {
  id: number;
  path: string;
  language: string;
}

interface UnresolvedImportRow {
  id: number;
  file_id: number;
  raw_import: string;
  path: string;
  language: string;
}

function getPathsBySourceCache(
  cacheByDb: WeakMap<CompilationIncludePaths, Map<string, readonly string[] | null>>,
  compilationPaths: CompilationIncludePaths,
): Map<string, readonly string[] | null> {
  let map = cacheByDb.get(compilationPaths);
  if (!map) {
    map = new Map();
    cacheByDb.set(compilationPaths, map);
  }
  return map;
}

function scopedPaths(context: PipelineContext): string[] {
  return [...new Set(context.files.map(file => file.path))].sort();
}

function padParameters<T>(values: readonly T[], size: number, padding: T): T[] {
  if (values.length >= size) return [...values];
  return [...values, ...Array.from({ length: size - values.length }, () => padding)];
}

function resolveFromCompilationIncludes(
  fromFile: string,
  includeName: string,
  compilationPaths: CompilationIncludePaths,
  fileIdByPath: Map<string, number>,
  pathsBySource: Map<string, readonly string[] | null>,
  canonicalPathCache: Map<string, string | null>,
): { id: number; path: string } | null {
  let includePaths = pathsBySource.get(fromFile);
  if (includePaths === undefined) {
    includePaths = compilationIncludePathsForFile(compilationPaths, fromFile);
    pathsBySource.set(fromFile, includePaths);
  }
  if (!includePaths) return null;

  for (const includePath of includePaths) {
    const candidate = resolve(includePath, includeName);
    const directId = fileIdByPath.get(candidate);
    if (directId !== undefined) return { id: directId, path: candidate };
    const canonical = canonicalPath(candidate, canonicalPathCache);
    const canonicalId = canonical ? fileIdByPath.get(canonical) : undefined;
    if (canonical && canonicalId !== undefined) return { id: canonicalId, path: canonical };
  }
  return null;
}

function canonicalPath(
  filePath: string,
  cache: Map<string, string | null>,
): string | null {
  const cached = cache.get(filePath);
  if (cached !== undefined) return cached;
  try {
    const canonical = realpathSync(filePath);
    cache.set(filePath, canonical);
    return canonical;
  } catch {
    cache.set(filePath, null);
    return null;
  }
}
export const IMPORT_RESOLUTION_BATCH_LIMITS = Object.freeze({
  sourceRows: SOURCE_BATCH_SIZE,
  unresolvedImports: IMPORT_BATCH_SIZE,
  overlayPaths: PATH_SCOPE_BATCH_SIZE,
});

export type ImportResolutionBatchLimits = typeof IMPORT_RESOLUTION_BATCH_LIMITS;
