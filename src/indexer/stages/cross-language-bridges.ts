/**
 * @module indexer/stages/cross-language-bridges
 *
 * Deterministic, zero-dependency cross-language bridge extraction and linking:
 *
 * 1. **IDL Symbol Extraction**: Extracts structured symbols from `.proto`
 *    (Protobuf), `.graphql`/`.gql` (GraphQL), and `.wit` (WebAssembly Component
 *    Model WIT) files.
 * 2. **IDL Contract Linking (`resolution_method = 'idl_contract'`)**: Links
 *    code-side service implementations, clients, stubs, generated types, and
 *    RPC/operation methods to their authoritative IDL contract symbols.
 * 3. **FFI Binding Linking (`resolution_method = 'ffi_binding'`)**: Links
 *    explicit FFI imports (Rust `extern "C"`, Go cgo `C.*`, Python `ctypes` /
 *    `cffi` / PyO3, Node/TS `napi`, C# `[DllImport]`, Java `native`) to C-ABI /
 *    JNI / PyO3 / N-API exports across languages.
 */

import type { PipelineContext, PipelineStage } from '../pipeline.js';
import { isIdlLanguage } from '../../languages/registry.js';

// ─── Public types ─────────────────────────────────────────────────────────────

export type IdlSymbolKind =
  | 'interface'
  | 'method'
  | 'struct'
  | 'class'
  | 'enum'
  | 'type_alias'
  | 'module'
  | 'function';

export interface ExtractedIdlSymbol {
  name: string;
  kind: IdlSymbolKind;
  startLine: number;
  endLine: number;
  signature?: string | null;
  parentIndex: number | null;
  packageName?: string | null;
  isExported: 1;
}

export type FfiMechanism =
  | 'c_abi'
  | 'rust_extern_c'
  | 'cgo'
  | 'jni'
  | 'ctypes'
  | 'cffi'
  | 'pyo3'
  | 'napi'
  | 'pinvoke';

export interface ExtractedFfiDecl {
  abiName: string;
  localName: string;
  direction: 'export' | 'import';
  mechanism: FfiMechanism;
  line: number;
  libraryHint?: string | null;
}

// ─── Line-offset & comment-masking utilities ─────────────────────────────────

function buildLineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineAtOffset(lineStarts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function matchShortCharLiteralEnd(source: string, start: number): number {
  const next = source[start + 1];
  if (next === undefined || next === '\n' || next === '\r') return -1;
  if (next === '\\') {
    const limit = Math.min(source.length, start + 14);
    for (let j = start + 3; j < limit; j++) {
      if (source[j] === "'") return j;
      if (source[j] === '\n' || source[j] === '\r') return -1;
    }
    return -1;
  }
  if (source[start + 2] === "'") return start + 2;
  return -1;
}

/**
 * Mask `//` and `/* ... *\/` comments with spaces (preserving newlines).
 * When `maskStrings` is true, string literals are also masked so braces or
 * keywords inside strings cannot confuse structural scanners.
 */
function maskSlashComments(
  source: string,
  options: { maskStrings: boolean; rustLifetimes?: boolean; backticks?: boolean },
): string {
  const { maskStrings, rustLifetimes = false, backticks = false } = options;
  const chars = new Array<string>(source.length);
  let state: 'code' | 'line-comment' | 'block-comment' | 'double' | 'single' | 'backtick' = 'code';
  let escaped = false;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (state === 'line-comment') {
      if (ch === '\n' || ch === '\r') {
        chars[i] = ch;
        state = 'code';
      } else {
        chars[i] = ' ';
      }
      continue;
    }

    if (state === 'block-comment') {
      if (ch === '*' && next === '/') {
        chars[i] = ' ';
        chars[i + 1] = ' ';
        i++;
        state = 'code';
      } else {
        chars[i] = ch === '\n' || ch === '\r' ? ch : ' ';
      }
      continue;
    }

    if (state === 'double' || state === 'single' || state === 'backtick') {
      if (ch === '\n' || ch === '\r') {
        chars[i] = ch;
        if (state !== 'backtick') {
          state = 'code';
          escaped = false;
        }
        continue;
      }
      chars[i] = maskStrings ? ' ' : ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\' && state !== 'backtick') {
        escaped = true;
      } else if (
        (state === 'double' && ch === '"')
        || (state === 'single' && ch === "'")
        || (state === 'backtick' && ch === '`')
      ) {
        state = 'code';
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      chars[i] = ' ';
      chars[i + 1] = ' ';
      i++;
      state = 'line-comment';
    } else if (ch === '/' && next === '*') {
      chars[i] = ' ';
      chars[i + 1] = ' ';
      i++;
      state = 'block-comment';
    } else if (ch === '"') {
      chars[i] = maskStrings ? ' ' : ch;
      state = 'double';
    } else if (ch === "'") {
      if (rustLifetimes) {
        const end = matchShortCharLiteralEnd(source, i);
        if (end !== -1) {
          for (let j = i; j <= end; j++) {
            chars[j] = maskStrings ? ' ' : source[j]!;
          }
          i = end;
        } else {
          chars[i] = ch;
        }
      } else {
        chars[i] = maskStrings ? ' ' : ch;
        state = 'single';
      }
    } else if (backticks && ch === '`') {
      chars[i] = maskStrings ? ' ' : ch;
      state = 'backtick';
    } else {
      chars[i] = ch;
    }
  }

  return chars.join('');
}

/** Mask `#` line comments and GraphQL `"""..."""` / `"..."` description strings. */
function maskGraphqlCommentsAndStrings(source: string): string {
  const chars = new Array<string>(source.length);
  let state: 'code' | 'line-comment' | 'triple-double' | 'double' = 'code';
  let escaped = false;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    const next = source[i + 1];
    const next2 = source[i + 2];

    if (state === 'line-comment') {
      if (ch === '\n' || ch === '\r') {
        chars[i] = ch;
        state = 'code';
      } else {
        chars[i] = ' ';
      }
      continue;
    }

    if (state === 'triple-double') {
      if (ch === '\\' && next === '"' && next2 === '"' && source[i + 3] === '"') {
        chars[i] = ' ';
        chars[i + 1] = ' ';
        chars[i + 2] = ' ';
        chars[i + 3] = ' ';
        i += 3;
      } else if (ch === '"' && next === '"' && next2 === '"') {
        chars[i] = ' ';
        chars[i + 1] = ' ';
        chars[i + 2] = ' ';
        i += 2;
        state = 'code';
      } else {
        chars[i] = ch === '\n' || ch === '\r' ? ch : ' ';
      }
      continue;
    }

    if (state === 'double') {
      if (ch === '\n' || ch === '\r') {
        chars[i] = ch;
        state = 'code';
        escaped = false;
        continue;
      }
      chars[i] = ' ';
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        state = 'code';
      }
      continue;
    }

    if (ch === '#') {
      chars[i] = ' ';
      state = 'line-comment';
    } else if (ch === '"' && next === '"' && next2 === '"') {
      chars[i] = ' ';
      chars[i + 1] = ' ';
      chars[i + 2] = ' ';
      i += 2;
      state = 'triple-double';
    } else if (ch === '"') {
      chars[i] = ' ';
      state = 'double';
    } else {
      chars[i] = ch;
    }
  }

  return chars.join('');
}

/** Mask Python `#` comments while keeping string literals intact. */
function maskHashCommentsPreserveStrings(source: string): string {
  const chars = new Array<string>(source.length);
  let state: 'code' | 'line-comment' | 'single' | 'double' | 'triple-single' | 'triple-double' = 'code';
  let escaped = false;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    const next = source[i + 1];
    const next2 = source[i + 2];

    if (state === 'line-comment') {
      if (ch === '\n' || ch === '\r') {
        chars[i] = ch;
        state = 'code';
      } else {
        chars[i] = ' ';
      }
      continue;
    }

    if (state === 'triple-double') {
      chars[i] = ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"' && next === '"' && next2 === '"') {
        chars[i + 1] = '"';
        chars[i + 2] = '"';
        i += 2;
        state = 'code';
      }
      continue;
    }

    if (state === 'triple-single') {
      chars[i] = ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === "'" && next === "'" && next2 === "'") {
        chars[i + 1] = "'";
        chars[i + 2] = "'";
        i += 2;
        state = 'code';
      }
      continue;
    }

    if (state === 'single' || state === 'double') {
      chars[i] = ch;
      if (ch === '\n' || ch === '\r') {
        state = 'code';
        escaped = false;
      } else if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if ((state === 'single' && ch === "'") || (state === 'double' && ch === '"')) {
        state = 'code';
      }
      continue;
    }

    if (ch === '#') {
      chars[i] = ' ';
      state = 'line-comment';
    } else if (ch === '"' && next === '"' && next2 === '"') {
      chars[i] = '"';
      chars[i + 1] = '"';
      chars[i + 2] = '"';
      i += 2;
      state = 'triple-double';
    } else if (ch === "'" && next === "'" && next2 === "'") {
      chars[i] = "'";
      chars[i + 1] = "'";
      chars[i + 2] = "'";
      i += 2;
      state = 'triple-single';
    } else if (ch === '"') {
      chars[i] = ch;
      state = 'double';
    } else if (ch === "'") {
      chars[i] = ch;
      state = 'single';
    } else {
      chars[i] = ch;
    }
  }

  return chars.join('');
}

function findMatchingDelimiter(
  text: string,
  openIdx: number,
  openChar: string,
  closeChar: string,
  skipStrings = false,
): number {
  if (text[openIdx] !== openChar) return -1;
  let depth = 0;
  let inString: '"' | "'" | '`' | null = null;
  let escaped = false;

  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i]!;
    if (skipStrings && inString !== null) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\' && inString !== '`') {
        escaped = true;
      } else if (ch === inString) {
        inString = null;
      }
      continue;
    }
    if (skipStrings && (ch === '"' || ch === "'" || ch === '`')) {
      inString = ch;
      continue;
    }
    if (ch === openChar) {
      depth++;
    } else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// ─── IDL Symbol Extraction ───────────────────────────────────────────────────

/**
 * Deterministically extract symbols from an IDL file (`protobuf`, `graphql`, `wit`).
 */
export function extractIdlSymbols(source: string, language: string): ExtractedIdlSymbol[] {
  switch (language) {
    case 'protobuf':
      return extractProtobufSymbols(source);
    case 'graphql':
      return extractGraphqlSymbols(source);
    case 'wit':
      return extractWitSymbols(source);
    default:
      return [];
  }
}

