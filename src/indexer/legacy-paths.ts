import { realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { FileKey, RepoPath, WorkspaceFile } from '../services/contracts.js';
import { repoPath } from '../services/keys.js';
import type { IndexScopeFile } from './run-state.js';
import { lookupFileUnit } from './providers/lsp-pooling.js';
import type { PipelineContext } from './pipeline.js';

export function legacyRepoPath(root: string, input: string): RepoPath {
  return repoPath(root, input);
}

export function legacyAbsolutePath(root: string, key: FileKey): string {
  return resolve(realpathSync(root), repoPath(root, key.path));
}

export function legacyFileKey(context: PipelineContext, file: string): FileKey {
  return { branch: context.run.branch, path: repoPath(context.walkerConfig.rootDir, file) };
}

export function legacyWorkspaceFile(context: PipelineContext, file: IndexScopeFile): WorkspaceFile {
  const absolutePath = file.absolutePath ?? (isAbsolute(file.path) ? file.path : resolve(context.walkerConfig.rootDir, file.path));
  const key = file.key ?? legacyFileKey(context, absolutePath);
  const canonical = legacyAbsolutePath(context.walkerConfig.rootDir, key);
  const unit = file.unit ?? lookupFileUnit(context.run.scope.units?.fileToUnit, canonical)?.id;
  return { ...file, path: canonical, absolutePath: canonical, key, ...(unit && { unit }) };
}
