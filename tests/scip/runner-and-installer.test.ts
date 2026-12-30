import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DiscoveredUnit } from '../../src/discovery/units.js';
import {
  SCIP_INSTALL_SPECS,
  createDefaultInstallerIO,
  installScipIndexers,
  listScipInstallStatus,
  type InstallerIO,
} from '../../src/scip/installer.js';
import { collectScipIndexes, execFileCrossPlatform } from '../../src/scip/runner.js';
import { SymbolRole, buildScipBuffer } from '../helpers/scip-fixture.js';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(join(tmpdir(), 'lore-runner-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('scip/runner', () => {
  it('loads precomputed .scip files when runIndexers is false', async () => {
    const dir = makeTmpDir();
    const scipPath = join(dir, 'index.scip');
    fs.writeFileSync(scipPath, buildScipBuffer([]));

    const unit: DiscoveredUnit = {
      id: 'js-ts:.',
      rootPath: '.',
      absRootPath: dir,
      ecosystem: 'js-ts',
      languages: ['typescript'],
      manifestPath: 'tsconfig.json',
      manifestHash: null,
      files: ['a.ts'],
    };

    const res = await collectScipIndexes({
      canonicalRoot: dir,
      units: [unit],
      scipFiles: [scipPath],
      runIndexers: false,
    });
    expect(res.indexes).toHaveLength(1);
    expect(res.unitRecords[0]!.status).toBe('unindexed');
    expect(res.unitRecords[0]!.indexer).toBe('precomputed');

    const emptySkip = await collectScipIndexes({
      canonicalRoot: dir,
      units: [unit],
      runIndexers: false,
    });
    expect(emptySkip.unitRecords[0]!.status).toBe('skipped');
  });

  it('executes a real subprocess custom SCIP indexer via defaultExecIndexer', async () => {
    const dir = fs.realpathSync(makeTmpDir());
    const scriptPath = join(dir, 'fake-indexer.mjs');
    const scipPayload = Buffer.from(buildScipBuffer([{
      relativePath: 'app.zig',
      language: 'zig',
      symbols: [{ symbol: 'scip-zig . pkg 1 app/main().', displayName: 'main', kind: 17 }],
      occurrences: [{ range: [0, 0, 4], symbol: 'scip-zig . pkg 1 app/main().', symbolRoles: SymbolRole.Definition }],
    }])).toString('base64');

    fs.writeFileSync(scriptPath, [
      `#!${process.execPath}`,
      'import * as fs from "node:fs";',
      'const outIdx = process.argv.indexOf("--output");',
      `fs.writeFileSync(process.argv[outIdx + 1], Buffer.from("${scipPayload}", "base64"));`,
    ].join('\n'), { mode: 0o755 });

    const unit: DiscoveredUnit = {
      id: 'zig:.',
      rootPath: '.',
      absRootPath: dir,
      ecosystem: 'zig',
      languages: ['zig'],
      manifestPath: 'build.zig',
      manifestHash: null,
      files: ['app.zig'],
    };

    const res = await collectScipIndexes({
      canonicalRoot: dir,
      units: [unit],
      indexers: [{
        id: 'fake-zig',
        languages: ['zig'],
        command: process.execPath,
        args: [scriptPath, '--output', '{output}'],
      }],
    });
    expect(res.unitRecords[0]!.status).toBe('indexed');
    expect(res.indexes).toHaveLength(1);

    // Indexer that writes `index.scip` directly to cwd (no `{output}` arg, like scip-php)
    const cwdDir = fs.realpathSync(makeTmpDir());
    const cwdRes = await collectScipIndexes({
      canonicalRoot: cwdDir,
      units: [{
        id: 'php:.',
        rootPath: '.',
        absRootPath: cwdDir,
        ecosystem: 'php',
        languages: ['php'],
        manifestPath: 'composer.json',
        manifestHash: null,
        files: ['src/App.php'],
      }],
      resolveCommand: () => '/bin/scip-php',
      exec: async (_cmd, _args, opts) => {
        fs.writeFileSync(join(opts.cwd, 'index.scip'), buildScipBuffer([]));
      },
    });
    expect(cwdRes.unitRecords[0]!.status).toBe('indexed');
    expect(cwdRes.indexes).toHaveLength(1);
    expect(fs.existsSync(join(cwdDir, 'index.scip'))).toBe(false);

    // Pre-existing `index.scip` is backed up & restored (never clobbered or mis-ingested as fresh output)
    const preexistingBytes = Buffer.from('PREEXISTING_SENTINEL');
    const freshBytes = Buffer.from(buildScipBuffer([{
      relativePath: 'src/App.php',
      language: 'php',
      occurrences: [{ range: [0, 0, 3], symbol: 'scip-php composer p 1 App#', symbolRoles: SymbolRole.Definition }],
    }]));
    fs.writeFileSync(join(cwdDir, 'index.scip'), preexistingBytes);

    const cwdWithPreexisting = await collectScipIndexes({
      canonicalRoot: cwdDir,
      units: [{
        id: 'php:.',
        rootPath: '.',
        absRootPath: cwdDir,
        ecosystem: 'php',
        languages: ['php'],
        manifestPath: 'composer.json',
        manifestHash: null,
        files: ['src/App.php'],
      }],
      resolveCommand: () => '/bin/scip-php',
      exec: async (_cmd, _args, opts) => {
        expect(fs.existsSync(join(opts.cwd, 'index.scip'))).toBe(false);
        fs.writeFileSync(join(opts.cwd, 'index.scip'), freshBytes);
      },
    });
    expect(cwdWithPreexisting.unitRecords[0]!.status).toBe('indexed');
    expect(Buffer.from(cwdWithPreexisting.indexes[0]!.buffer).equals(freshBytes)).toBe(true);
    expect(fs.readFileSync(join(cwdDir, 'index.scip')).equals(preexistingBytes)).toBe(true);

    const cwdSilentNoOutput = await collectScipIndexes({
      canonicalRoot: cwdDir,
      units: [{
        id: 'php:.',
        rootPath: '.',
        absRootPath: cwdDir,
        ecosystem: 'php',
        languages: ['php'],
        manifestPath: 'composer.json',
        manifestHash: null,
        files: ['src/App.php'],
      }],
      resolveCommand: () => '/bin/scip-php',
      exec: async () => { /* exits cleanly without writing index.scip */ },
    });
    expect(cwdSilentNoOutput.unitRecords[0]!.status).toBe('failed');
    expect(cwdSilentNoOutput.unitRecords[0]!.error).toContain('without writing');
    expect(fs.readFileSync(join(cwdDir, 'index.scip')).equals(preexistingBytes)).toBe(true);
  });

  it('enforces per-indexer timeoutMs on hung subprocesses and preserves unit ordering under bounded concurrency', async () => {
    const dir = fs.realpathSync(makeTmpDir());
    const hangScript = join(dir, 'hang.mjs');
    fs.writeFileSync(hangScript, 'setTimeout(() => {}, 30_000);\n');

    const unit: DiscoveredUnit = {
      id: 'zig:.',
      rootPath: '.',
      absRootPath: dir,
      ecosystem: 'zig',
      languages: ['zig'],
      manifestPath: 'build.zig',
      manifestHash: null,
      files: ['app.zig'],
    };

    const timedOut = await collectScipIndexes({
      canonicalRoot: dir,
      units: [unit],
      timeoutMs: 200,
      indexers: [{
        id: 'hanging-zig',
        languages: ['zig'],
        command: process.execPath,
        args: [hangScript, '{output}'],
      }],
    });
    expect(timedOut.unitRecords[0]!.status).toBe('failed');
    expect(timedOut.unitRecords[0]!.error).toBeTruthy();

    // Concurrency bounding & deterministic ordering across out-of-order completion
    const multiUnits: DiscoveredUnit[] = [0, 1, 2, 3, 4].map((i) => ({
      id: `js-ts:pkg-${i}`,
      rootPath: `pkg-${i}`,
      absRootPath: dir,
      ecosystem: 'js-ts',
      languages: ['typescript'],
      manifestPath: `pkg-${i}/tsconfig.json`,
      manifestHash: null,
      files: [`pkg-${i}/index.ts`],
    }));
    fs.writeFileSync(join(dir, 'tsconfig.json'), '{}');

    let active = 0;
    let maxActive = 0;
    let idxCounter = 0;
    const concRes = await collectScipIndexes({
      canonicalRoot: dir,
      units: multiUnits,
      concurrency: 2,
      resolveCommand: () => '/bin/scip-typescript',
      exec: async (_cmd, args) => {
        active++;
        maxActive = Math.max(maxActive, active);
        const myOrder = idxCounter++;
        await new Promise((r) => setTimeout(r, (5 - myOrder) * 15));
        active--;
        const outPath = args[args.indexOf('--output') + 1]!;
        fs.writeFileSync(outPath, buildScipBuffer([]));
      },
    });
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(concRes.unitRecords.map((u) => u.id)).toEqual(multiUnits.map((u) => u.id));
    expect(concRes.unitRecords.every((u) => u.status === 'indexed')).toBe(true);
  });

  it.runIf(process.platform === 'win32')('wraps Windows .cmd shims via cmd.exe with spaces and metacharacters', async () => {
    const dir = fs.realpathSync(makeTmpDir());
    const spacedDir = join(dir, 'dir with spaces');
    fs.mkdirSync(spacedDir, { recursive: true });
    const shimPath = join(spacedDir, 'fake-indexer.cmd');
    const outFile = join(spacedDir, 'out & result.txt');
    fs.writeFileSync(
      shimPath,
      '@echo off\r\nsetlocal EnableDelayedExpansion\r\nset "ARG1=%~1"\r\necho !ARG1! > "%~2"\r\n',
    );

    await execFileCrossPlatform(shimPath, ['hello & world', outFile], { cwd: spacedDir, timeoutMs: 10_000 });
    expect(fs.existsSync(outFile)).toBe(true);
    expect(fs.readFileSync(outFile, 'utf8')).toContain('hello & world');
  });

  it('executes unit indexers, handles missing commands/compdb/output, and records failures cleanly', async () => {
    const dir = makeTmpDir();
    fs.mkdirSync(join(dir, 'c-with-db'), { recursive: true });
    fs.writeFileSync(join(dir, 'c-with-db', 'compile_commands.json'), '[]');
    fs.mkdirSync(join(dir, 'c-no-db'), { recursive: true });
    fs.mkdirSync(join(dir, 'js-only'), { recursive: true });
    fs.writeFileSync(join(dir, 'js-only', 'package.json'), '{}');
    fs.mkdirSync(join(dir, 'py-svc'), { recursive: true });

    const units: DiscoveredUnit[] = [
      { id: 'js-ts:.', rootPath: '.', absRootPath: dir, ecosystem: 'js-ts', languages: ['typescript'], manifestPath: 'tsconfig.json', manifestHash: null, files: ['a.ts'] },
      { id: 'js-ts:js-only', rootPath: 'js-only', absRootPath: join(dir, 'js-only'), ecosystem: 'js-ts', languages: ['javascript'], manifestPath: 'js-only/package.json', manifestHash: null, files: ['js-only/a.js'] },
      { id: 'go:go', rootPath: 'go', absRootPath: dir, ecosystem: 'go', languages: ['go'], manifestPath: 'go/go.mod', manifestHash: null, files: ['go/main.go'] },
      { id: 'python:py', rootPath: 'py', absRootPath: dir, ecosystem: 'python', languages: ['python'], manifestPath: null, manifestHash: null, files: ['py/a.py'] },
      { id: 'python:py-svc', rootPath: 'py-svc', absRootPath: join(dir, 'py-svc'), ecosystem: 'python', languages: ['python'], manifestPath: 'py-svc/pyproject.toml', manifestHash: null, files: ['py-svc/a.py'] },
      { id: 'rust:rs', rootPath: 'rs', absRootPath: dir, ecosystem: 'rust', languages: ['rust'], manifestPath: 'rs/Cargo.toml', manifestHash: null, files: ['rs/lib.rs'] },
      { id: 'c-family:c-no-db', rootPath: 'c-no-db', absRootPath: join(dir, 'c-no-db'), ecosystem: 'c-family', languages: ['c'], manifestPath: null, manifestHash: null, files: ['c-no-db/a.c'] },
      { id: 'c-family:c-with-db', rootPath: 'c-with-db', absRootPath: join(dir, 'c-with-db'), ecosystem: 'c-family', languages: ['c'], manifestPath: 'c-with-db/compile_commands.json', manifestHash: null, files: ['c-with-db/a.c'] },
      { id: 'bash:sh', rootPath: 'sh', absRootPath: dir, ecosystem: 'bash', languages: ['bash'], manifestPath: null, manifestHash: null, files: ['sh/run.sh'] },
    ];

    fs.writeFileSync(join(dir, 'tsconfig.json'), '{}');
    const capturedArgs = new Map<string, string[]>();

    const res = await collectScipIndexes({
      canonicalRoot: dir,
      units,
      resolveCommand: (cmd, cwd) => (cmd === 'scip-python' && cwd === dir ? null : `/bin/${cmd}`),
      exec: async (cmd, args, opts) => {
        capturedArgs.set(`${cmd}@${opts.cwd}`, args);
        if (cmd.endsWith('rust-analyzer')) throw new Error('cargo check failed');
        if (cmd.endsWith('scip-go')) return; // exits without writing output file
        const outArg = args.find((a) => a.includes('index.scip'))!;
        const outPath = outArg.includes('=') ? outArg.split('=')[1]! : outArg;
        fs.writeFileSync(outPath, buildScipBuffer([{
          relativePath: 'a.ts',
          occurrences: [{ range: [0, 0, 3], symbol: 'scip-typescript npm p 1 a/f().', symbolRoles: SymbolRole.Definition }],
        }]));
      },
    });

    const byId = new Map(res.unitRecords.map((u) => [u.id, u]));
    expect(byId.get('js-ts:.')?.status).toBe('indexed');
    expect(byId.get('js-ts:js-only')?.status).toBe('indexed');
    expect(capturedArgs.get(`/bin/scip-typescript@${join(dir, 'js-only')}`)).toContain('--infer-tsconfig');
    expect(capturedArgs.get(`/bin/scip-typescript@${dir}`)).not.toContain('--infer-tsconfig');
    expect(capturedArgs.get(`/bin/scip-python@${join(dir, 'py-svc')}`)).toContain('py-svc');
    expect(byId.get('go:go')?.status).toBe('failed');
    expect(byId.get('go:go')?.error).toContain('without writing');
    expect(byId.get('python:py')?.status).toBe('skipped');
    expect(byId.get('python:py-svc')?.status).toBe('indexed');
    expect(byId.get('rust:rs')?.status).toBe('failed');
    expect(byId.get('rust:rs')?.error).toContain('cargo check failed');
    expect(byId.get('c-family:c-no-db')?.status).toBe('skipped');
    expect(byId.get('c-family:c-no-db')?.error).toContain('compile_commands.json not found');
    expect(byId.get('c-family:c-with-db')?.status).toBe('indexed');
    expect(byId.get('bash:sh')?.status).toBe('unindexed');
    expect(res.indexes).toHaveLength(4);
  });

  it('uses declarative inferTsconfig and runs distinct per-language overrides in a shared-ecosystem unit', async () => {
    const dir = fs.realpathSync(makeTmpDir());
    const jsUnitDir = join(dir, 'js-pkg');
    const jvmUnitDir = join(dir, 'jvm-pkg');
    fs.mkdirSync(jsUnitDir, { recursive: true });
    fs.mkdirSync(jvmUnitDir, { recursive: true });
    fs.writeFileSync(join(jsUnitDir, 'package.json'), '{}');

    const captured = new Map<string, string[]>();
    const res = await collectScipIndexes({
      canonicalRoot: dir,
      units: [
        {
          id: 'js-ts:js-pkg',
          rootPath: 'js-pkg',
          absRootPath: jsUnitDir,
          ecosystem: 'js-ts',
          languages: ['typescript'],
          manifestPath: 'js-pkg/package.json',
          manifestHash: null,
          files: ['js-pkg/a.ts'],
        },
        {
          id: 'jvm:jvm-pkg',
          rootPath: 'jvm-pkg',
          absRootPath: jvmUnitDir,
          ecosystem: 'jvm',
          languages: ['java', 'scala'],
          manifestPath: 'jvm-pkg/pom.xml',
          manifestHash: null,
          files: ['jvm-pkg/A.java', 'jvm-pkg/B.scala'],
        },
      ],
      indexers: [
        {
          id: 'ts-wrapper',
          languages: ['typescript'],
          command: 'my-ts-wrapper',
          args: ['index', '--output', '{output}'],
          inferTsconfig: true,
        },
        {
          id: 'custom-scala',
          languages: ['scala'],
          command: 'my-scala-indexer',
          args: ['--output', '{output}'],
        },
      ],
      resolveCommand: (cmd) => `/bin/${cmd}`,
      exec: async (cmd, args) => {
        captured.set(cmd, args);
        const outIdx = args.indexOf('--output');
        fs.writeFileSync(args[outIdx + 1]!, buildScipBuffer([]));
      },
    });

    // Custom spec with different id still gets --infer-tsconfig via declarative property
    expect(captured.get('/bin/my-ts-wrapper')).toContain('--infer-tsconfig');

    // Mixed JVM unit runs both scip-java (for java) and custom-scala (for scala)
    expect(captured.has('/bin/scip-java')).toBe(true);
    expect(captured.has('/bin/my-scala-indexer')).toBe(true);
    const jvmRecord = res.unitRecords.find((u) => u.id === 'jvm:jvm-pkg')!;
    expect(jvmRecord.status).toBe('indexed');
    expect(jvmRecord.indexer).toBe('scip-java, custom-scala');
    expect(res.indexes).toHaveLength(3);

    // Partial failure in a multi-indexer unit surfaces status: 'failed' while preserving the succeeded index
    const partialRes = await collectScipIndexes({
      canonicalRoot: dir,
      units: [{
        id: 'jvm:jvm-pkg',
        rootPath: 'jvm-pkg',
        absRootPath: jvmUnitDir,
        ecosystem: 'jvm',
        languages: ['java', 'scala'],
        manifestPath: 'jvm-pkg/pom.xml',
        manifestHash: null,
        files: ['jvm-pkg/A.java', 'jvm-pkg/B.scala'],
      }],
      indexers: [{
        id: 'custom-scala',
        languages: ['scala'],
        command: 'my-scala-indexer',
        args: ['--output', '{output}'],
      }],
      resolveCommand: (cmd) => `/bin/${cmd}`,
      exec: async (cmd, args) => {
        if (cmd.endsWith('my-scala-indexer')) throw new Error('scala failed');
        const outIdx = args.indexOf('--output');
        fs.writeFileSync(args[outIdx + 1]!, buildScipBuffer([]));
      },
    });
    expect(partialRes.unitRecords[0]!.status).toBe('failed');
    expect(partialRes.unitRecords[0]!.error).toContain('scala failed');
    expect(partialRes.indexes).toHaveLength(1);
  });

  it('passes per-indexer env overrides and cwd (relative or absolute) to real subprocesses without mutating process.env', async () => {
    const root = fs.realpathSync(makeTmpDir());
    const subUnitDir = join(root, 'packages', 'app');
    const relWorkDir = join(root, 'tools', 'runner');
    const absWorkDir = fs.realpathSync(makeTmpDir());
    fs.mkdirSync(subUnitDir, { recursive: true });
    fs.mkdirSync(relWorkDir, { recursive: true });

    const captureFile = join(root, 'captured.json');
    const scriptPath = join(root, 'env-cwd-indexer.mjs');
    const scipPayload = Buffer.from(buildScipBuffer([])).toString('base64');
    fs.writeFileSync(scriptPath, [
      'import * as fs from "node:fs";',
      'const outIdx = process.argv.indexOf("--output");',
      `fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({`,
      '  cwd: fs.realpathSync(process.cwd()),',
      '  customFlag: process.env.LORE_TEST_CUSTOM_FLAG ?? null,',
      '  hasPath: Boolean(process.env.PATH),',
      '}));',
      `fs.writeFileSync(process.argv[outIdx + 1], Buffer.from("${scipPayload}", "base64"));`,
    ].join('\n'));

    const unit: DiscoveredUnit = {
      id: 'zig:packages/app',
      rootPath: 'packages/app',
      absRootPath: subUnitDir,
      ecosystem: 'zig',
      languages: ['zig'],
      manifestPath: 'packages/app/build.zig',
      manifestHash: null,
      files: ['packages/app/app.zig'],
    };

    // 1. Relative cwd (resolved against canonicalRoot) + env merge
    const relRes = await collectScipIndexes({
      canonicalRoot: root,
      units: [unit],
      indexers: [{
        id: 'env-cwd-zig',
        languages: ['zig'],
        command: process.execPath,
        args: [scriptPath, '--output', '{output}'],
        env: { LORE_TEST_CUSTOM_FLAG: 'from-spec' },
        cwd: 'tools/runner',
      }],
    });
    expect(relRes.unitRecords[0]!.status).toBe('indexed');
    expect(process.env.LORE_TEST_CUSTOM_FLAG).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(captureFile, 'utf8'))).toEqual({
      cwd: relWorkDir,
      customFlag: 'from-spec',
      hasPath: true,
    });

    // 2. Absolute cwd
    const absRes = await collectScipIndexes({
      canonicalRoot: root,
      units: [unit],
      indexers: [{
        id: 'env-cwd-zig',
        languages: ['zig'],
        command: process.execPath,
        args: [scriptPath, '--output', '{output}'],
        cwd: absWorkDir,
      }],
    });
    expect(absRes.unitRecords[0]!.status).toBe('indexed');
    expect(JSON.parse(fs.readFileSync(captureFile, 'utf8'))).toEqual({
      cwd: absWorkDir,
      customFlag: null,
      hasPath: true,
    });

    // 3. spec.env.PATH is honored when resolving spec.command
    const customBinDir = join(root, 'custom-bin');
    fs.mkdirSync(customBinDir, { recursive: true });
    const binName = process.platform === 'win32' ? 'my-custom-scip.cmd' : 'my-custom-scip';
    fs.writeFileSync(
      join(customBinDir, binName),
      process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n',
      { mode: 0o755 },
    );

    let resolvedExecPath = '';
    const pathRes = await collectScipIndexes({
      canonicalRoot: root,
      units: [unit],
      indexers: [{
        id: 'path-env-zig',
        languages: ['zig'],
        command: 'my-custom-scip',
        args: ['--output', '{output}'],
        env: { PATH: customBinDir },
      }],
      exec: async (cmd, args) => {
        resolvedExecPath = cmd;
        fs.writeFileSync(args[args.indexOf('--output') + 1]!, buildScipBuffer([]));
      },
    });
    expect(pathRes.unitRecords[0]!.status).toBe('indexed');
    expect(resolvedExecPath.toLowerCase()).toBe(join(customBinDir, binName).toLowerCase());
  });
});