function extractProtobufSymbols(source: string): ExtractedIdlSymbol[] {
  const masked = maskSlashComments(source, { maskStrings: true });
  const lineStarts = buildLineStarts(source);
  const symbols: ExtractedIdlSymbol[] = [];

  const pkgMatch = /\bpackage\s+([A-Za-z_][\w.]*)\s*;/.exec(masked);
  const packageName = pkgMatch?.[1] ?? null;

  const extractRpcs = (bodyStart: number, bodyEnd: number, serviceIdx: number): void => {
    const slice = masked.slice(bodyStart, bodyEnd);
    const rpcRe = /\brpc\s+([A-Za-z_]\w*)\s*\(\s*(stream\s+)?([A-Za-z_][\w.]*)\s*\)\s*returns\s*\(\s*(stream\s+)?([A-Za-z_][\w.]*)\s*\)\s*(;|\{)/g;
    let match: RegExpExecArray | null;
    while ((match = rpcRe.exec(slice)) !== null) {
      const absStart = bodyStart + match.index;
      const rpcName = match[1]!;
      const reqStream = match[2] ? 'stream ' : '';
      const reqType = match[3]!;
      const resStream = match[4] ? 'stream ' : '';
      const resType = match[5]!;
      const terminator = match[6]!;

      let absEnd = absStart + match[0].length - 1;
      if (terminator === '{') {
        const closeBrace = findMatchingDelimiter(masked, absEnd, '{', '}');
        if (closeBrace !== -1) {
          absEnd = closeBrace;
          rpcRe.lastIndex = Math.max(rpcRe.lastIndex, closeBrace - bodyStart + 1);
        }
      }

      symbols.push({
        name: rpcName,
        kind: 'method',
        startLine: lineAtOffset(lineStarts, absStart),
        endLine: lineAtOffset(lineStarts, absEnd),
        signature: `rpc ${rpcName}(${reqStream}${reqType}) returns (${resStream}${resType})`,
        parentIndex: serviceIdx,
        packageName,
        isExported: 1,
      });
    }
  };

  const scanBlock = (start: number, end: number, parentIndex: number | null): void => {
    const declRe = /\b(service|message|enum)\s+([A-Za-z_]\w*)\s*\{|\{/g;
    const slice = masked.slice(start, end);
    let match: RegExpExecArray | null;

    while ((match = declRe.exec(slice)) !== null) {
      const absMatchStart = start + match.index;
      const openBrace = absMatchStart + match[0].length - 1;
      const closeBrace = findMatchingDelimiter(masked, openBrace, '{', '}');
      if (closeBrace === -1 || closeBrace >= end) continue;

      const keyword = match[1];
      const name = match[2];

      if (keyword && name) {
        const startLine = lineAtOffset(lineStarts, absMatchStart);
        const endLine = lineAtOffset(lineStarts, closeBrace);
        const kind: IdlSymbolKind =
          keyword === 'service'
            ? 'interface'
            : keyword === 'enum'
              ? 'enum'
              : 'struct';

        const idx = symbols.length;
        symbols.push({
          name,
          kind,
          startLine,
          endLine,
          signature: `${keyword} ${name}`,
          parentIndex,
          packageName,
          isExported: 1,
        });

        if (keyword === 'service') {
          extractRpcs(openBrace + 1, closeBrace, idx);
        } else if (keyword === 'message') {
          scanBlock(openBrace + 1, closeBrace, idx);
        }
      }

      // Advance past the matched block so inner tokens are not re-matched at this level.
      declRe.lastIndex = closeBrace - start + 1;
    }
  };

  scanBlock(0, masked.length, null);
  return symbols;
}

const GRAPHQL_ROOT_OPERATION_TYPES = new Set(['Query', 'Mutation', 'Subscription']);

function extractGraphqlSymbols(source: string): ExtractedIdlSymbol[] {
  const masked = maskGraphqlCommentsAndStrings(source);
  const lineStarts = buildLineStarts(source);
  const symbols: ExtractedIdlSymbol[] = [];

  const extractOperationFields = (bodyStart: number, bodyEnd: number, parentIndex: number): void => {
    let i = bodyStart;
    while (i < bodyEnd) {
      // Skip whitespace and commas
      while (i < bodyEnd && /[\s,]/.test(masked[i]!)) i++;
      if (i >= bodyEnd) break;

      const nameMatch = /^([A-Za-z_]\w*)/.exec(masked.slice(i, bodyEnd));
      if (!nameMatch) {
        i++;
        continue;
      }

      const fieldStart = i;
      const fieldName = nameMatch[1]!;
      let cursor = i + fieldName.length;

      while (cursor < bodyEnd && /\s/.test(masked[cursor]!)) cursor++;

      // Optional arguments list `(...)`
      if (cursor < bodyEnd && masked[cursor] === '(') {
        const closeParen = findMatchingDelimiter(masked, cursor, '(', ')');
        if (closeParen === -1 || closeParen >= bodyEnd) break;
        cursor = closeParen + 1;
        while (cursor < bodyEnd && /\s/.test(masked[cursor]!)) cursor++;
      }

      if (cursor >= bodyEnd || masked[cursor] !== ':') {
        i = cursor + 1;
        continue;
      }
      cursor++; // consume ':'

      while (cursor < bodyEnd && /\s/.test(masked[cursor]!)) cursor++;

      // Parse return type (e.g. `[Invoice!]!`, `String`, `ID!`)
      const typeMatch = /^[\[\]A-Za-z0-9_!\s]*?[A-Za-z_]\w*(?:[\s\]!]*)/.exec(masked.slice(cursor, bodyEnd));
      if (!typeMatch) {
        i = cursor;
        continue;
      }
      // Trim trailing whitespace from return type match
      const typeText = typeMatch[0].replace(/\s+$/, '');
      cursor += typeText.length;
      let fieldEnd = cursor - 1;

      // Consume optional trailing field directives `@dir(...)`
      while (cursor < bodyEnd) {
        let probe = cursor;
        while (probe < bodyEnd && /\s/.test(masked[probe]!)) probe++;
        if (probe >= bodyEnd || masked[probe] !== '@') break;
        const dirMatch = /^@[A-Za-z_]\w*/.exec(masked.slice(probe, bodyEnd));
        if (!dirMatch) break;
        probe += dirMatch[0].length;
        while (probe < bodyEnd && /\s/.test(masked[probe]!)) probe++;
        if (probe < bodyEnd && masked[probe] === '(') {
          const closeDir = findMatchingDelimiter(masked, probe, '(', ')');
          if (closeDir === -1 || closeDir >= bodyEnd) break;
          probe = closeDir + 1;
        }
        cursor = probe;
        fieldEnd = cursor - 1;
      }

      const rawSig = collapseWhitespace(source.slice(fieldStart, fieldEnd + 1));
      symbols.push({
        name: fieldName,
        kind: 'method',
        startLine: lineAtOffset(lineStarts, fieldStart),
        endLine: lineAtOffset(lineStarts, fieldEnd),
        signature: rawSig,
        parentIndex,
        isExported: 1,
      });

      i = cursor;
    }
  };

  let pos = 0;
  const topDeclRe = /\b(?:extend\s+)?(type|interface|input|enum|union|scalar)\s+([A-Za-z_]\w*)/g;

  while (pos < masked.length) {
    topDeclRe.lastIndex = pos;
    const match = topDeclRe.exec(masked);
    if (!match) break;

    const absStart = match.index;
    const keyword = match[1]!;
    const name = match[2]!;
    const afterName = absStart + match[0].length;

    if (keyword === 'scalar') {
      const startLine = lineAtOffset(lineStarts, absStart);
      symbols.push({
        name,
        kind: 'type_alias',
        startLine,
        endLine: startLine,
        signature: `scalar ${name}`,
        parentIndex: null,
        isExported: 1,
      });
      pos = afterName;
      continue;
    }

    if (keyword === 'union') {
      const eqIdx = masked.indexOf('=', afterName);
      if (eqIdx === -1) {
        pos = afterName;
        continue;
      }
      let cursor = eqIdx + 1;
      let unionEnd = eqIdx;
      while (cursor < masked.length) {
        const memberMatch = /^\s*\|?\s*([A-Za-z_]\w*)/.exec(masked.slice(cursor));
        if (!memberMatch) break;
        const memberStart = cursor + memberMatch[0].indexOf(memberMatch[1]!);
        // Stop if this identifier starts a new top-level keyword (not preceded by `|` after first member).
        const hasPipe = memberMatch[0].includes('|');
        if (unionEnd > eqIdx && !hasPipe) break;
        unionEnd = memberStart + memberMatch[1]!.length - 1;
        cursor += memberMatch[0].length;
      }
      symbols.push({
        name,
        kind: 'type_alias',
        startLine: lineAtOffset(lineStarts, absStart),
        endLine: lineAtOffset(lineStarts, unionEnd),
        signature: collapseWhitespace(source.slice(absStart, unionEnd + 1)),
        parentIndex: null,
        isExported: 1,
      });
      pos = unionEnd + 1;
      continue;
    }

    // `type`, `interface`, `input`, `enum` — find opening `{`
    const openBrace = masked.indexOf('{', afterName);
    if (openBrace === -1) {
      pos = afterName;
      continue;
    }
    const closeBrace = findMatchingDelimiter(masked, openBrace, '{', '}');
    if (closeBrace === -1) {
      pos = afterName;
      continue;
    }

    const kind: IdlSymbolKind =
      keyword === 'enum'
        ? 'enum'
        : keyword === 'interface' || (keyword === 'type' && GRAPHQL_ROOT_OPERATION_TYPES.has(name))
          ? 'interface'
          : 'struct';

    const idx = symbols.length;
    symbols.push({
      name,
      kind,
      startLine: lineAtOffset(lineStarts, absStart),
      endLine: lineAtOffset(lineStarts, closeBrace),
      signature: `${keyword} ${name}`,
      parentIndex: null,
      isExported: 1,
    });

    if (keyword === 'type' && GRAPHQL_ROOT_OPERATION_TYPES.has(name)) {
      extractOperationFields(openBrace + 1, closeBrace, idx);
    }

    pos = closeBrace + 1;
  }

  return symbols;
}

function extractWitSymbols(source: string): ExtractedIdlSymbol[] {
  const masked = maskSlashComments(source, { maskStrings: true });
  const lineStarts = buildLineStarts(source);
  const symbols: ExtractedIdlSymbol[] = [];

  const pkgMatch = /\bpackage\s+([A-Za-z0-9_.:/@-]+)\s*;/.exec(masked);
  const packageName = pkgMatch?.[1] ?? null;

  const scanBlock = (
    start: number,
    end: number,
    parentIndex: number | null,
    containerKind: 'root' | 'interface' | 'world' | 'resource',
  ): void => {
    const slice = masked.slice(start, end);
    const tokenRe = new RegExp(
      [
        // Block-bearing types: interface, world, record, enum, variant, flags, resource
        `\\b(interface|world|record|enum|variant|flags|resource)\\s+%?([A-Za-z_][A-Za-z0-9_-]*)\\s*(\\{|;)`,
        // Inline world interface export/import: `export foo: interface {`
        `(?:\\b(?:export|import)\\s+)%?([A-Za-z_][A-Za-z0-9_-]*)\\s*:\\s*interface\\s*\\{`,
        // Type alias: `type foo = ...;`
        `\\btype\\s+%?([A-Za-z_][A-Za-z0-9_-]*)\\s*=[^;]*;`,
        // Function declaration: `[export|import] name: [static] func(...) [-> ...];`
        `(?:\\b(?:export|import)\\s+)?%?([A-Za-z_][A-Za-z0-9_-]*)\\s*:\\s*(?:static\\s+)?func\\s*\\(`,
        // Resource constructor: `constructor(...);`
        `\\b(constructor)\\s*\\(`,
        // Any other brace block to skip safely
        `\\{`,
      ].join('|'),
      'g',
    );

    let match: RegExpExecArray | null;
    while ((match = tokenRe.exec(slice)) !== null) {
      const absStart = start + match.index;

      if (match[1] && match[2]) {
        const kw = match[1];
        const name = match[2];
        const punct = match[3]!;
        const punctOffset = absStart + match[0].length - 1;

        const kind: IdlSymbolKind =
          kw === 'interface'
            ? 'interface'
            : kw === 'world'
              ? 'module'
              : kw === 'record'
                ? 'struct'
                : kw === 'enum' || kw === 'flags'
                  ? 'enum'
                  : kw === 'variant'
                    ? 'type_alias'
                    : 'class';

        if (punct === ';') {
          symbols.push({
            name,
            kind,
            startLine: lineAtOffset(lineStarts, absStart),
            endLine: lineAtOffset(lineStarts, punctOffset),
            signature: `${kw} ${name}`,
            parentIndex,
            packageName,
            isExported: 1,
          });
          continue;
        }

        const closeBrace = findMatchingDelimiter(masked, punctOffset, '{', '}');
        if (closeBrace === -1 || closeBrace >= end) continue;

        const idx = symbols.length;
        symbols.push({
          name,
          kind,
          startLine: lineAtOffset(lineStarts, absStart),
          endLine: lineAtOffset(lineStarts, closeBrace),
          signature: `${kw} ${name}`,
          parentIndex,
          packageName,
          isExported: 1,
        });

        if (kw === 'interface') {
          scanBlock(punctOffset + 1, closeBrace, idx, 'interface');
        } else if (kw === 'world') {
          scanBlock(punctOffset + 1, closeBrace, idx, 'world');
        } else if (kw === 'resource') {
          scanBlock(punctOffset + 1, closeBrace, idx, 'resource');
        }

        tokenRe.lastIndex = closeBrace - start + 1;
        continue;
      }

      if (match[4]) {
        const name = match[4];
        const openBrace = absStart + match[0].length - 1;
        const closeBrace = findMatchingDelimiter(masked, openBrace, '{', '}');
        if (closeBrace === -1 || closeBrace >= end) continue;

        const idx = symbols.length;
        symbols.push({
          name,
          kind: 'interface',
          startLine: lineAtOffset(lineStarts, absStart),
          endLine: lineAtOffset(lineStarts, closeBrace),
          signature: `interface ${name}`,
          parentIndex,
          packageName,
          isExported: 1,
        });
        scanBlock(openBrace + 1, closeBrace, idx, 'interface');
        tokenRe.lastIndex = closeBrace - start + 1;
        continue;
      }

      if (match[5]) {
        const name = match[5];
        const absEnd = absStart + match[0].length - 1;
        symbols.push({
          name,
          kind: 'type_alias',
          startLine: lineAtOffset(lineStarts, absStart),
          endLine: lineAtOffset(lineStarts, absEnd),
          signature: collapseWhitespace(source.slice(absStart, absEnd + 1)),
          parentIndex,
          packageName,
          isExported: 1,
        });
        continue;
      }

      if (match[6] || match[7]) {
        const fnName = match[6] ?? match[7]!;
        const openParen = absStart + match[0].length - 1;
        const closeParen = findMatchingDelimiter(masked, openParen, '(', ')');
        if (closeParen === -1 || closeParen >= end) continue;

        const semiIdx = masked.indexOf(';', closeParen);
        const absEnd = semiIdx !== -1 && semiIdx < end ? semiIdx : closeParen;
        const fnKind: IdlSymbolKind =
          containerKind === 'interface' || containerKind === 'resource' ? 'method' : 'function';

        symbols.push({
          name: fnName,
          kind: fnKind,
          startLine: lineAtOffset(lineStarts, absStart),
          endLine: lineAtOffset(lineStarts, absEnd),
          signature: collapseWhitespace(source.slice(absStart, absEnd + 1)),
          parentIndex,
          packageName,
          isExported: 1,
        });
        tokenRe.lastIndex = absEnd - start + 1;
        continue;
      }

      // Standalone `{`
      const openBrace = absStart;
      const closeBrace = findMatchingDelimiter(masked, openBrace, '{', '}');
      if (closeBrace !== -1 && closeBrace < end) {
        tokenRe.lastIndex = closeBrace - start + 1;
      }
    }
  };

  scanBlock(0, masked.length, null, 'root');
  return symbols;
}

// ─── FFI Declaration Extraction ──────────────────────────────────────────────

const C_CONTROL_KEYWORDS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'return',
  'sizeof',
  'typeof',
  'alignof',
  'static_assert',
  '__attribute__',
  '__declspec',
  'defined',
]);

