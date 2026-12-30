import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { mergeScipDocumentsWithUnits } from '../../src/scip/documents.js';
import { needsPositionNormalization, normalizeDocumentPositions, SourcePositionConverter } from '../../src/scip/positions.js';
import {
  DEFAULT_SCIP_INDEXERS,
  buildIndexerRegistry,
  collectHoistedBinDirs,
  findIndexerForLanguages,
  findIndexersForLanguages,
  resolveExecutable,
} from '../../src/scip/registry.js';
import { SymbolSpanIndex, recoverBraceSpan } from '../../src/scip/spans.js';
import {
  classifyOccurrenceEdgeKind,
  collectExplicitExports,
  computeSymbolId,
  extractMethodDescriptor,
  extractParentScipSymbol,
  extractParentTypeSymbol,
  extractScipPackage,
  extractSignatureFromDoc,
  extractSymbolName,
  findAdaPrivateSectionLine,
  inferIsExported,
  inferSymbolKind,
} from '../../src/scip/symbols.js';
import { PositionEncoding, SymbolRole, buildScipIndex } from '../helpers/scip-fixture.js';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(join(tmpdir(), 'lore-scip-core-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('scip/registry', () => {
  it('merges custom indexers and resolves languages with custom override precedence', () => {
    const custom = {
      id: 'custom-ts',
      languages: ['typescript'],
      command: 'my-ts-scip',
      args: ['--output', '{output}'],
    };
    const reg = buildIndexerRegistry([custom]);
    expect(reg.length).toBe(DEFAULT_SCIP_INDEXERS.length + 1);
    expect(findIndexerForLanguages(['typescript'], reg)?.id).toBe('custom-ts');
    expect(findIndexerForLanguages(['rust'], reg)?.id).toBe('rust-analyzer');
    expect(findIndexerForLanguages(['unknown-lang'], reg)).toBeNull();

    // Replacing a built-in spec by id moves it to the tail so caller order wins
    const regReplaced = buildIndexerRegistry([
      { id: 'custom-ts', languages: ['typescript'], command: 'first', args: [] },
      { id: 'scip-typescript', languages: ['typescript', 'javascript'], command: 'second', args: [] },
    ]);
    expect(regReplaced[regReplaced.length - 1]!.id).toBe('scip-typescript');
    expect(findIndexersForLanguages(['typescript'], regReplaced).map((s) => s.id)).toEqual(['scip-typescript']);

    // Overriding one language in a shared-ecosystem unit keeps sibling languages on their built-in indexer
    const regMixedJvm = buildIndexerRegistry([
      { id: 'custom-scala', languages: ['scala'], command: 'my-scala-scip', args: ['--output', '{output}'] },
    ]);
    expect(findIndexersForLanguages(['java', 'scala'], regMixedJvm).map((s) => s.id)).toEqual([
      'scip-java',
      'custom-scala',
    ]);
    expect(findIndexersForLanguages(['java', 'kotlin'], regMixedJvm).map((s) => s.id)).toEqual([
      'scip-java',
    ]);
  });

  it('resolves executables on PATH and trusted dirs without executing target-repo node_modules/.bin', () => {
    const dir = makeTmpDir();
    const binDir = join(dir, 'node_modules', '.bin');
    fs.mkdirSync(binDir, { recursive: true });
    const fakeBin = join(binDir, process.platform === 'win32' ? 'fake-scip.cmd' : 'fake-scip');
    fs.writeFileSync(fakeBin, process.platform === 'win32' ? '@echo ok\r\n' : '#!/bin/sh\necho ok\n', { mode: 0o755 });

    expect(collectHoistedBinDirs([join(dir, 'sub')])).toContain(binDir);
    // Security invariant: passing a target repo `cwd` must NOT auto-execute its node_modules/.bin
    expect(resolveExecutable('fake-scip', { cwd: dir, env: { PATH: '' } })).toBeNull();
    // Explicit extraDirs or PATH resolves cleanly
    const normWin = (p: string | null): string | null => (process.platform === 'win32' && p ? p.toLowerCase() : p);
    expect(normWin(resolveExecutable('fake-scip', { extraDirs: [binDir], env: { PATH: '' } }))).toBe(normWin(fakeBin));
    expect(normWin(resolveExecutable('fake-scip', { env: { PATH: binDir } }))).toBe(normWin(fakeBin));
    expect(resolveExecutable(fakeBin)).toBe(fakeBin);
    expect(resolveExecutable('   ')).toBeNull();
    expect(resolveExecutable('nonexistent-lore-bin-xyz', { env: { PATH: '' } })).toBeNull();
  });
});

