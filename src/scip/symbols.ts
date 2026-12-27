/**
 * @module scip/symbols
 *
 * Pure SCIP symbol parsing: deterministic content-addressed ID hashing,
 * kind mapping, parent/name extraction, reference classification, and
 * export-visibility inference.
 */

import * as crypto from 'node:crypto';
import type { EdgeKind } from '../types.js';

/** Deterministic 20-hex-char (80-bit) content-addressed symbol ID from a SCIP symbol string. */
export function computeSymbolId(scipSymbol: string): string {
  return crypto.createHash('sha256').update(scipSymbol).digest('hex').slice(0, 20);
}

/** Extract SCIP package name from `<scheme> <manager> <package> <version> <descriptors>`. */
export function extractScipPackage(scipSymbol: string): string | null {
  const parts = scipSymbol.split(' ');
  if (parts.length < 4) return null;
  const pkg = parts[2];
  return pkg && pkg !== '.' ? pkg : null;
}

/** Extract the 4-token package prefix `<scheme> <manager> <package> <version>`. */
export function extractScipPackagePrefix(scipSymbol: string): string | null {
  if (!scipSymbol || scipSymbol.startsWith('local ')) return null;
  const parts = scipSymbol.split(' ');
  return parts.length >= 4 ? parts.slice(0, 4).join(' ') : null;
}

// ─── SCIP SymbolInformation.kind -> Lore kind ────────────────────────────────

const SCIP_KIND_MAP: Readonly<Record<number, string>> = {
  18: 'method',
  26: 'method',
  45: 'method',
  66: 'method',
  67: 'method',
  68: 'method',
  69: 'method',
  70: 'method',
  71: 'method',
  72: 'method',
  74: 'method',
  76: 'method',
  80: 'method',
  17: 'function',
  9: 'constructor',
  7: 'class',
  75: 'class',
  49: 'struct',
  21: 'interface',
  42: 'interface',
  53: 'interface',
  11: 'enum',
  12: 'enum_member',
  54: 'type_alias',
  55: 'type_alias',
  56: 'type_alias',
  57: 'type_alias',
  8: 'constant',
  15: 'property',
  41: 'property',
  79: 'property',
  81: 'property',
  60: 'variable',
  61: 'variable',
  77: 'variable',
  82: 'variable',
  29: 'module',
  30: 'module',
  35: 'module',
  36: 'module',
  64: 'module',
  27: 'parameter',
  37: 'parameter',
  38: 'parameter',
  44: 'parameter',
  52: 'parameter',
  58: 'parameter',
  25: 'macro',
};

