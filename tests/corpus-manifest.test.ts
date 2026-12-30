import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { LANGUAGES } from '../src/discovery/languages.js';
import { DEFAULT_SCIP_INDEXERS } from '../src/index.js';
import {
  ensureCorpusRepo,
  formatCorpusSummaryMarkdown,
  resolveCorpusDir,
  writeCorpusReport,
} from './corpus/prepare.js';
import type { CorpusManifest, CorpusRepoSpec, CorpusRepoTelemetry } from './corpus/types.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = join(THIS_DIR, 'corpus', 'repos.json');

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(join(tmpdir(), 'lore-corpus-unit-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('real-repo corpus manifest & harness', () => {
  it('validates tests/corpus/repos.json schema, pinned SHAs, ecosystems, and built-in indexers', () => {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as CorpusManifest;
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.repos.length).toBeGreaterThanOrEqual(15);

    const knownLanguages = new Set(LANGUAGES.map((l) => l.id));
    const knownEcosystems = new Set(LANGUAGES.map((l) => l.ecosystem));
    const knownIndexerCommands = new Set(DEFAULT_SCIP_INDEXERS.map((s) => s.command));
    const coveredBuiltInLanguages = new Set<string>();
    const seenIds = new Set<string>();

    for (const repo of manifest.repos) {
      expect(seenIds.has(repo.id), `duplicate repo id "${repo.id}"`).toBe(false);
      seenIds.add(repo.id);
      expect(['standard', 'stress']).toContain(repo.tier);
      expect(repo.url, `${repo.id} url`).toMatch(/^https:\/\/github\.com\/.+\.git$/u);
      expect(repo.rev, `${repo.id} pinned 40-char SHA`).toMatch(/^[0-9a-f]{40}$/u);
      expect(knownEcosystems.has(repo.ecosystem), `${repo.id} ecosystem "${repo.ecosystem}"`).toBe(true);
      expect(repo.languages.length, `${repo.id} languages`).toBeGreaterThan(0);
      for (const lang of repo.languages) {
        expect(knownLanguages.has(lang), `${repo.id} language "${lang}"`).toBe(true);
        coveredBuiltInLanguages.add(lang);
      }
      expect(repo.requiredIndexers.length, `${repo.id} requiredIndexers`).toBeGreaterThan(0);
      for (const cmd of repo.requiredIndexers) {
        expect(
          knownIndexerCommands.has(cmd),
          `${repo.id} requiredIndexer "${cmd}" must match DEFAULT_SCIP_INDEXERS.command`,
        ).toBe(true);
      }
      expect(repo.expectations.minFiles, `${repo.id} minFiles`).toBeGreaterThan(0);
      expect(repo.expectations.minCoveragePercent, `${repo.id} minCoveragePercent`).toBeGreaterThan(0);
      expect(repo.expectations.minCoveragePercent, `${repo.id} minCoveragePercent <= 100`).toBeLessThanOrEqual(100);
      expect(repo.expectations.minSymbols, `${repo.id} minSymbols`).toBeGreaterThan(0);
      expect(repo.expectations.minEdges, `${repo.id} minEdges`).toBeGreaterThan(0);
      expect(repo.expectations.probes.length, `${repo.id} probes`).toBeGreaterThan(0);
    }

    const allBuiltInLanguages = [...new Set(DEFAULT_SCIP_INDEXERS.flatMap((s) => s.languages))].sort();
    expect([...coveredBuiltInLanguages].sort()).toEqual(allBuiltInLanguages);
  });

  it('resolves corpus dir, honors skipClone & idempotent checkFile, and writes JSON + Markdown reports', () => {
    const base = makeTmpDir();
    const prevEnv = process.env.LORE_CORPUS_DIR;
    try {
      delete process.env.LORE_CORPUS_DIR;
      expect(resolveCorpusDir(base)).toBe(join(base, '.integration-repos'));
      process.env.LORE_CORPUS_DIR = join(base, 'custom-cache');
      expect(resolveCorpusDir(base)).toBe(resolve(join(base, 'custom-cache')));
    } finally {
      if (prevEnv === undefined) delete process.env.LORE_CORPUS_DIR;
      else process.env.LORE_CORPUS_DIR = prevEnv;
    }

    // Create a local pinned git repo so ensureCorpusRepo can be tested completely offline
    const corpusDir = join(base, 'corpus');
    const repoDir = join(corpusDir, 'sample');
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Lore Test'], { cwd: repoDir, stdio: 'pipe' });
    fs.writeFileSync(join(repoDir, 'README.md'), 'hello\n');
    fs.writeFileSync(join(repoDir, 'already-built.marker'), 'ok\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'pipe' });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

    const spec: CorpusRepoSpec = {
      id: 'sample',
      tier: 'standard',
      url: 'https://github.com/example/sample.git',
      rev: headSha,
      languages: ['typescript'],
      ecosystem: 'js-ts',
      requiredIndexers: ['scip-typescript'],
      prepare: [
        {
          // Must be skipped because checkFile already exists
          command: 'nonexistent-command-that-must-not-run',
          args: [],
          checkFile: 'already-built.marker',
        },
      ],
      expectations: {
        minFiles: 1,
        minCoveragePercent: 100,
        minSymbols: 1,
        minEdges: 0,
        minImports: 0,
        requiredEdgeKinds: [],
        probes: [],
      },
    };

    // Matching HEAD + existing checkFile succeeds offline with skipClone
    expect(ensureCorpusRepo(spec, corpusDir, { skipClone: true })).toBe(fs.realpathSync(repoDir));

    // Mismatched SHA throws a clear error under skipClone
    expect(() =>
      ensureCorpusRepo({ ...spec, rev: '0'.repeat(40) }, corpusDir, { skipClone: true }),
    ).toThrow(/LORE_CORPUS_SKIP_CLONE/u);

    // Missing repo dir throws under skipClone
    expect(() =>
      ensureCorpusRepo({ ...spec, id: 'missing-repo' }, corpusDir, { skipClone: true }),
    ).toThrow(/missing or not a git checkout/u);

    // Telemetry JSON + Markdown report writer
    const telemetry: CorpusRepoTelemetry[] = [
      {
        id: 'sample',
        tier: 'standard',
        rev: headSha,
        languages: ['typescript'],
        ecosystem: 'js-ts',
        durationMs: 1234,
        peakRssMb: 98.5,
        dbSizeBytes: 2048,
        files: 10,
        scipIndexedFiles: 10,
        coveragePercent: 100,
        symbols: 42,
        edges: 84,
        imports: 12,
        edgeKindCounts: { call: 50, type_ref: 34 },
        units: [],
        probesPassed: 2,
        passed: true,
      },
      {
        id: 'broken',
        tier: 'standard',
        rev: 'a'.repeat(40),
        languages: ['go'],
        ecosystem: 'go',
        durationMs: 500,
        peakRssMb: 45,
        dbSizeBytes: 512,
        files: 1,
        scipIndexedFiles: 0,
        coveragePercent: 0,
        symbols: 0,
        edges: 0,
        imports: 0,
        edgeKindCounts: {},
        units: [],
        probesPassed: 0,
        passed: false,
        error: 'indexer failed',
      },
    ];

    const md = formatCorpusSummaryMarkdown(telemetry);
    expect(md).toContain('## Lore Real-Repo Corpus Telemetry');
    expect(md).toContain('`sample`');
    expect(md).toContain('### Failures');
    expect(md).toContain('**broken**: indexer failed');

    const reportPath = join(base, 'out', 'report.json');
    const written = writeCorpusReport(telemetry, reportPath);
    expect(fs.existsSync(written.jsonPath)).toBe(true);
    expect(fs.existsSync(written.markdownPath)).toBe(true);
    expect(written.markdownPath.endsWith('.md')).toBe(true);
    const parsed = JSON.parse(fs.readFileSync(written.jsonPath, 'utf8')) as { results: CorpusRepoTelemetry[] };
    expect(parsed.results).toHaveLength(2);
    expect(parsed.results[0]?.id).toBe('sample');
  });
});