describe('scip/positions', () => {
  it('converts UTF-8 and UTF-32 offsets to UTF-16 columns', () => {
    const src = 'const s = "é🚀"; const x = 1;\n';
    // 'const s = "' = 11 ASCII chars
    // 'é' = 2 UTF-8 bytes, 1 UTF-16 unit, 1 UTF-32 cp
    // '🚀' = 4 UTF-8 bytes, 2 UTF-16 units, 1 UTF-32 cp
    const conv = new SourcePositionConverter(src);
    expect(conv.toUtf16Column(0, 11 + 2 + 4, PositionEncoding.UTF8CodeUnitOffsetFromLineStart)).toBe(14);
    expect(conv.toUtf16Column(0, 11 + 1 + 1, PositionEncoding.UTF32CodeUnitOffsetFromLineStart)).toBe(14);
    expect(conv.toUtf16Column(0, 14, PositionEncoding.UTF16CodeUnitOffsetFromLineStart)).toBe(14);
    expect(conv.toUtf16Column(99, 0, PositionEncoding.UTF8CodeUnitOffsetFromLineStart)).toBeNull();
    expect(conv.rangeToUtf16([0, 0, 0, 17], PositionEncoding.UTF8CodeUnitOffsetFromLineStart)).toEqual([0, 0, 0, 14]);
    expect(conv.rangeToUtf16([0, 5], PositionEncoding.UTF8CodeUnitOffsetFromLineStart)).toEqual([0, 5]);
    expect(conv.lineText(-1)).toBeNull();

    const idx = buildScipIndex([{
      relativePath: 'a.c',
      positionEncoding: PositionEncoding.UnspecifiedPositionEncoding,
      occurrences: [{ range: [0, 17, 18], symbol: 'scip-clang . . . foo.' }],
    }]);
    const normalized = normalizeDocumentPositions(idx.documents[0]!, src, 'c');
    expect(normalized.positionEncoding).toBe(PositionEncoding.UTF16CodeUnitOffsetFromLineStart);
    expect(normalized.occurrences[0]!.range).toEqual([0, 14, 15]);
    expect(normalizeDocumentPositions(idx.documents[0]!, src, 'c', conv)).toEqual(normalized);

    // ASCII fast path
    const asciiDoc = normalizeDocumentPositions(idx.documents[0]!, 'int x = 1;\n', 'c');
    expect(asciiDoc.positionEncoding).toBe(PositionEncoding.UTF16CodeUnitOffsetFromLineStart);
  });

  it('detects whether a SCIP document needs source-backed position normalization', () => {
    const idx = buildScipIndex([
      { relativePath: 'a.ts', positionEncoding: PositionEncoding.UnspecifiedPositionEncoding },
      { relativePath: 'b.ts', positionEncoding: PositionEncoding.UTF16CodeUnitOffsetFromLineStart },
      { relativePath: 'c.rs', positionEncoding: PositionEncoding.UTF8CodeUnitOffsetFromLineStart },
      { relativePath: 'd.py', positionEncoding: PositionEncoding.UTF32CodeUnitOffsetFromLineStart },
      { relativePath: 'e.c', positionEncoding: PositionEncoding.UnspecifiedPositionEncoding },
      { relativePath: 'f.cpp', positionEncoding: PositionEncoding.UnspecifiedPositionEncoding },
    ]);
    expect(needsPositionNormalization(idx.documents[0]!, 'typescript')).toBe(false);
    expect(needsPositionNormalization(idx.documents[1]!, 'typescript')).toBe(false);
    expect(needsPositionNormalization(idx.documents[2]!, 'rust')).toBe(true);
    expect(needsPositionNormalization(idx.documents[3]!, 'python')).toBe(true);
    expect(needsPositionNormalization(idx.documents[4]!, 'c')).toBe(true);
    expect(needsPositionNormalization(idx.documents[5]!, 'cpp')).toBe(true);
  });

  it('maps offsets to 0-based lines via lineOfOffset', () => {
    const lf = new SourcePositionConverter('alpha\nbeta\ngamma');
    expect(lf.lineOfOffset(-5)).toBe(0);
    expect(lf.lineOfOffset(0)).toBe(0);
    expect(lf.lineOfOffset(4)).toBe(0);
    expect(lf.lineOfOffset(5)).toBe(0);
    expect(lf.lineOfOffset(6)).toBe(1);
    expect(lf.lineOfOffset(8)).toBe(1);
    expect(lf.lineOfOffset(10)).toBe(1);
    expect(lf.lineOfOffset(11)).toBe(2);
    expect(lf.lineOfOffset(16)).toBe(2);
    expect(lf.lineOfOffset(999)).toBe(2);

    const trailingNl = new SourcePositionConverter('a\nb\n');
    expect(trailingNl.lineOfOffset(0)).toBe(0);
    expect(trailingNl.lineOfOffset(1)).toBe(0);
    expect(trailingNl.lineOfOffset(2)).toBe(1);
    expect(trailingNl.lineOfOffset(3)).toBe(1);
    expect(trailingNl.lineOfOffset(4)).toBe(2);
    expect(trailingNl.lineOfOffset(100)).toBe(2);

    const crlf = new SourcePositionConverter('ab\r\ncd\r\nef');
    expect(crlf.lineOfOffset(0)).toBe(0);
    expect(crlf.lineOfOffset(2)).toBe(0);
    expect(crlf.lineOfOffset(3)).toBe(0);
    expect(crlf.lineOfOffset(4)).toBe(1);
    expect(crlf.lineOfOffset(5)).toBe(1);
    expect(crlf.lineOfOffset(7)).toBe(1);
    expect(crlf.lineOfOffset(8)).toBe(2);
    expect(crlf.lineOfOffset(10)).toBe(2);
    expect(crlf.lineOfOffset(50)).toBe(2);

    const empty = new SourcePositionConverter('');
    expect(empty.lineOfOffset(-1)).toBe(0);
    expect(empty.lineOfOffset(0)).toBe(0);
    expect(empty.lineOfOffset(42)).toBe(0);
  });
});

