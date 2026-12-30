/**
 * @module scip/installer
 *
 * On-demand installer for SCIP indexer binaries (`lore install-scip`).
 *
 * Installs npm-based indexers (`scip-typescript`, `scip-python`) into
 * `~/.lore/npm` (no global sudo required), GitHub release binaries into
 * `~/.lore/bin`, and invokes native tool managers (`dotnet`, `cs`, `dart`)
 * where applicable.
 */

import { createHash } from 'node:crypto';
import {
  chmodSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { arch, homedir, platform } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { getLoreBinDir, getLoreNpmDir, resolveExecutable } from './registry.js';
import { execFileCrossPlatform } from './runner.js';

export interface ScipInstallSpec {
  readonly command: string;
  readonly languages: readonly string[];
  readonly method: 'npm' | 'github-binary' | 'github-tarball' | 'dotnet-tool' | 'coursier' | 'dart-pub' | 'manual';
  readonly packageName?: string;
  readonly mainClass?: string;
  readonly repo?: string;
  readonly assetName?: (tag: string, os: string, cpu: string) => string | null;
  readonly checksumAssetName?: (assetName: string) => string;
  readonly manualInstructions?: string;
}

export interface ScipInstallResult {
  command: string;
  languages: readonly string[];
  installed: boolean;
  alreadyAvailable?: boolean;
  path: string | null;
  error?: string;
}

export interface InstallerIO {
  existsSync(p: string): boolean;
  lstatSync?(p: string): { isFile(): boolean; isSymbolicLink(): boolean; isDirectory?(): boolean };
  readdirSync?(p: string): string[];
  readFileSync(p: string): Buffer;
  mkdirSync(p: string, opts?: { recursive: boolean }): void;
  chmodSync(p: string, mode: number): void;
  unlinkSync(p: string): void;
  renameSync?(src: string, dest: string): void;
  mkdtempSync?(prefix: string): string;
  rmSync?(p: string, opts?: { recursive?: boolean; force?: boolean }): void;
  downloadFile(url: string, destPath: string): Promise<void>;
  downloadText(url: string): Promise<string>;
  getLatestReleaseTag(repo: string): Promise<string | null>;
  execFile(cmd: string, args: string[], opts?: { timeout?: number }): Promise<void>;
  resolveExecutable(command: string): string | null;
  getPlatformArch(): { os: string; cpu: string };
  getLoreBinDir(): string;
  getLoreNpmDir(): string;
}

export const SCIP_INSTALL_SPECS: readonly ScipInstallSpec[] = Object.freeze([
  {
    command: 'scip-typescript',
    languages: ['typescript', 'javascript'],
    method: 'npm',
    packageName: '@sourcegraph/scip-typescript',
    manualInstructions: 'npm install -g @sourcegraph/scip-typescript',
  },
  {
    command: 'scip-python',
    languages: ['python'],
    method: 'npm',
    packageName: '@sourcegraph/scip-python',
    manualInstructions: 'npm install -g @sourcegraph/scip-python',
  },
  {
    command: 'scip-go',
    languages: ['go'],
    method: 'github-tarball',
    repo: 'sourcegraph/scip-go',
    assetName: (_tag, os, cpu) => {
      if (os === 'darwin' && cpu === 'arm64') return 'scip-go-darwin-arm64.tar.gz';
      if (os === 'linux' && cpu === 'x64') return 'scip-go-linux-amd64.tar.gz';
      if (os === 'linux' && cpu === 'arm64') return 'scip-go-linux-arm64.tar.gz';
      return null;
    },
    checksumAssetName: (asset) => `${asset}.sha256`,
    manualInstructions: 'go install github.com/sourcegraph/scip-go/cmd/scip-go@latest',
  },
  {
    command: 'scip-clang',
    languages: ['c', 'cpp'],
    method: 'github-binary',
    repo: 'sourcegraph/scip-clang',
    assetName: (_tag, os, cpu) => {
      if (os === 'darwin' && cpu === 'arm64') return 'scip-clang-arm64-darwin';
      if (os === 'linux' && cpu === 'x64') return 'scip-clang-x86_64-linux';
      return null;
    },
    manualInstructions: 'Download from https://github.com/sourcegraph/scip-clang/releases',
  },
  {
    command: 'scip-ruby',
    languages: ['ruby'],
    method: 'github-binary',
    repo: 'sourcegraph/scip-ruby',
    assetName: (_tag, os, cpu) => {
      if (os === 'darwin' && cpu === 'arm64') return 'scip-ruby-arm64-darwin';
      if (os === 'linux' && cpu === 'x64') return 'scip-ruby-x86_64-linux';
      return null;
    },
    manualInstructions: 'Download from https://github.com/sourcegraph/scip-ruby/releases',
  },
  {
    command: 'scip-dotnet',
    languages: ['csharp'],
    method: 'dotnet-tool',
    packageName: 'scip-dotnet',
    manualInstructions: 'dotnet tool install --global scip-dotnet',
  },
  {
    command: 'scip-java',
    languages: ['java', 'kotlin', 'scala'],
    method: 'coursier',
    packageName: 'org.scip-code:scip-java:latest.release',
    mainClass: 'org.scip_code.scip_java.ScipJava',
    manualInstructions: 'cs bootstrap -f -o scip-java org.scip-code:scip-java:latest.release --main org.scip_code.scip_java.ScipJava (https://get-coursier.io)',
  },
  {
    command: 'rust-analyzer',
    languages: ['rust'],
    method: 'manual',
    manualInstructions: 'rustup component add rust-analyzer',
  },
  {
    command: 'scip-php',
    languages: ['php'],
    method: 'manual',
    manualInstructions: 'See https://github.com/davidrjenni/scip-php',
  },
  {
    command: 'scip_dart',
    languages: ['dart'],
    method: 'dart-pub',
    packageName: 'scip_dart',
    manualInstructions: 'dart pub global activate scip_dart (https://github.com/scip-code/scip-dart)',
  },
  {
    command: 'scip_ada',
    languages: ['ada'],
    method: 'github-binary',
    repo: 'jafreck/scip-ada',
    assetName: (tag, os, cpu) => {
      if (os === 'linux' && cpu === 'x64') return `scip-ada-${tag}-linux-x86_64`;
      if (os === 'darwin' && cpu === 'arm64') return `scip-ada-${tag}-macos-arm64`;
      if (os === 'win32' && cpu === 'x64') return `scip-ada-${tag}-windows-x86_64.exe`;
      return null;
    },
    manualInstructions: 'git clone https://github.com/jafreck/scip-ada && cd scip-ada && alr build',
  },
  {
    command: 'scip-erlang',
    languages: ['erlang'],
    method: 'github-tarball',
    repo: 'jafreck/scip-erlang',
    assetName: (tag, os, cpu) => {
      if (os === 'darwin' && cpu === 'arm64') return `scip-erlang-${tag}-aarch64-apple-darwin.tar.gz`;
      if (os === 'darwin' && cpu === 'x64') return `scip-erlang-${tag}-x86_64-apple-darwin.tar.gz`;
      if (os === 'linux' && cpu === 'x64') return `scip-erlang-${tag}-x86_64-unknown-linux-gnu.tar.gz`;
      if (os === 'linux' && cpu === 'arm64') return `scip-erlang-${tag}-aarch64-unknown-linux-gnu.tar.gz`;
      return null;
    },
    checksumAssetName: () => 'SHA256SUMS.txt',
    manualInstructions: 'Download from https://github.com/jafreck/scip-erlang/releases or run `cargo install --git https://github.com/jafreck/scip-erlang` (requires ELP and Erlang/OTP on PATH)',
  },
]);

export function createDefaultInstallerIO(): InstallerIO {
  return {
    existsSync,
    lstatSync: (p) => lstatSync(p),
    readdirSync: (p) => readdirSync(p),
    readFileSync: (p) => readFileSync(p),
    mkdirSync: (p, opts) => mkdirSync(p, opts),
    chmodSync,
    unlinkSync,
    renameSync,
    mkdtempSync,
    rmSync,
    downloadFile: async (url, destPath) => {
      const response = await fetch(url, {
        headers: { 'User-Agent': 'lore-scip-installer' },
        redirect: 'follow',
        signal: AbortSignal.timeout(300_000),
      });
      if (!response.ok || !response.body) {
        throw new Error(`Failed to download ${url}: HTTP ${response.status}`);
      }
      mkdirSync(dirname(destPath), { recursive: true });
      const tmpDest = `${destPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      try {
        await pipeline(
          Readable.fromWeb(response.body as WebReadableStream),
          createWriteStream(tmpDest),
        );
        renameSync(tmpDest, destPath);
      } catch (error) {
        try { unlinkSync(tmpDest); } catch { /* ignore */ }
        throw error;
      }
    },
    downloadText: async (url) => {
      const response = await fetch(url, {
        headers: { 'User-Agent': 'lore-scip-installer' },
        redirect: 'follow',
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) {
        throw new Error(`Failed to download ${url}: HTTP ${response.status}`);
      }
      return response.text();
    },
    getLatestReleaseTag: async (repo) => {
      const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
      const headers: Record<string, string> = {
        Accept: 'application/vnd.github.v3+json',
        'User-Agent': 'lore-scip-installer',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      };
      const response = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
        headers,
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) return null;
      const data = (await response.json()) as { tag_name?: string };
      return data.tag_name ?? null;
    },
    execFile: async (cmd, args, opts) => {
      await execFileCrossPlatform(cmd, args, { timeoutMs: opts?.timeout ?? 180_000 });
    },
    resolveExecutable: (command) => resolveExecutable(command),
    getPlatformArch: () => ({ os: platform(), cpu: arch() }),
    getLoreBinDir,
    getLoreNpmDir,
  };
}

/** Check availability of all built-in SCIP indexers. */
export function listScipInstallStatus(
  io: Pick<InstallerIO, 'resolveExecutable'> = createDefaultInstallerIO(),
): Array<{ command: string; languages: readonly string[]; available: boolean; path: string | null; method: string; manualInstructions?: string }> {
  return SCIP_INSTALL_SPECS.map((spec) => {
    const resolved = io.resolveExecutable(spec.command);
    return {
      command: spec.command,
      languages: spec.languages,
      available: resolved !== null,
      path: resolved,
      method: spec.method,
      ...(spec.manualInstructions ? { manualInstructions: spec.manualInstructions } : {}),
    };
  });
}

/** Install missing SCIP indexers (optionally filtered to specific languages or commands). */
export async function installScipIndexers(options: {
  languages?: readonly string[];
  io?: InstallerIO;
} = {}): Promise<ScipInstallResult[]> {
  const io = options.io ?? createDefaultInstallerIO();
  const filter = options.languages?.length
    ? new Set(options.languages.map((l) => l.toLowerCase()))
    : null;
  const results: ScipInstallResult[] = [];

  for (const spec of SCIP_INSTALL_SPECS) {
    if (filter && !spec.languages.some((l) => filter.has(l)) && !filter.has(spec.command)) {
      continue;
    }
    const existing = io.resolveExecutable(spec.command);
    if (existing) {
      results.push({
        command: spec.command,
        languages: spec.languages,
        installed: true,
        alreadyAvailable: true,
        path: existing,
      });
      continue;
    }
    results.push(await installOne(spec, io));
  }
  return results;
}

function parseSha256Checksum(text: string, assetName?: string): string | null {
  const lines = text.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return null;
  if (lines.length === 1) {
    const match = /^([0-9a-fA-F]{64})(?:[ \t]+\*?.+)?$/u.exec(lines[0]!);
    return match?.[1]?.toLowerCase() ?? null;
  }
  if (!assetName) return null;
  for (const line of lines) {
    const match = /^([0-9a-fA-F]{64})[ \t]+\*?(.+)$/u.exec(line);
    if (!match) continue;
    const listedName = match[2]!.trim();
    if (listedName === assetName || basename(listedName) === assetName) {
      return match[1]!.toLowerCase();
    }
  }
  return null;
}

async function verifyAssetChecksum(
  spec: ScipInstallSpec,
  tag: string,
  asset: string,
  filePath: string,
  io: InstallerIO,
): Promise<string | null> {
  if (!spec.checksumAssetName) {
    return null;
  }
  const checksumAsset = spec.checksumAssetName(asset);
  const checksumUrl = `https://github.com/${spec.repo}/releases/download/${tag}/${checksumAsset}`;
  const checksumText = await io.downloadText(checksumUrl);
  const expected = parseSha256Checksum(checksumText, asset);
  if (!expected) {
    return `Malformed SHA-256 checksum from ${checksumAsset}`;
  }
  const actual = createHash('sha256').update(io.readFileSync(filePath)).digest('hex');
  if (actual !== expected) {
    return `SHA-256 checksum mismatch for ${asset}: expected ${expected}, got ${actual}`;
  }
  return null;
}

function locateExtractedBinary(
  extractDir: string,
  asset: string,
  binName: string,
  useIsolatedExtract: boolean,
  io: InstallerIO,
): string | null {
  const direct = join(extractDir, binName);
  if (io.existsSync(direct)) return direct;

  const assetStem = asset.replace(/\.(?:tar\.gz|tgz)$/iu, '');
  if (assetStem && assetStem !== asset) {
    const nested = join(extractDir, assetStem, binName);
    if (io.existsSync(nested)) return nested;
  }

  if (useIsolatedExtract && io.readdirSync) {
    for (const entry of io.readdirSync(extractDir)) {
      const subDir = join(extractDir, entry);
      if (io.lstatSync) {
        const st = io.lstatSync(subDir);
        if (st.isSymbolicLink() || (st.isDirectory && !st.isDirectory())) continue;
      }
      const candidate = join(subDir, binName);
      if (io.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

async function installOne(spec: ScipInstallSpec, io: InstallerIO): Promise<ScipInstallResult> {
  const fail = (error: unknown): ScipInstallResult => ({
    command: spec.command,
    languages: spec.languages,
    installed: false,
    path: null,
    error: error instanceof Error ? error.message : String(error),
  });

  try {
    switch (spec.method) {
      case 'npm': {
        const npmBin = io.resolveExecutable('npm');
        if (!npmBin) return fail('npm not found on PATH');
        const npmDir = io.getLoreNpmDir();
        io.mkdirSync(npmDir, { recursive: true });
        await io.execFile(npmBin, ['install', '--prefix', npmDir, '--no-audit', '--no-fund', spec.packageName!]);
        const installedPath = io.resolveExecutable(spec.command)
          ?? join(npmDir, 'node_modules', '.bin', spec.command);
        return { command: spec.command, languages: spec.languages, installed: true, path: installedPath };
      }

      case 'github-binary':
      case 'github-tarball': {
        if (!spec.repo || !spec.assetName) return fail('Missing release configuration');
        const tag = await io.getLatestReleaseTag(spec.repo);
        if (!tag) return fail(`No GitHub releases found for ${spec.repo}`);
        const { os, cpu } = io.getPlatformArch();
        const asset = spec.assetName(tag, os, cpu);
        if (!asset) return fail(`No prebuilt binary for ${os}-${cpu}. ${spec.manualInstructions ?? ''}`.trim());
        const url = `https://github.com/${spec.repo}/releases/download/${tag}/${asset}`;
        const binDir = io.getLoreBinDir();
        const binName = os === 'win32' ? `${spec.command}.exe` : spec.command;
        const destPath = join(binDir, binName);
        io.mkdirSync(binDir, { recursive: true });

        if (spec.method === 'github-tarball') {
          const useIsolatedExtract = Boolean(io.mkdtempSync && io.renameSync && io.rmSync);
          const extractDir = useIsolatedExtract ? io.mkdtempSync!(join(binDir, '.lore-scip-extract-')) : binDir;
          const tarPath = join(extractDir, `${spec.command}.tar.gz`);
          try {
            await io.downloadFile(url, tarPath);
            const checksumError = await verifyAssetChecksum(spec, tag, asset, tarPath, io);
            if (checksumError) return fail(checksumError);
            await io.execFile('tar', ['xzf', tarPath, '-C', extractDir]);
            const extractedBin = locateExtractedBinary(extractDir, asset, binName, useIsolatedExtract, io);
            if (!extractedBin) return fail(`Archive did not extract ${binName}`);
            if (io.lstatSync) {
              const st = io.lstatSync(extractedBin);
              if (st.isSymbolicLink() || !st.isFile()) {
                try { io.unlinkSync(extractedBin); } catch { /* ignore */ }
                return fail(`Archive extracted non-regular file or symlink for ${binName}`);
              }
            }
            if (extractedBin !== destPath) {
              if (!io.renameSync) {
                return fail(`Archive extracted nested ${binName} without rename support`);
              }
              io.renameSync(extractedBin, destPath);
            }
          } finally {
            if (useIsolatedExtract) {
              try { io.rmSync!(extractDir, { recursive: true, force: true }); } catch { /* ignore */ }
            } else {
              try { io.unlinkSync(tarPath); } catch { /* ignore */ }
            }
          }
          if (os !== 'win32') io.chmodSync(destPath, 0o755);
          return { command: spec.command, languages: spec.languages, installed: true, path: destPath };
        }

        await io.downloadFile(url, destPath);
        if (os !== 'win32') io.chmodSync(destPath, 0o755);
        return { command: spec.command, languages: spec.languages, installed: true, path: destPath };
      }

      case 'dotnet-tool': {
        const dotnet = io.resolveExecutable('dotnet');
        if (!dotnet) return fail(`dotnet not found on PATH (${spec.manualInstructions})`);
        const binDir = io.getLoreBinDir();
        io.mkdirSync(binDir, { recursive: true });
        await io.execFile(dotnet, ['tool', 'install', '--tool-path', binDir, spec.packageName!]);
        const binName = io.getPlatformArch().os === 'win32' ? `${spec.command}.exe` : spec.command;
        const installedPath = io.resolveExecutable(spec.command) ?? join(binDir, binName);
        return { command: spec.command, languages: spec.languages, installed: true, path: installedPath };
      }

      case 'coursier': {
        const cs = io.resolveExecutable('cs') ?? io.resolveExecutable('coursier');
        if (!cs) return fail(`Coursier not found on PATH (${spec.manualInstructions})`);
        const binDir = io.getLoreBinDir();
        io.mkdirSync(binDir, { recursive: true });
        const { os } = io.getPlatformArch();
        const destPath = join(binDir, spec.command);
        const args = ['bootstrap', '-f', '-o', destPath];
        if (os === 'win32') args.push('--bat=true');
        args.push(spec.packageName ?? spec.command);
        if (spec.mainClass) args.push('--main', spec.mainClass);
        await io.execFile(cs, args);
        const fallbackPath = os === 'win32' ? `${destPath}.bat` : destPath;
        const installedPath = io.resolveExecutable(spec.command) ?? fallbackPath;
        return { command: spec.command, languages: spec.languages, installed: true, path: installedPath };
      }

      case 'dart-pub': {
        const dart = io.resolveExecutable('dart');
        if (!dart) return fail(`dart not found on PATH (${spec.manualInstructions})`);
        await io.execFile(dart, ['pub', 'global', 'activate', spec.packageName!]);
        const { os } = io.getPlatformArch();
        const pubBinDir = os === 'win32'
          ? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Pub', 'Cache', 'bin')
          : join(homedir(), '.pub-cache', 'bin');
        const fallbackPath = join(pubBinDir, os === 'win32' ? `${spec.command}.bat` : spec.command);
        const installedPath = io.resolveExecutable(spec.command) ?? fallbackPath;
        return { command: spec.command, languages: spec.languages, installed: true, path: installedPath };
      }

      case 'manual':
        return fail(`Manual install required: ${spec.manualInstructions}`);
    }
  } catch (error) {
    return fail(error);
  }
}
