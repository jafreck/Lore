import { describe, it, expect } from 'vitest';
import {
  LANGUAGE_REGISTRY,
  IDL_LANGUAGE_REGISTRY,
  LANGUAGE_BY_ID,
  CODE_EXT_TO_LANG,
  IDL_EXT_TO_LANG,
  SUPPORTED_CODE_LANGUAGES,
  getLanguageDescriptor,
  getLanguageEcosystem,
  areLanguagesCompatible,
  isIdlLanguage,
} from '../../src/languages/registry.js';
import { EXT_TO_LANG, SUPPORTED_WALKER_LANGUAGES } from '../../src/discovery/walker.js';
import { DEFAULT_LSP_SERVER_REGISTRY, SUPPORTED_LANGUAGES } from '../../src/lsp/registry.js';
import { DEFAULT_SCIP_INDEXER_REGISTRY, SCIP_SUPPORTED_LANGUAGES } from '../../src/scip/registry.js';
import { computeSymbolMetrics, maskCommentsAndStrings } from '../../src/indexer/stages/metrics.js';

describe('canonical language registry', () => {
  it('defines all 24 code languages with defaultTier required and unique IDs', () => {
    expect(LANGUAGE_REGISTRY).toHaveLength(24);
    expect(SUPPORTED_CODE_LANGUAGES).toHaveLength(24);
    expect(Object.isFrozen(SUPPORTED_CODE_LANGUAGES)).toBe(true);
    expect([...SUPPORTED_CODE_LANGUAGES]).toEqual([...SUPPORTED_CODE_LANGUAGES].sort());

    const seenIds = new Set<string>();
    const seenExts = new Set<string>();
    for (const descriptor of LANGUAGE_REGISTRY) {
      expect(seenIds.has(descriptor.id)).toBe(false);
      seenIds.add(descriptor.id);
      expect(descriptor.defaultTier).toBe('required');
      expect(descriptor.extensions.length).toBeGreaterThan(0);
      for (const ext of descriptor.extensions) {
        expect(ext.startsWith('.')).toBe(true);
        expect(seenExts.has(ext)).toBe(false);
        seenExts.add(ext);
        expect(CODE_EXT_TO_LANG[ext]).toBe(descriptor.id);
      }
    }
  });

  it('defines IDL languages separately from code languages', () => {
    expect(IDL_LANGUAGE_REGISTRY.map((d) => d.id)).toEqual(['protobuf', 'graphql', 'wit']);
    for (const descriptor of IDL_LANGUAGE_REGISTRY) {
      expect(descriptor.ecosystem).toBe('idl');
      expect(descriptor.defaultTier).toBe('best-effort');
      expect(SUPPORTED_CODE_LANGUAGES).not.toContain(descriptor.id);
      expect(LANGUAGE_BY_ID.get(descriptor.id)).toBe(descriptor);
      for (const ext of descriptor.extensions) {
        expect(IDL_EXT_TO_LANG[ext]).toBe(descriptor.id);
        expect(CODE_EXT_TO_LANG[ext]).toBeUndefined();
      }
    }
    expect(IDL_EXT_TO_LANG['.proto']).toBe('protobuf');
    expect(IDL_EXT_TO_LANG['.graphql']).toBe('graphql');
    expect(IDL_EXT_TO_LANG['.gql']).toBe('graphql');
    expect(IDL_EXT_TO_LANG['.wit']).toBe('wit');
  });

  it('includes both code and IDL descriptors in LANGUAGE_BY_ID', () => {
    expect(LANGUAGE_BY_ID.size).toBe(LANGUAGE_REGISTRY.length + IDL_LANGUAGE_REGISTRY.length);
    expect(getLanguageDescriptor('dart')?.extensions).toEqual(['.dart']);
    expect(getLanguageDescriptor('dart')?.manifestFiles).toEqual(['pubspec.yaml']);
    expect(getLanguageDescriptor('protobuf')?.ecosystem).toBe('idl');
    expect(getLanguageDescriptor('unknown-lang')).toBeUndefined();
  });

  it('resolves ecosystems and language compatibility accurately', () => {
    expect(getLanguageEcosystem('typescript')).toBe('js-ts');
    expect(getLanguageEcosystem('javascript')).toBe('js-ts');
    expect(getLanguageEcosystem('c')).toBe('c-family');
    expect(getLanguageEcosystem('cpp')).toBe('c-family');
    expect(getLanguageEcosystem('objc')).toBe('c-family');
    expect(getLanguageEcosystem('java')).toBe('jvm');
    expect(getLanguageEcosystem('kotlin')).toBe('jvm');
    expect(getLanguageEcosystem('scala')).toBe('jvm');
    expect(getLanguageEcosystem('csharp')).toBe('dotnet');
    expect(getLanguageEcosystem('protobuf')).toBe('idl');
    expect(getLanguageEcosystem('custom-unknown')).toBe('custom-unknown');

    expect(areLanguagesCompatible('typescript', 'javascript')).toBe(true);
    expect(areLanguagesCompatible('c', 'cpp')).toBe(true);
    expect(areLanguagesCompatible('cpp', 'objc')).toBe(true);
    expect(areLanguagesCompatible('java', 'kotlin')).toBe(true);
    expect(areLanguagesCompatible('java', 'scala')).toBe(true);
    expect(areLanguagesCompatible('protobuf', 'graphql')).toBe(true);
    expect(areLanguagesCompatible('typescript', 'python')).toBe(false);
    expect(areLanguagesCompatible('go', 'rust')).toBe(false);
    expect(areLanguagesCompatible('custom', 'custom')).toBe(true);
    expect(areLanguagesCompatible('custom-a', 'custom-b')).toBe(false);
  });

  it('identifies IDL languages with isIdlLanguage', () => {
    expect(isIdlLanguage('protobuf')).toBe(true);
    expect(isIdlLanguage('graphql')).toBe(true);
    expect(isIdlLanguage('wit')).toBe(true);
    expect(isIdlLanguage('typescript')).toBe(false);
    expect(isIdlLanguage('dart')).toBe(false);
    expect(isIdlLanguage('unknown')).toBe(false);
  });

  it('keeps walker, LSP, and SCIP registries aligned with the canonical registry', () => {
    expect(EXT_TO_LANG).toEqual({ ...CODE_EXT_TO_LANG, ...IDL_EXT_TO_LANG });
    expect(SUPPORTED_WALKER_LANGUAGES).toEqual(
      [...new Set([...SUPPORTED_CODE_LANGUAGES, ...Object.values(IDL_EXT_TO_LANG)])].sort(),
    );
    expect(SUPPORTED_LANGUAGES).toBe(SUPPORTED_CODE_LANGUAGES);

    expect(EXT_TO_LANG['.dart']).toBe('dart');
    expect(SUPPORTED_WALKER_LANGUAGES).toContain('dart');

    const lspKeys = Object.keys(DEFAULT_LSP_SERVER_REGISTRY).sort();
    expect(lspKeys).toEqual([...SUPPORTED_CODE_LANGUAGES]);
    expect(DEFAULT_LSP_SERVER_REGISTRY.dart).toEqual({
      command: 'dart',
      args: ['language-server', '--protocol=lsp'],
    });

    for (const scipLang of SCIP_SUPPORTED_LANGUAGES) {
      expect(SUPPORTED_CODE_LANGUAGES).toContain(scipLang);
    }
    expect(DEFAULT_SCIP_INDEXER_REGISTRY.javascript).toEqual({
      command: 'scip-typescript',
      args: ['index', '--output', '{output}'],
    });
    expect(DEFAULT_SCIP_INDEXER_REGISTRY.dart).toEqual({
      command: 'scip-dart',
      args: ['index', '--output', '{output}'],
    });
  });

  it('configures commentStyle, indentNesting, and keywordLogic metadata accurately', () => {
    expect(getLanguageDescriptor('python')).toMatchObject({
      commentStyle: 'hash',
      indentNesting: true,
      keywordLogic: true,
    });
    expect(getLanguageDescriptor('ruby')).toMatchObject({
      commentStyle: 'hash',
      keywordLogic: true,
    });
    expect(getLanguageDescriptor('elixir')).toMatchObject({
      commentStyle: 'hash',
      keywordLogic: true,
    });
    expect(getLanguageDescriptor('lua')).toMatchObject({
      commentStyle: 'dash',
      keywordLogic: true,
    });
    expect(getLanguageDescriptor('haskell')).toMatchObject({
      commentStyle: 'dash',
      indentNesting: true,
    });
    expect(getLanguageDescriptor('elm')).toMatchObject({
      commentStyle: 'dash',
      indentNesting: true,
    });
    expect(getLanguageDescriptor('ocaml')).toMatchObject({
      commentStyle: 'ocaml',
    });
  });
});