describe('scip/documents', () => {
  it('rebases per-unit roots, handles relocated checkouts, and unions duplicate documents', () => {
    const root = fs.realpathSync(makeTmpDir());
    fs.mkdirSync(join(root, 'pkg-a', 'src'), { recursive: true });
    fs.writeFileSync(join(root, 'pkg-a', 'src', 'shared.h'), 'int f();\n');

    const idx1 = buildScipIndex([{
      relativePath: './src/shared.h',
      language: 'c',
      symbols: [{ symbol: 'scip-clang . . . f.', displayName: 'f', relationships: [{ symbol: 'scip-clang . . . base#', isReference: true }] }],
      occurrences: [{ range: [0, 4, 5], symbol: 'scip-clang . . . f.', symbolRoles: SymbolRole.Definition }],
    }], { projectRoot: pathToFileURL(join(root, 'pkg-a')).toString() });

    const idx2 = buildScipIndex([{
      relativePath: 'pkg-a/src/shared.h',
      language: 'c',
      symbols: [{ symbol: 'scip-clang . . . f.', documentation: ['int f()', 'Docs'], relationships: [{ symbol: 'scip-clang . . . base#', isImplementation: true }] }],
      occurrences: [
        { range: [0, 4, 5], enclosingRange: [0, 0, 0, 8], symbol: 'scip-clang . . . f.', symbolRoles: SymbolRole.Definition },
        { range: [0, 0, 3], symbol: 'scip-clang . . . int#', symbolRoles: 0 },
      ],
    }], { projectRoot: `/old/ci/workspace/${root.split('/').pop()}` });

    const merged = mergeScipDocumentsWithUnits([
      { index: idx1, fallbackProjectRoot: join(root, 'pkg-a'), unitId: 'c-family:pkg-a' },
      { index: idx2, fallbackProjectRoot: root },
    ], root);

    expect(merged).toHaveLength(1);
    expect(merged[0]!.unitId).toBe('c-family:pkg-a');
    expect(merged[0]!.doc.relativePath).toBe('pkg-a/src/shared.h');
    expect(merged[0]!.doc.symbols).toHaveLength(1);
    expect(merged[0]!.doc.symbols[0]!.documentation).toEqual(['int f()', 'Docs']);
    expect(merged[0]!.doc.symbols[0]!.relationships[0]!.isImplementation).toBe(true);
    expect(merged[0]!.doc.occurrences).toHaveLength(2);
  });
});

