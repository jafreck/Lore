#!/usr/bin/env node
/**
 * Regenerate offline golden `.scip` fixtures under `tests/fixtures/golden/`
 * using real locally installed SCIP indexers (plus a synthetic protobuf
 * fallback for `dart-demo` when `scip_dart` is not installed).
 *
 * Usage:
 *   node scripts/regen-golden-scip.mjs                  # regenerate all available fixtures
 *   node scripts/regen-golden-scip.mjs go-demo py-demo  # regenerate specific fixtures
 *   node scripts/regen-golden-scip.mjs --manifest-only  # refresh manifest.json from existing .scip files
 *   node scripts/regen-golden-scip.mjs --normalize-only # scrub local temp projectRoot paths in existing .scip files
 *   node scripts/regen-golden-scip.mjs --list           # list configured fixtures
 *
 * Each fixture is copied into an isolated temp directory whose basename matches
 * the fixture name so build outputs never pollute git, and each generated `.scip`
 * file has `metadata.projectRoot` normalized to `file:///fixture/<fixtureRelPath>`
 * so local machine paths never leak into committed fixtures.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import {
  DEFAULT_SCIP_INDEXERS,
  getTrustedBinDirs,
  resolveExecutable,
} from '../dist/scip/registry.js';
import {
  DocumentSchema,
  IndexSchema,
  MetadataSchema,
  OccurrenceSchema,
  PositionEncoding,
  ProtocolVersion,
  RelationshipSchema,
  SymbolInformation_Kind,
  SymbolInformationSchema,
  SymbolRole,
  SyntaxKind,
  TextEncoding,
  ToolInfoSchema,
} from '../dist/scip/scip_pb.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const GOLDEN_DIR = join(REPO_ROOT, 'tests', 'fixtures', 'golden');
const MANIFEST_PATH = join(GOLDEN_DIR, 'manifest.json');

const INDEXER_BY_ID = new Map(DEFAULT_SCIP_INDEXERS.map((spec) => [spec.id, spec]));

const IGNORED_COPY_NAMES = new Set([
  'index.scip',
  'target',
  'bin',
  'obj',
  'vendor',
  '.gradle',
  'build',
  'node_modules',
  '.build',
  '.lore',
  '.scip-indexes',
  'compile_commands.json',
  'composer.lock',
  '.dart_tool',
  'pubspec.lock',
]);

function buildToolEnv(extra = {}) {
  const currentPath = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  const userDirs = [
    ...getTrustedBinDirs(),
    join(homedir(), '.cargo', 'bin'),
    join(homedir(), 'go', 'bin'),
  ];
  const mergedPath = [...new Set([...userDirs, ...currentPath])].join(delimiter);
  return { ...process.env, PATH: mergedPath, ...extra };
}

function findCommand(cmd, env) {
  return resolveExecutable(cmd, { env });
}

function copyFixtureSources(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (IGNORED_COPY_NAMES.has(entry.name)) continue;
    const srcPath = join(srcDir, entry.name);
    const dstPath = join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyFixtureSources(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function runCmd(cmd, args, { cwd, env, timeoutMs = 180_000 }) {
  const resolved = findCommand(cmd, env);
  if (!resolved) {
    throw new Error(`Required tool "${cmd}" was not found on PATH or Lore trusted bin dirs`);
  }
  execFileSync(resolved, args, {
    cwd,
    env,
    timeout: timeoutMs,
    stdio: 'pipe',
  });
}

function runRegisteredIndexer(indexerId, { cwd, env, output = 'index.scip', projectName = 'golden', compdb = 'compile_commands.json', inferTsconfig = false, timeoutMs = 180_000 }) {
  const spec = INDEXER_BY_ID.get(indexerId);
  if (!spec) throw new Error(`Unknown built-in indexer ID "${indexerId}"`);
  const args = spec.args.map((arg) =>
    arg
      .replaceAll('{output}', output)
      .replaceAll('{projectName}', projectName)
      .replaceAll('{compdb}', compdb),
  );
  if (inferTsconfig && spec.inferTsconfig) {
    args.push('--infer-tsconfig');
  }
  const mergedEnv = spec.env ? { ...env, ...spec.env } : env;
  runCmd(spec.command, args, { cwd, env: mergedEnv, timeoutMs });
  return tryReadCliVersion(spec.command, ['--version'], mergedEnv);
}

function tryReadCliVersion(cmd, args, env) {
  const resolved = findCommand(cmd, env);
  if (!resolved) return null;
  try {
    const out = execFileSync(resolved, args, {
      env,
      timeout: 15_000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const line = out
      .split(/\r?\n/u)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('WARNING:'));
    return line || null;
  } catch {
    return null;
  }
}

function readScipToolInfo(scipPath) {
  const bytes = fs.readFileSync(scipPath);
  const index = fromBinary(IndexSchema, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  const toolInfo = index.metadata?.toolInfo;
  return {
    name: toolInfo?.name || '',
    version: toolInfo?.version || '',
    documents: index.documents.length,
    bytes: bytes.byteLength,
  };
}

/**
 * Rewrite `metadata.projectRoot` in a `.scip` binary to a canonical portable URI
 * (`file:///fixture/<fixtureName>[/<subDir>]`) so developer temp paths never leak
 * into committed fixtures while preserving cross-machine/cross-OS rebasing behavior.
 */
