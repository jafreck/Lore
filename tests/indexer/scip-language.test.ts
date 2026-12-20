import { describe, expect, it } from 'vitest';
import { inferLoreLanguage } from '../../src/indexer/stages/scip-helpers/language.js';
import { buildCFamilyLanguageEvidence } from '../../src/discovery/walker.js';

describe('inferLoreLanguage', () => {
  describe('maps SCIP language strings', () => {
    const cases: Array<[string, string]> = [
      ['typescript', 'typescript'],
      ['typescriptreact', 'typescript'],
      ['javascript', 'javascript'],
      ['javascriptreact', 'javascript'],
      ['python', 'python'],
      ['java', 'java'],
      ['scala', 'scala'],
      ['kotlin', 'kotlin'],
      ['rust', 'rust'],
      ['c', 'c'],
      ['c++', 'cpp'],
      ['cpp', 'cpp'],
      ['c#', 'csharp'],
      ['csharp', 'csharp'],
      ['ruby', 'ruby'],
      ['php', 'php'],
      ['go', 'go'],
    ];

    for (const [scip, expected] of cases) {
      it(`maps "${scip}" to "${expected}"`, () => {
        expect(inferLoreLanguage(scip, 'foo.txt')).toBe(expected);
      });
    }

    it('is case-insensitive', () => {
      expect(inferLoreLanguage('TypeScript', 'foo.txt')).toBe('typescript');
      expect(inferLoreLanguage('PYTHON', 'foo.txt')).toBe('python');
    });
  });

  describe('falls back to file extension', () => {
    it('infers typescript from .ts', () => {
      expect(inferLoreLanguage('', 'src/main.ts')).toBe('typescript');
    });
    it('infers typescript from .tsx', () => {
      expect(inferLoreLanguage('', 'src/App.tsx')).toBe('typescript');
    });
    it('infers python from .py', () => {
      expect(inferLoreLanguage('', 'main.py')).toBe('python');
    });
    it('infers go from .go', () => {
      expect(inferLoreLanguage('', 'main.go')).toBe('go');
    });
    it('infers java from .java', () => {
      expect(inferLoreLanguage('', 'Main.java')).toBe('java');
    });
    it('infers rust from .rs', () => {
      expect(inferLoreLanguage('', 'lib.rs')).toBe('rust');
    });
    it('returns null for unknown extension', () => {
      expect(inferLoreLanguage('', 'data.xyz')).toBeNull();
    });
    it('returns null for no extension', () => {
      expect(inferLoreLanguage('', 'Makefile')).toBeNull();
    });
  });

  describe('prefers explicit language over extension', () => {
    it('uses SCIP language when both are available', () => {
      expect(inferLoreLanguage('python', 'main.ts')).toBe('python');
    });
    it('uses extensions to disambiguate scip-clang C and C++ documents', () => {
      expect(inferLoreLanguage('CPP', 'src/codec.c')).toBe('c');
      expect(inferLoreLanguage('CPP', 'src/codec.cpp')).toBe('cpp');
      expect(inferLoreLanguage('c', 'include/codec.hpp')).toBe('cpp');
    });
    it('uses SCIP language for ambiguous headers when project evidence is absent', () => {
      expect(inferLoreLanguage('CPP', 'include/codec.h')).toBe('cpp');
      expect(inferLoreLanguage('c', 'include/codec.h')).toBe('c');
    });
    it('keeps zstd-style headers C despite scip-clang reporting CPP', () => {
      const evidence = buildCFamilyLanguageEvidence([
        ...Array.from({ length: 10 }, (_, index) => `lib/c${index}.c`),
        'contrib/tool.cpp',
      ]);
      expect(inferLoreLanguage('CPP', 'lib/zstd.h', evidence)).toBe('c');
    });
    it('classifies plain headers in C++ projects as cpp', () => {
      const evidence = buildCFamilyLanguageEvidence(['src/widget.cpp', 'src/support.cc']);
      expect(inferLoreLanguage('CPP', 'include/widget.h', evidence)).toBe('cpp');
    });
  });
});
