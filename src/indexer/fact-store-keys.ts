import type { FileKey, SymbolDeclaration, SymbolKey } from '../services/contracts.js';

export function fileToken(file: FileKey): string { return JSON.stringify([file.branch, file.path]); }

export function providerToken(key: Extract<SymbolKey, { kind: 'provider' }>): string {
  return JSON.stringify(['provider', key.provider, key.id]);
}

export function symbolToken(key: SymbolKey): string {
  if (key.kind === 'provider') return key.file ? JSON.stringify(['provider', key.provider, key.id, fileToken(key.file)]) : providerToken(key);
  return JSON.stringify(['local', fileToken(key.file), key.name, key.symbolKind, key.selection.line, key.selection.character, key.parent ? symbolToken(key.parent) : null]);
}

export function symbolDependencyTokens(key: SymbolKey): string[] {
  const tokens = [symbolToken(key)];
  if (key.kind === 'local' && key.parent) tokens.push(...symbolDependencyTokens(key.parent));
  return tokens;
}

export function symbolFile(key: SymbolKey): FileKey | undefined { return key.file; }

export function defaultSelection(declaration: SymbolDeclaration): SymbolDeclaration {
  if (declaration.key.kind !== 'local') return declaration;
  return {
    ...declaration,
    selectionLine: declaration.selectionLine === undefined ? declaration.key.selection.line : declaration.selectionLine,
    selectionCharacter: declaration.selectionCharacter === undefined ? declaration.key.selection.character : declaration.selectionCharacter,
  };
}

export function declarationKey(declaration: SymbolDeclaration, file?: FileKey): SymbolKey {
  if (declaration.key.kind === 'local' && declaration.parent) return { ...declaration.key, parent: declaration.parent };
  if (declaration.key.kind === 'provider' && !declaration.key.file && file) return { ...declaration.key, file };
  return declaration.key;
}

export function assertBranch(branch: string, configured?: string): void {
  if (configured !== undefined && branch !== configured) throw new Error(`File key branch mismatch: expected ${configured}, got ${branch}`);
}

export function assertSymbolBranch(key: SymbolKey, configured?: string): void {
  if (key.file) assertBranch(key.file.branch, configured);
  if (key.kind === 'local' && key.parent) assertSymbolBranch(key.parent, configured);
}
