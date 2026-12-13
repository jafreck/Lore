import { describe, expect, it } from 'vitest';
import { CSourceSpanResolver } from '../../src/indexer/stages/scip-helpers/source-spans.js';
import { PositionEncoding } from '../../src/scip/scip_pb.js';

describe('CSourceSpanResolver', () => {
  it('recovers bounded declaration spans from compiler-identified C function names', () => {
    const resolver = new CSourceSpanResolver('const char *helper(\n  int value, void (*callback)(int)\n);\n');
    expect(resolver.findFunctionDeclarationSpan(0, 12)).toEqual({ startLine: 0, endLine: 2, endCharacter: 2 });
    const limited = new CSourceSpanResolver('int helper(int value);', undefined, { maxCharacters: 10 });
    expect(limited.findFunctionDeclarationSpan(0, 4)).toBeNull();
  });

  it.each([
    'helper();', 'return helper();', 'int value = helper();', 'object.helper();',
    'sizeof helper();', 'do helper();',
    'int helper(void) { return 1; }', 'MACRO(helper());', '#define RUN helper();',
  ])('does not treat a call or body as a declaration: %s', (source) => {
    expect(new CSourceSpanResolver(source).findFunctionDeclarationSpan(0, source.indexOf('helper'))).toBeNull();
  });

  it('recovers a multiline C function body when SCIP omits enclosingRange', () => {
    const source = [
      'int helper(void);',
      '',
      'int run(int value)',
      '{',
      '  if (value) {',
      '    return helper();',
      '  }',
      '  return 0;',
      '}',
    ].join('\n');

    const resolver = new CSourceSpanResolver(source);
    expect(resolver.findBraceDelimitedSpan(2, 4)).toEqual({ startLine: 2, endLine: 8, endCharacter: 1 });
  });

  it('does not treat a function prototype as a body', () => {
    const resolver = new CSourceSpanResolver('int helper(const char *value);\n');
    expect(resolver.findBraceDelimitedSpan(0, 4)).toBeNull();
  });

  it('ignores braces and semicolons in comments, strings, and macros', () => {
    const source = [
      '#define OPEN_BRACE {',
      'int run(void) {',
      '  const char *text = "};";',
      '  /* } ; { */',
      '  return 1;',
      '}',
    ].join('\n');

    const resolver = new CSourceSpanResolver(source);
    expect(resolver.findBraceDelimitedSpan(1, 4)).toEqual({ startLine: 1, endLine: 5, endCharacter: 1 });
  });

  it('keeps offsets aligned after non-BMP characters', () => {
    const source = [
      '// Unicode comment: 🚀',
      'int run(void) {',
      '  return 1;',
      '}',
    ].join('\n');
    const resolver = new CSourceSpanResolver(source);
    expect(resolver.findBraceDelimitedSpan(1, 4)).toEqual({ startLine: 1, endLine: 3, endCharacter: 1 });
  });

  it('converts a UTF-8 definition column on a line containing Unicode', () => {
    const prefix = '/* é🚀🚀 */ ';
    const source = `${prefix}int run(void) {\n  return 1;\n}`;
    const resolver = new CSourceSpanResolver(
      source,
      PositionEncoding.UTF8CodeUnitOffsetFromLineStart,
    );
    expect(resolver.findBraceDelimitedSpan(0, Buffer.byteLength(prefix, 'utf8') + 4))
      .toEqual({ startLine: 0, endLine: 2, endCharacter: 1 });
  });

  it('ignores quotes and braces inside C++ raw strings', () => {
    const source = [
      'int run() {',
      '  const char *value = R"tag(raw "};{" content)tag";',
      '  return 1;',
      '}',
    ].join('\n');
    const resolver = new CSourceSpanResolver(source);
    expect(resolver.findBraceDelimitedSpan(0, 4)).toEqual({ startLine: 0, endLine: 3, endCharacter: 1 });
  });

  it('does not mistake C++ digit separators for character literals', () => {
    const source = [
      "int run(int value = 1'000) {",
      '  return value;',
      '}',
    ].join('\n');
    const resolver = new CSourceSpanResolver(source);
    expect(resolver.findBraceDelimitedSpan(0, 4)).toEqual({ startLine: 0, endLine: 2, endCharacter: 1 });
  });

  it('skips braced and parenthesized constructor initializers', () => {
    const source = [
      'Widget::Widget()',
      '  : value_{1},',
      '    callback_([] { return 2; })',
      '{',
      '  consume(value_);',
      '}',
    ].join('\n');
    const resolver = new CSourceSpanResolver(source);
    expect(resolver.findBraceDelimitedSpan(0, 8, 'constructor'))
      .toEqual({ startLine: 0, endLine: 5, endCharacter: 1 });
  });

  it('ignores directives and backslash-continued line comments in signatures', () => {
    const source = [
      'int run( // fake }; \\',
      '  still part of the comment {;',
      '#if ENABLE_VALUE',
      '  int value',
      '#endif',
      ') {',
      '  return 1;',
      '}',
    ].join('\n');
    const resolver = new CSourceSpanResolver(source);
    expect(resolver.findBraceDelimitedSpan(0, 4)).toEqual({ startLine: 0, endLine: 7, endCharacter: 1 });
  });

  it('stops recovery at configured scan bounds', () => {
    const source = `int run(void)${' '.repeat(100)}{ return 1; }`;
    const resolver = new CSourceSpanResolver(
      source,
      PositionEncoding.UTF8CodeUnitOffsetFromLineStart,
      { maxCharacters: 32 },
    );
    expect(resolver.findBraceDelimitedSpan(0, 4)).toBeNull();
  });

  it('recovers the full span of a backslash-continued macro', () => {
    const source = [
      '#define CHECK(value) \\',
      '  do { \\',
      '    consume(value); \\',
      '  } while (0)',
    ].join('\n');

    const resolver = new CSourceSpanResolver(source);
    expect(resolver.findMacroSpan(0)).toEqual({ startLine: 0, endLine: 3, endCharacter: 13 });
  });

  it('recovers Go function, method, and struct spans while ignoring raw backtick strings and interface declarations', () => {
    const source = [
      'package demo',
      '',
      'type Reader interface {',
      '\tRead(p []byte) (int, error)',
      '\tClose() error',
      '}',
      '',
      'type Config struct {',
      '\tEndpoint string',
      '}',
      '',
      'func (c *Config) Render(',
      '\tname string,',
      ') struct{ ok bool } {',
      '\ttmpl := `raw } brace { literal`',
      '\t_ = tmpl',
      '\treturn struct{ ok bool }{ok: true}',
      '}',
    ].join('\n');

    const resolver = new CSourceSpanResolver(
      source,
      PositionEncoding.UTF8CodeUnitOffsetFromLineStart,
      {},
      'go',
    );
    // Interface methods have no body and must not swallow subsequent blocks
    expect(resolver.findBraceDelimitedSpan(3, 1, 'method')).toBeNull();
    expect(resolver.findBraceDelimitedSpan(4, 1, 'method')).toBeNull();
    // Struct / interface type_alias definitions recover their block
    expect(resolver.findBraceDelimitedSpan(2, 5, 'type_alias')).toEqual({ startLine: 2, endLine: 5, endCharacter: 1 });
    expect(resolver.findBraceDelimitedSpan(7, 5, 'type_alias')).toEqual({ startLine: 7, endLine: 9, endCharacter: 1 });
    // Multiline method with inline struct{} return type and raw backtick string with braces
    expect(resolver.findBraceDelimitedSpan(11, 17, 'method')).toEqual({ startLine: 11, endLine: 17, endCharacter: 1 });
  });

  it('handles Go constructor-classified callables, continuation comments, multiline block-comment ASI, and Unicode type names', () => {
    // 1. Go function classified as `constructor` with inline struct{} return type
    const ctorSrc = [
      'func NewConstructor() struct{ ok bool } {',
      '\treturn struct{ ok bool }{ok: true}',
      '}',
    ].join('\n');
    expect(new CSourceSpanResolver(ctorSrc, PositionEncoding.UTF8CodeUnitOffsetFromLineStart, {}, 'go')
      .findBraceDelimitedSpan(0, 5, 'constructor')).toEqual({ startLine: 0, endLine: 2, endCharacter: 1 });

    // 2. Line comments after Go continuation tokens (`=`, `*`) must not abort recovery
    const aliasCommentSrc = [
      'type Config = // alias comment',
      '\tstruct {',
      '\t\tEndpoint string',
      '\t}',
    ].join('\n');
    expect(new CSourceSpanResolver(aliasCommentSrc, PositionEncoding.UTF8CodeUnitOffsetFromLineStart, {}, 'go')
      .findBraceDelimitedSpan(0, 5, 'type_alias')).toEqual({ startLine: 0, endLine: 3, endCharacter: 2 });

    const ptrCommentSrc = [
      'func Build() * // ptr return',
      '\tConfig {',
      '\treturn nil',
      '}',
    ].join('\n');
    expect(new CSourceSpanResolver(ptrCommentSrc, PositionEncoding.UTF8CodeUnitOffsetFromLineStart, {}, 'go')
      .findBraceDelimitedSpan(0, 5, 'function')).toEqual({ startLine: 0, endLine: 3, endCharacter: 1 });

    // 3. Multiline block comment triggers ASI in Go so non-brace alias does not swallow next type
    const blockAsiSrc = [
      'type MyInt int /* line 1',
      'line 2 */ type Config struct {',
      '\tA int',
      '}',
    ].join('\n');
    expect(new CSourceSpanResolver(blockAsiSrc, PositionEncoding.UTF8CodeUnitOffsetFromLineStart, {}, 'go')
      .findBraceDelimitedSpan(0, 5, 'type_alias')).toBeNull();

    // 4. Unicode identifier ending in `struct` must not be mistaken for inline `struct{...}`
    const unicodeSrc = [
      'func Make() αstruct {',
      '\treturn αstruct{}',
      '}',
    ].join('\n');
    expect(new CSourceSpanResolver(unicodeSrc, PositionEncoding.UTF8CodeUnitOffsetFromLineStart, {}, 'go')
      .findBraceDelimitedSpan(0, 5, 'function')).toEqual({ startLine: 0, endLine: 2, endCharacter: 1 });
  });
});
