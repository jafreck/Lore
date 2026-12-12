import { describe, it, expect } from 'vitest';
import {
  CODE_EXT_TO_LANG,
  LANGUAGE_BY_ID,
  LANGUAGE_REGISTRY,
  SUPPORTED_CODE_LANGUAGES,
  getLanguageDescriptor,
  getLanguageEcosystem,
} from '../../src/languages/registry.js';
import { parseJsonc } from '../../src/jsonc.js';

describe('languages registry invariants', () => {
  it('registers all 24 canonical code languages with unique IDs', () => {
    expect(LANGUAGE_REGISTRY).toHaveLength(24);
    expect(LANGUAGE_BY_ID.size).toBe(LANGUAGE_REGISTRY.length);
    expect(Object.isFrozen(LANGUAGE_REGISTRY)).toBe(true);
    expect(Object.isFrozen(SUPPORTED_CODE_LANGUAGES)).toBe(true);
    expect([...SUPPORTED_CODE_LANGUAGES]).toEqual([
      'bash', 'c', 'cpp', 'csharp', 'dart', 'elixir', 'elm', 'go',
      'haskell', 'java', 'javascript', 'julia', 'kotlin', 'lua', 'objc',
      'ocaml', 'php', 'python', 'ruby', 'rust', 'scala', 'swift',
      'typescript', 'zig',
    ]);
  });

  it('maps every descriptor extension into CODE_EXT_TO_LANG without collisions', () => {
    expect(Object.isFrozen(CODE_EXT_TO_LANG)).toBe(true);
    let totalExtensions = 0;
    for (const descriptor of LANGUAGE_REGISTRY) {
      expect(descriptor.extensions.length).toBeGreaterThan(0);
      for (const ext of descriptor.extensions) {
        expect(ext.startsWith('.')).toBe(true);
        expect(CODE_EXT_TO_LANG[ext]).toBe(descriptor.id);
        totalExtensions++;
      }
    }
    expect(Object.keys(CODE_EXT_TO_LANG)).toHaveLength(totalExtensions);
    expect([...new Set(Object.values(CODE_EXT_TO_LANG))].sort()).toEqual([
      ...SUPPORTED_CODE_LANGUAGES,
    ]);
  });

  it('resolves language descriptors and ecosystems with fallback for unknown IDs', () => {
    expect(getLanguageDescriptor('typescript')?.ecosystem).toBe('js-ts');
    expect(getLanguageDescriptor('dart')?.extensions).toContain('.dart');
    expect(getLanguageDescriptor('unknown-lang')).toBeUndefined();

    expect(getLanguageEcosystem('typescript')).toBe('js-ts');
    expect(getLanguageEcosystem('javascript')).toBe('js-ts');
    expect(getLanguageEcosystem('c')).toBe('c-family');
    expect(getLanguageEcosystem('cpp')).toBe('c-family');
    expect(getLanguageEcosystem('objc')).toBe('c-family');
    expect(getLanguageEcosystem('java')).toBe('jvm');
    expect(getLanguageEcosystem('kotlin')).toBe('jvm');
    expect(getLanguageEcosystem('scala')).toBe('jvm');
    expect(getLanguageEcosystem('csharp')).toBe('dotnet');
    expect(getLanguageEcosystem('custom')).toBe('custom');
  });

  it('declares manifestFiles for project-scoped languages', () => {
    expect(getLanguageDescriptor('typescript')?.manifestFiles).toEqual(['tsconfig.json', 'package.json']);
    expect(getLanguageDescriptor('javascript')?.manifestFiles).toEqual(['jsconfig.json', 'tsconfig.json', 'package.json']);
    expect(getLanguageDescriptor('go')?.manifestFiles).toEqual(['go.mod']);
    expect(getLanguageDescriptor('rust')?.manifestFiles).toEqual(['Cargo.toml']);
    expect(getLanguageDescriptor('dart')?.manifestFiles).toEqual(['pubspec.yaml']);
    expect(getLanguageDescriptor('csharp')?.manifestFiles).toEqual(['.sln', '.csproj']);
  });
});

describe('parseJsonc', () => {
  it('strips line comments, block comments, and trailing commas while preserving strings', () => {
    const input = `\uFEFF{
      // line comment
      "compilerOptions": {
        "baseUrl": ".", /* inline block comment */
        "paths": {
          "@/*": ["src/*",], // trailing comma before comment
        },
        "url": "https://example.com/a/*not-a-comment*/",
        "escaped": "quote \\" // still string ,]",
      },
      /* multi-line
         comment */
    }`;
    expect(parseJsonc(input)).toEqual({
      compilerOptions: {
        baseUrl: '.',
        paths: { '@/*': ['src/*'] },
        url: 'https://example.com/a/*not-a-comment*/',
        escaped: 'quote " // still string ,]',
      },
    });
  });

  it('throws on unterminated block comments', () => {
    expect(() => parseJsonc('{} /* unterminated')).toThrow(SyntaxError);
  });
});