function normalizeScipProjectRoot(scipPath, fixtureName, relScipPath) {
  const bytes = fs.readFileSync(scipPath);
  const index = fromBinary(IndexSchema, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  const subDir = dirname(relScipPath).replace(/\\/gu, '/');
  const suffix = subDir === '.' ? fixtureName : `${fixtureName}/${subDir}`;
  const canonicalUri = `file:///fixture/${suffix}`;
  if (index.metadata && index.metadata.projectRoot !== canonicalUri) {
    index.metadata.projectRoot = canonicalUri;
    fs.writeFileSync(scipPath, toBinary(IndexSchema, index));
    return true;
  }
  return false;
}

/**
 * Generate a valid binary SCIP index for `dart-demo` matching `scip_dart`
 * conventions (`scip-dart pub golden_dart 1.0.0 ...`).
 */
function buildSyntheticDartScip() {
  const authModule = 'scip-dart pub golden_dart 1.0.0 lib/auth.dart/';
  const authProvider = `${authModule}AuthProvider#`;
  const authProviderVerify = `${authProvider}verify().`;
  const jwtAuth = `${authModule}JwtAuth#`;
  const jwtAuthVerify = `${jwtAuth}verify().`;
  const validateFormat = `${authModule}_validateFormat().`;

  const mainModule = 'scip-dart pub golden_dart 1.0.0 lib/main.dart/';
  const handleRequest = `${mainModule}handleRequest().`;
  const runSym = `${mainModule}run().`;

  const index = create(IndexSchema, {
    metadata: create(MetadataSchema, {
      version: ProtocolVersion.UnspecifiedProtocolVersion,
      toolInfo: create(ToolInfoSchema, {
        name: 'scip-dart',
        version: 'synthetic-1.4.0',
        arguments: ['--output', 'index.scip', '.'],
      }),
      projectRoot: 'file:///fixture/dart-demo',
      textDocumentEncoding: TextEncoding.UTF8,
    }),
    documents: [
      create(DocumentSchema, {
        language: 'dart',
        relativePath: 'lib/auth.dart',
        positionEncoding: PositionEncoding.UTF16CodeUnitOffsetFromLineStart,
        symbols: [
          create(SymbolInformationSchema, {
            symbol: authProvider,
            displayName: 'AuthProvider',
            kind: SymbolInformation_Kind.Interface,
            documentation: ['```dart\nabstract class AuthProvider\n```'],
          }),
          create(SymbolInformationSchema, {
            symbol: authProviderVerify,
            displayName: 'verify',
            kind: SymbolInformation_Kind.Method,
            enclosingSymbol: authProvider,
            documentation: ['```dart\nbool verify(String token)\n```'],
          }),
          create(SymbolInformationSchema, {
            symbol: jwtAuth,
            displayName: 'JwtAuth',
            kind: SymbolInformation_Kind.Class,
            documentation: ['```dart\nclass JwtAuth implements AuthProvider\n```'],
            relationships: [
              create(RelationshipSchema, { symbol: authProvider, isImplementation: true }),
            ],
          }),
          create(SymbolInformationSchema, {
            symbol: jwtAuthVerify,
            displayName: 'verify',
            kind: SymbolInformation_Kind.Method,
            enclosingSymbol: jwtAuth,
            documentation: ['```dart\nbool verify(String token)\n```'],
            relationships: [
              create(RelationshipSchema, {
                symbol: authProviderVerify,
                isImplementation: true,
                isReference: true,
              }),
            ],
          }),
          create(SymbolInformationSchema, {
            symbol: validateFormat,
            displayName: '_validateFormat',
            kind: SymbolInformation_Kind.Function,
            documentation: ['```dart\nbool _validateFormat(String token)\n```'],
          }),
        ],
        occurrences: [
          create(OccurrenceSchema, {
            range: [0, 15, 27],
            enclosingRange: [0, 0, 2, 1],
            symbol: authProvider,
            symbolRoles: SymbolRole.Definition,
            syntaxKind: SyntaxKind.IdentifierType,
          }),
          create(OccurrenceSchema, {
            range: [1, 7, 13],
            enclosingRange: [1, 2, 1, 28],
            symbol: authProviderVerify,
            symbolRoles: SymbolRole.Definition,
            syntaxKind: SyntaxKind.IdentifierFunctionDefinition,
          }),
          create(OccurrenceSchema, {
            range: [4, 6, 13],
            enclosingRange: [4, 0, 9, 1],
            symbol: jwtAuth,
            symbolRoles: SymbolRole.Definition,
            syntaxKind: SyntaxKind.IdentifierType,
          }),
          create(OccurrenceSchema, {
            range: [4, 25, 37],
            symbol: authProvider,
            symbolRoles: 0,
            syntaxKind: SyntaxKind.IdentifierType,
          }),
          create(OccurrenceSchema, {
            range: [6, 7, 13],
            enclosingRange: [5, 2, 8, 3],
            symbol: jwtAuthVerify,
            symbolRoles: SymbolRole.Definition,
            syntaxKind: SyntaxKind.IdentifierFunctionDefinition,
          }),
          create(OccurrenceSchema, {
            range: [7, 11, 26],
            symbol: validateFormat,
            symbolRoles: 0,
            syntaxKind: SyntaxKind.IdentifierFunction,
          }),
          create(OccurrenceSchema, {
            range: [11, 5, 20],
            enclosingRange: [11, 0, 13, 1],
            symbol: validateFormat,
            symbolRoles: SymbolRole.Definition,
            syntaxKind: SyntaxKind.IdentifierFunctionDefinition,
          }),
        ],
      }),
      create(DocumentSchema, {
        language: 'dart',
        relativePath: 'lib/main.dart',
        positionEncoding: PositionEncoding.UTF16CodeUnitOffsetFromLineStart,
        symbols: [
          create(SymbolInformationSchema, {
            symbol: handleRequest,
            displayName: 'handleRequest',
            kind: SymbolInformation_Kind.Function,
            documentation: ['```dart\nbool handleRequest(JwtAuth auth, String token)\n```'],
          }),
          create(SymbolInformationSchema, {
            symbol: runSym,
            displayName: 'run',
            kind: SymbolInformation_Kind.Function,
            documentation: ['```dart\nbool run(String token)\n```'],
          }),
        ],
        occurrences: [
          create(OccurrenceSchema, {
            range: [0, 7, 38],
            symbol: authModule,
            symbolRoles: SymbolRole.Import,
            syntaxKind: SyntaxKind.IdentifierModule,
          }),
          create(OccurrenceSchema, {
            range: [2, 5, 18],
            enclosingRange: [2, 0, 4, 1],
            symbol: handleRequest,
            symbolRoles: SymbolRole.Definition,
            syntaxKind: SyntaxKind.IdentifierFunctionDefinition,
          }),
          create(OccurrenceSchema, {
            range: [2, 19, 26],
            symbol: jwtAuth,
            symbolRoles: 0,
            syntaxKind: SyntaxKind.IdentifierType,
          }),
          create(OccurrenceSchema, {
            range: [3, 14, 20],
            symbol: jwtAuthVerify,
            symbolRoles: 0,
            syntaxKind: SyntaxKind.IdentifierFunction,
          }),
          create(OccurrenceSchema, {
            range: [6, 5, 8],
            enclosingRange: [6, 0, 9, 1],
            symbol: runSym,
            symbolRoles: SymbolRole.Definition,
            syntaxKind: SyntaxKind.IdentifierFunctionDefinition,
          }),
          create(OccurrenceSchema, {
            range: [7, 15, 22],
            symbol: jwtAuth,
            symbolRoles: 0,
            syntaxKind: SyntaxKind.IdentifierType,
          }),
          create(OccurrenceSchema, {
            range: [8, 9, 22],
            symbol: handleRequest,
            symbolRoles: 0,
            syntaxKind: SyntaxKind.IdentifierFunction,
          }),
        ],
      }),
    ],
  });

  return toBinary(IndexSchema, index);
}

const FIXTURES = [
  {
    name: 'ts-demo',
    languages: ['typescript'],
    indexer: 'scip-typescript',
    scipFiles: ['index.scip'],
    generate(workDir, env) {
      return { generator: 'real', versionHint: runRegisteredIndexer('scip-typescript', { cwd: workDir, env }) };
    },
  },
  {
    name: 'rust-demo',
    languages: ['rust'],
    indexer: 'rust-analyzer',
    scipFiles: ['index.scip'],
    generate(workDir, env) {
      return { generator: 'real', versionHint: runRegisteredIndexer('rust-analyzer', { cwd: workDir, env }) };
    },
  },
  {
    name: 'js-demo',
    languages: ['javascript'],
    indexer: 'scip-typescript',
    scipFiles: ['index.scip'],
    generate(workDir, env) {
      return {
        generator: 'real',
        versionHint: runRegisteredIndexer('scip-typescript', { cwd: workDir, env, inferTsconfig: true }),
      };
    },
  },
  {
    name: 'go-demo',
    languages: ['go'],
    indexer: 'scip-go',
    scipFiles: ['index.scip'],
    generate(workDir, env) {
      return { generator: 'real', versionHint: runRegisteredIndexer('scip-go', { cwd: workDir, env }) };
    },
  },
  {
    name: 'py-demo',
    languages: ['python'],
    indexer: 'scip-python',
    scipFiles: ['index.scip'],
    generate(workDir, env) {
      return {
        generator: 'real',
        versionHint: runRegisteredIndexer('scip-python', { cwd: workDir, env, projectName: 'golden-py' }),
      };
    },
  },
  {
    name: 'c-demo',
    languages: ['c'],
    indexer: 'scip-clang',
    scipFiles: ['index.scip'],
    generate(workDir, env) {
      const clang = findCommand('clang', env) ?? 'clang';
      const compdb = [
        { directory: workDir, file: join(workDir, 'src/auth.c'), arguments: [clang, '-c', 'src/auth.c', '-Isrc', '-o', 'auth.o'] },
        { directory: workDir, file: join(workDir, 'src/main.c'), arguments: [clang, '-c', 'src/main.c', '-Isrc', '-o', 'main.o'] },
      ];
      fs.writeFileSync(join(workDir, 'compile_commands.json'), JSON.stringify(compdb, null, 2));
      return { generator: 'real', versionHint: runRegisteredIndexer('scip-clang', { cwd: workDir, env }) };
    },
  },
  {
    name: 'cpp-demo',
    languages: ['cpp'],
    indexer: 'scip-clang',
    scipFiles: ['index.scip'],
    generate(workDir, env) {
      const clangxx = findCommand('clang++', env) ?? 'clang++';
      const compdb = [
        { directory: workDir, file: join(workDir, 'src/auth.cpp'), arguments: [clangxx, '-std=c++17', '-c', 'src/auth.cpp', '-Isrc', '-o', 'auth.o'] },
        { directory: workDir, file: join(workDir, 'src/main.cpp'), arguments: [clangxx, '-std=c++17', '-c', 'src/main.cpp', '-Isrc', '-o', 'main.o'] },
      ];
      fs.writeFileSync(join(workDir, 'compile_commands.json'), JSON.stringify(compdb, null, 2));
      return { generator: 'real', versionHint: runRegisteredIndexer('scip-clang', { cwd: workDir, env }) };
    },
  },
  {
    name: 'java-demo',
    languages: ['java'],
    indexer: 'scip-java',
    scipFiles: ['index.scip'],
    generate(workDir, env) {
      return { generator: 'real', versionHint: runRegisteredIndexer('scip-java', { cwd: workDir, env, timeoutMs: 240_000 }) };
    },
  },
  {
    name: 'kotlin-demo',
    languages: ['kotlin'],
    indexer: 'scip-java',
    scipFiles: ['index.scip'],
    generate(workDir, env) {
      return { generator: 'real', versionHint: runRegisteredIndexer('scip-java', { cwd: workDir, env, timeoutMs: 240_000 }) };
    },
  },
  {
    name: 'scala-demo',
    languages: ['scala'],
    indexer: 'scip-java',
    scipFiles: ['index.scip'],
    generate(workDir, env) {
      return { generator: 'real', versionHint: runRegisteredIndexer('scip-java', { cwd: workDir, env, timeoutMs: 240_000 }) };
    },
  },
  {
    name: 'csharp-demo',
    languages: ['csharp'],
    indexer: 'scip-dotnet',
    scipFiles: ['index.scip'],
    generate(workDir, env) {
      return { generator: 'real', versionHint: runRegisteredIndexer('scip-dotnet', { cwd: workDir, env, timeoutMs: 240_000 }) };
    },
  },
  {
    name: 'ruby-demo',
    languages: ['ruby'],
    indexer: 'scip-ruby',
    scipFiles: ['index.scip'],
    generate(workDir, env) {
      return {
        generator: 'real',
        versionHint: runRegisteredIndexer('scip-ruby', { cwd: workDir, env, projectName: 'golden-ruby' }),
      };
    },
  },
  {
    name: 'php-demo',
    languages: ['php'],
    indexer: 'scip-php',
    scipFiles: ['index.scip'],
    generate(workDir, env) {
      runCmd('composer', ['install', '--no-interaction', '--quiet'], { cwd: workDir, env });
      runRegisteredIndexer('scip-php', { cwd: workDir, env });
      return { generator: 'real', versionHint: null };
    },
  },
  {
    name: 'dart-demo',
    languages: ['dart'],
    indexer: 'scip-dart',
    scipFiles: ['index.scip'],
    generate(workDir, env) {
      const dartSpec = INDEXER_BY_ID.get('scip-dart');
      if (dartSpec && findCommand(dartSpec.command, env) && findCommand('dart', env)) {
        runCmd('dart', ['pub', 'get'], { cwd: workDir, env });
        return { generator: 'real', versionHint: runRegisteredIndexer('scip-dart', { cwd: workDir, env }) };
      }
      fs.writeFileSync(join(workDir, 'index.scip'), buildSyntheticDartScip());
      return {
        generator: 'synthetic',
        versionHint: 'synthetic-1.4.0',
        notes: 'Serialized with @bufbuild/protobuf matching scip_dart conventions because scip_dart is not installed locally.',
      };
    },
  },
  {
    name: 'ada-demo',
    languages: ['ada'],
    indexer: 'scip-ada',
    scipFiles: ['index.scip'],
    generate(workDir, env) {
      return { generator: 'real', versionHint: runRegisteredIndexer('scip-ada', { cwd: workDir, env }) };
    },
  },
  {
    name: 'erlang-demo',
    languages: ['erlang'],
    indexer: 'scip-erlang',
    scipFiles: ['index.scip'],
    generate(workDir, env) {
      return { generator: 'real', versionHint: runRegisteredIndexer('scip-erlang', { cwd: workDir, env }) };
    },
  },
  {
    name: 'polyglot-demo',
    languages: ['go', 'typescript'],
    indexer: 'scip-typescript, scip-go',
    scipFiles: ['ts/index.scip', 'go/index.scip'],
    generate(workDir, env) {
      const tsVer = runRegisteredIndexer('scip-typescript', { cwd: join(workDir, 'ts'), env }) ?? 'unknown';
      const goVer = runRegisteredIndexer('scip-go', { cwd: join(workDir, 'go'), env }) ?? 'unknown';
      return { generator: 'real', versionHint: `scip-typescript ${tsVer}; scip-go ${goVer}` };
    },
  },
];

function loadExistingManifest() {
  if (!fs.existsSync(MANIFEST_PATH)) return { schemaVersion: 1, fixtures: {} };
  try {
    return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  } catch {
    return { schemaVersion: 1, fixtures: {} };
  }
}

function buildManifestEntry(spec, existingEntry, regenMeta) {
  const fixtureDir = join(GOLDEN_DIR, spec.name);
  const infos = spec.scipFiles
    .map((rel) => {
      const full = join(fixtureDir, rel);
      if (!fs.existsSync(full)) return null;
      return { rel, ...readScipToolInfo(full) };
    })
    .filter(Boolean);

  let indexerVersion = regenMeta?.versionHint ?? existingEntry?.indexerVersion ?? 'unknown';
  if (infos.length === 1 && infos[0].version) {
    indexerVersion = infos[0].version;
  } else if (infos.length > 1) {
    const parts = infos.map((info) => `${info.name || info.rel} ${info.version || 'unknown'}`);
    if (parts.some((p) => !p.endsWith('unknown'))) {
      indexerVersion = parts.join('; ');
    }
  }

  const generator = regenMeta?.generator ?? existingEntry?.generator ?? 'real';
  const entry = {
    languages: spec.languages,
    indexer: spec.indexer,
    generator,
    indexerVersion,
    scipFiles: spec.scipFiles,
  };
  const notes = regenMeta ? regenMeta.notes : existingEntry?.notes;
  if (notes) entry.notes = notes;
  return entry;
}

function writeManifest(manifest) {
  const sortedFixtures = {};
  for (const name of Object.keys(manifest.fixtures).sort()) {
    sortedFixtures[name] = manifest.fixtures[name];
  }
  fs.writeFileSync(MANIFEST_PATH, `${JSON.stringify({ schemaVersion: 1, fixtures: sortedFixtures }, null, 2)}\n`);
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--list')) {
    for (const f of FIXTURES) {
      console.log(`${f.name.padEnd(16)} [${f.languages.join(', ')}] (${f.indexer})`);
    }
    return;
  }

  const manifestOnly = args.includes('--manifest-only');
  const normalizeOnly = args.includes('--normalize-only');
  const requested = args.filter((a) => !a.startsWith('--'));
  const targets = requested.length > 0
    ? FIXTURES.filter((f) => requested.includes(f.name))
    : FIXTURES;

  if (requested.length > 0 && targets.length !== requested.length) {
    const known = new Set(FIXTURES.map((f) => f.name));
    const unknown = requested.filter((r) => !known.has(r));
    console.error(`Unknown fixture(s): ${unknown.join(', ')}`);
    process.exit(1);
  }

  const env = buildToolEnv();
  const manifest = loadExistingManifest();
  const failures = [];

  for (const spec of targets) {
    const fixtureDir = join(GOLDEN_DIR, spec.name);
    if (normalizeOnly) {
      let changed = 0;
      for (const relScip of spec.scipFiles) {
        const dstScip = join(fixtureDir, relScip);
        if (fs.existsSync(dstScip) && normalizeScipProjectRoot(dstScip, spec.name, relScip)) {
          changed++;
        }
      }
      if (changed > 0) console.log(`Normalized projectRoot in ${spec.name} (${changed} file(s))`);
      continue;
    }
    if (manifestOnly) {
      manifest.fixtures[spec.name] = buildManifestEntry(spec, manifest.fixtures[spec.name], null);
      continue;
    }

    const tmpBase = fs.mkdtempSync(join(tmpdir(), 'lore-golden-regen-'));
    const workDir = join(tmpBase, spec.name);
    try {
      copyFixtureSources(fixtureDir, workDir);
      process.stdout.write(`Generating ${spec.name} (${spec.indexer})... `);
      const regenMeta = spec.generate(workDir, env);

      for (const relScip of spec.scipFiles) {
        const srcScip = join(workDir, relScip);
        if (!fs.existsSync(srcScip)) {
          throw new Error(`Expected output ${relScip} was not produced`);
        }
        const dstScip = join(fixtureDir, relScip);
        fs.mkdirSync(dirname(dstScip), { recursive: true });
        fs.copyFileSync(srcScip, dstScip);
        normalizeScipProjectRoot(dstScip, spec.name, relScip);
      }

      const entry = buildManifestEntry(spec, manifest.fixtures[spec.name], regenMeta);
      manifest.fixtures[spec.name] = entry;
      const sizes = spec.scipFiles.map((rel) => `${fs.statSync(join(fixtureDir, rel)).size}B`).join(', ');
      console.log(`OK (${entry.generator}, ${entry.indexerVersion}, ${sizes})`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.log(`FAILED: ${msg}`);
      if (err && typeof err === 'object' && 'stderr' in err && err.stderr) {
        console.error(String(err.stderr).slice(0, 1000));
      }
      failures.push({ name: spec.name, error: msg });
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  }

  for (const spec of FIXTURES) {
    if (!manifest.fixtures[spec.name]) {
      const allExist = spec.scipFiles.every((rel) => fs.existsSync(join(GOLDEN_DIR, spec.name, rel)));
      if (allExist) {
        manifest.fixtures[spec.name] = buildManifestEntry(spec, null, null);
      }
    }
  }

  writeManifest(manifest);
  if (failures.length > 0) {
    console.error(`\n${failures.length} fixture(s) failed: ${failures.map((f) => f.name).join(', ')}`);
    process.exit(1);
  }
}

main();
