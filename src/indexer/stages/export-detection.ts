/**
 * @module indexer/stages/export-detection
 *
 * Deterministic, language-aware symbol export/visibility inference used by
 * SCIP and LSP indexing stages so `symbols.is_exported` is populated accurately
 * across languages.
 */

export interface ExportInferenceInput {
  language: string;
  name: string;
  kind: string;
  parentSymbolId: number | null;
  sourceLine?: string | null;
  signature?: string | null;
  isForwardDeclaration?: boolean;
  filePath?: string;
  explicitExports?: ReadonlySet<string>;
}

const C_HEADER_EXTENSIONS = /\.(?:h|hh|hpp|hxx|h\+\+)$/iu;

/**
 * Collect explicitly exported symbol names declared via re-export / export-list
 * syntax (`export { a, b as c }`, `export default foo`, `module.exports = ...`,
 * Python `__all__ = [...]`).
 */
export function collectFileExplicitExports(
  language: string,
  source: string | undefined,
): ReadonlySet<string> {
  const exported = new Set<string>();
  if (!source) return exported;

  if (language === 'typescript' || language === 'javascript') {
    // export { foo, bar as baz } (excluding `export { ... } from '...'` re-exports)
    const namedExportRe = /^\s*export\s+(?:type\s+)?\{([^}]+)\}(?!\s*from\b)/gmu;
    for (let m = namedExportRe.exec(source); m; m = namedExportRe.exec(source)) {
      const body = m[1] ?? '';
      for (const part of body.split(',')) {
        const cleaned = part.replace(/^type\s+/u, '').trim();
        if (!cleaned) continue;
        // `localName as exportedName` -> localName is the symbol declared in this file
        const localName = cleaned.split(/\s+as\s+/u)[0]?.trim();
        if (localName && /^[A-Za-z_$][\w$]*$/u.test(localName)) {
          exported.add(localName);
        }
      }
    }

    // export default foo;
    const defaultIdentRe = /^\s*export\s+default\s+([A-Za-z_$][\w$]*)\s*;?$/gmu;
    for (let m = defaultIdentRe.exec(source); m; m = defaultIdentRe.exec(source)) {
      const ident = m[1];
      if (ident && !/^(?:async|function|class|abstract|interface|const|let|var)$/u.test(ident)) {
        exported.add(ident);
      }
    }

    // exports.foo = ... / module.exports.foo = ...
    const cjsPropRe = /\b(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/gu;
    for (let m = cjsPropRe.exec(source); m; m = cjsPropRe.exec(source)) {
      if (m[1]) exported.add(m[1]);
    }

    // module.exports = { foo, bar: baz }
    const cjsObjRe = /\bmodule\.exports\s*=\s*\{([^}]+)\}/gu;
    for (let m = cjsObjRe.exec(source); m; m = cjsObjRe.exec(source)) {
      for (const entry of (m[1] ?? '').split(',')) {
        const trimmed = entry.trim();
        if (!trimmed) continue;
        const colonIdx = trimmed.indexOf(':');
        const ident = (colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : trimmed).trim();
        if (/^[A-Za-z_$][\w$]*$/u.test(ident)) {
          exported.add(ident);
        }
      }
    }
  } else if (language === 'python') {
    const allMatch = source.match(/\b__all__\s*=\s*[\[(]([\s\S]*?)[\])]/u);
    if (allMatch?.[1]) {
      const strRe = /['"]([A-Za-z_]\w*)['"]/gu;
      for (let m = strRe.exec(allMatch[1]); m; m = strRe.exec(allMatch[1])) {
        if (m[1]) exported.add(m[1]);
      }
    }
  }

  return exported;
}

/**
 * Infer whether a symbol is part of its file/module's exported API (`1`) or
 * internal/private (`0`).
 */
export function inferIsExported(input: ExportInferenceInput): 0 | 1 {
  const {
    language,
    name,
    kind,
    parentSymbolId,
    sourceLine,
    signature,
    isForwardDeclaration,
    filePath,
    explicitExports,
  } = input;

  if (!name || kind === 'parameter' || kind === 'module') return 0;

  const line = (sourceLine ?? '').trim();
  const sig = (signature ?? '').trim();
  const combined = `${line}\n${sig}`;

  switch (language) {
    case 'typescript':
    case 'javascript': {
      if (parentSymbolId !== null) return 0;
      if (explicitExports?.has(name)) return 1;
      if (/^\s*export\b/u.test(line) || /\bexport\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|var|namespace)\b/u.test(combined)) {
        return 1;
      }
      // Ambient declarations in .d.ts files without explicit export keyword
      if (filePath?.endsWith('.d.ts') && /^\s*declare\b/u.test(line)) {
        return 1;
      }
      return 0;
    }

    case 'go': {
      if (parentSymbolId !== null && kind !== 'method') return 0;
      return /^[A-Z]/u.test(name) ? 1 : 0;
    }

    case 'rust': {
      if (parentSymbolId !== null && kind !== 'method') return 0;
      if (/\bpub\s*\(\s*(?:self|super)\s*\)/u.test(combined)) return 0;
      return /\bpub(?:\s*\([^)]*\))?\b/u.test(combined) ? 1 : 0;
    }

    case 'java':
    case 'csharp':
    case 'php':
    case 'swift': {
      if (/\b(private|protected|internal|fileprivate)\b/u.test(combined)) return 0;
      if (/\bpublic\b/u.test(combined)) return 1;
      if (language === 'swift' && /\bopen\b/u.test(combined)) return 1;
      return 0;
    }

    case 'kotlin':
    case 'scala': {
      if (parentSymbolId !== null) return 0;
      if (/\b(private|protected|internal)\b/u.test(combined)) return 0;
      return 1;
    }

    case 'python': {
      if (parentSymbolId !== null) return 0;
      if (explicitExports && explicitExports.size > 0) {
        return explicitExports.has(name) ? 1 : 0;
      }
      return !name.startsWith('_') ? 1 : 0;
    }

    case 'c':
    case 'cpp':
    case 'objc': {
      if (parentSymbolId !== null) return 0;
      if (isForwardDeclaration) return 1;
      if (filePath && C_HEADER_EXTENSIONS.test(filePath)) return 1;
      if (/\bstatic\b/u.test(line) || /\bstatic\b/u.test(sig)) return 0;
      return 1;
    }

    case 'zig': {
      if (parentSymbolId !== null) return 0;
      return /\bpub\b/u.test(combined) ? 1 : 0;
    }

    case 'elixir': {
      if (parentSymbolId !== null) return 0;
      return /\b(?:def|defmacro|defmodule|defprotocol|defstruct)\b/u.test(line) ? 1 : 0;
    }

    default: {
      if (parentSymbolId !== null) return 0;
      return !name.startsWith('_') ? 1 : 0;
    }
  }
}