describe('metrics language parity', () => {
  it('preserves slash and hash comment masking for C, TypeScript, Python, Ruby, and Bash', () => {
    const tsCode = [
      'function f(a: number) {',
      '  // if (fake) while (true)',
      '  /* for (const x of y) {} */',
      '  const s = "if (x && y)";',
      '  if (a > 0) return a;',
      '}',
    ].join('\n');
    const tsMasked = maskCommentsAndStrings(tsCode, 'typescript');
    expect(tsMasked).not.toContain('fake');
    expect(tsMasked).not.toContain('for');
    expect(computeSymbolMetrics(tsCode, 'typescript', '(a: number)', 0, 5).cyclomatic).toBe(2);

    const pyCode = [
      'def check(self, a, b):',
      '    # if fake and or while',
      '    """if docFake or while"""',
      '    if a and b:',
      '        if a > 1:',
      '            return True',
      '    return False',
    ].join('\n');
    const pyMasked = maskCommentsAndStrings(pyCode, 'python');
    expect(pyMasked).not.toContain('fake');
    expect(pyMasked).not.toContain('docFake');
    const pyMetrics = computeSymbolMetrics(pyCode, 'python', '(self, a, b)', 0, 6);
    expect(pyMetrics.paramCount).toBe(2);
    // 1 base + if + and + if = 4
    expect(pyMetrics.cyclomatic).toBe(4);
    expect(pyMetrics.maxNesting).toBe(2);

    const rbCode = [
      'def check(a, b)',
      '  # if fake and or',
      '  return a and b if a',
      'end',
    ].join('\n');
    expect(maskCommentsAndStrings(rbCode, 'ruby')).not.toContain('fake');
    // 1 base + and + if = 3
    expect(computeSymbolMetrics(rbCode, 'ruby', '(a, b)', 0, 3).cyclomatic).toBe(3);

    const bashCode = [
      'run() {',
      '  # if fake',
      '  // slash comment preserved for bash',
      '  if [ "$1" = "a" ]; then echo ok; fi',
      '}',
    ].join('\n');
    const bashMasked = maskCommentsAndStrings(bashCode, 'bash');
    expect(bashMasked).not.toContain('fake');
    expect(bashMasked).not.toContain('preserved');
    expect(computeSymbolMetrics(bashCode, 'bash', null, 0, 4).cyclomatic).toBe(2);
  });

  it('masks Lua -- line comments and --[[ ... ]] block comments without breaking {-1, -2}', () => {
    const luaCode = [
      'function check(a, b)',
      '  -- if fake and or while',
      '  --[[',
      '    if blockFake or while',
      '  ]]',
      '  local negs = {-1, -2}',
      '  if a and b or #negs > 0 then',
      '    return true',
      '  end',
      'end',
    ].join('\n');
    const masked = maskCommentsAndStrings(luaCode, 'lua');
    expect(masked).not.toContain('fake');
    expect(masked).not.toContain('blockFake');
    expect(masked).toContain('{-1, -2}');
    // 1 base + if + and + or = 4
    expect(computeSymbolMetrics(luaCode, 'lua', '(a, b)', 0, 9).cyclomatic).toBe(4);
  });

  it('masks Haskell and Elm -- and nested {- ... -} comments and computes indent nesting', () => {
    const haskellCode = [
      'eval x\' y =',
      '  -- if fake',
      '  {- outer {- if nestedFake -} still comment -}',
      '  let ch = \'"\'',
      '  in if x\' > 0 && y > 0',
      '    then case y of',
      '      1 -> 1',
      '      _ -> 0',
      '    else 0',
    ].join('\n');
    const hsMasked = maskCommentsAndStrings(haskellCode, 'haskell');
    expect(hsMasked).not.toContain('fake');
    expect(hsMasked).not.toContain('nestedFake');
    expect(hsMasked).not.toContain('still comment');
    const hsMetrics = computeSymbolMetrics(haskellCode, 'haskell', null, 0, 8);
    // 1 base + if + && + case = 4
    expect(hsMetrics.cyclomatic).toBe(4);
    expect(hsMetrics.maxNesting).toBe(2);

    const elmCode = [
      'choose a =',
      '  -- if fake',
      '  {- if blockFake -}',
      '  if a > 0 then',
      '    1',
      '  else',
      '    0',
    ].join('\n');
    const elmMetrics = computeSymbolMetrics(elmCode, 'elm', null, 0, 6);
    expect(elmMetrics.cyclomatic).toBe(2);
    expect(elmMetrics.maxNesting).toBe(1);
  });

  it('masks OCaml (* ... *) nested block comments without tripping on type variables', () => {
    const ocamlCode = [
      'let check (x : \'a) =',
      '  (* outer (* if nestedFake *) if stillFake *)',
      '  let q = \'"\' in',
      '  let esc = \'\\\'\' in',
      '  if x > 0 && q <> esc then 1 else 0',
    ].join('\n');
    const masked = maskCommentsAndStrings(ocamlCode, 'ocaml');
    expect(masked).not.toContain('nestedFake');
    expect(masked).not.toContain('stillFake');
    // 1 base + if + && = 3
    expect(computeSymbolMetrics(ocamlCode, 'ocaml', null, 0, 4).cyclomatic).toBe(3);
  });
});