describe('scip/installer', () => {
  const DEFAULT_TARBALL_PAYLOAD = Buffer.from('fake-scip-go-tarball');
  const DEFAULT_TARBALL_SHA256 = createHash('sha256').update(DEFAULT_TARBALL_PAYLOAD).digest('hex');

  function makeTarExtractMock(files: Set<string>): InstallerIO['execFile'] {
    return async (cmd, args) => {
      if (cmd === 'tar') {
        const destIdx = args.indexOf('-C');
        const tarPath = args[1] ?? '';
        const binName = tarPath.includes('scip-erlang') ? 'scip-erlang' : 'scip-go';
        if (destIdx >= 0) files.add(join(args[destIdx + 1]!, binName));
      }
    };
  }

  function makeMockIO(
    overrides: Partial<InstallerIO> = {},
    files: Set<string> = new Set<string>(),
  ): InstallerIO {
    return {
      existsSync: (p) => files.has(p),
      readFileSync: () => DEFAULT_TARBALL_PAYLOAD,
      mkdirSync: () => {},
      chmodSync: () => {},
      unlinkSync: (p) => { files.delete(p); },
      downloadFile: async (_url, dest) => { files.add(dest); },
      downloadText: async (url) => {
        if (url.endsWith('SHA256SUMS.txt')) {
          return [
            `${DEFAULT_TARBALL_SHA256}  scip-erlang-v0.3.0-aarch64-apple-darwin.tar.gz`,
            `${DEFAULT_TARBALL_SHA256}  scip-erlang-v0.3.0-x86_64-apple-darwin.tar.gz`,
            `${DEFAULT_TARBALL_SHA256}  scip-erlang-v0.3.0-x86_64-unknown-linux-gnu.tar.gz`,
            `${DEFAULT_TARBALL_SHA256}  scip-erlang-v0.3.0-aarch64-unknown-linux-gnu.tar.gz`,
          ].join('\n');
        }
        return `${DEFAULT_TARBALL_SHA256}  scip-go-darwin-arm64.tar.gz\n`;
      },
      getLatestReleaseTag: async () => 'v0.3.0',
      execFile: makeTarExtractMock(files),
      resolveExecutable: (cmd) => (cmd === 'npm' || cmd === 'dotnet' || cmd === 'cs' || cmd === 'dart' ? `/usr/bin/${cmd}` : null),
      getPlatformArch: () => ({ os: 'darwin', cpu: 'arm64' }),
      getLoreBinDir: () => '/tmp/lore-bin',
      getLoreNpmDir: () => '/tmp/lore-npm',
      ...overrides,
    };
  }

  it('lists availability and installs across all methods and failure paths', async () => {
    const status = listScipInstallStatus({
      resolveExecutable: (cmd) => (cmd === 'scip-typescript' ? '/usr/local/bin/scip-typescript' : null),
    });
    expect(status.length).toBe(SCIP_INSTALL_SPECS.length);
    expect(status.find((s) => s.command === 'scip-typescript')?.available).toBe(true);
    expect(status.find((s) => s.command === 'scip-go')?.available).toBe(false);

    const results = await installScipIndexers({ io: makeMockIO() });
    const byCmd = new Map(results.map((r) => [r.command, r]));

    expect(byCmd.get('scip-typescript')?.installed).toBe(true);
    expect(byCmd.get('scip-python')?.installed).toBe(true);
    expect(byCmd.get('scip-go')?.installed).toBe(true);
    expect(byCmd.get('scip-clang')?.installed).toBe(true);
    expect(byCmd.get('scip-ruby')?.installed).toBe(true);
    expect(byCmd.get('scip-dotnet')?.installed).toBe(true);
    expect(byCmd.get('scip-java')?.installed).toBe(true);
    expect(byCmd.get('scip_dart')?.installed).toBe(true);
    expect(byCmd.get('scip_ada')?.installed).toBe(true);
    expect(byCmd.get('scip-erlang')?.installed).toBe(true);
    expect(byCmd.get('rust-analyzer')?.installed).toBe(false);
    expect(byCmd.get('rust-analyzer')?.error).toContain('Manual install required');

    // Linux x64, Linux arm64, and unsupported Windows x64 asset naming coverage
    const linuxRes = await installScipIndexers({
      languages: ['c', 'ruby', 'go'],
      io: makeMockIO({ getPlatformArch: () => ({ os: 'linux', cpu: 'x64' }) }),
    });
    expect(linuxRes.every((r) => r.installed)).toBe(true);

    const linuxArmRes = await installScipIndexers({
      languages: ['go'],
      io: makeMockIO({ getPlatformArch: () => ({ os: 'linux', cpu: 'arm64' }) }),
    });
    expect(linuxArmRes[0]!.installed).toBe(true);

    const winUnsupportedGo = await installScipIndexers({
      languages: ['go'],
      io: makeMockIO({ getPlatformArch: () => ({ os: 'win32', cpu: 'x64' }) }),
    });
    expect(winUnsupportedGo[0]!.installed).toBe(false);
    expect(winUnsupportedGo[0]!.error).toContain('go install');

    // Already-available & language filter
    const filtered = await installScipIndexers({
      languages: ['typescript'],
      io: makeMockIO({ resolveExecutable: () => '/bin/scip-typescript' }),
    });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.alreadyAvailable).toBe(true);

    // Missing tools (npm, dotnet, coursier, dart), missing GitHub release, missing extracted binary, and download error
    const missingTools = await installScipIndexers({
      languages: ['typescript', 'csharp', 'java', 'dart'],
      io: makeMockIO({ resolveExecutable: () => null }),
    });
    expect(missingTools.every((r) => !r.installed)).toBe(true);

    const noRelease = await installScipIndexers({
      languages: ['go'],
      io: makeMockIO({ getLatestReleaseTag: async () => null }),
    });
    expect(noRelease[0]!.error).toContain('No GitHub releases');

    const badTar = await installScipIndexers({
      languages: ['go'],
      io: makeMockIO({ execFile: async () => {} }),
    });
    expect(badTar[0]!.error).toContain('did not extract');

    const dlError = await installScipIndexers({
      languages: ['c'],
      io: makeMockIO({ downloadFile: async () => { throw new Error('network down'); } }),
    });
    expect(dlError[0]!.error).toContain('network down');

    const unsupported = await installScipIndexers({
      languages: ['c', 'ruby', 'go'],
      io: makeMockIO({ getPlatformArch: () => ({ os: 'win32', cpu: 'ia32' }) }),
    });
    expect(unsupported.every((r) => !r.installed && r.error?.includes('No prebuilt binary'))).toBe(true);

    // scip-php manual instructions point to the valid upstream repository
    const phpSpec = SCIP_INSTALL_SPECS.find((s) => s.command === 'scip-php');
    expect(phpSpec?.manualInstructions).toContain('https://github.com/davidrjenni/scip-php');
    expect(phpSpec?.manualInstructions).not.toContain('nicovank/scip-php');
  });

  it('verifies SHA-256 checksums and cleans up archives on mismatch, malformed, or missing checksums', async () => {
    // Valid checksum in standard sha256sum format passes
    const validRes = await installScipIndexers({
      languages: ['go'],
      io: makeMockIO({
        downloadText: async () => `${DEFAULT_TARBALL_SHA256}  scip-go-darwin-arm64.tar.gz\n`,
      }),
    });
    expect(validRes[0]?.installed).toBe(true);

    // Valid bare uppercase hex checksum passes
    const bareRes = await installScipIndexers({
      languages: ['go'],
      io: makeMockIO({
        downloadText: async () => `${DEFAULT_TARBALL_SHA256.toUpperCase()}\n`,
      }),
    });
    expect(bareRes[0]?.installed).toBe(true);

    // Checksum mismatch fails cleanly, deletes downloaded archive, and skips extraction
    const mismatchFiles = new Set<string>();
    const unlinked: string[] = [];
    let tarRan = false;
    const mismatchRes = await installScipIndexers({
      languages: ['go'],
      io: makeMockIO({
        unlinkSync: (p) => { unlinked.push(p); mismatchFiles.delete(p); },
        downloadText: async () => `${'0'.repeat(64)}  scip-go-darwin-arm64.tar.gz\n`,
        execFile: async (cmd) => { if (cmd === 'tar') tarRan = true; },
      }, mismatchFiles),
    });
    expect(mismatchRes[0]?.installed).toBe(false);
    expect(mismatchRes[0]?.error).toContain('SHA-256 checksum mismatch');
    expect(tarRan).toBe(false);
    expect(unlinked).toContain(join('/tmp/lore-bin', 'scip-go.tar.gz'));
    expect(mismatchFiles.size).toBe(0);

    // Malformed checksum text fails cleanly and deletes downloaded archive
    const malformedFiles = new Set<string>();
    const malformedRes = await installScipIndexers({
      languages: ['go'],
      io: makeMockIO({
        downloadText: async () => 'not-a-valid-sha256\n',
      }, malformedFiles),
    });
    expect(malformedRes[0]?.installed).toBe(false);
    expect(malformedRes[0]?.error).toContain('Malformed SHA-256 checksum');
    expect(malformedFiles.size).toBe(0);

    // HTTP 404 / download error fetching .sha256 fails cleanly, skips extraction, and deletes downloaded archive
    const missingChecksumFiles = new Set<string>();
    const unlinkedMissing: string[] = [];
    let tarRanOnMissing = false;
    const missingChecksumRes = await installScipIndexers({
      languages: ['go'],
      io: makeMockIO({
        unlinkSync: (p) => { unlinkedMissing.push(p); missingChecksumFiles.delete(p); },
        downloadText: async (url) => { throw new Error(`Failed to download ${url}: HTTP 404`); },
        execFile: async (cmd) => { if (cmd === 'tar') tarRanOnMissing = true; },
      }, missingChecksumFiles),
    });
    expect(missingChecksumRes[0]?.installed).toBe(false);
    expect(missingChecksumRes[0]?.error).toContain('HTTP 404');
    expect(tarRanOnMissing).toBe(false);
    expect(unlinkedMissing).toContain(join('/tmp/lore-bin', 'scip-go.tar.gz'));
    expect(missingChecksumFiles.size).toBe(0);
  });

  it('rejects symlinks and non-regular files extracted from tarballs', async () => {
    const symlinkFiles = new Set<string>();
    const symlinkRes = await installScipIndexers({
      languages: ['go'],
      io: makeMockIO({
        lstatSync: () => ({ isFile: () => false, isSymbolicLink: () => true }),
      }, symlinkFiles),
    });
    expect(symlinkRes[0]?.installed).toBe(false);
    expect(symlinkRes[0]?.error).toContain('symlink');
    expect(symlinkFiles.has(join('/tmp/lore-bin', 'scip-go'))).toBe(false);

    const nonRegularFiles = new Set<string>();
    const nonRegularRes = await installScipIndexers({
      languages: ['go'],
      io: makeMockIO({
        lstatSync: () => ({ isFile: () => false, isSymbolicLink: () => false }),
      }, nonRegularFiles),
    });
    expect(nonRegularRes[0]?.installed).toBe(false);
    expect(nonRegularRes[0]?.error).toContain('non-regular file');
    expect(nonRegularFiles.has(join('/tmp/lore-bin', 'scip-go'))).toBe(false);
  });

  it('bootstraps scip-java into ~/.lore/bin via coursier and resolves the installed path', async () => {
    const destPath = join('/tmp/lore-bin', 'scip-java');
    let javaInstalled = false;
    let capturedArgs: string[] = [];
    const coursierRes = await installScipIndexers({
      languages: ['java'],
      io: makeMockIO({
        resolveExecutable: (cmd) => {
          if (cmd === 'cs') return '/usr/local/bin/cs';
          if (cmd === 'scip-java' && javaInstalled) return destPath;
          return null;
        },
        execFile: async (cmd, args) => {
          if (cmd === '/usr/local/bin/cs') {
            capturedArgs = args;
            javaInstalled = true;
          }
        },
      }),
    });
    expect(coursierRes[0]?.installed).toBe(true);
    expect(coursierRes[0]?.path).toBe(destPath);
    expect(capturedArgs).toEqual([
      'bootstrap',
      '-f',
      '-o',
      destPath,
      'org.scip-code:scip-java:latest.release',
      '--main',
      'org.scip_code.scip_java.ScipJava',
    ]);

    // Windows passes --bat=true and falls back to <dest>.bat
    let winArgs: string[] = [];
    const winRes = await installScipIndexers({
      languages: ['java'],
      io: makeMockIO({
        getPlatformArch: () => ({ os: 'win32', cpu: 'x64' }),
        resolveExecutable: (cmd) => (cmd === 'coursier' ? 'C:\\coursier.exe' : null),
        execFile: async (_cmd, args) => { winArgs = args; },
      }),
    });
    expect(winRes[0]?.installed).toBe(true);
    expect(winRes[0]?.path).toBe(`${destPath}.bat`);
    expect(winArgs).toContain('--bat=true');
  });

  it('activates scip_dart via dart pub global activate and resolves the installed path', async () => {
    const installedBin = join(homedir(), '.pub-cache', 'bin', 'scip_dart');
    let dartActivated = false;
    let capturedCmd = '';
    let capturedArgs: string[] = [];

    const dartRes = await installScipIndexers({
      languages: ['dart'],
      io: makeMockIO({
        resolveExecutable: (cmd) => {
          if (cmd === 'dart') return '/opt/homebrew/bin/dart';
          if (cmd === 'scip_dart' && dartActivated) return installedBin;
          return null;
        },
        execFile: async (cmd, args) => {
          capturedCmd = cmd;
          capturedArgs = args;
          dartActivated = true;
        },
      }),
    });
    expect(dartRes[0]?.installed).toBe(true);
    expect(dartRes[0]?.path).toBe(installedBin);
    expect(capturedCmd).toBe('/opt/homebrew/bin/dart');
    expect(capturedArgs).toEqual(['pub', 'global', 'activate', 'scip_dart']);

    // Falls back to ~/.pub-cache/bin/scip_dart on Unix when resolveExecutable still returns null
    const unixFallbackRes = await installScipIndexers({
      languages: ['dart'],
      io: makeMockIO({
        getPlatformArch: () => ({ os: 'linux', cpu: 'x64' }),
        resolveExecutable: (cmd) => (cmd === 'dart' ? '/usr/bin/dart' : null),
        execFile: async () => {},
      }),
    });
    expect(unixFallbackRes[0]?.installed).toBe(true);
    expect(unixFallbackRes[0]?.path).toBe(join(homedir(), '.pub-cache', 'bin', 'scip_dart'));

    // Falls back to %LOCALAPPDATA%/Pub/Cache/bin/scip_dart.bat on Windows
    const prevLocalAppData = process.env.LOCALAPPDATA;
    try {
      process.env.LOCALAPPDATA = 'C:\\Users\\dev\\AppData\\Local';
      const winEnvRes = await installScipIndexers({
        languages: ['dart'],
        io: makeMockIO({
          getPlatformArch: () => ({ os: 'win32', cpu: 'x64' }),
          resolveExecutable: (cmd) => (cmd === 'dart' ? 'C:\\dart\\bin\\dart.exe' : null),
          execFile: async () => {},
        }),
      });
      expect(winEnvRes[0]?.installed).toBe(true);
      expect(winEnvRes[0]?.path).toBe(join('C:\\Users\\dev\\AppData\\Local', 'Pub', 'Cache', 'bin', 'scip_dart.bat'));

      delete process.env.LOCALAPPDATA;
      const winDefaultRes = await installScipIndexers({
        languages: ['dart'],
        io: makeMockIO({
          getPlatformArch: () => ({ os: 'win32', cpu: 'x64' }),
          resolveExecutable: (cmd) => (cmd === 'dart' ? 'C:\\dart\\bin\\dart.exe' : null),
          execFile: async () => {},
        }),
      });
      expect(winDefaultRes[0]?.installed).toBe(true);
      expect(winDefaultRes[0]?.path).toBe(join(homedir(), 'AppData', 'Local', 'Pub', 'Cache', 'bin', 'scip_dart.bat'));
    } finally {
      if (prevLocalAppData === undefined) {
        delete process.env.LOCALAPPDATA;
      } else {
        process.env.LOCALAPPDATA = prevLocalAppData;
      }
    }

    // Missing dart executable fails cleanly with manual instructions
    const missingDartRes = await installScipIndexers({
      languages: ['dart'],
      io: makeMockIO({ resolveExecutable: () => null }),
    });
    expect(missingDartRes[0]?.installed).toBe(false);
    expect(missingDartRes[0]?.error).toContain('dart not found on PATH');
    expect(missingDartRes[0]?.error).toContain('dart pub global activate scip_dart');
  });

  it('exercises real createDefaultInstallerIO download, redirect, error cleanup, and isolated tarball extraction', async () => {
    const dir = fs.realpathSync(makeTmpDir());
    const binDir = join(dir, 'bin');
    const srcTarDir = join(dir, 'tar-src');
    fs.mkdirSync(srcTarDir, { recursive: true });
    const binName = 'scip-go';
    fs.writeFileSync(join(srcTarDir, binName), '#!/bin/sh\necho scip-go\n', { mode: 0o755 });
    fs.writeFileSync(join(srcTarDir, 'README.md'), 'should not pollute binDir\n');
    const archivePath = join(dir, 'scip-go.tar.gz');
    await execFileCrossPlatform('tar', ['czf', archivePath, '-C', srcTarDir, binName, 'README.md']);
    const archiveBytes = fs.readFileSync(archivePath);
    const archiveSha256 = createHash('sha256').update(archiveBytes).digest('hex');

    const symlinkTarDir = join(dir, 'tar-symlink');
    fs.mkdirSync(symlinkTarDir, { recursive: true });
    fs.writeFileSync(join(symlinkTarDir, 'target'), '#!/bin/sh\necho target\n', { mode: 0o755 });
    let symlinkArchiveBytes: Buffer | null = null;
    let symlinkArchiveSha256: string | null = null;
    try {
      fs.symlinkSync('target', join(symlinkTarDir, binName));
      const symlinkArchivePath = join(dir, 'scip-go-symlink.tar.gz');
      await execFileCrossPlatform('tar', ['czf', symlinkArchivePath, '-C', symlinkTarDir, 'target', binName]);
      symlinkArchiveBytes = fs.readFileSync(symlinkArchivePath);
      symlinkArchiveSha256 = createHash('sha256').update(symlinkArchiveBytes).digest('hex');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') {
        throw error;
      }
    }

    const server = http.createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/archive.tar.gz' }).end();
        return;
      }
      if (req.url === '/archive.tar.gz') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(archiveBytes);
        return;
      }
      if (req.url === '/archive.tar.gz.sha256') {
        res.writeHead(200, { 'Content-Type': 'text/plain' }).end(`${archiveSha256}  scip-go-linux-amd64.tar.gz\n`);
        return;
      }
      if (req.url === '/symlink.tar.gz' && symlinkArchiveBytes) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(symlinkArchiveBytes);
        return;
      }
      if (req.url === '/symlink.tar.gz.sha256' && symlinkArchiveSha256) {
        res.writeHead(200, { 'Content-Type': 'text/plain' }).end(`${symlinkArchiveSha256}  scip-go-linux-amd64.tar.gz\n`);
        return;
      }
      if (req.url === '/bad.sha256') {
        res.writeHead(200, { 'Content-Type': 'text/plain' }).end(`${'f'.repeat(64)}  scip-go-linux-amd64.tar.gz\n`);
        return;
      }
      if (req.url === '/missing') {
        res.writeHead(404).end('not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ tag_name: 'v0.9.0' }));
    });

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const defaultIO = createDefaultInstallerIO();

    try {
      // Real download following 302 redirect writes atomically with no temp residue
      const dlDest = join(dir, 'downloads', 'file.tar.gz');
      await defaultIO.downloadFile(`${baseUrl}/redirect`, dlDest);
      expect(fs.readFileSync(dlDest).equals(archiveBytes)).toBe(true);
      expect(fs.readdirSync(join(dir, 'downloads'))).toEqual(['file.tar.gz']);

      // Non-200 HTTP response rejects and leaves no partial file behind
      const badDest = join(dir, 'downloads', 'bad.bin');
      await expect(defaultIO.downloadFile(`${baseUrl}/missing`, badDest)).rejects.toThrow('HTTP 404');
      expect(fs.existsSync(badDest)).toBe(false);

      // Mismatched checksum rejects and leaves binDir empty with no temp extraction dir
      const badBinDir = join(dir, 'bin-bad-sha');
      const [badShaRes] = await installScipIndexers({
        languages: ['go'],
        io: {
          ...defaultIO,
          getPlatformArch: () => ({ os: 'linux', cpu: 'x64' }),
          resolveExecutable: () => null,
          getLoreBinDir: () => badBinDir,
          getLatestReleaseTag: async () => 'v0.9.0',
          downloadFile: (_url, dest) => defaultIO.downloadFile(`${baseUrl}/redirect`, dest),
          downloadText: () => defaultIO.downloadText(`${baseUrl}/bad.sha256`),
        },
      });
      expect(badShaRes?.installed).toBe(false);
      expect(badShaRes?.error).toContain('SHA-256 checksum mismatch');
      expect(fs.readdirSync(badBinDir)).toEqual([]);

      // Missing .sha256 (HTTP 404) rejects and leaves binDir empty with no temp extraction dir
      const missingShaBinDir = join(dir, 'bin-missing-sha');
      const [missingShaRes] = await installScipIndexers({
        languages: ['go'],
        io: {
          ...defaultIO,
          getPlatformArch: () => ({ os: 'linux', cpu: 'x64' }),
          resolveExecutable: () => null,
          getLoreBinDir: () => missingShaBinDir,
          getLatestReleaseTag: async () => 'v0.9.0',
          downloadFile: (_url, dest) => defaultIO.downloadFile(`${baseUrl}/redirect`, dest),
          downloadText: () => defaultIO.downloadText(`${baseUrl}/missing`),
        },
      });
      expect(missingShaRes?.installed).toBe(false);
      expect(missingShaRes?.error).toContain('HTTP 404');
      expect(fs.readdirSync(missingShaBinDir)).toEqual([]);

      // Symlinked binary in tarball is rejected and leaves binDir empty (skipped on unprivileged Windows EPERM)
      if (symlinkArchiveBytes && symlinkArchiveSha256) {
        const symlinkBinDir = join(dir, 'bin-symlink');
        const [symlinkGoRes] = await installScipIndexers({
          languages: ['go'],
          io: {
            ...defaultIO,
            getPlatformArch: () => ({ os: 'linux', cpu: 'x64' }),
            resolveExecutable: () => null,
            getLoreBinDir: () => symlinkBinDir,
            getLatestReleaseTag: async () => 'v0.9.0',
            downloadFile: (_url, dest) => defaultIO.downloadFile(`${baseUrl}/symlink.tar.gz`, dest),
            downloadText: () => defaultIO.downloadText(`${baseUrl}/symlink.tar.gz.sha256`),
          },
        });
        expect(symlinkGoRes?.installed).toBe(false);
        expect(symlinkGoRes?.error).toContain('symlink');
        expect(fs.readdirSync(symlinkBinDir)).toEqual([]);
      }

      // Isolated tarball install verifies .sha256 and moves ONLY scip-go binary into binDir
      const [goRes] = await installScipIndexers({
        languages: ['go'],
        io: {
          ...defaultIO,
          getPlatformArch: () => ({ os: 'linux', cpu: 'x64' }),
          resolveExecutable: () => null,
          getLoreBinDir: () => binDir,
          getLatestReleaseTag: async () => 'v0.9.0',
          downloadFile: (_url, dest) => defaultIO.downloadFile(`${baseUrl}/redirect`, dest),
          downloadText: () => defaultIO.downloadText(`${baseUrl}/archive.tar.gz.sha256`),
        },
      });
      expect(goRes?.installed).toBe(true);
      expect(fs.readdirSync(binDir)).toEqual([binName]);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it('installs scip-erlang with multi-line SHA256SUMS.txt and nested tarball extraction, and installs scip_ada with fallbacks', async () => {
    // 1. scip_ada across supported platforms (linux-x64, darwin-arm64, win32-x64) + unsupported + no release
    const downloadedAdaUrls: string[] = [];
    for (const [os, cpu, expectedAsset, expectedBin] of [
      ['linux', 'x64', 'scip-ada-v0.1.0-linux-x86_64', 'scip_ada'],
      ['darwin', 'arm64', 'scip-ada-v0.1.0-macos-arm64', 'scip_ada'],
      ['win32', 'x64', 'scip-ada-v0.1.0-windows-x86_64.exe', 'scip_ada.exe'],
    ] as const) {
      const [res] = await installScipIndexers({
        languages: ['ada'],
        io: makeMockIO({
          getLatestReleaseTag: async () => 'v0.1.0',
          getPlatformArch: () => ({ os, cpu }),
          downloadFile: async (url) => { downloadedAdaUrls.push(url); },
        }),
      });
      expect(res?.installed).toBe(true);
      expect(res?.path).toBe(join('/tmp/lore-bin', expectedBin));
      expect(downloadedAdaUrls.at(-1)).toBe(`https://github.com/jafreck/scip-ada/releases/download/v0.1.0/${expectedAsset}`);
    }

    const [adaUnsupported] = await installScipIndexers({
      languages: ['ada'],
      io: makeMockIO({
        getLatestReleaseTag: async () => 'v0.1.0',
        getPlatformArch: () => ({ os: 'darwin', cpu: 'x64' }),
      }),
    });
    expect(adaUnsupported?.installed).toBe(false);
    expect(adaUnsupported?.error).toContain('alr build');

    const [adaNoRelease] = await installScipIndexers({
      languages: ['ada'],
      io: makeMockIO({ getLatestReleaseTag: async () => null }),
    });
    expect(adaNoRelease?.installed).toBe(false);
    expect(adaNoRelease?.error).toContain('No GitHub releases found for jafreck/scip-ada');

    // 2. scip-erlang across all 4 Unix targets + unsupported win32
    for (const [os, cpu, expectedAsset] of [
      ['darwin', 'arm64', 'scip-erlang-v0.1.0-aarch64-apple-darwin.tar.gz'],
      ['darwin', 'x64', 'scip-erlang-v0.1.0-x86_64-apple-darwin.tar.gz'],
      ['linux', 'x64', 'scip-erlang-v0.1.0-x86_64-unknown-linux-gnu.tar.gz'],
      ['linux', 'arm64', 'scip-erlang-v0.1.0-aarch64-unknown-linux-gnu.tar.gz'],
    ] as const) {
      let dlUrl = '';
      let shaUrl = '';
      const files = new Set<string>();
      const [res] = await installScipIndexers({
        languages: ['erlang'],
        io: makeMockIO({
          getLatestReleaseTag: async () => 'v0.1.0',
          getPlatformArch: () => ({ os, cpu }),
          downloadFile: async (url, dest) => { dlUrl = url; files.add(dest); },
          downloadText: async (url) => {
            shaUrl = url;
            return [
              `${'1'.repeat(64)}  other-asset.tar.gz`,
              `${DEFAULT_TARBALL_SHA256}  ${expectedAsset}`,
              `${'2'.repeat(64)}  third-asset.tar.gz`,
            ].join('\n');
          },
          execFile: async (cmd, args) => {
            if (cmd === 'tar') {
              const destIdx = args.indexOf('-C');
              files.add(join(args[destIdx + 1]!, 'scip-erlang'));
            }
          },
        }, files),
      });
      expect(res?.installed).toBe(true);
      expect(dlUrl).toBe(`https://github.com/jafreck/scip-erlang/releases/download/v0.1.0/${expectedAsset}`);
      expect(shaUrl).toBe('https://github.com/jafreck/scip-erlang/releases/download/v0.1.0/SHA256SUMS.txt');
    }

    // Missing matching asset entry in multi-line SHA256SUMS.txt rejects cleanly
    const [erlMissingEntry] = await installScipIndexers({
      languages: ['erlang'],
      io: makeMockIO({
        getLatestReleaseTag: async () => 'v0.1.0',
        getPlatformArch: () => ({ os: 'darwin', cpu: 'arm64' }),
        downloadText: async () => [
          `${'1'.repeat(64)}  scip-erlang-v0.1.0-x86_64-unknown-linux-gnu.tar.gz`,
          `${'2'.repeat(64)}  scip-erlang-v0.1.0-aarch64-unknown-linux-gnu.tar.gz`,
        ].join('\n'),
      }),
    });
    expect(erlMissingEntry?.installed).toBe(false);
    expect(erlMissingEntry?.error).toContain('Malformed SHA-256 checksum from SHA256SUMS.txt');

    // Unsupported platform for scip-erlang falls back to manual instructions
    const [erlWin] = await installScipIndexers({
      languages: ['erlang'],
      io: makeMockIO({
        getLatestReleaseTag: async () => 'v0.1.0',
        getPlatformArch: () => ({ os: 'win32', cpu: 'x64' }),
      }),
    });
    expect(erlWin?.installed).toBe(false);
    expect(erlWin?.error).toContain('No prebuilt binary');

    // 3. Real nested tarball extraction (`scip-erlang-v0.1.0-aarch64-apple-darwin/scip-erlang`)
    const dir = fs.realpathSync(makeTmpDir());
    const binDir = join(dir, 'bin-erl');
    const nestedRoot = join(dir, 'tar-erl', 'scip-erlang-v0.1.0-aarch64-apple-darwin');
    fs.mkdirSync(nestedRoot, { recursive: true });
    fs.writeFileSync(join(nestedRoot, 'scip-erlang'), '#!/bin/sh\necho scip-erlang\n', { mode: 0o755 });
    fs.writeFileSync(join(nestedRoot, 'README.md'), 'nested readme\n');
    const nestedTar = join(dir, 'scip-erlang-v0.1.0-aarch64-apple-darwin.tar.gz');
    await execFileCrossPlatform('tar', ['czf', nestedTar, '-C', join(dir, 'tar-erl'), 'scip-erlang-v0.1.0-aarch64-apple-darwin']);
    const nestedBytes = fs.readFileSync(nestedTar);
    const nestedSha = createHash('sha256').update(nestedBytes).digest('hex');

    const defaultIO = createDefaultInstallerIO();
    const [nestedRes] = await installScipIndexers({
      languages: ['erlang'],
      io: {
        ...defaultIO,
        getPlatformArch: () => ({ os: 'darwin', cpu: 'arm64' }),
        resolveExecutable: () => null,
        getLoreBinDir: () => binDir,
        getLatestReleaseTag: async () => 'v0.1.0',
        downloadFile: async (_url, dest) => {
          fs.mkdirSync(join(dest, '..'), { recursive: true });
          fs.writeFileSync(dest, nestedBytes);
        },
        downloadText: async () => [
          `${'a'.repeat(64)}  scip-erlang-v0.1.0-x86_64-unknown-linux-gnu.tar.gz`,
          `${nestedSha}  scip-erlang-v0.1.0-aarch64-apple-darwin.tar.gz`,
        ].join('\n'),
      },
    });
    expect(nestedRes?.installed).toBe(true);
    expect(nestedRes?.path).toBe(join(binDir, 'scip-erlang'));
    expect(fs.readdirSync(binDir)).toEqual(['scip-erlang']);
  });
});
