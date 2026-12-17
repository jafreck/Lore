import { describe, it, expect } from 'vitest';
import {
  DEFAULT_LSP_SERVER_REGISTRY,
  SUPPORTED_LANGUAGES,
  getDefaultLspServerRegistry,
  mergeLspServerRegistry,
  resolveLspServerRegistry,
  resolveExecutableOnPath,
} from '../../src/lsp/registry.js';
import { SUPPORTED_CODE_LANGUAGES } from '../../src/languages/registry.js';

describe('DEFAULT_LSP_SERVER_REGISTRY', () => {
  it('has entries for all canonical code languages including dart', () => {
    expect([...SUPPORTED_LANGUAGES]).toEqual([...SUPPORTED_CODE_LANGUAGES]);
    for (const language of SUPPORTED_CODE_LANGUAGES) {
      expect(DEFAULT_LSP_SERVER_REGISTRY).toHaveProperty(language);
    }
    expect(DEFAULT_LSP_SERVER_REGISTRY.dart).toEqual({
      command: 'dart',
      args: ['language-server', '--protocol=lsp'],
    });
  });

  it('each entry has command and args', () => {
    for (const [, cfg] of Object.entries(DEFAULT_LSP_SERVER_REGISTRY)) {
      expect(cfg).toHaveProperty('command');
      expect(cfg).toHaveProperty('args');
      expect(typeof cfg.command).toBe('string');
      expect(Array.isArray(cfg.args)).toBe(true);
    }
  });
});

describe('getDefaultLspServerRegistry', () => {
  it('returns a clone, not the original', () => {
    const clone = getDefaultLspServerRegistry();
    expect(clone).toEqual(DEFAULT_LSP_SERVER_REGISTRY);
    clone.typescript!.command = 'mutated';
    expect(DEFAULT_LSP_SERVER_REGISTRY.typescript?.command).not.toBe('mutated');
  });
});

describe('mergeLspServerRegistry', () => {
  it('returns defaults when no overrides', () => {
    const merged = mergeLspServerRegistry();
    expect(merged).toEqual(DEFAULT_LSP_SERVER_REGISTRY);
  });

  it('overrides command for a language', () => {
    const merged = mergeLspServerRegistry({
      typescript: { command: 'my-custom-ts' },
    });
    expect(merged.typescript?.command).toBe('my-custom-ts');
    // args should remain from default
    expect(merged.typescript?.args).toEqual(DEFAULT_LSP_SERVER_REGISTRY.typescript?.args);
  });

  it('overrides args for a language', () => {
    const merged = mergeLspServerRegistry({
      python: { args: ['--custom-flag'] },
    });
    expect(merged.python?.args).toEqual(['--custom-flag']);
    expect(merged.python?.command).toBe(DEFAULT_LSP_SERVER_REGISTRY.python?.command);
  });

  it('overrides and clones cwd for a language', () => {
    const merged = mergeLspServerRegistry({
      typescript: { cwd: 'tools/lsp' },
    });
    expect(merged.typescript?.cwd).toBe('tools/lsp');
    const clone = getDefaultLspServerRegistry();
    expect(clone.typescript?.cwd).toBeUndefined();
  });

  it('throws for unsupported language', () => {
    expect(() => mergeLspServerRegistry({ foobar: { command: 'x' } })).toThrow(
      'Unsupported LSP language override',
    );
  });

  it('skips null/undefined overrides', () => {
    const merged = mergeLspServerRegistry({ typescript: undefined });
    expect(merged.typescript).toEqual(DEFAULT_LSP_SERVER_REGISTRY.typescript);
  });
});

describe('resolveExecutableOnPath', () => {
  it('returns null for empty command', () => {
    expect(resolveExecutableOnPath('', {})).toBeNull();
    expect(resolveExecutableOnPath('   ', {})).toBeNull();
  });

  it('resolves known executables on PATH', () => {
    // 'node' should be resolvable on any dev machine
    const result = resolveExecutableOnPath('node');
    expect(result).not.toBeNull();
  });

  it('returns null for non-existent command', () => {
    const result = resolveExecutableOnPath('definitely-not-a-real-binary-xyzzy-123');
    expect(result).toBeNull();
  });

  it('handles absolute path that exists', () => {
    const nodePath = resolveExecutableOnPath('node');
    if (nodePath) {
      const result = resolveExecutableOnPath(nodePath);
      expect(result).toBe(nodePath);
    }
  });
});

describe('resolveLspServerRegistry', () => {
  it('returns resolved entries for all languages', () => {
    const resolved = resolveLspServerRegistry();
    for (const [lang, entry] of Object.entries(resolved)) {
      expect(entry).toHaveProperty('language', lang);
      expect(entry).toHaveProperty('command');
      expect(entry).toHaveProperty('args');
      expect(entry).toHaveProperty('available');
      expect(entry).toHaveProperty('resolvedPath');
      expect(typeof entry.available).toBe('boolean');
    }
  });
});
