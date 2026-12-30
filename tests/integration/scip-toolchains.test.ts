import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { indexCodebase, openLore, resolveExecutable } from '../../src/index.js';
import { assertIndexInvariants } from '../helpers/index-invariants.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ALL_LANGS = ['typescript', 'go', 'python', 'rust', 'c-cpp', 'java', 'dotnet', 'ruby', 'php', 'self'] as const;
type ToolchainLang = (typeof ALL_LANGS)[number];

const requestedRaw = (process.env.LORE_SCIP_LANGUAGES ?? 'typescript').trim().toLowerCase();
const requestedLangs = new Set<string>(
  requestedRaw === 'all'
    ? ALL_LANGS
    : requestedRaw.split(',').map((s) => s.trim()).filter(Boolean),
);

function shouldRun(lang: ToolchainLang): boolean {
  return requestedLangs.has(lang);
}

const tempDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(join(tmpdir(), `lore-int-${prefix}-`));
  tempDirs.push(dir);
  return fs.realpathSync(dir);
}

function writeFiles(root: string, entries: Record<string, string>): void {
  for (const [rel, content] of Object.entries(entries)) {
    const full = join(root, rel);
    fs.mkdirSync(join(full, '..'), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

function assertExecutableAvailable(command: string): void {
  const resolved = resolveExecutable(command);
  expect(
    resolved,
    `Required SCIP indexer "${command}" was not found on PATH or ~/.lore/bin / ~/.lore/npm`,
  ).toBeTruthy();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('real SCIP toolchain integration', () => {
  it.runIf(shouldRun('typescript'))('indexes TypeScript + inferred-tsconfig JS monorepo via real scip-typescript', async () => {
    assertExecutableAvailable('scip-typescript');
    const root = makeTmpDir('ts');
    writeFiles(root, {
      'packages/core/package.json': JSON.stringify({ name: '@demo/core', version: '1.0.0' }),
      'packages/core/tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', strict: true },
        include: ['src'],
      }),
      'packages/core/src/auth.ts': [
        'export interface AuthProvider {',
        '  verify(token: string): boolean;',
        '}',
        'export class JwtAuth implements AuthProvider {',
        '  verify(token: string): boolean {',
        '    return validateToken(token);',
        '  }',
        '}',
        'export function validateToken(token: string): boolean {',
        '  return token.length > 0;',
        '}',
        '',
      ].join('\n'),
      'packages/core/src/entry.ts': [
        'import { JwtAuth } from "./auth";',
        'export function runAuth(token: string): boolean {',
        '  const auth = new JwtAuth();',
        '  return auth.verify(token);',
        '}',
        '',
      ].join('\n'),
      // Plain JS package without tsconfig.json — verifies `--infer-tsconfig` auto-injection
      'packages/js-util/package.json': JSON.stringify({ name: '@demo/js-util', version: '1.0.0' }),
      'packages/js-util/index.js': [
        'export function formatGreeting(name) {',
        '  return helper(name);',
        '}',
        'function helper(name) {',
        '  return `hello ${name}`;',
        '}',
        '',
      ].join('\n'),
    });

    const summary = await indexCodebase({ rootDir: root, runIndexers: true, timeoutMs: 120_000 });
    expect(summary.files).toBe(3);
    expect(summary.scipIndexedFiles).toBe(3);
    expect(summary.units.every((u) => u.status === 'indexed' && u.indexer === 'scip-typescript')).toBe(true);

    const lore = openLore(summary.dbPath);
    try {
      assertIndexInvariants(summary.dbPath, lore);
      expect(lore.overview().coveragePercent).toBe(100);
      const trace = lore.trace({ from: { name: 'runAuth' }, to: { name: 'validateToken' } });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.qualifiedName)).toEqual([
        'runAuth',
        'JwtAuth.verify',
        'validateToken',
      ]);

      const jsTrace = lore.trace({ from: { name: 'formatGreeting' }, to: { name: 'helper' } });
      expect(jsTrace.found).toBe(true);
      expect(jsTrace.steps.map((s) => s.symbol.name)).toEqual(['formatGreeting', 'helper']);
    } finally {
      lore.close();
    }
  });

  it.runIf(shouldRun('go'))('indexes a multi-file Go module via real scip-go', async () => {
    assertExecutableAvailable('scip-go');
    const root = makeTmpDir('go');
    writeFiles(root, {
      'go.mod': 'module example.com/loredemo\n\ngo 1.22\n',
      'auth.go': [
        'package loredemo',
        '',
        'type AuthProvider interface {',
        '\tVerify(token string) bool',
        '}',
        '',
        'type JwtAuth struct{}',
        '',
        'func (JwtAuth) Verify(token string) bool {',
        '\treturn validateToken(token)',
        '}',
        '',
        'func validateToken(token string) bool {',
        '\treturn len(token) > 0',
        '}',
        '',
      ].join('\n'),
      'entry.go': [
        'package loredemo',
        '',
        'func RunAuth(token string) bool {',
        '\tvar auth JwtAuth',
        '\treturn auth.Verify(token)',
        '}',
        '',
      ].join('\n'),
    });

    const summary = await indexCodebase({ rootDir: root, runIndexers: true, timeoutMs: 120_000 });
    expect(summary.files).toBe(2);
    expect(summary.scipIndexedFiles).toBe(2);
    expect(summary.units.find((u) => u.ecosystem === 'go')?.status).toBe('indexed');

    const lore = openLore(summary.dbPath);
    try {
      assertIndexInvariants(summary.dbPath, lore);
      const runSym = lore.inspectSymbol({ name: 'RunAuth' }, { includeSource: true });
      expect(runSym.symbol.isExported).toBe(true);
      expect(runSym.symbol.endLine).toBeGreaterThan(runSym.symbol.startLine);

      const trace = lore.trace({ from: { name: 'RunAuth' }, to: { name: 'validateToken' } });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.name)).toEqual(['RunAuth', 'Verify', 'validateToken']);
    } finally {
      lore.close();
    }
  });

  it.runIf(shouldRun('python'))('indexes a multi-file Python package via real scip-python', async () => {
    assertExecutableAvailable('scip-python');
    const root = makeTmpDir('py');
    writeFiles(root, {
      'pyproject.toml': '[project]\nname = "loredemo"\nversion = "0.1.0"\n',
      'app/__init__.py': '',
      'app/auth.py': [
        'def validate_token(token: str) -> bool:',
        '    return len(token) > 0',
        '',
        'class JwtAuth:',
        '    def verify(self, token: str) -> bool:',
        '        return validate_token(token)',
        '',
      ].join('\n'),
      'app/entry.py': [
        'from app.auth import JwtAuth',
        '',
        'def run_auth(token: str) -> bool:',
        '    auth = JwtAuth()',
        '    return auth.verify(token)',
        '',
      ].join('\n'),
    });

    const summary = await indexCodebase({ rootDir: root, runIndexers: true, timeoutMs: 120_000 });
    expect(summary.scipIndexedFiles).toBeGreaterThanOrEqual(2);
    expect(summary.units.find((u) => u.ecosystem === 'python')?.status).toBe('indexed');

    const lore = openLore(summary.dbPath);
    try {
      assertIndexInvariants(summary.dbPath, lore);
      const entryFile = lore.inspectFile('app/entry.py');
      expect(entryFile.imports.some((i) => i.targetFile === 'app/auth.py')).toBe(true);

      const trace = lore.trace({ from: { name: 'run_auth' }, to: { name: 'validate_token' } });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.name)).toEqual(['run_auth', 'verify', 'validate_token']);
    } finally {
      lore.close();
    }
  });

  it.runIf(shouldRun('rust'))('indexes a Cargo workspace via real rust-analyzer scip', async () => {
    assertExecutableAvailable('rust-analyzer');
    const root = makeTmpDir('rs');
    writeFiles(root, {
      'Cargo.toml': '[workspace]\nmembers = ["crates/core"]\nresolver = "2"\n',
      'crates/core/Cargo.toml': '[package]\nname = "lore_core"\nversion = "0.1.0"\nedition = "2021"\n',
      'crates/core/src/auth.rs': [
        'pub trait AuthProvider {',
        '    fn verify(&self, token: &str) -> bool;',
        '}',
        'pub struct JwtAuth;',
        'impl AuthProvider for JwtAuth {',
        '    fn verify(&self, token: &str) -> bool {',
        '        validate_token(token)',
        '    }',
        '}',
        'pub fn validate_token(token: &str) -> bool {',
        '    !token.is_empty()',
        '}',
        '',
      ].join('\n'),
      'crates/core/src/lib.rs': [
        'pub mod auth;',
        'use auth::{AuthProvider, JwtAuth};',
        'pub fn run_auth(token: &str) -> bool {',
        '    let auth = JwtAuth;',
        '    auth.verify(token)',
        '}',
        '',
      ].join('\n'),
    });

    const summary = await indexCodebase({ rootDir: root, runIndexers: true, timeoutMs: 120_000 });
    expect(summary.files).toBe(2);
    expect(summary.scipIndexedFiles).toBe(2);
    expect(summary.units.find((u) => u.id === 'rust:.')?.status).toBe('indexed');

    const lore = openLore(summary.dbPath);
    try {
      assertIndexInvariants(summary.dbPath, lore);
      const traitMethod = lore.inspectSymbol({ name: 'AuthProvider::verify' });
      expect(traitMethod.symbol.qualifiedName).toBe('AuthProvider.verify');

      const trace = lore.trace({ from: { name: 'run_auth' }, to: { name: 'validate_token' } });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.name)).toEqual(['run_auth', 'verify', 'validate_token']);
    } finally {
      lore.close();
    }
  });

  it.runIf(shouldRun('c-cpp'))('indexes a C project with compile_commands.json via real scip-clang', async () => {
    assertExecutableAvailable('scip-clang');
    const clang = resolveExecutable('clang') ?? resolveExecutable('cc') ?? 'clang';
    const root = makeTmpDir('c');
    writeFiles(root, {
      'src/math.h': '/* Adds two ints */\nint add_vals(int a, int b);\n',
      'src/math.c': [
        '#include "math.h"',
        'int add_vals(int a, int b) {',
        '  return a + b;',
        '}',
        '',
      ].join('\n'),
      'src/main.c': [
        '#include "math.h"',
        'int compute(int x) {',
        '  return add_vals(x, 1);',
        '}',
        '',
      ].join('\n'),
    });
    const compdb = [
      { directory: root, file: join(root, 'src/math.c'), arguments: [clang, '-c', 'src/math.c', '-Isrc', '-o', 'math.o'] },
      { directory: root, file: join(root, 'src/main.c'), arguments: [clang, '-c', 'src/main.c', '-Isrc', '-o', 'main.o'] },
    ];
    fs.writeFileSync(join(root, 'compile_commands.json'), JSON.stringify(compdb, null, 2));

    const summary = await indexCodebase({ rootDir: root, runIndexers: true, timeoutMs: 120_000 });
    expect(summary.files).toBe(3);
    expect(summary.scipIndexedFiles).toBe(3);
    expect(summary.units.find((u) => u.ecosystem === 'c-family')?.status).toBe('indexed');

    const lore = openLore(summary.dbPath);
    try {
      assertIndexInvariants(summary.dbPath, lore);
      const addSym = lore.inspectSymbol({ name: 'add_vals' });
      expect(addSym.symbol.filePath).toBe('src/math.c');
      expect(addSym.symbol.endLine).toBeGreaterThan(addSym.symbol.startLine);

      const trace = lore.trace({ from: { name: 'compute' }, to: { name: 'add_vals' } });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.name)).toEqual(['compute', 'add_vals']);
    } finally {
      lore.close();
    }
  });

  it.runIf(shouldRun('java'))('indexes a Maven Java project via real scip-java', async () => {
    assertExecutableAvailable('scip-java');
    const root = makeTmpDir('java');
    writeFiles(root, {
      'pom.xml': [
        '<project xmlns="http://maven.apache.org/POM/4.0.0">',
        '  <modelVersion>4.0.0</modelVersion>',
        '  <groupId>com.example</groupId>',
        '  <artifactId>loredemo</artifactId>',
        '  <version>1.0.0</version>',
        '  <properties>',
        '    <maven.compiler.source>17</maven.compiler.source>',
        '    <maven.compiler.target>17</maven.compiler.target>',
        '  </properties>',
        '</project>',
        '',
      ].join('\n'),
      'src/main/java/com/example/Auth.java': [
        'package com.example;',
        'public class Auth {',
        '  public static boolean verify(String token) {',
        '    return validate(token);',
        '  }',
        '  private static boolean validate(String token) {',
        '    return token != null && !token.isEmpty();',
        '  }',
        '}',
        '',
      ].join('\n'),
      'src/main/java/com/example/Entry.java': [
        'package com.example;',
        'public class Entry {',
        '  public static boolean run(String token) {',
        '    return Auth.verify(token);',
        '  }',
        '}',
        '',
      ].join('\n'),
    });

    const summary = await indexCodebase({ rootDir: root, runIndexers: true, timeoutMs: 180_000 });
    expect(summary.files).toBe(2);
    expect(summary.scipIndexedFiles).toBe(2);
    expect(summary.units.find((u) => u.ecosystem === 'jvm')?.status).toBe('indexed');

    const lore = openLore(summary.dbPath);
    try {
      assertIndexInvariants(summary.dbPath, lore);
      const trace = lore.trace({
        from: { name: 'run', path: 'src/main/java/com/example/Entry.java' },
        to: { name: 'validate', path: 'src/main/java/com/example/Auth.java' },
      });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.name)).toEqual(['run', 'verify', 'validate']);
    } finally {
      lore.close();
    }
  });

  it.runIf(shouldRun('dotnet'))('indexes a C# .csproj project via real scip-dotnet', async () => {
    assertExecutableAvailable('scip-dotnet');
    const root = makeTmpDir('dotnet');
    writeFiles(root, {
      'LoreDemo.csproj': [
        '<Project Sdk="Microsoft.NET.Sdk">',
        '  <PropertyGroup>',
        '    <TargetFramework>net8.0</TargetFramework>',
        '    <Nullable>enable</Nullable>',
        '  </PropertyGroup>',
        '</Project>',
        '',
      ].join('\n'),
      'Auth.cs': [
        'namespace LoreDemo;',
        'public static class Auth {',
        '  public static bool Verify(string token) => Validate(token);',
        '  private static bool Validate(string token) => token.Length > 0;',
        '}',
        '',
      ].join('\n'),
      'Entry.cs': [
        'namespace LoreDemo;',
        'public static class Entry {',
        '  public static bool Run(string token) => Auth.Verify(token);',
        '}',
        '',
      ].join('\n'),
    });

    const summary = await indexCodebase({ rootDir: root, runIndexers: true, timeoutMs: 180_000 });
    expect(summary.files).toBe(2);
    expect(summary.scipIndexedFiles).toBe(2);
    expect(summary.units.find((u) => u.ecosystem === 'dotnet')?.status).toBe('indexed');

    const lore = openLore(summary.dbPath);
    try {
      assertIndexInvariants(summary.dbPath, lore);
      const trace = lore.trace({
        from: { name: 'Run', path: 'Entry.cs' },
        to: { name: 'Validate', path: 'Auth.cs' },
      });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.name)).toEqual(['Run', 'Verify', 'Validate']);
    } finally {
      lore.close();
    }
  });

  it.runIf(shouldRun('ruby'))('indexes a multi-file Ruby project via real scip-ruby', async () => {
    assertExecutableAvailable('scip-ruby');
    const root = makeTmpDir('ruby');
    writeFiles(root, {
      'Gemfile': 'source "https://rubygems.org"\n',
      'auth.rb': [
        'class Auth',
        '  def self.verify(token)',
        '    validate(token)',
        '  end',
        '  def self.validate(token)',
        '    !token.empty?',
        '  end',
        'end',
        '',
      ].join('\n'),
      'entry.rb': [
        'require_relative "auth"',
        'class Entry',
        '  def self.run(token)',
        '    Auth.verify(token)',
        '  end',
        'end',
        '',
      ].join('\n'),
    });

    const summary = await indexCodebase({ rootDir: root, runIndexers: true, timeoutMs: 120_000 });
    expect(summary.files).toBe(2);
    expect(summary.scipIndexedFiles).toBe(2);
    expect(summary.units.find((u) => u.ecosystem === 'ruby')?.status).toBe('indexed');

    const lore = openLore(summary.dbPath);
    try {
      assertIndexInvariants(summary.dbPath, lore);
      expect(lore.overview().coveragePercent).toBe(100);
      const authClass = lore.inspectSymbol({ name: 'Auth' });
      expect(authClass.symbol.filePath).toBe('auth.rb');
      const verifySym = lore.inspectSymbol({ name: 'verify' });
      expect(verifySym.symbol.endLine).toBeGreaterThan(verifySym.symbol.startLine);

      const entryFile = lore.inspectFile('entry.rb');
      expect(entryFile.symbols.some((s) => s.name === 'Entry')).toBe(true);
      expect(entryFile.imports.some((i) => i.targetFile === 'auth.rb')).toBe(true);

      const trace = lore.trace({ from: { name: 'run' }, to: { name: 'validate' } });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.name)).toEqual(['run', 'verify', 'validate']);
    } finally {
      lore.close();
    }
  });

  it.runIf(shouldRun('php'))('indexes a Composer PHP project via real scip-php', async () => {
    assertExecutableAvailable('scip-php');
    assertExecutableAvailable('composer');
    const root = makeTmpDir('php');
    writeFiles(root, {
      'composer.json': JSON.stringify({
        name: 'demo/lorephp',
        autoload: { 'psr-4': { 'Demo\\': 'src/' } },
      }, null, 2),
      'src/Auth.php': [
        '<?php',
        'namespace Demo;',
        'class Auth {',
        '  public static function verify(string $token): bool {',
        '    return self::validate($token);',
        '  }',
        '  private static function validate(string $token): bool {',
        '    return strlen($token) > 0;',
        '  }',
        '}',
        '',
      ].join('\n'),
      'src/Entry.php': [
        '<?php',
        'namespace Demo;',
        'class Entry {',
        '  public static function run(string $token): bool {',
        '    return Auth::verify($token);',
        '  }',
        '}',
        '',
      ].join('\n'),
    });
    execFileSync('composer', ['install', '--no-interaction', '--quiet'], { cwd: root, stdio: 'pipe' });

    const summary = await indexCodebase({ rootDir: root, runIndexers: true, timeoutMs: 120_000 });
    expect(summary.scipIndexedFiles).toBeGreaterThanOrEqual(2);
    expect(summary.units.find((u) => u.ecosystem === 'php')?.status).toBe('indexed');
    // Verify cwd index.scip was cleaned up after ingestion
    expect(fs.existsSync(join(root, 'index.scip'))).toBe(false);

    const lore = openLore(summary.dbPath);
    try {
      assertIndexInvariants(summary.dbPath, lore);
      const authClass = lore.inspectSymbol({ name: 'Auth', path: 'src/Auth.php' });
      expect(authClass.symbol.kind).toBe('class');
      const verifySym = lore.inspectSymbol({ name: 'verify', path: 'src/Auth.php' });
      expect(verifySym.symbol.endLine).toBeGreaterThan(verifySym.symbol.startLine);

      const entryFile = lore.inspectFile('src/Entry.php');
      expect(entryFile.symbols.some((s) => s.name === 'run')).toBe(true);

      const trace = lore.trace({
        from: { name: 'run', path: 'src/Entry.php' },
        to: { name: 'validate', path: 'src/Auth.php' },
      });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.name)).toEqual(['run', 'verify', 'validate']);
    } finally {
      lore.close();
    }
  });

  it.runIf(shouldRun('self'))('dogfoods real scip-typescript on Lore itself with strict mode and invariants', async () => {
    assertExecutableAvailable('scip-typescript');
    const outDir = makeTmpDir('lore-self');
    const dbPath = join(outDir, 'lore-self.db');

    const summary = await indexCodebase({
      rootDir: REPO_ROOT,
      dbPath,
      include: ['src/**'],
      languages: ['typescript'],
      runIndexers: true,
      strict: true,
      timeoutMs: 120_000,
    });

    expect(summary.scipIndexedFiles).toBeGreaterThan(15);
    expect(summary.units.length).toBeGreaterThan(0);
    expect(summary.units.every((u) => u.status === 'indexed')).toBe(true);

    const lore = openLore(summary.dbPath);
    try {
      assertIndexInvariants(summary.dbPath, lore, { minMultilineSpanRatio: 0.7 });
      expect(lore.overview().coveragePercent).toBe(100);

      const inspected = lore.inspectSymbol({ name: 'indexCodebase' }, { includeSource: true });
      expect(inspected.symbol.filePath).toBe('src/indexer/pipeline.ts');
      expect(inspected.symbol.kind).toBe('function');
      expect(inspected.symbol.isExported).toBe(true);
      expect(inspected.symbol.endLine).toBeGreaterThan(inspected.symbol.startLine);
      expect(inspected.source?.content).toContain('export async function indexCodebase');

      const trace = lore.trace({
        from: { name: 'indexCodebase' },
        to: { name: 'ingestScipIndexes' },
      });
      expect(trace.found).toBe(true);
      expect(trace.steps.length).toBeGreaterThanOrEqual(2);
      expect(trace.steps[0]?.symbol.qualifiedName).toBe('indexCodebase');
      expect(trace.steps.at(-1)?.symbol.qualifiedName).toBe('ingestScipIndexes');
    } finally {
      lore.close();
    }
  });
});