describe('scip/symbols', () => {
  it('computes deterministic IDs and parses SCIP symbol grammar across languages', () => {
    const id1 = computeSymbolId('scip-typescript npm pkg 1.0 src/`a.ts`/Foo#bar().');
    const id2 = computeSymbolId('scip-typescript npm pkg 1.0 src/`a.ts`/Foo#bar().');
    expect(id1).toBe(id2);
    expect(id1).toHaveLength(20);

    expect(extractScipPackage('scip-typescript npm react 18.0 index/useState().')).toBe('react');

    expect(inferSymbolKind('s m p v Foo#bar().', '', 0)).toBe('method');
    expect(inferSymbolKind('s m p v fn().', '', 0)).toBe('function');
    expect(inferSymbolKind('s m p v MyIface#', 'interface MyIface', 7)).toBe('interface');
    expect(inferSymbolKind('s m p v MyEnum#', 'enum MyEnum', 0)).toBe('enum');
    expect(inferSymbolKind('s m p v MyMacro!', '', 0)).toBe('macro');
    expect(inferSymbolKind('s m p v $ cfunc(deadbeef1234).', '', 0)).toBe('function');

    expect(extractParentScipSymbol('s m p v src/`a.ts`/Foo#bar().')).toBe('s m p v src/`a.ts`/Foo#');
    expect(extractParentScipSymbol('s m p v src/`a.ts`/Foo#')).toBe('s m p v src/`a.ts`/');
    expect(extractParentScipSymbol('s m p v src/`odd``name`/Foo#')).toBe('s m p v src/`odd``name`/');
    expect(extractParentScipSymbol('s m p v Foo#`back``tick`().')).toBe('s m p v Foo#');
    expect(extractSymbolName('s m p v src/`a.ts`/Foo#bar(+1).')).toBe('bar');
    expect(extractSymbolName('s m p v $ parse(39d222e79bbfb7c0).')).toBe('parse');
    expect(extractSymbolName('s m p v `back``tick`.')).toBe('back`tick');
    expect(extractSignatureFromDoc('```ts\nfunction foo(): void\n```')).toBe('function foo(): void');

    expect(extractParentTypeSymbol('s m p v Foo#bar().')).toBe('s m p v Foo#');
    expect(extractMethodDescriptor('s m p v Foo#bar().')).toBe('bar().');

    expect(classifyOccurrenceEdgeKind('s m p v f().', 0)).toBe('call');
    expect(classifyOccurrenceEdgeKind('s m p v T#', 0)).toBe('type_ref');
    expect(classifyOccurrenceEdgeKind('s m p v x.', 0)).toBe('reference');
    expect(classifyOccurrenceEdgeKind('s m p v x.', 15)).toBe('call');
    expect(classifyOccurrenceEdgeKind('s m p v x.', 19)).toBe('type_ref');
    expect(classifyOccurrenceEdgeKind('s m p v x.', 0, undefined, true)).toBe('import');

    const tsExports = collectExplicitExports('typescript', 'export { a, b as c };\nexport default d;\n');
    expect(tsExports.has('a')).toBe(true);
    expect(tsExports.has('b')).toBe(true);
    expect(tsExports.has('d')).toBe(true);

    const pyExports = collectExplicitExports('python', '__all__ = ["public_fn"]\n');
    expect(inferIsExported({ language: 'python', name: 'public_fn', kind: 'function', hasParent: false, sourceLine: 'def public_fn():', signature: null, filePath: 'a.py', explicitExports: pyExports })).toBe(true);
    expect(inferIsExported({ language: 'python', name: 'other', kind: 'function', hasParent: false, sourceLine: 'def other():', signature: null, filePath: 'a.py', explicitExports: pyExports })).toBe(false);
    expect(inferIsExported({ language: 'go', name: 'Exported', kind: 'function', hasParent: false, sourceLine: 'func Exported() {}', signature: null, filePath: 'a.go', explicitExports: new Set() })).toBe(true);
    expect(inferIsExported({ language: 'rust', name: 'pub_fn', kind: 'function', hasParent: false, sourceLine: 'pub fn pub_fn() {}', signature: null, filePath: 'a.rs', explicitExports: new Set() })).toBe(true);
    expect(inferIsExported({ language: 'java', name: 'run', kind: 'method', hasParent: true, sourceLine: 'public void run() {}', signature: null, filePath: 'A.java', explicitExports: new Set() })).toBe(true);
    expect(inferIsExported({ language: 'java', name: 'priv', kind: 'method', hasParent: true, sourceLine: 'private void priv() {}', signature: null, filePath: 'A.java', explicitExports: new Set() })).toBe(false);
    expect(inferIsExported({ language: 'kotlin', name: 'pubKt', kind: 'function', hasParent: false, sourceLine: 'fun pubKt() {}', signature: null, filePath: 'A.kt', explicitExports: new Set() })).toBe(true);
    expect(inferIsExported({ language: 'zig', name: 'pubZig', kind: 'function', hasParent: false, sourceLine: 'pub fn pubZig() void {}', signature: null, filePath: 'a.zig', explicitExports: new Set() })).toBe(true);
    expect(inferIsExported({ language: 'ruby', name: 'pub_rb', kind: 'function', hasParent: false, sourceLine: 'def pub_rb; end', signature: null, filePath: 'a.rb', explicitExports: new Set() })).toBe(true);
    expect(inferIsExported({ language: 'c', name: 'api', kind: 'function', hasParent: false, sourceLine: 'int api();', signature: null, filePath: 'a.h', explicitExports: new Set() })).toBe(true);
    expect(inferIsExported({ language: 'cpp', name: 'inl_helper', kind: 'function', hasParent: false, sourceLine: 'static inline int inl_helper() { return 1; }', signature: null, filePath: 'a.inl', explicitExports: new Set() })).toBe(true);
    expect(inferIsExported({ language: 'cpp', name: 'ipp_helper', kind: 'function', hasParent: false, sourceLine: 'static inline int ipp_helper() { return 2; }', signature: null, filePath: 'a.ipp', explicitExports: new Set() })).toBe(true);
    expect(inferIsExported({ language: 'c', name: 'helper', kind: 'function', hasParent: false, sourceLine: 'static int helper() {}', signature: null, filePath: 'a.c', explicitExports: new Set() })).toBe(false);
    expect(inferIsExported({ language: 'typescript', name: 'x', kind: 'parameter', hasParent: true, sourceLine: '', signature: null, filePath: 'a.ts', explicitExports: new Set() })).toBe(false);

    expect(extractParentScipSymbol('local 0')).toBeNull();
    expect(extractParentScipSymbol('short')).toBeNull();
    expect(extractParentScipSymbol('s m p v foo.')).toBeNull();
    expect(extractParentScipSymbol('s m p v unknown')).toBeNull();
    expect(inferSymbolKind('s m p v x/', '', 0)).toBe('module');
    expect(inferSymbolKind('s m p v x:', '', 0)).toBe('property');
    expect(inferSymbolKind('s m p v (p)', '', 0)).toBe('parameter');
    expect(inferSymbolKind('s m p v Foo#[T]', '', 0)).toBe('parameter');
    expect(inferSymbolKind('s m p v x.', 'const x', 0)).toBe('constant');
    expect(inferSymbolKind('s m p v x.', '(property) x', 0)).toBe('property');
    expect(inferSymbolKind('s m p v x.', '(enum member) x', 0)).toBe('enum_member');
    expect(inferSymbolKind('s m p v S#', 'struct S', 0)).toBe('struct');
    expect(inferSymbolKind('s m p v T#', 'type T', 0)).toBe('type_alias');
    expect(inferSymbolKind('s m p v C#constructor().', 'constructor()', 0)).toBe('constructor');
    expect(inferSymbolKind('s m p v plain', '', 0)).toBe('variable');
  });
});

