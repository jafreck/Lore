import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { discoverUnits } from '../../src/discovery/units.js';
import { walkWorkspace } from '../../src/discovery/walker.js';
import { indexCodebase, openLore, resolveExecutable } from '../../src/index.js';
import { assertIndexInvariants } from '../helpers/index-invariants.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ALL_LANGS = [
  'typescript',
  'go',
  'python',
  'rust',
  'c-cpp',
  'cpp',
  'java',
  'kotlin',
  'scala',
  'dotnet',
  'ruby',
  'php',
  'dart',
  'ada',
  'erlang',
  'polyglot',
  'self',
] as const;
type ToolchainLang = (typeof ALL_LANGS)[number];

const requestedRaw = (process.env.LORE_SCIP_LANGUAGES ?? 'typescript').trim().toLowerCase();
const requestedLangs = new Set<string>(
  requestedRaw === 'all'
    ? ALL_LANGS
    : requestedRaw.split(',').map((s) => s.trim()).filter(Boolean),
);

function shouldRun(lang: ToolchainLang): boolean {
  if (lang === 'c-cpp' && requestedLangs.has('c')) return true;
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
    const pyUnit = summary.units.find((u) => u.ecosystem === 'python');
    expect(pyUnit?.status, `python unit status=${pyUnit?.status} error=${pyUnit?.error ?? 'none'}`).toBe('indexed');
    expect(summary.scipIndexedFiles).toBeGreaterThanOrEqual(2);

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

  it.runIf(shouldRun('cpp'))('indexes a multi-file C++ project with build/compile_commands.json and UTF-8 offsets via real scip-clang', async () => {
    assertExecutableAvailable('scip-clang');
    const clangxx = resolveExecutable('clang++') ?? resolveExecutable('c++') ?? 'clang++';
    const root = makeTmpDir('cpp');
    writeFiles(root, {
      'include/greeter.hpp': [
        '#pragma once',
        '',
        '// Café 🚀 greeting helper',
        'namespace demo {',
        'class Greeter {',
        ' public:',
        '  int greet(int seed) const;',
        ' private:',
        '  int format(int seed) const;',
        '};',
        '}  // namespace demo',
        '',
      ].join('\n'),
      'src/greeter.cpp': [
        '#include "greeter.hpp"',
        '',
        'namespace demo {',
        '/* é🚀 */ int Greeter::greet(int seed) const {',
        '  return format(seed);',
        '}',
        '',
        'int Greeter::format(int seed) const {',
        '  return seed + 1;',
        '}',
        '}  // namespace demo',
        '',
      ].join('\n'),
      'src/main.cpp': [
        '#include "greeter.hpp"',
        '',
        'int run_greeting(int seed) {',
        '  demo::Greeter greeter;',
        '  return greeter.greet(seed);',
        '}',
        '',
      ].join('\n'),
    });
    const compdb = [
      {
        directory: root,
        file: join(root, 'src/greeter.cpp'),
        arguments: [clangxx, '-std=c++17', '-c', 'src/greeter.cpp', '-Iinclude', '-o', 'build/greeter.o'],
      },
      {
        directory: root,
        file: join(root, 'src/main.cpp'),
        arguments: [clangxx, '-std=c++17', '-c', 'src/main.cpp', '-Iinclude', '-o', 'build/main.o'],
      },
    ];
    writeFiles(root, { 'build/compile_commands.json': JSON.stringify(compdb, null, 2) });

    const summary = await indexCodebase({ rootDir: root, runIndexers: true, timeoutMs: 120_000 });
    expect(summary.files).toBe(3);
    expect(summary.scipIndexedFiles).toBe(3);
    const cppUnit = summary.units.find((u) => u.ecosystem === 'c-family');
    expect(cppUnit?.status).toBe('indexed');
    expect(cppUnit?.manifestPath).toBe('build/compile_commands.json');

    const lore = openLore(summary.dbPath);
    try {
      assertIndexInvariants(summary.dbPath, lore);
      const greeterClass = lore.inspectSymbol({ name: 'Greeter', path: 'include/greeter.hpp' });
      expect(greeterClass.symbol.kind).toBe('class');

      const greetMethod = lore.inspectSymbol({ name: 'greet', path: 'src/greeter.cpp' }, { includeSource: true });
      expect(greetMethod.symbol.endLine).toBeGreaterThan(greetMethod.symbol.startLine);
      expect(greetMethod.source?.content).toContain('Greeter::greet');
      // Verify 1-based UTF-8 -> UTF-16 column normalization on line with `/* é🚀 */ ` (UTF-16 col 24 vs UTF-8 byte 27)
      expect(greetMethod.symbol.startCol).toBe('/* é🚀 */ int Greeter::'.length + 1);

      const trace = lore.trace({
        from: { name: 'run_greeting', path: 'src/main.cpp' },
        to: { name: 'format', path: 'src/greeter.cpp' },
      });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.name)).toEqual(['run_greeting', 'greet', 'format']);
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

  it.runIf(shouldRun('kotlin'))('indexes a multi-file Gradle Kotlin project via real scip-java', async () => {
    assertExecutableAvailable('scip-java');
    const root = makeTmpDir('kotlin');
    writeFiles(root, {
      'settings.gradle.kts': 'rootProject.name = "loredemo-kotlin"\n',
      'build.gradle.kts': [
        'plugins {',
        '  kotlin("jvm") version "2.1.20"',
        '}',
        'repositories {',
        '  mavenCentral()',
        '}',
        'java {',
        '  sourceCompatibility = JavaVersion.VERSION_17',
        '  targetCompatibility = JavaVersion.VERSION_17',
        '}',
        'tasks.withType<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>().configureEach {',
        '  compilerOptions {',
        '    jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)',
        '  }',
        '}',
        '',
      ].join('\n'),
      'src/main/kotlin/com/example/Auth.kt': [
        'package com.example',
        '',
        'class JwtAuth {',
        '  fun verify(token: String): Boolean {',
        '    return validateToken(token)',
        '  }',
        '}',
        '',
        'fun validateToken(token: String): Boolean {',
        '  return token.isNotEmpty()',
        '}',
        '',
      ].join('\n'),
      'src/main/kotlin/com/example/Entry.kt': [
        'package com.example',
        '',
        'fun runAuth(token: String): Boolean {',
        '  val auth = JwtAuth()',
        '  return auth.verify(token)',
        '}',
        '',
      ].join('\n'),
    });

    const summary = await indexCodebase({ rootDir: root, runIndexers: true, timeoutMs: 240_000 });
    expect(summary.files).toBe(4); // 2 .kt source files + settings.gradle.kts + build.gradle.kts
    expect(summary.scipIndexedFiles).toBe(2);
    expect(summary.units.find((u) => u.ecosystem === 'jvm')?.status).toBe('indexed');

    const lore = openLore(summary.dbPath);
    try {
      assertIndexInvariants(summary.dbPath, lore);
      const trace = lore.trace({
        from: { name: 'runAuth', path: 'src/main/kotlin/com/example/Entry.kt' },
        to: { name: 'validateToken', path: 'src/main/kotlin/com/example/Auth.kt' },
      });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.name)).toEqual(['runAuth', 'verify', 'validateToken']);
    } finally {
      lore.close();
    }
  });

  it.runIf(shouldRun('scala'))('indexes a multi-file sbt Scala project via real scip-java', async () => {
    assertExecutableAvailable('scip-java');
    const root = makeTmpDir('scala');
    writeFiles(root, {
      'project/build.properties': 'sbt.version=1.10.7\n',
      'build.sbt': [
        'name := "loredemo-scala"',
        'version := "0.1.0"',
        'scalaVersion := "2.13.15"',
        '',
      ].join('\n'),
      'src/main/scala/com/example/Auth.scala': [
        'package com.example',
        '',
        'object Auth {',
        '  def verify(token: String): Boolean = {',
        '    validate(token)',
        '  }',
        '  def validate(token: String): Boolean = {',
        '    token.nonEmpty',
        '  }',
        '}',
        '',
      ].join('\n'),
      'src/main/scala/com/example/Entry.scala': [
        'package com.example',
        '',
        'object Entry {',
        '  def run(token: String): Boolean = {',
        '    Auth.verify(token)',
        '  }',
        '}',
        '',
      ].join('\n'),
    });

    const summary = await indexCodebase({ rootDir: root, runIndexers: true, timeoutMs: 240_000 });
    expect(summary.files).toBe(2);
    expect(summary.scipIndexedFiles).toBe(2);
    expect(summary.units.find((u) => u.ecosystem === 'jvm')?.status).toBe('indexed');

    const lore = openLore(summary.dbPath);
    try {
      assertIndexInvariants(summary.dbPath, lore);
      const trace = lore.trace({
        from: { name: 'run', path: 'src/main/scala/com/example/Entry.scala' },
        to: { name: 'validate', path: 'src/main/scala/com/example/Auth.scala' },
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

  it.runIf(shouldRun('dotnet'))('consolidates a multi-project .NET .sln solution into a single unit with cross-project trace via real scip-dotnet', async () => {
    assertExecutableAvailable('scip-dotnet');
    const root = makeTmpDir('dotnet-sln');
    writeFiles(root, {
      'LoreSolution.sln': [
        'Microsoft Visual Studio Solution File, Format Version 12.00',
        '# Visual Studio Version 17',
        'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Core", "src\\Core\\Core.csproj", "{11111111-1111-1111-1111-111111111111}"',
        'EndProject',
        'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "App", "src\\App\\App.csproj", "{22222222-2222-2222-2222-222222222222}"',
        'EndProject',
        'Global',
        '\tGlobalSection(SolutionConfigurationPlatforms) = preSolution',
        '\t\tDebug|Any CPU = Debug|Any CPU',
        '\t\tRelease|Any CPU = Release|Any CPU',
        '\tEndGlobalSection',
        '\tGlobalSection(ProjectConfigurationPlatforms) = postSolution',
        '\t\t{11111111-1111-1111-1111-111111111111}.Debug|Any CPU.ActiveCfg = Debug|Any CPU',
        '\t\t{11111111-1111-1111-1111-111111111111}.Debug|Any CPU.Build.0 = Debug|Any CPU',
        '\t\t{22222222-2222-2222-2222-222222222222}.Debug|Any CPU.ActiveCfg = Debug|Any CPU',
        '\t\t{22222222-2222-2222-2222-222222222222}.Debug|Any CPU.Build.0 = Debug|Any CPU',
        '\tEndGlobalSection',
        'EndGlobal',
        '',
      ].join('\n'),
      'src/Core/Core.csproj': [
        '<Project Sdk="Microsoft.NET.Sdk">',
        '  <PropertyGroup>',
        '    <TargetFramework>net8.0</TargetFramework>',
        '    <Nullable>enable</Nullable>',
        '  </PropertyGroup>',
        '</Project>',
        '',
      ].join('\n'),
      'src/Core/Auth.cs': [
        'namespace LoreCore;',
        'public static class Auth {',
        '  public static bool Verify(string token) => Validate(token);',
        '  private static bool Validate(string token) => token.Length > 0;',
        '}',
        '',
      ].join('\n'),
      'src/App/App.csproj': [
        '<Project Sdk="Microsoft.NET.Sdk">',
        '  <PropertyGroup>',
        '    <TargetFramework>net8.0</TargetFramework>',
        '    <Nullable>enable</Nullable>',
        '  </PropertyGroup>',
        '  <ItemGroup>',
        '    <ProjectReference Include="..\\Core\\Core.csproj" />',
        '  </ItemGroup>',
        '</Project>',
        '',
      ].join('\n'),
      'src/App/Entry.cs': [
        'using LoreCore;',
        'namespace LoreApp;',
        'public static class Entry {',
        '  public static bool Run(string token) => Auth.Verify(token);',
        '}',
        '',
      ].join('\n'),
    });

    const summary = await indexCodebase({ rootDir: root, runIndexers: true, timeoutMs: 180_000 });
    expect(summary.files).toBe(2);
    expect(summary.scipIndexedFiles).toBe(2);
    const dotnetUnits = summary.units.filter((u) => u.ecosystem === 'dotnet');
    expect(dotnetUnits).toHaveLength(1);
    expect(dotnetUnits[0]?.id).toBe('dotnet:.');
    expect(dotnetUnits[0]?.manifestPath).toBe('LoreSolution.sln');
    expect(dotnetUnits[0]?.status).toBe('indexed');

    const lore = openLore(summary.dbPath);
    try {
      assertIndexInvariants(summary.dbPath, lore);
      const trace = lore.trace({
        from: { name: 'Run', path: 'src/App/Entry.cs' },
        to: { name: 'Validate', path: 'src/Core/Auth.cs' },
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

  it.runIf(shouldRun('dart'))('indexes a multi-file Dart package via real scip-dart', async () => {
    assertExecutableAvailable('dart');
    assertExecutableAvailable('scip_dart');
    const root = makeTmpDir('dart');
    writeFiles(root, {
      'pubspec.yaml': [
        'name: lore_demo',
        'version: 0.1.0',
        'environment:',
        '  sdk: ">=3.0.0 <4.0.0"',
        '',
      ].join('\n'),
      'lib/auth.dart': [
        'class JwtAuth {',
        '  bool verify(String token) {',
        '    return validateToken(token);',
        '  }',
        '}',
        '',
        'bool validateToken(String token) {',
        '  return token.isNotEmpty;',
        '}',
        '',
      ].join('\n'),
      'lib/entry.dart': [
        "import 'package:lore_demo/auth.dart';",
        '',
        'bool runAuth(String token) {',
        '  final auth = JwtAuth();',
        '  return auth.verify(token);',
        '}',
        '',
      ].join('\n'),
    });
    execFileSync('dart', ['pub', 'get'], { cwd: root, stdio: 'pipe' });

    const summary = await indexCodebase({ rootDir: root, runIndexers: true, timeoutMs: 120_000 });
    expect(summary.files).toBe(2);
    expect(summary.scipIndexedFiles).toBe(2);
    expect(summary.units.find((u) => u.ecosystem === 'dart')?.status).toBe('indexed');

    const lore = openLore(summary.dbPath);
    try {
      assertIndexInvariants(summary.dbPath, lore);
      const trace = lore.trace({
        from: { name: 'runAuth', path: 'lib/entry.dart' },
        to: { name: 'validateToken', path: 'lib/auth.dart' },
      });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.name)).toEqual(['runAuth', 'verify', 'validateToken']);
    } finally {
      lore.close();
    }
  });

  it.runIf(shouldRun('ada'))('indexes a multi-file Ada Alire project via real scip_ada', async () => {
    assertExecutableAvailable('scip_ada');
    const root = makeTmpDir('ada');
    writeFiles(root, {
      'alire.toml': 'name = "lore_ada_demo"\nversion = "0.1.0"\n',
      'src/auth.ads': [
        'package Auth is',
        '   function Verify (Token : String) return Boolean;',
        'end Auth;',
        '',
      ].join('\n'),
      'src/auth.adb': [
        'package body Auth is',
        '   function Validate_Token (Token : String) return Boolean is',
        '   begin',
        "      return Token'Length > 0;",
        '   end Validate_Token;',
        '',
        '   function Verify (Token : String) return Boolean is',
        '   begin',
        '      return Validate_Token (Token);',
        '   end Verify;',
        'end Auth;',
        '',
      ].join('\n'),
      'src/entry.adb': [
        'with Auth;',
        'procedure Run_Auth is',
        '   Ok : Boolean;',
        'begin',
        '   Ok := Auth.Verify ("tok");',
        'end Run_Auth;',
        '',
      ].join('\n'),
    });

    const summary = await indexCodebase({ rootDir: root, runIndexers: true, strict: true, timeoutMs: 120_000 });
    expect(summary.files).toBe(3);
    expect(summary.scipIndexedFiles).toBe(3);
    expect(summary.units.find((u) => u.ecosystem === 'ada')?.status).toBe('indexed');

    const lore = openLore(summary.dbPath);
    try {
      assertIndexInvariants(summary.dbPath, lore);
      const verify = lore.inspectSymbol({ name: 'Verify', path: 'src/auth.adb' });
      expect(verify.symbol.isExported).toBe(true);
      expect(verify.symbol.endLine).toBeGreaterThan(verify.symbol.startLine);

      const validate = lore.inspectSymbol({ name: 'Validate_Token', path: 'src/auth.adb' });
      expect(validate.symbol.isExported).toBe(false);

      const trace = lore.trace({
        from: { name: 'Run_Auth', path: 'src/entry.adb' },
        to: { name: 'Validate_Token', path: 'src/auth.adb' },
      });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.name)).toEqual(['Run_Auth', 'Verify', 'Validate_Token']);
    } finally {
      lore.close();
    }
  });

  it.runIf(shouldRun('erlang'))('indexes a multi-file Erlang project via real scip-erlang', async () => {
    assertExecutableAvailable('scip-erlang');
    assertExecutableAvailable('elp');
    const root = makeTmpDir('erlang');
    writeFiles(root, {
      'build_info.json': JSON.stringify({
        apps: [
          {
            name: 'lore_erl_demo',
            dir: '.',
            src_dirs: ['src'],
            include_dirs: ['include'],
          },
        ],
        deps: [],
      }, null, 2),
      'include/auth.hrl': '-define(MIN_LEN, 1).\n',
      'src/auth.erl': [
        '-module(auth).',
        '-include("auth.hrl").',
        '-export([verify/1]).',
        '',
        'verify(Token) ->',
        '    validate_token(Token).',
        '',
        'validate_token(Token) when is_binary(Token) ->',
        '    byte_size(Token) >= ?MIN_LEN;',
        'validate_token(_) ->',
        '    false.',
        '',
      ].join('\n'),
      'src/entry.erl': [
        '-module(entry).',
        '-export([run_auth/1]).',
        '',
        'run_auth(Token) ->',
        '    auth:verify(Token).',
        '',
      ].join('\n'),
    });

    const summary = await indexCodebase({ rootDir: root, runIndexers: true, strict: true, timeoutMs: 120_000 });
    expect(summary.files).toBe(3);
    expect(summary.scipIndexedFiles).toBe(3);
    expect(summary.units.find((u) => u.ecosystem === 'erlang')?.status).toBe('indexed');

    const lore = openLore(summary.dbPath);
    try {
      assertIndexInvariants(summary.dbPath, lore);
      const verify = lore.inspectSymbol({ name: 'verify', path: 'src/auth.erl' });
      expect(verify.symbol.isExported).toBe(true);
      expect(verify.symbol.endLine).toBeGreaterThan(verify.symbol.startLine);

      const validate = lore.inspectSymbol({ name: 'validate_token', path: 'src/auth.erl' });
      expect(validate.symbol.isExported).toBe(false);

      expect(lore.inspectFile('src/auth.erl').imports.some((i) => i.targetFile === 'include/auth.hrl')).toBe(true);

      const trace = lore.trace({
        from: { name: 'run_auth', path: 'src/entry.erl' },
        to: { name: 'validate_token', path: 'src/auth.erl' },
      });
      expect(trace.found).toBe(true);
      expect(trace.steps.map((s) => s.symbol.name)).toEqual(['run_auth', 'verify', 'validate_token']);
    } finally {
      lore.close();
    }
  });

  it.runIf(shouldRun('polyglot'))('indexes a polyglot TS + Go + Python workspace concurrently with strict mode and language filtering', async () => {
    assertExecutableAvailable('scip-typescript');
    assertExecutableAvailable('scip-go');
    assertExecutableAvailable('scip-python');
    const root = makeTmpDir('polyglot');
    writeFiles(root, {
      'packages/web/package.json': JSON.stringify({ name: '@demo/web', version: '1.0.0' }),
      'packages/web/tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', strict: true },
        include: ['src'],
      }),
      'packages/web/src/client.ts': [
        'export function fetchStatus(host: string): string {',
        '  return buildUrl(host);',
        '}',
        'function buildUrl(host: string): string {',
        '  return `https://${host}/status`;',
        '}',
        '',
      ].join('\n'),
      'services/api/go.mod': 'module example.com/polyapi\n\ngo 1.22\n',
      'services/api/handler.go': [
        'package polyapi',
        '',
        'func HandleStatus(name string) string {',
        '\treturn formatStatus(name)',
        '}',
        '',
        'func formatStatus(name string) string {',
        '\treturn "ok:" + name',
        '}',
        '',
      ].join('\n'),
      'tools/cli/pyproject.toml': '[project]\nname = "polycli"\nversion = "0.1.0"\n',
      'tools/cli/app/__init__.py': '',
      'tools/cli/app/runner.py': [
        'def load_config(path: str) -> str:',
        '    return path.strip()',
        '',
        'def run_cli(path: str) -> str:',
        '    return load_config(path)',
        '',
      ].join('\n'),
    });

    const walked = walkWorkspace(root);
    const discovered = discoverUnits(walked.canonicalRoot, walked.files);
    expect(discovered.units.map((u) => u.id)).toEqual([
      'js-ts:packages/web',
      'go:services/api',
      'python:tools/cli',
    ]);

    const summary = await indexCodebase({
      rootDir: root,
      runIndexers: true,
      concurrency: 3,
      strict: true,
      timeoutMs: 120_000,
    });
    expect(summary.units).toHaveLength(3);
    expect(summary.units.every((u) => u.status === 'indexed')).toBe(true);
    expect(summary.scipIndexedFiles).toBeGreaterThanOrEqual(3);

    const lore = openLore(summary.dbPath);
    try {
      assertIndexInvariants(summary.dbPath, lore);
      expect(lore.trace({ from: { name: 'fetchStatus' }, to: { name: 'buildUrl' } }).found).toBe(true);
      expect(lore.trace({ from: { name: 'HandleStatus' }, to: { name: 'formatStatus' } }).found).toBe(true);
      expect(lore.trace({ from: { name: 'run_cli' }, to: { name: 'load_config' } }).found).toBe(true);
    } finally {
      lore.close();
    }

    // Verify --language filtering scopes discovery and indexing to the requested language only
    const filteredDb = join(makeTmpDir('polyglot-go-only'), 'go-only.db');
    const goSummary = await indexCodebase({
      rootDir: root,
      dbPath: filteredDb,
      languages: ['go'],
      runIndexers: true,
      strict: true,
      timeoutMs: 120_000,
    });
    expect(goSummary.files).toBe(1);
    expect(goSummary.scipIndexedFiles).toBe(1);
    expect(goSummary.units.map((u) => u.id)).toEqual(['go:services/api']);
    expect(goSummary.units[0]?.status).toBe('indexed');

    const goLore = openLore(goSummary.dbPath);
    try {
      assertIndexInvariants(goSummary.dbPath, goLore);
      expect(goLore.overview().languages.map((l) => l.language)).toEqual(['go']);
    } finally {
      goLore.close();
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