export function inferSymbolKind(scipSymbol: string, docHint: string, scipKind = 0): string {
  const mapped = SCIP_KIND_MAP[scipKind];
  if (mapped) {
    if (mapped === 'class' && (docHint.includes('interface ') || docHint.includes('trait '))) {
      return 'interface';
    }
    return mapped;
  }

  if (/\(\+?\d*\)\.$/u.test(scipSymbol)) {
    if (docHint.includes('constructor')) return 'constructor';
    const hasType = scipSymbol.split(/(?<=[#/.])/u).some((p) => p.endsWith('#'));
    return hasType ? 'method' : 'function';
  }
  if (scipSymbol.endsWith('#')) {
    if (docHint.includes('interface ') || docHint.includes('trait ')) return 'interface';
    if (docHint.includes('struct ')) return 'struct';
    if (docHint.includes('enum ')) return 'enum';
    if (docHint.includes('type ')) return 'type_alias';
    return 'class';
  }
  if (scipSymbol.endsWith('/')) return 'module';
  if (scipSymbol.endsWith('.')) {
    if (docHint.includes('(enum member)')) return 'enum_member';
    if (docHint.includes('const ')) return 'constant';
    if (docHint.includes('(property)')) return 'property';
    if (/\([0-9a-f]{8,}\)\.$/u.test(scipSymbol)) return 'function';
    return 'variable';
  }
  if (scipSymbol.endsWith(':')) return 'property';
  if (scipSymbol.endsWith('!')) return 'macro';
  if ((scipSymbol.endsWith(')') && !scipSymbol.endsWith(').')) || scipSymbol.endsWith(']')) return 'parameter';
  return 'variable';
}

export function extractParentScipSymbol(scipSymbol: string): string | null {
  if (!scipSymbol || scipSymbol.startsWith('local ')) return null;
  let spaces = 0;
  let packageEnd = 0;
  for (let i = 0; i < scipSymbol.length; i++) {
    if (scipSymbol[i] === ' ' && (i === 0 || scipSymbol[i - 1] !== ' ')) {
      spaces++;
      if (spaces === 4) {
        packageEnd = i + 1;
        break;
      }
    }
  }
  if (packageEnd === 0) return null;

  const desc = scipSymbol.slice(packageEnd);
  let lastStart = desc.length;

  if (desc.endsWith('.')) {
    const beforeDot = desc.slice(0, -1);
    const closeParen = beforeDot.lastIndexOf(')');
    if (closeParen >= 0) {
      const openParen = beforeDot.lastIndexOf('(', closeParen);
      if (openParen >= 0) lastStart = findDescriptorNameStart(beforeDot, openParen);
    }
    if (lastStart === desc.length) lastStart = findDescriptorNameStart(desc, desc.length - 1);
  } else if (/[#/:!]$/u.test(desc)) {
    lastStart = findDescriptorNameStart(desc, desc.length - 1);
  } else {
    return null;
  }

  if (lastStart <= 0) return null;
  const parentDesc = desc.slice(0, lastStart);
  return parentDesc ? scipSymbol.slice(0, packageEnd) + parentDesc : null;
}

function findDescriptorNameStart(s: string, suffixPos: number): number {
  let i = suffixPos - 1;
  if (i >= 0 && s[i] === '`') {
    i--;
    while (i >= 0) {
      if (s[i] === '`') {
        if (i > 0 && s[i - 1] === '`') {
          // Escaped backtick pair (``) inside a backtick-quoted SCIP identifier
          i -= 2;
          continue;
        }
        return i;
      }
      i--;
    }
    return i;
  }
  while (i >= 0 && /[_+\-$a-zA-Z0-9]/u.test(s[i]!)) i--;
  return i + 1;
}

export function descriptorDepth(scipSymbol: string): number {
  let spaces = 0;
  let start = 0;
  for (let i = 0; i < scipSymbol.length; i++) {
    if (scipSymbol[i] === ' ' && (i === 0 || scipSymbol[i - 1] !== ' ')) {
      spaces++;
      if (spaces === 4) {
        start = i + 1;
        break;
      }
    }
  }
  let depth = 0;
  let inBacktick = false;
  for (let i = start; i < scipSymbol.length; i++) {
    const ch = scipSymbol[i];
    if (ch === '`') {
      inBacktick = !inBacktick;
      continue;
    }
    if (!inBacktick && (ch === '/' || ch === '#' || ch === '.' || ch === ':' || ch === '!')) depth++;
  }
  return depth;
}

export function extractSymbolName(scipSymbol: string): string {
  // Skip the 4-token package prefix `<scheme> <manager> <package> <version> ` if present
  let body = scipSymbol;
  let spaces = 0;
  for (let i = 0; i < scipSymbol.length; i++) {
    if (scipSymbol[i] === ' ' && (i === 0 || scipSymbol[i - 1] !== ' ')) {
      spaces++;
      if (spaces === 4) {
        body = scipSymbol.slice(i + 1);
        break;
      }
    }
  }

  let cleaned = body.replace(/[.#/:!]$/u, '');
  cleaned = cleaned.replace(/\(\+?\d*\)$/u, '');
  cleaned = cleaned.replace(/\([0-9a-f]{8,}\)$/u, '');

  const backtickMatch = cleaned.match(/`([^`]*(?:``[^`]*)*)`\s*$/u);
  if (backtickMatch) {
    const unescaped = backtickMatch[1]!.replace(/``/gu, '`').replace(/^\s*\$\s*/u, '');
    return unescaped || scipSymbol;
  }

  const parts = cleaned.split(/[.#/:]/u);
  let name = (parts[parts.length - 1] ?? '').replace(/`/gu, '').replace(/^\s*\$\s*/u, '');
  if (name.startsWith('(') && name.endsWith(')')) name = name.slice(1, -1);
  return name || scipSymbol;
}

export function extractSignatureFromDoc(doc: string): string | null {
  const cleaned = doc
    .replace(/```[a-z0-9_+-]*\n/giu, '')
    .replace(/```/gu, '')
    .trim();
  return cleaned || null;
}

const CALLABLE_KINDS = new Set(['function', 'method', 'constructor', 'macro']);
const TYPE_KINDS = new Set(['class', 'interface', 'struct', 'enum', 'type_alias']);

/**
 * Classify a non-definition SCIP occurrence into a Lore `EdgeKind`.
 * Uses target symbol kind, SCIP `syntaxKind`, and SCIP descriptor suffix.
 */
export function classifyOccurrenceEdgeKind(
  scipSymbol: string,
  syntaxKind: number,
  targetKind?: string,
  isImport = false,
): EdgeKind {
  if (isImport) return 'import';
  if (targetKind) {
    if (CALLABLE_KINDS.has(targetKind)) return 'call';
    if (TYPE_KINDS.has(targetKind)) return 'type_ref';
    return 'reference';
  }
  // SCIP SyntaxKind: 15..18 = function/macro, 19..20 = type
  if (syntaxKind >= 15 && syntaxKind <= 18) return 'call';
  if (syntaxKind === 19 || syntaxKind === 20) return 'type_ref';

  if (/\(\+?\d*\)\.$/u.test(scipSymbol) || /\([0-9a-f]{8,}\)\.$/u.test(scipSymbol)) return 'call';
  if (scipSymbol.endsWith('#') || scipSymbol.endsWith(']')) return 'type_ref';
  return 'reference';
}

export function extractParentTypeSymbol(scipSymbol: string): string | null {
  const hashIdx = scipSymbol.lastIndexOf('#');
  if (hashIdx < 0) return null;
  const after = scipSymbol.slice(hashIdx + 1);
  return /\w/u.test(after) ? scipSymbol.slice(0, hashIdx + 1) : null;
}

export function extractMethodDescriptor(scipSymbol: string): string | null {
  const hashIdx = scipSymbol.lastIndexOf('#');
  return hashIdx < 0 ? null : scipSymbol.slice(hashIdx + 1);
}

// ─── Export visibility inference ─────────────────────────────────────────────

const C_HEADER_RE = /\.(?:h|hh|hpp|hxx|h\+\+)$/iu;

export function collectExplicitExports(language: string, source: string): ReadonlySet<string> {
  const exported = new Set<string>();
  if (language === 'typescript' || language === 'javascript') {
    const namedRe = /^\s*export\s+(?:type\s+)?\{([^}]+)\}(?!\s*from\b)/gmu;
    for (let m = namedRe.exec(source); m; m = namedRe.exec(source)) {
      for (const part of (m[1] ?? '').split(',')) {
        const local = part
          .replace(/^type\s+/u, '')
          .trim()
          .split(/\s+as\s+/u)[0]
          ?.trim();
        if (local && /^[A-Za-z_$][\w$]*$/u.test(local)) exported.add(local);
      }
    }
    const defaultRe = /^\s*export\s+default\s+([A-Za-z_$][\w$]*)\s*;?$/gmu;
    for (let m = defaultRe.exec(source); m; m = defaultRe.exec(source)) {
      const ident = m[1];
      if (ident && !/^(?:async|function|class|abstract|interface|const|let|var)$/u.test(ident)) {
        exported.add(ident);
      }
    }
    const cjsRe = /\b(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/gu;
    for (let m = cjsRe.exec(source); m; m = cjsRe.exec(source)) {
      if (m[1]) exported.add(m[1]);
    }
  } else if (language === 'python') {
    const allMatch = source.match(/\b__all__\s*=\s*[[(]([\s\S]*?)[\])]/u);
    if (allMatch?.[1]) {
      const strRe = /['"]([A-Za-z_]\w*)['"]/gu;
      for (let m = strRe.exec(allMatch[1]); m; m = strRe.exec(allMatch[1])) {
        if (m[1]) exported.add(m[1]);
      }
    }
  }
  return exported;
}

export function inferIsExported(params: {
  language: string;
  name: string;
  kind: string;
  hasParent: boolean;
  sourceLine: string;
  signature: string | null;
  filePath: string;
  explicitExports: ReadonlySet<string>;
}): boolean {
  const { language, name, kind, hasParent, sourceLine, signature, filePath, explicitExports } = params;
  if (!name || kind === 'parameter' || kind === 'module') return false;
  const line = sourceLine.trim();
  const combined = `${line}\n${signature ?? ''}`;

  switch (language) {
    case 'typescript':
    case 'javascript':
      if (hasParent) return false;
      if (explicitExports.has(name)) return true;
      return (
        /^\s*export\b/u.test(line) ||
        /\bexport\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|var|namespace)\b/u.test(
          combined,
        ) ||
        (filePath.endsWith('.d.ts') && /^\s*declare\b/u.test(line))
      );
    case 'go':
      return (!hasParent || kind === 'method') && /^[A-Z]/u.test(name);
    case 'rust':
      if (hasParent && kind !== 'method') return false;
      return !/\bpub\s*\(\s*(?:self|super)\s*\)/u.test(combined) && /\bpub(?:\s*\([^)]*\))?\b/u.test(combined);
    case 'java':
    case 'csharp':
    case 'php':
    case 'swift':
      if (/\b(?:private|protected|internal|fileprivate)\b/u.test(combined)) return false;
      return /\bpublic\b/u.test(combined) || (language === 'swift' && /\bopen\b/u.test(combined));
    case 'kotlin':
    case 'scala':
      return !hasParent && !/\b(?:private|protected|internal)\b/u.test(combined);
    case 'python':
      if (hasParent) return false;
      return explicitExports.size > 0 ? explicitExports.has(name) : !name.startsWith('_');
    case 'c':
    case 'cpp':
    case 'objc':
      if (hasParent) return false;
      if (C_HEADER_RE.test(filePath)) return true;
      return !/\bstatic\b/u.test(combined);
    case 'zig':
      return !hasParent && /\bpub\b/u.test(combined);
    default:
      return !hasParent && !name.startsWith('_');
  }
}