describe('scip/spans', () => {
  it('finds narrowest enclosing symbol via sweep-line index', () => {
    const idx = new SymbolSpanIndex([
      { id: 'cls', startLine: 1, endLine: 20 },
      { id: 'm1', startLine: 3, endLine: 8 },
      { id: 'inner', startLine: 5, endLine: 6 },
      { id: 'm2', startLine: 10, endLine: 15 },
    ]);
    expect(idx.find(1)).toBe('cls');
    expect(idx.find(4)).toBe('m1');
    expect(idx.find(5)).toBe('inner');
    expect(idx.find(9)).toBe('cls');
    expect(idx.find(12)).toBe('m2');
    expect(idx.find(25)).toBeNull();
  });

  it('recovers brace-delimited body spans and C macros when enclosingRange is omitted', () => {
    const cSource = [
      'int proto(int x);',
      'int add(int a, int b) {',
      '  // comment with } brace',
      '  const char *s = "{";',
      '  return a + b;',
      '}',
      '#define SUM(a, b) \\',
      '  ((a) + (b))',
    ].join('\n');
    expect(recoverBraceSpan(cSource, 'c', 'function', 0, 4)).toBeNull();
    expect(recoverBraceSpan(cSource, 'c', 'function', 1, 4)).toEqual({
      startLine: 1,
      endLine: 5,
      endCharacter: 1,
    });
    expect(recoverBraceSpan(cSource, 'c', 'macro', 6, 8)).toEqual({
      startLine: 6,
      endLine: 7,
      endCharacter: 13,
    });

    const goSource = 'func run() {\n  s := `}`\n  _ = s\n}\n';
    expect(recoverBraceSpan(goSource, 'go', 'function', 0, 5)).toEqual({
      startLine: 0,
      endLine: 3,
      endCharacter: 1,
    });

    const rustSource = [
      "pub fn borrow<'a>(input: &'a str) -> &'a str {",
      "  let ch = '}';",
      "  let esc = '\\'';",
      '  let _ = (ch, esc);',
      '  input',
      '}',
    ].join('\n');
    expect(recoverBraceSpan(rustSource, 'rust', 'function', 0, 7)).toEqual({
      startLine: 0,
      endLine: 5,
      endCharacter: 1,
    });

    const tsSource = [
      'export function render(x: number) {',
      '  const msg = `brace } and ${JSON.stringify({ x })}`;',
      '  return msg;',
      '}',
      'export const arrowFn = (x: number) => {',
      '  return x + 1;',
      '};',
      'export const plainObj = {',
      '  a: 1,',
      '};',
      'export const myfunction = {',
      '  a: 1,',
      '};',
      'export const typedArrow: (x: number) => { ok: boolean } = (x) => {',
      '  return { ok: x > 0 };',
      '};',
      'export const retArrow = (x: number): { ok: boolean } => {',
      '  return { ok: x > 0 };',
      '};',
      'export const fnExpr = function (x: number) {',
      '  return x * 2;',
      '};',
    ].join('\n');
    expect(recoverBraceSpan(tsSource, 'typescript', 'function', 0, 16)).toEqual({
      startLine: 0,
      endLine: 3,
      endCharacter: 1,
    });
    expect(recoverBraceSpan(tsSource, 'typescript', 'constant', 4, 13)).toEqual({
      startLine: 4,
      endLine: 6,
      endCharacter: 1,
    });
    expect(recoverBraceSpan(tsSource, 'typescript', 'constant', 7, 13)).toBeNull();
    expect(recoverBraceSpan(tsSource, 'typescript', 'constant', 10, 13)).toBeNull();
    expect(recoverBraceSpan(tsSource, 'typescript', 'constant', 13, 13)).toEqual({
      startLine: 13,
      endLine: 15,
      endCharacter: 1,
    });
    expect(recoverBraceSpan(tsSource, 'typescript', 'constant', 16, 13)).toEqual({
      startLine: 16,
      endLine: 18,
      endCharacter: 1,
    });
    expect(recoverBraceSpan(tsSource, 'typescript', 'constant', 19, 13)).toEqual({
      startLine: 19,
      endLine: 21,
      endCharacter: 1,
    });

    const pySource = [
      'def compute(',
      '    x: int,',
      '    sep: str = "#:",',
      ') -> str:',
      '    # comment inside body',
      '    sql = """',
      'SELECT *',
      'FROM users',
      '"""',
      '    return f"{x}{sep}{sql}"',
      '',
      'def next_fn():',
      '    return 0',
    ].join('\n');
    expect(recoverBraceSpan(pySource, 'python', 'function', 0, 4)).toEqual({
      startLine: 0,
      endLine: 9,
      endCharacter: 27,
    });
    expect(recoverBraceSpan(pySource, 'python', 'variable', 0, 4)).toBeNull();

    const rubySource = [
      'class Auth',
      '  def self.verify(token)',
      '    return false if token.nil?',
      '    items.each do |i|',
      '      puts i',
      '    end',
      '    validate(token)',
      '  end',
      '  def self.endless(x) = x + 1',
      'end',
    ].join('\n');
    expect(recoverBraceSpan(rubySource, 'ruby', 'class', 0, 6)).toEqual({
      startLine: 0,
      endLine: 9,
      endCharacter: 3,
    });
    expect(recoverBraceSpan(rubySource, 'ruby', 'method', 1, 11)).toEqual({
      startLine: 1,
      endLine: 7,
      endCharacter: 5,
    });
    expect(recoverBraceSpan(rubySource, 'ruby', 'method', 8, 11)).toBeNull();

    const phpSource = [
      '<?php',
      'class Auth {',
      '  public static function verify(string $token): bool {',
      '    return strlen($token) > 0;',
      '  }',
      '}',
    ].join('\n');
    expect(recoverBraceSpan(phpSource, 'php', 'method', 2, 25)).toEqual({
      startLine: 2,
      endLine: 4,
      endCharacter: 3,
    });

    const kotlinSource = [
      'class Auth {',
      '  fun verify(token: String): Boolean {',
      '    return token.isNotEmpty()',
      '  }',
      '}',
    ].join('\n');
    expect(recoverBraceSpan(kotlinSource, 'kotlin', 'method', 1, 6)).toEqual({
      startLine: 1,
      endLine: 3,
      endCharacter: 3,
    });

    const scalaSource = [
      'object Auth {',
      '  def verify(token: String): Boolean = {',
      '    token.nonEmpty',
      '  }',
      '}',
    ].join('\n');
    expect(recoverBraceSpan(scalaSource, 'scala', 'method', 1, 6)).toEqual({
      startLine: 1,
      endLine: 3,
      endCharacter: 3,
    });

    const dartSource = [
      'class Auth {',
      '  bool verify(String token) {',
      '    return token.isNotEmpty;',
      '  }',
      '}',
    ].join('\n');
    expect(recoverBraceSpan(dartSource, 'dart', 'method', 1, 7)).toEqual({
      startLine: 1,
      endLine: 3,
      endCharacter: 3,
    });

    const swiftSource = [
      'struct Auth {',
      '  func verify(token: String) -> Bool {',
      '    return !token.isEmpty',
      '  }',
      '}',
    ].join('\n');
    expect(recoverBraceSpan(swiftSource, 'swift', 'method', 1, 7)).toEqual({
      startLine: 1,
      endLine: 3,
      endCharacter: 3,
    });

    const zigSource = [
      'pub fn verify(token: []const u8) bool {',
      '  return token.len > 0;',
      '}',
    ].join('\n');
    expect(recoverBraceSpan(zigSource, 'zig', 'function', 0, 7)).toEqual({
      startLine: 0,
      endLine: 2,
      endCharacter: 1,
    });

    const objcSource = [
      '@implementation Auth',
      '- (BOOL)verify:(NSString *)token {',
      '  return token.length > 0;',
      '}',
      '@end',
    ].join('\n');
    expect(recoverBraceSpan(objcSource, 'objc', 'method', 1, 8)).toEqual({
      startLine: 1,
      endLine: 3,
      endCharacter: 1,
    });
    // Objective-C @interface/@implementation classes end at @end, not `{}` — must not steal method braces
    expect(recoverBraceSpan(objcSource, 'objc', 'class', 0, 16)).toBeNull();
    expect(recoverBraceSpan('@interface Auth : NSObject\n- (void)hi;\n@end\n', 'objc', 'interface', 0, 11)).toBeNull();

    // Kotlin & Scala single-expression `=` functions must NOT scan forward into the next function's `{}`
    const kotlinExprSource = [
      'fun verify(token: String): Boolean = token.isNotEmpty()',
      'fun nextFn(): Int {',
      '  return 1',
      '}',
    ].join('\n');
    expect(recoverBraceSpan(kotlinExprSource, 'kotlin', 'function', 0, 4)).toBeNull();
    expect(recoverBraceSpan(kotlinExprSource, 'kotlin', 'function', 1, 4)).toEqual({
      startLine: 1,
      endLine: 3,
      endCharacter: 1,
    });

    const scalaExprSource = [
      'object Auth {',
      '  def verify(token: String): Boolean = token.nonEmpty',
      '  def other(): Int = {',
      '    42',
      '  }',
      '}',
    ].join('\n');
    expect(recoverBraceSpan(scalaExprSource, 'scala', 'method', 1, 6)).toBeNull();
    expect(recoverBraceSpan(scalaExprSource, 'scala', 'method', 2, 6)).toEqual({
      startLine: 2,
      endLine: 4,
      endCharacter: 3,
    });

    // Triple-quoted strings and nested block comments containing `}` must not prematurely close spans
    const kotlinTripleQuote = [
      'fun template(): String {',
      '  val raw = """',
      '    not a closing brace: }}}',
      '  """',
      '  /* outer /* nested } */ still comment */',
      '  return raw',
      '}',
    ].join('\n');
    expect(recoverBraceSpan(kotlinTripleQuote, 'kotlin', 'function', 0, 4)).toEqual({
      startLine: 0,
      endLine: 6,
      endCharacter: 1,
    });

    const dartTripleSingle = [
      'String tpl() {',
      "  final s = '''",
      '    } fake close',
      "  ''';",
      '  return s;',
      '}',
    ].join('\n');
    expect(recoverBraceSpan(dartTripleSingle, 'dart', 'function', 0, 7)).toEqual({
      startLine: 0,
      endLine: 5,
      endCharacter: 1,
    });

    const zigMultilineStr = [
      'pub fn tpl() []const u8 {',
      '  return',
      '    \\\\ } fake close',
      '    \\\\ second line',
      '  ;',
      '}',
    ].join('\n');
    expect(recoverBraceSpan(zigMultilineStr, 'zig', 'function', 0, 7)).toEqual({
      startLine: 0,
      endLine: 5,
      endCharacter: 1,
    });
  });

  it('rebases cross-OS POSIX and Windows file:// projectRoots into workspace subdirectories', () => {
    const base = makeTmpDir();
    const repo = join(base, 'polyglot-demo');
    fs.mkdirSync(join(repo, 'ts', 'src'), { recursive: true });
    fs.mkdirSync(join(repo, 'go'), { recursive: true });
    fs.writeFileSync(join(repo, 'ts', 'src', 'client.ts'), 'export const x = 1;\n');
    fs.writeFileSync(join(repo, 'go', 'server.go'), 'package p\n');
    const canonicalRoot = fs.realpathSync(repo);

    const posixIndex = buildScipIndex(
      [{ relativePath: 'src/client.ts', language: 'typescript' }],
      { projectRoot: 'file:///private/var/folders/xx/polyglot-demo/ts' },
    );
    const windowsIndex = buildScipIndex(
      [{ relativePath: 'server.go', language: 'go' }],
      { projectRoot: 'file:///D:/a/Lore/tests/fixtures/golden/polyglot-demo/go' },
    );

    const merged = mergeScipDocumentsWithUnits(
      [
        { index: posixIndex, fallbackProjectRoot: canonicalRoot },
        { index: windowsIndex, fallbackProjectRoot: canonicalRoot },
      ],
      canonicalRoot,
    );
    expect(merged.map((m) => m.doc.relativePath)).toEqual(['go/server.go', 'ts/src/client.ts']);
  });

  it('classifies scip-python (module) term symbols as module instead of property', () => {
    expect(inferSymbolKind('scip-python python pkg 0.1.0 app/__init__:', '(module) app', 0)).toBe('module');
    expect(inferSymbolKind('scip-python python pkg 0.1.0 app/field:', 'int', 0)).toBe('property');
  });

  it('produces identical results with and without a shared SourcePositionConverter', () => {
    const cSource = [
      'int add(int a, int b) {',
      '  return a + b;',
      '}',
      '#define SUM(a, b) \\',
      '  ((a) + (b))',
    ].join('\n');
    const cPos = new SourcePositionConverter(cSource);
    const cFn = recoverBraceSpan(cSource, 'c', 'function', 0, 4);
    expect(cFn).toEqual({ startLine: 0, endLine: 2, endCharacter: 1 });
    expect(recoverBraceSpan(cSource, 'c', 'function', 0, 4, cPos)).toEqual(cFn);
    const cMacro = recoverBraceSpan(cSource, 'c', 'macro', 3, 8);
    expect(cMacro).toEqual({ startLine: 3, endLine: 4, endCharacter: 13 });
    expect(recoverBraceSpan(cSource, 'c', 'macro', 3, 8, cPos)).toEqual(cMacro);

    const tsSource = [
      'export const inc = (x: number) => {',
      '  return x + 1;',
      '};',
      'export function dbl(x: number) {',
      '  return x * 2;',
      '}',
    ].join('\n');
    const tsPos = new SourcePositionConverter(tsSource);
    const tsArrow = recoverBraceSpan(tsSource, 'typescript', 'constant', 0, 13);
    expect(tsArrow).toEqual({ startLine: 0, endLine: 2, endCharacter: 1 });
    expect(recoverBraceSpan(tsSource, 'typescript', 'constant', 0, 13, tsPos)).toEqual(tsArrow);
    const tsFn = recoverBraceSpan(tsSource, 'typescript', 'function', 3, 16);
    expect(tsFn).toEqual({ startLine: 3, endLine: 5, endCharacter: 1 });
    expect(recoverBraceSpan(tsSource, 'typescript', 'function', 3, 16, tsPos)).toEqual(tsFn);

    const pySource = [
      'def helper(x):',
      '    return x + 1',
      '',
      'class Box:',
      '    def get(self):',
      '        return 1',
    ].join('\n');
    const pyPos = new SourcePositionConverter(pySource);
    const pyFn = recoverBraceSpan(pySource, 'python', 'function', 0, 4);
    expect(pyFn).toEqual({ startLine: 0, endLine: 1, endCharacter: 16 });
    expect(recoverBraceSpan(pySource, 'python', 'function', 0, 4, pyPos)).toEqual(pyFn);
    const pyCls = recoverBraceSpan(pySource, 'python', 'class', 3, 6);
    expect(pyCls).toEqual({ startLine: 3, endLine: 5, endCharacter: 16 });
    expect(recoverBraceSpan(pySource, 'python', 'class', 3, 6, pyPos)).toEqual(pyCls);

    const rubySource = [
      'class Greeter',
      '  def hi(name)',
      '    puts name',
      '  end',
      'end',
    ].join('\n');
    const rbPos = new SourcePositionConverter(rubySource);
    const rbCls = recoverBraceSpan(rubySource, 'ruby', 'class', 0, 6);
    expect(rbCls).toEqual({ startLine: 0, endLine: 4, endCharacter: 3 });
    expect(recoverBraceSpan(rubySource, 'ruby', 'class', 0, 6, rbPos)).toEqual(rbCls);
    const rbMethod = recoverBraceSpan(rubySource, 'ruby', 'method', 1, 6);
    expect(rbMethod).toEqual({ startLine: 1, endLine: 3, endCharacter: 5 });
    expect(recoverBraceSpan(rubySource, 'ruby', 'method', 1, 6, rbPos)).toEqual(rbMethod);
  });

  it('infers Ada and Erlang export visibility, File symbol kind, and recovers Ada block/record spans', () => {
    // SCIP File kind (16) maps to module so .hrl headers resolve as file imports
    expect(inferSymbolKind('scip-erlang hex app 1.0 headers/`auth.hrl`:', '', 16)).toBe('module');

    // Erlang explicit export parsing (-export, -export_type, comments, quoted atoms, arity precision)
    const erlSource = [
      '-module(demo).',
      '% -export([commented_out/1]).',
      '-export([verify/2, \'weird-fn\'/1]).',
      '-export_type([token/0]).',
      'verify(A, B) -> {A, B}.',
      'verify(A) -> A.',
    ].join('\n');
    const erlExports = collectExplicitExports('erlang', erlSource);
    expect(erlExports.has('verify/2')).toBe(true);
    expect(erlExports.has('weird-fn/1')).toBe(true);
    expect(erlExports.has('type:token/0')).toBe(true);
    expect(erlExports.has('commented_out/1')).toBe(false);

    expect(inferIsExported({
      language: 'erlang',
      name: 'verify',
      kind: 'function',
      hasParent: false,
      sourceLine: 'verify(A, B) -> {A, B}.',
      signature: null,
      filePath: 'src/demo.erl',
      explicitExports: erlExports,
      scipId: 'scip-erlang hex app 1.0 demo/verify(2).',
    })).toBe(true);
    expect(inferIsExported({
      language: 'erlang',
      name: 'verify',
      kind: 'function',
      hasParent: false,
      sourceLine: 'verify(A) -> A.',
      signature: null,
      filePath: 'src/demo.erl',
      explicitExports: erlExports,
      scipId: 'scip-erlang hex app 1.0 demo/verify(1).',
    })).toBe(false);
    expect(inferIsExported({
      language: 'erlang',
      name: 'token',
      kind: 'type_alias',
      hasParent: false,
      sourceLine: '-type token() :: binary().',
      signature: null,
      filePath: 'src/demo.erl',
      explicitExports: erlExports,
      scipId: 'scip-erlang hex app 1.0 demo/types/`token/0`#',
    })).toBe(true);
    expect(inferIsExported({
      language: 'erlang',
      name: 'handle_call',
      kind: 'method',
      hasParent: false,
      sourceLine: '-callback handle_call(term()) -> ok.',
      signature: null,
      filePath: 'src/demo.erl',
      explicitExports: erlExports,
    })).toBe(true);
    expect(inferIsExported({
      language: 'erlang',
      name: 'MIN_LEN',
      kind: 'macro',
      hasParent: false,
      sourceLine: '-define(MIN_LEN, 4).',
      signature: null,
      filePath: 'include/demo.hrl',
      explicitExports: new Set(),
    })).toBe(true);
    expect(inferIsExported({
      language: 'erlang',
      name: 'LOCAL_MACRO',
      kind: 'macro',
      hasParent: false,
      sourceLine: '-define(LOCAL_MACRO, 1).',
      signature: null,
      filePath: 'src/demo.erl',
      explicitExports: erlExports,
    })).toBe(false);

    // Ada private section detection & visibility
    const adaSpec = [
      'package Auth is',
      '   type Public_Rec is record',
      '      X : Integer;',
      '   end record;',
      '   type Opaque is private;',
      '   function Verify (S : String) return Boolean;',
      'private -- internal details',
      '   Secret : constant Integer := 1;',
      'end Auth;',
    ].join('\n');
    expect(findAdaPrivateSectionLine(adaSpec)).toBe(6);

    expect(inferIsExported({
      language: 'ada',
      name: 'Verify',
      kind: 'function',
      hasParent: false,
      sourceLine: 'function Verify (S : String) return Boolean is',
      signature: null,
      filePath: 'src/auth.adb',
      explicitExports: new Set(),
      scipId: 'scip-ada alire p 1.0 Auth/Verify().',
      declaredInSpec: true,
    })).toBe(true);
    expect(inferIsExported({
      language: 'ada',
      name: 'Helper',
      kind: 'function',
      hasParent: false,
      sourceLine: 'function Helper return Boolean is',
      signature: null,
      filePath: 'src/auth.adb',
      explicitExports: new Set(),
      scipId: 'scip-ada alire p 1.0 Auth/Helper().',
    })).toBe(false);
    expect(inferIsExported({
      language: 'ada',
      name: 'Main',
      kind: 'function',
      hasParent: false,
      sourceLine: 'procedure Main is',
      signature: null,
      filePath: 'src/main.adb',
      explicitExports: new Set(),
      scipId: 'scip-ada alire p 1.0 Main().',
    })).toBe(true);
    expect(inferIsExported({
      language: 'ada',
      name: 'Secret',
      kind: 'constant',
      hasParent: false,
      sourceLine: 'Secret : constant Integer := 1;',
      signature: null,
      filePath: 'src/auth.ads',
      explicitExports: new Set(),
      declaredInSpec: false,
    })).toBe(false);

    // Ada span recovery: subprogram body with nested subprogram, declare block, if/loop/case, strings & char/tick literals, expression function, record
    const adaBody = [
      'package body Auth is',
      '   type Config is record',
      '      Min : Positive;',
      '   end record;',
      '   function Quick (X : Integer) return Integer is',
      '     (X + 1);',
      '   function Verify (Token : String) return Boolean is',
      '      function Inner (C : Character) return Boolean is',
      '      begin',
      "         return C /= ''''; -- end comment",
      '      end Inner;',
      '   begin',
      '      declare',
      '         Len : constant Natural := Token\'Length;',
      '      begin',
      '         if Len > 0 then',
      '            for I in Token\'Range loop',
      '               if Inner (Token (I)) then',
      '                  return True;',
      '               end if;',
      '            end loop;',
      '         end if;',
      '      end;',
      '      return False;',
      '   end Verify;',
      'end Auth;',
    ].join('\n');
    expect(recoverBraceSpan(adaBody, 'ada', 'struct', 1, 8)).toEqual({
      startLine: 1,
      endLine: 3,
      endCharacter: 14,
    });
    expect(recoverBraceSpan(adaBody, 'ada', 'function', 4, 12)).toEqual({
      startLine: 4,
      endLine: 5,
      endCharacter: 13,
    });
    expect(recoverBraceSpan(adaBody, 'ada', 'function', 6, 12)).toEqual({
      startLine: 6,
      endLine: 24,
      endCharacter: 14,
    });
  });
});