const CGO_BUILTIN_HELPERS = new Set([
  'CString',
  'GoString',
  'GoStringN',
  'GoBytes',
  'CBytes',
  'free',
  'malloc',
  'calloc',
  'realloc',
  'sizeof',
]);

function snakeToCamel(name: string): string {
  return name.replace(/_+([a-zA-Z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

function jniEscape(segment: string): string {
  return segment.replace(/_/g, '_1').replace(/\./g, '_');
}

function deduplicateFfiDecls(decls: ExtractedFfiDecl[]): ExtractedFfiDecl[] {
  const seen = new Set<string>();
  const out: ExtractedFfiDecl[] = [];
  for (const decl of decls) {
    const key = `${decl.direction}:${decl.mechanism}:${decl.abiName}:${decl.localName}:${decl.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(decl);
  }
  return out;
}

/**
 * Deterministically extract explicit FFI exports and imports from source text.
 */
export function extractFfiDeclarations(source: string, language: string): ExtractedFfiDecl[] {
  switch (language) {
    case 'c':
    case 'cpp':
      return deduplicateFfiDecls(extractCFfiDeclarations(source));
    case 'rust':
      return deduplicateFfiDecls(extractRustFfiDeclarations(source));
    case 'go':
      return deduplicateFfiDecls(extractGoFfiDeclarations(source));
    case 'python':
      return deduplicateFfiDecls(extractPythonFfiDeclarations(source));
    case 'csharp':
      return deduplicateFfiDecls(extractCSharpFfiDeclarations(source));
    case 'java':
      return deduplicateFfiDecls(extractJavaFfiDeclarations(source));
    default:
      return [];
  }
}

function extractCFunctionsFromRegion(
  masked: string,
  lineStarts: readonly number[],
  start: number,
  end: number,
  out: ExtractedFfiDecl[],
): void {
  // Scan top-level declarations inside an `extern "C" { ... }` region.
  const slice = masked.slice(start, end);
  const fnRe = /(?:^|[;}\n])\s*([^;{}\n#][^;{}\n]{0,200}?)\b([A-Za-z_]\w*)\s*\(([^;{}]{0,300})\)\s*(?:\{|;)/g;
  let match: RegExpExecArray | null;
  while ((match = fnRe.exec(slice)) !== null) {
    const prefix = match[1]!;
    const name = match[2]!;
    if (C_CONTROL_KEYWORDS.has(name)) continue;
    if (/\b(?:static|typedef|struct|enum|union|class|namespace)\b/.test(prefix)) continue;

    const parenIdx = match[0].indexOf('(');
    const nameOffset = start + match.index + match[0].lastIndexOf(name, parenIdx);
    const isJni = name.startsWith('Java_');
    out.push({
      abiName: name,
      localName: name,
      direction: 'export',
      mechanism: isJni ? 'jni' : 'c_abi',
      line: lineAtOffset(lineStarts, nameOffset),
    });

    // Skip function body if this match ended with `{`.
    const lastCharOffset = start + match.index + match[0].length - 1;
    if (masked[lastCharOffset] === '{') {
      const closeBrace = findMatchingDelimiter(masked, lastCharOffset, '{', '}', true);
      if (closeBrace !== -1 && closeBrace < end) {
        fnRe.lastIndex = Math.max(fnRe.lastIndex, closeBrace - start + 1);
      }
    }
  }
}

function extractCFfiDeclarations(source: string): ExtractedFfiDecl[] {
  const masked = maskSlashComments(source, { maskStrings: false });
  const lineStarts = buildLineStarts(source);
  const decls: ExtractedFfiDecl[] = [];

  // 1. `extern "C" { ... }` blocks (also handles `#ifdef __cplusplus\nextern "C" {\n#endif`)
  const externBlockRe = /\bextern\s+"C"\s*\{/g;
  let blockMatch: RegExpExecArray | null;
  while ((blockMatch = externBlockRe.exec(masked)) !== null) {
    const openBrace = blockMatch.index + blockMatch[0].length - 1;
    const closeBrace = findMatchingDelimiter(masked, openBrace, '{', '}', true);
    if (closeBrace === -1) continue;
    extractCFunctionsFromRegion(masked, lineStarts, openBrace + 1, closeBrace, decls);
    externBlockRe.lastIndex = closeBrace + 1;
  }

  // 2. Single-declaration `extern "C" <ret> <name>(...)`
  const singleExternRe = /\bextern\s+"C"\s+(?!\{)([^;{}\n]{1,180}?)\b([A-Za-z_]\w*)\s*\(/g;
  let singleMatch: RegExpExecArray | null;
  while ((singleMatch = singleExternRe.exec(masked)) !== null) {
    const prefix = singleMatch[1]!;
    const name = singleMatch[2]!;
    if (C_CONTROL_KEYWORDS.has(name)) continue;
    if (/\b(?:static|typedef)\b/.test(prefix)) continue;
    const nameOffset = singleMatch.index + singleMatch[0].lastIndexOf(name);
    decls.push({
      abiName: name,
      localName: name,
      direction: 'export',
      mechanism: name.startsWith('Java_') ? 'jni' : 'c_abi',
      line: lineAtOffset(lineStarts, nameOffset),
    });
  }

  // 3. Explicit dllexport / visibility("default") exports
  const exportAttrRe = /(?:__declspec\s*\(\s*dllexport\s*\)|__attribute__\s*\(\(\s*visibility\s*\(\s*"default"\s*\)\s*\)\))([^;{}\n]{1,160}?)\b([A-Za-z_]\w*)\s*\(/g;
  let attrMatch: RegExpExecArray | null;
  while ((attrMatch = exportAttrRe.exec(masked)) !== null) {
    const name = attrMatch[2]!;
    if (C_CONTROL_KEYWORDS.has(name)) continue;
    const nameOffset = attrMatch.index + attrMatch[0].lastIndexOf(name);
    decls.push({
      abiName: name,
      localName: name,
      direction: 'export',
      mechanism: name.startsWith('Java_') ? 'jni' : 'c_abi',
      line: lineAtOffset(lineStarts, nameOffset),
    });
  }

  // 4. JNI C/C++ implementations: `Java_<pkg>_<class>_<method>(...)`
  const jniRe = /\b(Java_[A-Za-z0-9_]+)\s*\(/g;
  let jniMatch: RegExpExecArray | null;
  while ((jniMatch = jniRe.exec(masked)) !== null) {
    const name = jniMatch[1]!;
    // Ensure it looks like a function declaration/definition (preceded by return type / JNICALL / JNIEXPORT), not a call after `.` or `->` or `=`.
    const before = masked.slice(Math.max(0, jniMatch.index - 80), jniMatch.index);
    if (/[.=,(]\s*$/.test(before) || /->\s*$/.test(before)) continue;
    decls.push({
      abiName: name,
      localName: name,
      direction: 'export',
      mechanism: 'jni',
      line: lineAtOffset(lineStarts, jniMatch.index),
    });
  }

  return decls;
}

function extractRustFfiDeclarations(source: string): ExtractedFfiDecl[] {
  const masked = maskSlashComments(source, { maskStrings: false, rustLifetimes: true });
  const lineStarts = buildLineStarts(source);
  const decls: ExtractedFfiDecl[] = [];

  // 1. `extern "C" { ... }` import blocks (with optional preceding `#[link(name = "...")]`)
  const externBlockRe = /(?:(?:#\[link\s*\([^)]*name\s*=\s*"([^"]+)"[^)]*\)\]\s*)+)?(?:unsafe\s+)?extern\s+"C(?:-unwind)?"\s*\{/g;
  let blockMatch: RegExpExecArray | null;
  while ((blockMatch = externBlockRe.exec(masked)) !== null) {
    const libraryHint = blockMatch[1] ?? null;
    const openBrace = blockMatch.index + blockMatch[0].length - 1;
    const closeBrace = findMatchingDelimiter(masked, openBrace, '{', '}', true);
    if (closeBrace === -1) continue;

    const body = masked.slice(openBrace + 1, closeBrace);
    const fnRe = /(?:(?:#\[link_name\s*=\s*"([^"]+)"\]\s*))?(?:pub(?:\([^)]*\))?\s+)?(?:safe\s+|unsafe\s+)?fn\s+([A-Za-z_]\w*)\s*\(/g;
    let fnMatch: RegExpExecArray | null;
    while ((fnMatch = fnRe.exec(body)) !== null) {
      const linkName = fnMatch[1];
      const fnName = fnMatch[2]!;
      const absOffset = openBrace + 1 + fnMatch.index;
      decls.push({
        abiName: linkName ?? fnName,
        localName: fnName,
        direction: 'import',
        mechanism: 'rust_extern_c',
        line: lineAtOffset(lineStarts, absOffset),
        libraryHint,
      });
    }

    externBlockRe.lastIndex = closeBrace + 1;
  }

  // 2. Attribute-driven Rust FFI exports:
  //    - `#[no_mangle]` / `#[unsafe(no_mangle)]` + `extern "C" fn`
  //    - `#[export_name = "..."]` / `#[unsafe(export_name = "...")]` + `fn`
  //    - `#[pyfunction...]` (PyO3) + `fn`
  //    - `#[napi...]` (napi-rs) + `fn`
  const attrGroupRe = /((?:#\[[^\]]*\]\s*)+)(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:(extern\s+"C(?:-unwind)?")\s+)?fn\s+([A-Za-z_]\w*)\s*[<(]/g;
  let exportMatch: RegExpExecArray | null;
  while ((exportMatch = attrGroupRe.exec(masked)) !== null) {
    const attrs = exportMatch[1]!;
    const hasExternC = Boolean(exportMatch[2]);
    const fnName = exportMatch[3]!;
    const fnOffset = exportMatch.index + exportMatch[0].lastIndexOf(`fn ${fnName}`);
    const line = lineAtOffset(lineStarts, fnOffset);

    const exportNameMatch = /#\[(?:unsafe\s*\(\s*)?export_name\s*=\s*"([^"]+)"/.exec(attrs);
    if (exportNameMatch) {
      decls.push({
        abiName: exportNameMatch[1]!,
        localName: fnName,
        direction: 'export',
        mechanism: 'rust_extern_c',
        line,
      });
    } else if (/#\[(?:unsafe\s*\(\s*)?no_mangle\b/.test(attrs) && hasExternC) {
      decls.push({
        abiName: fnName,
        localName: fnName,
        direction: 'export',
        mechanism: 'rust_extern_c',
        line,
      });
    }

    if (/#\[pyfunction\b/.test(attrs)) {
      const pyo3NameMatch = /#\[pyo3\s*\([^)]*name\s*=\s*"([^"]+)"/.exec(attrs)
        ?? /#\[pyfunction\s*\([^)]*name\s*=\s*"([^"]+)"/.exec(attrs);
      decls.push({
        abiName: pyo3NameMatch?.[1] ?? fnName,
        localName: fnName,
        direction: 'export',
        mechanism: 'pyo3',
        line,
      });
    }

    if (/#\[napi\b/.test(attrs)) {
      const napiNameMatch = /#\[napi\s*\([^)]*js_name\s*=\s*"([^"]+)"/.exec(attrs);
      decls.push({
        abiName: napiNameMatch?.[1] ?? snakeToCamel(fnName),
        localName: fnName,
        direction: 'export',
        mechanism: 'napi',
        line,
      });
    }
  }

  return decls;
}

function extractGoFfiDeclarations(source: string): ExtractedFfiDecl[] {
  const masked = maskSlashComments(source, { maskStrings: false, backticks: true });
  const lineStarts = buildLineStarts(source);
  const decls: ExtractedFfiDecl[] = [];
  const rawLines = source.split(/\r?\n/);

  // 1. Go cgo exports: `//export <name>` immediately preceding `func <fnName>(`
  for (let i = 0; i < rawLines.length; i++) {
    const directive = /^\/\/export\s+([A-Za-z_]\w*)\s*$/.exec(rawLines[i]!);
    if (!directive) continue;
    const abiName = directive[1]!;
    for (let j = i + 1; j < Math.min(rawLines.length, i + 4); j++) {
      const trimmed = rawLines[j]!.trim();
      if (trimmed === '' || trimmed.startsWith('//')) continue;
      const fnMatch = /^func\s+([A-Za-z_]\w*)\s*\(/.exec(trimmed);
      if (fnMatch) {
        decls.push({
          abiName,
          localName: fnMatch[1]!,
          direction: 'export',
          mechanism: 'cgo',
          line: j,
        });
      }
      break;
    }
  }

  // 2. Go cgo imports: `import "C"` + `C.<name>(` calls
  const hasImportC = /\bimport\s+"C"/.test(masked)
    || /\bimport\s*\([^)]*"C"[^)]*\)/s.test(masked);
  if (hasImportC) {
    // Look for user header `#include "foo.h"` in cgo preamble comments (`//` or `/* */`)
    const includeMatch = /#include\s+"([^"]+)"/.exec(source);
    const libraryHint = includeMatch?.[1] ?? null;

    const cCallRe = /\bC\.([A-Za-z_]\w*)\s*\(/g;
    let callMatch: RegExpExecArray | null;
    while ((callMatch = cCallRe.exec(masked)) !== null) {
      const name = callMatch[1]!;
      if (CGO_BUILTIN_HELPERS.has(name)) continue;
      decls.push({
        abiName: name,
        localName: name,
        direction: 'import',
        mechanism: 'cgo',
        line: lineAtOffset(lineStarts, callMatch.index),
        libraryHint,
      });
    }
  }

  return decls;
}

function extractPythonFfiDeclarations(source: string): ExtractedFfiDecl[] {
  const masked = maskHashCommentsPreserveStrings(source);
  const lineStarts = buildLineStarts(source);
  const decls: ExtractedFfiDecl[] = [];

  // 1. Track ctypes library handles
  const ctypesHandles = new Map<string, string>();
  const cdllAssignRe = /\b([A-Za-z_]\w*)\s*=\s*(?:ctypes\.)?(?:CDLL|WinDLL|OleDLL|PyDLL|cdll\.LoadLibrary|windll\.LoadLibrary)\s*\(\s*r?['"]([^'"]+)['"]/g;
  let assignMatch: RegExpExecArray | null;
  while ((assignMatch = cdllAssignRe.exec(masked)) !== null) {
    ctypesHandles.set(assignMatch[1]!, assignMatch[2]!);
  }

  const cdllAttrRe = /\b([A-Za-z_]\w*)\s*=\s*(?:ctypes\.)?(?:cdll|windll)\.([A-Za-z_]\w*)/g;
  while ((assignMatch = cdllAttrRe.exec(masked)) !== null) {
    ctypesHandles.set(assignMatch[1]!, assignMatch[2]!);
  }

  // Direct inline `CDLL("lib.so").func(...)`
  const inlineCdllRe = /(?:ctypes\.)?(?:CDLL|WinDLL|cdll\.LoadLibrary)\s*\(\s*r?['"]([^'"]+)['"]\s*\)\.([A-Za-z_]\w*)\s*\(/g;
  let inlineMatch: RegExpExecArray | null;
  while ((inlineMatch = inlineCdllRe.exec(masked)) !== null) {
    decls.push({
      abiName: inlineMatch[2]!,
      localName: inlineMatch[2]!,
      direction: 'import',
      mechanism: 'ctypes',
      line: lineAtOffset(lineStarts, inlineMatch.index),
      libraryHint: inlineMatch[1]!,
    });
  }

  // Calls or argtypes/restype bindings on tracked ctypes handles
  for (const [handle, libHint] of ctypesHandles) {
    const callRe = new RegExp(
      `\\b${handle}\\.([A-Za-z_]\\w*)(?:\\s*\\(|\\s*\\.(?:argtypes|restype)\\b)`,
      'g',
    );
    let callMatch: RegExpExecArray | null;
    while ((callMatch = callRe.exec(masked)) !== null) {
      const fnName = callMatch[1]!;
      if (fnName === 'LoadLibrary') continue;
      decls.push({
        abiName: fnName,
        localName: fnName,
        direction: 'import',
        mechanism: 'ctypes',
        line: lineAtOffset(lineStarts, callMatch.index),
        libraryHint: libHint,
      });
    }
  }

  // 2. Track cffi handles & `ffi.cdef(...)` declarations
  const cffiHandles = new Map<string, string>();
  const dlopenRe = /\b([A-Za-z_]\w*)\s*=\s*[A-Za-z_]\w*\.dlopen\s*\(\s*r?['"]([^'"]+)['"]/g;
  let dlMatch: RegExpExecArray | null;
  while ((dlMatch = dlopenRe.exec(masked)) !== null) {
    cffiHandles.set(dlMatch[1]!, dlMatch[2]!);
  }
  const firstCffiLib = cffiHandles.values().next().value ?? null;

  const cdefRe = /\.cdef\s*\(\s*(?:r?"""([\s\S]*?)"""|r?'''([\s\S]*?)'''|r?"([^"]*)"|r?'([^']*)')/g;
  let cdefMatch: RegExpExecArray | null;
  while ((cdefMatch = cdefRe.exec(masked)) !== null) {
    const body = cdefMatch[1] ?? cdefMatch[2] ?? cdefMatch[3] ?? cdefMatch[4] ?? '';
    const bodyOffset = cdefMatch.index + cdefMatch[0].indexOf(body);
    const maskedCdef = maskSlashComments(body, { maskStrings: true });
    const protoRe = /(?:^|[;\n])\s*([^;{}\n]{1,140}?)\b([A-Za-z_]\w*)\s*\([^;{}]{0,240}\)\s*;/g;
    let protoMatch: RegExpExecArray | null;
    while ((protoMatch = protoRe.exec(maskedCdef)) !== null) {
      const prefix = protoMatch[1]!;
      const fnName = protoMatch[2]!;
      if (C_CONTROL_KEYWORDS.has(fnName)) continue;
      if (/\b(?:typedef|struct|enum|union)\b/.test(prefix)) continue;
      decls.push({
        abiName: fnName,
        localName: fnName,
        direction: 'import',
        mechanism: 'cffi',
        line: lineAtOffset(lineStarts, bodyOffset + protoMatch.index),
        libraryHint: firstCffiLib,
      });
    }
  }

  for (const [handle, libHint] of cffiHandles) {
    const callRe = new RegExp(`\\b${handle}\\.([A-Za-z_]\\w*)\\s*\\(`, 'g');
    let callMatch: RegExpExecArray | null;
    while ((callMatch = callRe.exec(masked)) !== null) {
      decls.push({
        abiName: callMatch[1]!,
        localName: callMatch[1]!,
        direction: 'import',
        mechanism: 'cffi',
        line: lineAtOffset(lineStarts, callMatch.index),
        libraryHint: libHint,
      });
    }
  }

  return decls;
}

function extractCSharpFfiDeclarations(source: string): ExtractedFfiDecl[] {
  const masked = maskSlashComments(source, { maskStrings: false });
  const lineStarts = buildLineStarts(source);
  const decls: ExtractedFfiDecl[] = [];

  const attrRe = /\[(?:System\.Runtime\.InteropServices\.)?(DllImport|LibraryImport)\s*\(\s*"([^"]+)"([^)\]]*)\)\]/g;
  let attrMatch: RegExpExecArray | null;
  while ((attrMatch = attrRe.exec(masked)) !== null) {
    const attrKind = attrMatch[1]!;
    const libraryHint = attrMatch[2]!;
    const attrArgs = attrMatch[3] ?? '';
    const entryPointMatch = /\bEntryPoint\s*=\s*"([^"]+)"/.exec(attrArgs);
    const entryPoint = entryPointMatch?.[1] ?? null;

    const searchStart = attrMatch.index + attrMatch[0].length;
    const lookahead = masked.slice(searchStart, Math.min(masked.length, searchStart + 500));
    const modifierKeyword = attrKind === 'LibraryImport' ? '(?:extern|partial)' : 'extern';
    const sigRe = new RegExp(`\\b${modifierKeyword}\\b[^;{]{1,250}?\\b([A-Za-z_]\\w*)\\s*\\(`);
    const sigMatch = sigRe.exec(lookahead);
    if (!sigMatch) continue;

    const methodName = sigMatch[1]!;
    const absOffset = searchStart + sigMatch.index + sigMatch[0].lastIndexOf(methodName);
    decls.push({
      abiName: entryPoint ?? methodName,
      localName: methodName,
      direction: 'import',
      mechanism: 'pinvoke',
      line: lineAtOffset(lineStarts, absOffset),
      libraryHint,
    });
  }

  return decls;
}

function extractJavaFfiDeclarations(source: string): ExtractedFfiDecl[] {
  const masked = maskSlashComments(source, { maskStrings: false });
  const lineStarts = buildLineStarts(source);
  const decls: ExtractedFfiDecl[] = [];

  const pkgMatch = /\bpackage\s+([A-Za-z_][\w.]*)\s*;/.exec(masked);
  const packageName = pkgMatch?.[1] ?? null;

  // Map enclosing class spans for accurate JNI name construction.
  const classSpans: Array<{ name: string; start: number; end: number }> = [];
  const classRe = /\b(?:class|interface|enum|record)\s+([A-Za-z_]\w*)[^{;]{0,200}\{/g;
  let classMatch: RegExpExecArray | null;
  while ((classMatch = classRe.exec(masked)) !== null) {
    const openBrace = classMatch.index + classMatch[0].length - 1;
    const closeBrace = findMatchingDelimiter(masked, openBrace, '{', '}', true);
    if (closeBrace !== -1) {
      classSpans.push({ name: classMatch[1]!, start: openBrace, end: closeBrace });
    }
  }

  const findEnclosingClass = (offset: number): string | null => {
    let best: { name: string; span: number } | null = null;
    for (const cls of classSpans) {
      if (offset >= cls.start && offset <= cls.end) {
        const span = cls.end - cls.start;
        if (!best || span < best.span) {
          best = { name: cls.name, span };
        }
      }
    }
    return best?.name ?? null;
  };

  // Scan `\bnative\b` modifiers forward to `;` (immune to regex backtracking).
  const nativeRe = /\bnative\b/g;
  let nativeMatch: RegExpExecArray | null;
  while ((nativeMatch = nativeRe.exec(masked)) !== null) {
    const afterNative = nativeMatch.index + nativeMatch[0].length;
    const semiIdx = masked.indexOf(';', afterNative);
    if (semiIdx === -1 || semiIdx - afterNative > 300) continue;

    const fragment = masked.slice(afterNative, semiIdx);
    const openParen = fragment.indexOf('(');
    if (openParen === -1) continue;
    const beforeParen = fragment.slice(0, openParen);
    // Reject field assignments or blocks before `(`
    if (/[{}=]/.test(beforeParen)) continue;

    const methodMatch = /\b([A-Za-z_]\w*)\s*$/.exec(beforeParen);
    if (!methodMatch) continue;

    const methodName = methodMatch[1]!;
    const enclosingClass = findEnclosingClass(nativeMatch.index);
    const parts = ['Java'];
    if (packageName) parts.push(jniEscape(packageName));
    if (enclosingClass) parts.push(jniEscape(enclosingClass));
    parts.push(jniEscape(methodName));

    decls.push({
      abiName: parts.join('_'),
      localName: methodName,
      direction: 'import',
      mechanism: 'jni',
      line: lineAtOffset(lineStarts, nativeMatch.index),
      libraryHint: enclosingClass,
    });
  }

  return decls;
}

// ─── Stage DB Row Types & Helpers ────────────────────────────────────────────

interface EffectiveFileRow {
  id: number;
  path: string;
  language: string;
  source: string;
  layer: string;
  generation: number;
}

interface EffectiveSymbolRow {
  id: number;
  file_id: number;
  name: string;
  kind: string;
  start_line: number;
  end_line: number;
  is_exported: number;
  parent_symbol_id: number | null;
}

type ContractRelationType = 'generated_from' | 'implements_contract' | 'consumes_contract';

const GENERATED_FILE_MARKER_RE =
  /Code generated by|@generated|DO NOT EDIT|GENERATED CODE|automatically generated|protoc-gen|protocol buffer compiler/i;

const CODE_TYPE_KINDS = new Set(['struct', 'class', 'interface', 'enum', 'type_alias']);
const CALLABLE_KINDS = new Set(['function', 'method', 'constructor']);
const IDL_SERVICE_KINDS = new Set(['interface', 'module']);
const IDL_TYPE_KINDS = new Set(['struct', 'class', 'enum', 'type_alias']);
const FFI_SCAN_LANGUAGES = new Set(['c', 'cpp', 'rust', 'go', 'python', 'csharp', 'java']);

function normalizeIdentifier(name: string): string {
  return name.replace(/[_-]+/g, '').toLowerCase();
}

function isGeneratedSource(source: string): boolean {
  // Inspect only the header lines to keep checks fast and avoid string matches in code bodies.
  const header = source.slice(0, 1200);
  return GENERATED_FILE_MARKER_RE.test(header);
}

interface ServiceMatchResult {
  stem: string;
  role: 'server' | 'client' | 'exact';
}

const SERVICE_PREFIXES = ['Unimplemented', 'Unsafe', 'Abstract', 'Base', 'Mock', 'Fake'];
const CLIENT_SUFFIXES = [
  'ServiceClient',
  'ServiceStub',
  'BlockingStub',
  'FutureStub',
  'AsyncStub',
  'AsyncClient',
  'SyncClient',
  'GrpcClient',
  'Client',
  'Stub',
  'Proxy',
  'Consumer',
];
const SERVER_SUFFIXES = [
  'ServiceServer',
  'ServiceServicer',
  'ServiceImplBase',
  'ServiceImpl',
  'ServiceHandler',
  'ServiceGrpc',
  'Servicer',
  'ImplBase',
  'Server',
  'Handler',
  'Resolver',
  'Controller',
  'Provider',
  'Impl',
  'Grpc',
];

function classifyServiceCandidate(codeName: string): ServiceMatchResult[] {
  const results: ServiceMatchResult[] = [{ stem: normalizeIdentifier(codeName), role: 'exact' }];
  const strippedPrefixes = [codeName];
  for (const prefix of SERVICE_PREFIXES) {
    if (codeName.startsWith(prefix) && codeName.length > prefix.length + 2) {
      strippedPrefixes.push(codeName.slice(prefix.length));
    }
  }

  for (const candidate of strippedPrefixes) {
    for (const suffix of CLIENT_SUFFIXES) {
      if (candidate.endsWith(suffix) && candidate.length > suffix.length + 1) {
        const base = candidate.slice(0, -suffix.length);
        results.push({ stem: normalizeIdentifier(base), role: 'client' });
        if (suffix.startsWith('Service')) {
          results.push({ stem: normalizeIdentifier(`${base}Service`), role: 'client' });
        }
      }
    }
    for (const suffix of SERVER_SUFFIXES) {
      if (candidate.endsWith(suffix) && candidate.length > suffix.length + 1) {
        const base = candidate.slice(0, -suffix.length);
        results.push({ stem: normalizeIdentifier(base), role: 'server' });
        if (suffix.startsWith('Service')) {
          results.push({ stem: normalizeIdentifier(`${base}Service`), role: 'server' });
        }
      }
    }
  }

  return results;
}

function normalizeLibraryStem(hint: string): string {
  const base = hint.split(/[/\\]/).pop() ?? hint;
  return base
    .replace(/^lib/i, '')
    .replace(/\.(?:so|dylib|dll|a|lib|h|hpp|hxx|c|cc|cpp|rs|go|py|cs|java)(?:\.\d+)*$/i, '')
    .toLowerCase();
}

function isHeaderPath(filePath: string): boolean {
  return /\.(?:h|hh|hpp|hxx|h\+\+)$/i.test(filePath);
}

function isMechanismCompatible(importMech: FfiMechanism, exportMech: FfiMechanism): boolean {
  if (importMech === 'pyo3') return exportMech === 'pyo3';
  if (importMech === 'napi') return exportMech === 'napi';
  if (importMech === 'jni') return exportMech === 'jni' || exportMech === 'c_abi';
  // C-ABI family (Rust extern "C", Go cgo, Python ctypes/cffi, C# P/Invoke)
  return exportMech === 'c_abi' || exportMech === 'rust_extern_c' || exportMech === 'cgo';
}

function findEnclosingSymbol(
  symbols: readonly EffectiveSymbolRow[],
  line: number,
  preferCallable: boolean,
): EffectiveSymbolRow | undefined {
  let best: EffectiveSymbolRow | undefined;
  let bestSpan = Number.POSITIVE_INFINITY;
  let bestIsCallable = false;

  for (const sym of symbols) {
    if (line < sym.start_line || line > sym.end_line) continue;
    const span = sym.end_line - sym.start_line;
    const isCallable = CALLABLE_KINDS.has(sym.kind);
    if (
      !best
      || (preferCallable && isCallable && !bestIsCallable)
      || (isCallable === bestIsCallable && span < bestSpan)
    ) {
      best = sym;
      bestSpan = span;
      bestIsCallable = isCallable;
    }
  }

  return best;
}

function findBestMatchingSymbol(
  symbols: readonly EffectiveSymbolRow[],
  localName: string,
  line: number,
): EffectiveSymbolRow | undefined {
  const byName = symbols.filter((s) => s.name === localName);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) {
    let closest = byName[0]!;
    let closestDist = Math.abs(closest.start_line - line);
    for (const sym of byName.slice(1)) {
      const dist = Math.abs(sym.start_line - line);
      if (dist < closestDist) {
        closest = sym;
        closestDist = dist;
      }
    }
    return closest;
  }
  return undefined;
}

// ─── Pipeline Stage ──────────────────────────────────────────────────────────

export class CrossLanguageBridgeStage implements PipelineStage {
  readonly name = 'cross-language-bridges';

  async execute(context: PipelineContext, _mode: 'build' | 'update'): Promise<void> {
    const { db, branch } = context;

    const effectiveFiles = db.prepare(
      `SELECT id, path, language, source, layer, generation
       FROM effective_files
       WHERE branch = ?
       ORDER BY path`,
    ).all(branch) as EffectiveFileRow[];

    if (effectiveFiles.length === 0) return;

    const fileById = new Map<number, EffectiveFileRow>();
    const idlFiles: EffectiveFileRow[] = [];
    const codeFiles: EffectiveFileRow[] = [];
    for (const file of effectiveFiles) {
      fileById.set(file.id, file);
      if (isIdlLanguage(file.language)) idlFiles.push(file);
      else codeFiles.push(file);
    }

    const getSource = (file: EffectiveFileRow): string =>
      context.sourceCache.get(file.path) ?? file.source ?? '';

    const runWork = (): void => {
      // ── Step 1: Extract & insert IDL symbols for IDL files with 0 symbols ──
      if (idlFiles.length > 0) {
        const countSymbolsForFile = db.prepare(
          'SELECT COUNT(*) AS cnt FROM effective_symbols WHERE file_id = ?',
        );
        const insertSymbol = db.prepare(
          `INSERT INTO symbols (
             file_id, name, kind, start_line, end_line, signature,
             is_exported, parent_symbol_id, layer, generation
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );

        for (const idlFile of idlFiles) {
          const existing = countSymbolsForFile.get(idlFile.id) as { cnt: number };
          if (existing.cnt > 0) continue;

          const source = getSource(idlFile);
          if (!source) continue;

          const extracted = extractIdlSymbols(source, idlFile.language);
          const insertedIds: number[] = [];

          for (const sym of extracted) {
            const parentId =
              sym.parentIndex !== null && sym.parentIndex < insertedIds.length
                ? insertedIds[sym.parentIndex]!
                : null;
            const info = insertSymbol.run(
              idlFile.id,
              sym.name,
              sym.kind,
              sym.startLine,
              sym.endLine,
              sym.signature ?? null,
              sym.isExported,
              parentId,
              idlFile.layer,
              idlFile.generation,
            );
            insertedIds.push(Number(info.lastInsertRowid));
          }
        }
      }

      // Clear prior cross-language edges for effective files on this branch so
      // re-runs and incremental updates remain strictly idempotent.
      db.prepare(
        `DELETE FROM symbol_relationships
         WHERE resolution_method IN ('idl_contract', 'ffi_binding')
           AND file_id IN (SELECT id FROM effective_files WHERE branch = ?)`,
      ).run(branch);
      db.prepare(
        `DELETE FROM symbol_refs
         WHERE resolution_method IN ('idl_contract', 'ffi_binding')
           AND file_id IN (SELECT id FROM effective_files WHERE branch = ?)`,
      ).run(branch);

      // Load all effective symbols on this branch (including newly inserted IDL symbols).
      const allSymbols = db.prepare(
        `SELECT s.id, s.file_id, s.name, s.kind, s.start_line, s.end_line,
                s.is_exported, s.parent_symbol_id
         FROM effective_symbols s
         JOIN effective_files f ON f.id = s.file_id
         WHERE f.branch = ?
         ORDER BY s.file_id, s.start_line, s.id`,
      ).all(branch) as EffectiveSymbolRow[];

      const symbolsByFile = new Map<number, EffectiveSymbolRow[]>();
      const symbolById = new Map<number, EffectiveSymbolRow>();
      for (const sym of allSymbols) {
        symbolById.set(sym.id, sym);
        const list = symbolsByFile.get(sym.file_id) ?? [];
        list.push(sym);
        symbolsByFile.set(sym.file_id, list);
      }

      const insertRel = db.prepare(
        `INSERT INTO symbol_relationships (
           file_id, source_symbol_id, target_symbol_id, target_symbol_name,
           relationship_type, line, definition_path, definition_line,
           resolution_method, layer, generation
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertRef = db.prepare(
        `INSERT INTO symbol_refs (
           caller_id, file_id, callee_id, callee_name, call_line,
           call_kind, definition_path, definition_line,
           resolution_method, layer, generation
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      const seenRels = new Set<string>();
      const emitRel = (params: {
        file: EffectiveFileRow;
        sourceSymbolId: number | null;
        targetSymbolId: number;
        targetSymbolName: string;
        relationshipType: string;
        line: number;
        definitionPath: string;
        definitionLine: number;
        resolutionMethod: 'idl_contract' | 'ffi_binding';
      }): void => {
        const key = `${params.file.id}:${params.sourceSymbolId ?? 'null'}:${params.targetSymbolId}:${params.relationshipType}:${params.resolutionMethod}`;
        if (seenRels.has(key)) return;
        seenRels.add(key);
        insertRel.run(
          params.file.id,
          params.sourceSymbolId,
          params.targetSymbolId,
          params.targetSymbolName,
          params.relationshipType,
          params.line,
          params.definitionPath,
          params.definitionLine,
          params.resolutionMethod,
          params.file.layer,
          params.file.generation,
        );
      };

      const seenRefs = new Set<string>();
      const emitRef = (params: {
        file: EffectiveFileRow;
        callerId: number;
        calleeId: number;
        calleeName: string;
        callLine: number;
        callKind: string;
        definitionPath: string;
        definitionLine: number;
        resolutionMethod: 'idl_contract' | 'ffi_binding';
      }): void => {
        const key = `${params.callerId}:${params.calleeId}:${params.callLine}:${params.resolutionMethod}`;
        if (seenRefs.has(key)) return;
        seenRefs.add(key);
        insertRef.run(
          params.callerId,
          params.file.id,
          params.calleeId,
          params.calleeName,
          params.callLine,
          params.callKind,
          params.definitionPath,
          params.definitionLine,
          params.resolutionMethod,
          params.file.layer,
          params.file.generation,
        );
      };

      // ── Step 2: IDL Contract Linking ───────────────────────────────────────
      if (idlFiles.length > 0 && codeFiles.length > 0) {
        linkIdlContracts({
          idlFiles,
          codeFiles,
          fileById,
          symbolsByFile,
          getSource,
          emitRel,
        });
      }

      // ── Step 3: FFI Binding Linking ────────────────────────────────────────
      if (codeFiles.length > 1) {
        linkFfiBindings({
          codeFiles,
          symbolsByFile,
          getSource,
          emitRel,
          emitRef,
        });
      }
    };

    // If already inside an active transaction (e.g. overlay update), execute directly;
    // otherwise wrap in a transaction for atomicity and write throughput.
    if (db.inTransaction) {
      runWork();
    } else {
      db.transaction(runWork)();
    }
  }
}

// ─── Step 2 implementation: IDL Contract Linking ─────────────────────────────

interface IdlLinkInput {
  idlFiles: readonly EffectiveFileRow[];
  codeFiles: readonly EffectiveFileRow[];
  fileById: ReadonlyMap<number, EffectiveFileRow>;
  symbolsByFile: ReadonlyMap<number, EffectiveSymbolRow[]>;
  getSource: (file: EffectiveFileRow) => string;
  emitRel: (params: {
    file: EffectiveFileRow;
    sourceSymbolId: number | null;
    targetSymbolId: number;
    targetSymbolName: string;
    relationshipType: string;
    line: number;
    definitionPath: string;
    definitionLine: number;
    resolutionMethod: 'idl_contract' | 'ffi_binding';
  }) => void;
}

function linkIdlContracts(input: IdlLinkInput): void {
  const { idlFiles, codeFiles, fileById, symbolsByFile, getSource, emitRel } = input;

  // Index IDL services, their child RPC/operation methods, and IDL types/messages.
  const servicesByNorm = new Map<string, EffectiveSymbolRow[]>();
  const servicesByShortStem = new Map<string, EffectiveSymbolRow[]>();
  const methodsByParentId = new Map<number, EffectiveSymbolRow[]>();
  const typesByExact = new Map<string, EffectiveSymbolRow[]>();
  const typesByNorm = new Map<string, EffectiveSymbolRow[]>();

  const pushMap = <K, V>(map: Map<K, V[]>, key: K, val: V): void => {
    const list = map.get(key) ?? [];
    list.push(val);
    map.set(key, list);
  };

  for (const idlFile of idlFiles) {
    const syms = symbolsByFile.get(idlFile.id) ?? [];
    for (const sym of syms) {
      if (sym.parent_symbol_id !== null && (sym.kind === 'method' || sym.kind === 'function')) {
        pushMap(methodsByParentId, sym.parent_symbol_id, sym);
        continue;
      }

      if (IDL_SERVICE_KINDS.has(sym.kind)) {
        const norm = normalizeIdentifier(sym.name);
        pushMap(servicesByNorm, norm, sym);
        if (norm.endsWith('service') && norm.length > 'service'.length + 2) {
          pushMap(servicesByShortStem, norm.slice(0, -'service'.length), sym);
        }
        // GraphQL interfaces (non-root) can also be matched as data types.
        if (idlFile.language === 'graphql' && !GRAPHQL_ROOT_OPERATION_TYPES.has(sym.name)) {
          pushMap(typesByExact, sym.name, sym);
          pushMap(typesByNorm, norm, sym);
        }
      } else if (IDL_TYPE_KINDS.has(sym.kind)) {
        pushMap(typesByExact, sym.name, sym);
        pushMap(typesByNorm, normalizeIdentifier(sym.name), sym);
      }
    }
  }

  for (const codeFile of codeFiles) {
    const codeSymbols = symbolsByFile.get(codeFile.id);
    if (!codeSymbols || codeSymbols.length === 0) continue;

    const generated = isGeneratedSource(getSource(codeFile));

    // Track matched IDL services per code symbol ID and per file so RPC methods
    // can be linked precisely with zero false positives.
    const matchedServiceByCodeSymId = new Map<
      number,
      { idlService: EffectiveSymbolRow; relType: ContractRelationType }
    >();
    const fileMatchedServices: Array<{
      idlService: EffectiveSymbolRow;
      relType: ContractRelationType;
    }> = [];

    // Pass 1: Match service implementations/clients and message/type symbols.
    for (const codeSym of codeSymbols) {
      if (CALLABLE_KINDS.has(codeSym.kind)) continue;

      // Try service match first
      let matchedService: { idlService: EffectiveSymbolRow; relType: ContractRelationType } | null = null;
      const candidates = classifyServiceCandidate(codeSym.name);

      // Try exact normalized service match first across all candidate stems,
      // then fall back to short-stem matching (e.g. `InvoiceServer` ↔ `InvoiceService`).
      for (const candidate of candidates) {
        if (candidate.stem.length < 3) continue;
        const exactMatches = servicesByNorm.get(candidate.stem);
        if (exactMatches && exactMatches.length === 1) {
          const relType: ContractRelationType = generated
            ? 'generated_from'
            : candidate.role === 'client'
              ? 'consumes_contract'
              : 'implements_contract';
          matchedService = { idlService: exactMatches[0]!, relType };
          break;
        }
      }
      if (!matchedService) {
        for (const candidate of candidates) {
          if (candidate.role === 'exact' || candidate.stem.length < 3) continue;
          const stemMatches = servicesByShortStem.get(candidate.stem);
          if (stemMatches && stemMatches.length === 1) {
            const relType: ContractRelationType = generated
              ? 'generated_from'
              : candidate.role === 'client'
                ? 'consumes_contract'
                : 'implements_contract';
            matchedService = { idlService: stemMatches[0]!, relType };
            break;
          }
        }
      }

      if (matchedService) {
        const idlFile = fileById.get(matchedService.idlService.file_id)!;
        matchedServiceByCodeSymId.set(codeSym.id, matchedService);
        fileMatchedServices.push(matchedService);
        emitRel({
          file: codeFile,
          sourceSymbolId: codeSym.id,
          targetSymbolId: matchedService.idlService.id,
          targetSymbolName: matchedService.idlService.name,
          relationshipType: matchedService.relType,
          line: codeSym.start_line,
          definitionPath: idlFile.path,
          definitionLine: matchedService.idlService.start_line,
          resolutionMethod: 'idl_contract',
        });
        continue;
      }

      // Try message / type / enum match (skip short/generic 1-2 char names & ambiguous targets)
      if (!CODE_TYPE_KINDS.has(codeSym.kind) || codeSym.name.length < 3) continue;

      const exactTypes = typesByExact.get(codeSym.name);
      let matchedType: EffectiveSymbolRow | undefined;
      if (exactTypes && exactTypes.length === 1) {
        matchedType = exactTypes[0];
      } else {
        const normTypes = typesByNorm.get(normalizeIdentifier(codeSym.name));
        if (normTypes && normTypes.length === 1) {
          const candidateIdlFile = fileById.get(normTypes[0]!.file_id);
          // Allow normalized matching for generated files or kebab-case WIT types.
          if (generated || candidateIdlFile?.language === 'wit') {
            matchedType = normTypes[0];
          }
        }
      }

      if (matchedType) {
        const idlFile = fileById.get(matchedType.file_id)!;
        emitRel({
          file: codeFile,
          sourceSymbolId: codeSym.id,
          targetSymbolId: matchedType.id,
          targetSymbolName: matchedType.name,
          relationshipType: generated ? 'generated_from' : 'consumes_contract',
          line: codeSym.start_line,
          definitionPath: idlFile.path,
          definitionLine: matchedType.start_line,
          resolutionMethod: 'idl_contract',
        });
      }
    }

    // Pass 2: Match RPC / operation methods inside matched services or files.
    if (fileMatchedServices.length === 0) continue;

    for (const codeSym of codeSymbols) {
      if (!CALLABLE_KINDS.has(codeSym.kind) || codeSym.name.length < 2) continue;

      const codeNorm = normalizeIdentifier(codeSym.name);
      const parentMatch =
        codeSym.parent_symbol_id !== null
          ? matchedServiceByCodeSymId.get(codeSym.parent_symbol_id)
          : undefined;

      const scopedServices = parentMatch ? [parentMatch] : fileMatchedServices;
      const matchedMethods: Array<{
        idlMethod: EffectiveSymbolRow;
        relType: ContractRelationType;
      }> = [];

      for (const svcEntry of scopedServices) {
        const idlMethods = methodsByParentId.get(svcEntry.idlService.id) ?? [];
        for (const idlMethod of idlMethods) {
          if (normalizeIdentifier(idlMethod.name) === codeNorm) {
            matchedMethods.push({ idlMethod, relType: svcEntry.relType });
          }
        }
      }

      // Deduplicate by target method ID; skip if ambiguous across distinct IDL methods.
      const uniqueTargets = new Map<
        number,
        { idlMethod: EffectiveSymbolRow; relType: ContractRelationType }
      >();
      for (const item of matchedMethods) {
        uniqueTargets.set(item.idlMethod.id, item);
      }
      if (uniqueTargets.size !== 1) continue;

      const only = uniqueTargets.values().next().value!;
      const idlFile = fileById.get(only.idlMethod.file_id)!;
      emitRel({
        file: codeFile,
        sourceSymbolId: codeSym.id,
        targetSymbolId: only.idlMethod.id,
        targetSymbolName: only.idlMethod.name,
        relationshipType: only.relType,
        line: codeSym.start_line,
        definitionPath: idlFile.path,
        definitionLine: only.idlMethod.start_line,
        resolutionMethod: 'idl_contract',
      });
    }
  }
}

// ─── Step 3 implementation: FFI Binding Linking ──────────────────────────────

interface FfiExportTarget {
  abiName: string;
  mechanism: FfiMechanism;
  explicit: boolean;
  file: EffectiveFileRow;
  symbol: EffectiveSymbolRow;
}

interface FfiImportSite {
  file: EffectiveFileRow;
  decl: ExtractedFfiDecl;
}

interface FfiLinkInput {
  codeFiles: readonly EffectiveFileRow[];
  symbolsByFile: ReadonlyMap<number, EffectiveSymbolRow[]>;
  getSource: (file: EffectiveFileRow) => string;
  emitRel: (params: {
    file: EffectiveFileRow;
    sourceSymbolId: number | null;
    targetSymbolId: number;
    targetSymbolName: string;
    relationshipType: string;
    line: number;
    definitionPath: string;
    definitionLine: number;
    resolutionMethod: 'idl_contract' | 'ffi_binding';
  }) => void;
  emitRef: (params: {
    file: EffectiveFileRow;
    callerId: number;
    calleeId: number;
    calleeName: string;
    callLine: number;
    callKind: string;
    definitionPath: string;
    definitionLine: number;
    resolutionMethod: 'idl_contract' | 'ffi_binding';
  }) => void;
}

function linkFfiBindings(input: FfiLinkInput): void {
  const { codeFiles, symbolsByFile, getSource, emitRel, emitRef } = input;

  const exportsByAbi = new Map<string, FfiExportTarget[]>();
  const allJniExports: FfiExportTarget[] = [];
  const pyo3ExportNames = new Set<string>();
  const napiExportNames = new Set<string>();
  const imports: FfiImportSite[] = [];
  const registeredExportKeys = new Set<string>();

  const registerExport = (target: FfiExportTarget): void => {
    const key = `${target.abiName}:${target.file.id}:${target.symbol.id}`;
    if (registeredExportKeys.has(key)) return;
    registeredExportKeys.add(key);

    const list = exportsByAbi.get(target.abiName) ?? [];
    list.push(target);
    exportsByAbi.set(target.abiName, list);

    if (target.mechanism === 'jni') allJniExports.push(target);
    if (target.mechanism === 'pyo3') pyo3ExportNames.add(target.abiName);
    if (target.mechanism === 'napi') napiExportNames.add(target.abiName);
  };

  // Pass 1: Extract explicit FFI declarations across all supported code files.
  for (const file of codeFiles) {
    if (!FFI_SCAN_LANGUAGES.has(file.language)) continue;
    const source = getSource(file);
    if (!source) continue;

    const fileSymbols = symbolsByFile.get(file.id) ?? [];
    const decls = extractFfiDeclarations(source, file.language);

    for (const decl of decls) {
      if (decl.direction === 'export') {
        const sym = findBestMatchingSymbol(fileSymbols, decl.localName, decl.line);
        if (!sym) continue;
        registerExport({
          abiName: decl.abiName,
          mechanism: decl.mechanism,
          explicit: true,
          file,
          symbol: sym,
        });
      } else {
        imports.push({ file, decl });
      }
    }

    // Also register non-static C/C++ function symbols as potential C-ABI targets
    // when referenced by an FFI import.
    if (file.language === 'c' || file.language === 'cpp') {
      const lines = source.split(/\r?\n/);
      for (const sym of fileSymbols) {
        if (sym.kind !== 'function') continue;
        const declLine = lines[sym.start_line] ?? '';
        const prevLine = sym.start_line > 0 ? (lines[sym.start_line - 1] ?? '') : '';
        if (/\bstatic\b/.test(declLine) || /\bstatic\s*$/.test(prevLine.trim())) continue;
        const isJni = sym.name.startsWith('Java_');
        registerExport({
          abiName: sym.name,
          mechanism: isJni ? 'jni' : 'c_abi',
          explicit: false,
          file,
          symbol: sym,
        });
      }
    }
  }

  // Pass 2: Synthesize PyO3 (Python) and N-API (TS/JS) consumer import sites
  // only for exported ABI names actually present in this repository.
  if (pyo3ExportNames.size > 0) {
    for (const file of codeFiles) {
      if (file.language !== 'python') continue;
      const source = getSource(file);
      if (!source) continue;
      const masked = maskHashCommentsPreserveStrings(source);
      const lineStarts = buildLineStarts(source);
      for (const abiName of pyo3ExportNames) {
        const refRe = new RegExp(`\\b${abiName}\\s*\\(|\\bimport\\b[^\\n]*\\b${abiName}\\b`, 'g');
        let match: RegExpExecArray | null;
        while ((match = refRe.exec(masked)) !== null) {
          imports.push({
            file,
            decl: {
              abiName,
              localName: abiName,
              direction: 'import',
              mechanism: 'pyo3',
              line: lineAtOffset(lineStarts, match.index),
            },
          });
        }
      }
    }
  }

  if (napiExportNames.size > 0) {
    for (const file of codeFiles) {
      if (file.language !== 'typescript' && file.language !== 'javascript') continue;
      const source = getSource(file);
      if (!source) continue;
      const masked = maskSlashComments(source, { maskStrings: true, backticks: true });
      const lineStarts = buildLineStarts(source);
      for (const abiName of napiExportNames) {
        const refRe = new RegExp(
          `\\b${abiName}\\s*\\(|\\bimport\\b[^;\\n]*\\b${abiName}\\b`,
          'g',
        );
        let match: RegExpExecArray | null;
        while ((match = refRe.exec(masked)) !== null) {
          imports.push({
            file,
            decl: {
              abiName,
              localName: abiName,
              direction: 'import',
              mechanism: 'napi',
              line: lineAtOffset(lineStarts, match.index),
            },
          });
        }
      }
    }
  }

  if (imports.length === 0 || exportsByAbi.size === 0) return;

  // Pass 3: Match each FFI import to a unique, unambiguous export target.
  const maskedCache = new Map<number, { masked: string; lineStarts: number[] }>();
  const getMaskedCode = (file: EffectiveFileRow): { masked: string; lineStarts: number[] } => {
    const cached = maskedCache.get(file.id);
    if (cached) return cached;
    const source = getSource(file);
    const masked =
      file.language === 'python'
        ? maskHashCommentsPreserveStrings(source)
        : maskSlashComments(source, {
            maskStrings: true,
            rustLifetimes: file.language === 'rust',
            backticks: file.language === 'go' || file.language === 'typescript' || file.language === 'javascript',
          });
    const entry = { masked, lineStarts: buildLineStarts(source) };
    maskedCache.set(file.id, entry);
    return entry;
  };

  for (const { file: importFile, decl } of imports) {
    let candidates = (exportsByAbi.get(decl.abiName) ?? []).filter(
      (target) => target.file.id !== importFile.id && isMechanismCompatible(decl.mechanism, target.mechanism),
    );

    // Fallback suffix matching for JNI when package omitted or differs in C stub
    if (candidates.length === 0 && decl.mechanism === 'jni') {
      const escapedMethod = jniEscape(decl.localName);
      const classSuffix = decl.libraryHint
        ? `_${jniEscape(decl.libraryHint)}_${escapedMethod}`
        : null;
      if (classSuffix) {
        candidates = allJniExports.filter(
          (target) => target.file.id !== importFile.id && target.abiName.endsWith(classSuffix),
        );
      }
      if (candidates.length === 0) {
        const methodSuffix = `_${escapedMethod}`;
        candidates = allJniExports.filter(
          (target) => target.file.id !== importFile.id && target.abiName.endsWith(methodSuffix),
        );
      }
    }

    if (candidates.length === 0) continue;

    // Disambiguate multiple candidates with library/header hint first.
    if (candidates.length > 1 && decl.libraryHint) {
      const stem = normalizeLibraryStem(decl.libraryHint);
      if (stem.length >= 2) {
        const hinted = candidates.filter((target) =>
          target.file.path.toLowerCase().includes(stem),
        );
        if (hinted.length > 0) candidates = hinted;
      }
    }

    // Prefer explicit FFI exports over implicit non-static C function symbols.
    if (candidates.length > 1) {
      const explicitOnly = candidates.filter((target) => target.explicit);
      if (explicitOnly.length > 0) candidates = explicitOnly;
    }

    // Prefer implementation source files over `.h`/`.hpp` header declarations.
    if (candidates.length > 1) {
      const implOnly = candidates.filter((target) => !isHeaderPath(target.file.path));
      if (implOnly.length > 0) candidates = implOnly;
    }

    // Skip if still ambiguous across multiple distinct export symbols.
    if (candidates.length !== 1) continue;

    const target = candidates[0]!;
    const importSymbols = symbolsByFile.get(importFile.id) ?? [];

    // Locate the declaration symbol (e.g. C# extern method, Java native method)
    // or the narrowest enclosing callable symbol at the import line.
    const exactLocalSym = findBestMatchingSymbol(importSymbols, decl.localName, decl.line);
    const enclosingSym = findEnclosingSymbol(importSymbols, decl.line, true);
    const sourceSym =
      exactLocalSym && Math.abs(exactLocalSym.start_line - decl.line) <= 2
        ? exactLocalSym
        : enclosingSym;

    emitRel({
      file: importFile,
      sourceSymbolId: sourceSym?.id ?? null,
      targetSymbolId: target.symbol.id,
      targetSymbolName: target.symbol.name,
      relationshipType: 'ffi_binds',
      line: decl.line,
      definitionPath: target.file.path,
      definitionLine: target.symbol.start_line,
      resolutionMethod: 'ffi_binding',
    });

    if (sourceSym && CALLABLE_KINDS.has(sourceSym.kind)) {
      emitRef({
        file: importFile,
        callerId: sourceSym.id,
        calleeId: target.symbol.id,
        calleeName: decl.abiName,
        callLine: decl.line,
        callKind: 'ffi',
        definitionPath: target.file.path,
        definitionLine: target.symbol.start_line,
        resolutionMethod: 'ffi_binding',
      });
    } else if (importSymbols.length > 0) {
      // Top-level FFI binding (e.g. Rust `extern "C" { fn foo(); }` or Python `ffi.cdef`):
      // emit `symbol_refs` for any enclosing callable in the same file that calls `localName(`.
      const { masked, lineStarts } = getMaskedCode(importFile);
      const callRe = new RegExp(`\\b${decl.localName}\\s*\\(`, 'g');
      let callMatch: RegExpExecArray | null;
      while ((callMatch = callRe.exec(masked)) !== null) {
        const callLine = lineAtOffset(lineStarts, callMatch.index);
        if (callLine === decl.line) continue;
        const caller = findEnclosingSymbol(importSymbols, callLine, true);
        if (!caller || !CALLABLE_KINDS.has(caller.kind)) continue;
        emitRef({
          file: importFile,
          callerId: caller.id,
          calleeId: target.symbol.id,
          calleeName: decl.abiName,
          callLine,
          callKind: 'ffi',
          definitionPath: target.file.path,
          definitionLine: target.symbol.start_line,
          resolutionMethod: 'ffi_binding',
        });
      }
    }
  }
}
