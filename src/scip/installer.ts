/**
 * @module scip/installer
 *
 * Auto-download and manage SCIP indexer binaries.
 *
 * Lore can automatically fetch pre-built SCIP indexers so users don't need
 * to install them separately.  Binaries are stored in `~/.lore/bin/` and
 * the registry resolution checks that directory.
 */

import { existsSync, mkdirSync, chmodSync, createWriteStream, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { platform, arch } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import * as childProcess from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { getLoreBinDir } from '../executable-resolution.js';
import { getLogger } from '../logger.js';

export { getLoreBinDir };

const execFileAsync = promisify(execFile);

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ScipInstallResult {
  command: string;
  installed: boolean;
  path: string | null;
  error?: string;
}

export interface ScipInstallSpec {
  command: string;
  languages: string[];
  method: 'github-binary' | 'github-tarball' | 'npm-bundled' | 'pip' | 'gem' | 'dotnet-tool' | 'coursier' | 'manual';
  repo?: string;
  assetName?: (tag: string) => string | null;
  packageName?: string;
  manualInstructions?: string;
}

/** Injectable I/O seam for testing. */
export interface InstallerIO {
  existsSync: (path: string) => boolean;
  mkdirSync: (path: string, opts?: { recursive: boolean }) => void;
  chmodSync: (path: string, mode: number) => void;
  downloadFile: (url: string, destPath: string) => Promise<void>;
  execFileAsync: (cmd: string, args: string[], opts?: Record<string, unknown>) => Promise<{ stdout: string; stderr: string }>;
  isCommandAvailable: (command: string) => boolean;
  findNpmBinPath: (command: string) => string | null;
  getLatestGitHubReleaseTag: (repo: string) => Promise<string | null>;
  unlinkSync: (path: string) => void;
  getPlatformArch: () => { os: string; cpu: string };
  getLoreBinDir: () => string;
}

// ─── Default I/O ──────────────────────────────────────────────────────────────

async function defaultDownloadFile(url: string, destPath: string): Promise<void> {
  const response = await fetch(url, {
    headers: { 'User-Agent': 'lore-scip-installer' },
    redirect: 'follow',
    signal: AbortSignal.timeout(300_000),
  });
  if (!response.ok || !response.body) {
    throw new Error(`Failed to download ${url}: ${response.status} ${response.statusText}`);
  }
  mkdirSync(dirname(destPath), { recursive: true });
  const fileStream = createWriteStream(destPath);
  await pipeline(response.body as unknown as NodeJS.ReadableStream, fileStream);
}

function defaultIsCommandAvailable(command: string): boolean {
  try {
    childProcess.execFileSync('which', [command], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function defaultFindNpmBinPath(command: string): string | null {
  const candidates = [
    join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'node_modules', '.bin', command),
    join(dirname(process.execPath), command),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

async function defaultGetLatestGitHubReleaseTag(repo: string): Promise<string | null> {
  try {
    const url = `https://api.github.com/repos/${repo}/releases/latest`;
    const response = await fetch(url, {
      headers: { Accept: 'application/vnd.github.v3+json', 'User-Agent': 'lore-scip-installer' },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as { tag_name?: string };
    return data.tag_name ?? null;
  } catch {
    return null;
  }
}

export function createDefaultIO(): InstallerIO {
  return {
    existsSync,
    mkdirSync: (p, o) => mkdirSync(p, o),
    chmodSync,
    downloadFile: defaultDownloadFile,
    execFileAsync: (cmd, args, opts) => execFileAsync(cmd, args, opts as Record<string, unknown>),
    isCommandAvailable: defaultIsCommandAvailable,
    findNpmBinPath: defaultFindNpmBinPath,
    getLatestGitHubReleaseTag: defaultGetLatestGitHubReleaseTag,
    unlinkSync,
    getPlatformArch: () => ({ os: platform(), cpu: arch() }),
    getLoreBinDir,
  };
}

// ─── Install specs ────────────────────────────────────────────────────────────

export function buildInstallSpecs(io: Pick<InstallerIO, 'getPlatformArch'> = { getPlatformArch: () => ({ os: platform(), cpu: arch() }) }): ScipInstallSpec[] {
  return [
    { command: 'scip-typescript', languages: ['typescript', 'javascript'], method: 'npm-bundled', manualInstructions: 'npm install -g @sourcegraph/scip-typescript' },
    {
      command: 'scip-clang', languages: ['c', 'cpp'], method: 'github-binary', repo: 'sourcegraph/scip-clang',
      assetName: () => {
        const { os, cpu } = io.getPlatformArch();
        if (os === 'darwin' && cpu === 'arm64') return 'scip-clang-arm64-darwin';
        if (os === 'linux' && cpu === 'x64') return 'scip-clang-x86_64-linux';
        return null;
      },
    },
    {
      command: 'scip-go', languages: ['go'], method: 'github-tarball', repo: 'sourcegraph/scip-go',
      assetName: (tag: string) => {
        const { os, cpu } = io.getPlatformArch();
        const version = tag.replace(/^v/, '');
        const osMap: Record<string, string> = { darwin: 'darwin', linux: 'linux', win32: 'windows' };
        const cpuMap: Record<string, string> = { arm64: 'arm64', x64: 'amd64' };
        const osName = osMap[os]; const cpuName = cpuMap[cpu];
        if (!osName || !cpuName) return null;
        return `scip-go_${version}_${osName}_${cpuName}.tar.gz`;
      },
    },
    { command: 'scip-python', languages: ['python'], method: 'npm-bundled', manualInstructions: 'npm install -g @sourcegraph/scip-python' },
    {
      command: 'scip-ruby', languages: ['ruby'], method: 'github-binary', repo: 'sourcegraph/scip-ruby',
      assetName: () => {
        const { os, cpu } = io.getPlatformArch();
        if (os === 'darwin' && cpu === 'arm64') return 'scip-ruby-arm64-darwin';
        if (os === 'linux' && cpu === 'x64') return 'scip-ruby-x86_64-linux';
        return null;
      },
    },
    { command: 'scip-dotnet', languages: ['csharp'], method: 'dotnet-tool', packageName: 'scip-dotnet', manualInstructions: 'dotnet tool install --global scip-dotnet' },
    { command: 'scip-java', languages: ['java', 'scala', 'kotlin'], method: 'coursier', manualInstructions: 'cs install scip-java (requires Coursier: https://get-coursier.io)' },
    { command: 'rust-analyzer', languages: ['rust'], method: 'manual', manualInstructions: 'Install via rustup: rustup component add rust-analyzer' },
    { command: 'scip-php', languages: ['php'], method: 'manual', manualInstructions: 'See https://github.com/nicovank/scip-php for installation' },
    { command: 'scip-dart', languages: ['dart'], method: 'manual', manualInstructions: 'See https://github.com/nicovank/scip-dart for installation' },
  ];
}

export const SCIP_INSTALL_SPECS: ScipInstallSpec[] = buildInstallSpecs();

// ─── Core install logic ───────────────────────────────────────────────────────

function installOk(command: string, path: string): ScipInstallResult {
  return { command, installed: true, path };
}

function installFail(command: string, error: unknown): ScipInstallResult {
  return {
    command,
    installed: false,
    path: null,
    error: error instanceof Error ? error.message : String(error),
  };
}

interface PackageManagerInstallConfig {
  candidates: readonly string[];
  missingCommandError: string;
  missingPackageError?: string;
  buildArgs: (spec: ScipInstallSpec) => string[];
}

const PACKAGE_MANAGER_INSTALLERS: Readonly<
  Record<'pip' | 'gem' | 'dotnet-tool' | 'coursier', PackageManagerInstallConfig>
> = {
  pip: {
    candidates: ['pip3', 'pip'],
    missingCommandError: 'pip not found',
    missingPackageError: 'Missing pip package name',
    buildArgs: (spec) => ['install', '--user', spec.packageName!],
  },
  gem: {
    candidates: ['gem'],
    missingCommandError: 'gem not found',
    missingPackageError: 'Missing gem package name',
    buildArgs: (spec) => ['install', spec.packageName!, '--user-install'],
  },
  'dotnet-tool': {
    candidates: ['dotnet'],
    missingCommandError: 'dotnet not found',
    missingPackageError: 'Missing dotnet package name',
    buildArgs: (spec) => ['tool', 'install', '--global', spec.packageName!],
  },
  coursier: {
    candidates: ['cs', 'coursier'],
    missingCommandError: 'Coursier not found',
    buildArgs: (spec) => ['install', spec.command],
  },
};

export async function installScipIndexer(spec: ScipInstallSpec, io: InstallerIO = createDefaultIO()): Promise<ScipInstallResult> {
  const binDir = io.getLoreBinDir();
  switch (spec.method) {
    case 'npm-bundled':    return installNpmBundled(spec, io);
    case 'github-binary':  return installFromGitHubRelease(spec, binDir, io, false);
    case 'github-tarball': return installFromGitHubRelease(spec, binDir, io, true);
    case 'pip':
    case 'gem':
    case 'dotnet-tool':
    case 'coursier':
      return installViaPackageManager(spec, io, PACKAGE_MANAGER_INSTALLERS[spec.method]);
    case 'manual':
      return installFail(spec.command, `Manual install required: ${spec.manualInstructions}`);
    default:
      return installFail(spec.command, `Unknown install method: ${spec.method}`);
  }
}

export async function installAllMissing(options: { languages?: string[]; quiet?: boolean; io?: InstallerIO } = {}): Promise<ScipInstallResult[]> {
  const log = getLogger();
  const io = options.io ?? createDefaultIO();
  const results: ScipInstallResult[] = [];
  const seen = new Set<string>();
  for (const spec of SCIP_INSTALL_SPECS) {
    if (seen.has(spec.command)) continue;
    seen.add(spec.command);
    if (options.languages && !spec.languages.some((l) => options.languages!.includes(l))) continue;
    if (io.isCommandAvailable(spec.command)) {
      if (!options.quiet) log.indexing(`scip-install: ${spec.command} already available`);
      results.push(installOk(spec.command, spec.command));
      continue;
    }
    if (!options.quiet) log.indexing(`scip-install: installing ${spec.command}...`);
    const result = await installScipIndexer(spec, io);
    results.push(result);
    if (!options.quiet) {
      if (result.installed) log.indexing(`scip-install: ${spec.command} installed at ${result.path}`);
      else log.indexing(`scip-install: ${spec.command} not installed: ${result.error ?? 'unknown error'}`);
    }
  }
  return results;
}

export function getSpecsForLanguage(language: string): ScipInstallSpec[] {
  return SCIP_INSTALL_SPECS.filter((s) => s.languages.includes(language));
}

// ─── Install methods (internal, using io seam) ──────────────────────────────

async function installNpmBundled(spec: ScipInstallSpec, io: InstallerIO): Promise<ScipInstallResult> {
  try {
    const binPath = io.findNpmBinPath(spec.command);
    return binPath
      ? installOk(spec.command, binPath)
      : installFail(spec.command, `${spec.command} not found in node_modules`);
  } catch {
    return installFail(spec.command, `Failed to resolve npm-bundled ${spec.command}`);
  }
}

async function installFromGitHubRelease(
  spec: ScipInstallSpec,
  binDir: string,
  io: InstallerIO,
  isTarball: boolean,
): Promise<ScipInstallResult> {
  if (!spec.repo || !spec.assetName) return installFail(spec.command, 'Missing repo or assetName config');
  try {
    const tag = await io.getLatestGitHubReleaseTag(spec.repo);
    if (!tag) return installFail(spec.command, `No releases found for ${spec.repo}`);
    const assetName = spec.assetName(tag);
    if (!assetName) {
      const { os, cpu } = io.getPlatformArch();
      return installFail(spec.command, `No binary available for ${os}-${cpu}`);
    }
    const url = `https://github.com/${spec.repo}/releases/download/${tag}/${assetName}`;
    const destPath = join(binDir, spec.command);
    io.mkdirSync(binDir, { recursive: true });
    if (isTarball) {
      const tmpPath = join(binDir, `${spec.command}.tar.gz`);
      await io.downloadFile(url, tmpPath);
      await io.execFileAsync('tar', ['xzf', tmpPath, '-C', binDir]);
      try { io.unlinkSync(tmpPath); } catch { /* ignore */ }
      const extracted = io.existsSync(destPath);
      if (extracted) io.chmodSync(destPath, 0o755);
      return { command: spec.command, installed: extracted, path: extracted ? destPath : null };
    }
    await io.downloadFile(url, destPath);
    io.chmodSync(destPath, 0o755);
    return installOk(spec.command, destPath);
  } catch (error) {
    return installFail(spec.command, error);
  }
}

async function installViaPackageManager(
  spec: ScipInstallSpec,
  io: InstallerIO,
  config: PackageManagerInstallConfig,
): Promise<ScipInstallResult> {
  if (config.missingPackageError && !spec.packageName) {
    return installFail(spec.command, config.missingPackageError);
  }
  const cmd = config.candidates.find((candidate) => io.isCommandAvailable(candidate));
  if (!cmd) return installFail(spec.command, config.missingCommandError);
  try {
    await io.execFileAsync(cmd, config.buildArgs(spec), { timeout: 120_000 });
    return installOk(spec.command, spec.command);
  } catch (error) {
    return installFail(spec.command, error);
  }
}
