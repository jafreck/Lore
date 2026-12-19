declare const repoPathBrand: unique symbol;
export type RepoPath = string & { readonly [repoPathBrand]: true };
export interface FileKey { branch: string; path: RepoPath }
