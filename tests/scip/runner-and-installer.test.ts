import * as fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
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
        ecosystem: 'zig',
        manifests: ['build.zig'],
        command: process.execPath,
        args: [scriptPath, '--output', '{output}'],
      }],
    });
    expect(res.unitRecords[0]!.status).toBe('indexed');
    expect(res.indexes).toHaveLength(1);

    // Indexer that writes `index.scip` directly to cwd (no `{output}` arg, like scip-php)
    const cwdDir = fs.realpathSync(makeTmpDir());
    fs.mkdirSync(join(cwdDir, 'src'), { recursive: true });
    fs.writeFileSync(join(cwdDir, 'composer.json'), '{}');
    fs.writeFileSync(join(cwdDir, 'src', 'App.php'), '<?php class App {}');
    const shadowCwds: string[] = [];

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
        shadowCwds.push(opts.cwd);
        expect(opts.cwd).not.toBe(cwdDir);
        expect(fs.lstatSync(join(opts.cwd, 'composer.json')).isSymbolicLink()).toBe(true);
        expect(fs.lstatSync(join(opts.cwd, 'src')).isSymbolicLink()).toBe(true);
        expect(fs.existsSync(join(opts.cwd, 'src', 'App.php'))).toBe(true);
        fs.writeFileSync(join(opts.cwd, 'index.scip'), buildScipBuffer([]));
      },
    });
    expect(cwdRes.unitRecords[0]!.status).toBe('indexed');
    expect(cwdRes.indexes).toHaveLength(1);
    expect(cwdRes.indexes[0]!.fallbackProjectRoot).toBe(cwdDir);
    expect(fs.existsSync(join(cwdDir, 'index.scip'))).toBe(false);

    // Pre-existing `index.scip` is never deleted or mutated during execution in the isolated shadow directory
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
        shadowCwds.push(opts.cwd);
        expect(opts.cwd).not.toBe(cwdDir);
        expect(fs.existsSync(join(opts.cwd, 'index.scip'))).toBe(false);
        expect(fs.lstatSync(join(opts.cwd, 'composer.json')).isSymbolicLink()).toBe(true);
        expect(fs.lstatSync(join(opts.cwd, 'src')).isSymbolicLink()).toBe(true);
        expect(fs.readFileSync(join(cwdDir, 'index.scip')).equals(preexistingBytes)).toBe(true);
        fs.writeFileSync(join(opts.cwd, 'index.scip'), freshBytes);
      },
    });
    expect(cwdWithPreexisting.unitRecords[0]!.status).toBe('indexed');
    expect(cwdWithPreexisting.indexes[0]!.fallbackProjectRoot).toBe(cwdDir);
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
      exec: async (_cmd, _args, opts) => {
        shadowCwds.push(opts.cwd);
        expect(opts.cwd).not.toBe(cwdDir);
        expect(fs.readFileSync(join(cwdDir, 'index.scip')).equals(preexistingBytes)).toBe(true);
      },
    });
    expect(cwdSilentNoOutput.unitRecords[0]!.status).toBe('failed');
    expect(cwdSilentNoOutput.unitRecords[0]!.error).toContain('without writing');
    expect(fs.readFileSync(join(cwdDir, 'index.scip')).equals(preexistingBytes)).toBe(true);

    // Every temporary shadow working directory is completely cleaned up
    expect(shadowCwds).toHaveLength(3);
    for (const shadowCwd of shadowCwds) {
      expect(fs.existsSync(shadowCwd)).toBe(false);
    }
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
        ecosystem: 'zig',
        manifests: ['build.zig'],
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
});

describe('scip/installer', () => {
  function makeMockIO(overrides: Partial<InstallerIO> = {}): InstallerIO {
    const files = new Set<string>();
    return {
      existsSync: (p) => files.has(p),
      mkdirSync: () => {},
      chmodSync: () => {},
      unlinkSync: (p) => { files.delete(p); },
      downloadFile: async (_url, dest) => { files.add(dest); },
      getLatestReleaseTag: async () => 'v0.3.0',
      execFile: async (cmd, args) => {
        if (cmd === 'tar') {
          const destIdx = args.indexOf('-C');
          if (destIdx >= 0) files.add(join(args[destIdx + 1]!, 'scip-go'));
        }
      },
      resolveExecutable: (cmd) => (cmd === 'npm' || cmd === 'dotnet' || cmd === 'cs' ? `/usr/bin/${cmd}` : null),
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

    // Missing tools (npm, dotnet, coursier), missing GitHub release, missing extracted binary, and download error
    const missingTools = await installScipIndexers({
      languages: ['typescript', 'csharp', 'java'],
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

    const server = http.createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/archive.tar.gz' }).end();
        return;
      }
      if (req.url === '/archive.tar.gz') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(archiveBytes);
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

      // Isolated tarball install moves ONLY scip-go binary into binDir (no README.md pollution)
      const [goRes] = await installScipIndexers({
        languages: ['go'],
        io: {
          ...defaultIO,
          getPlatformArch: () => ({ os: 'linux', cpu: 'x64' }),
          resolveExecutable: () => null,
          getLoreBinDir: () => binDir,
          getLatestReleaseTag: async () => 'v0.9.0',
          downloadFile: (_url, dest) => defaultIO.downloadFile(`${baseUrl}/redirect`, dest),
        },
      });
      expect(goRes?.installed).toBe(true);
      expect(fs.readdirSync(binDir)).toEqual([binName]);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
});
