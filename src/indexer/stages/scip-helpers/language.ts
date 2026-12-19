import { detectLanguageForPath, type CFamilyLanguageEvidence } from '../../../discovery/walker.js';

const SCIP_LANG_MAP: Readonly<Record<string, string>> = {
  typescript: 'typescript', typescriptreact: 'typescript', javascript: 'javascript',
  javascriptreact: 'javascript', python: 'python', java: 'java', scala: 'scala',
  kotlin: 'kotlin', rust: 'rust', c: 'c', 'c++': 'cpp', cpp: 'cpp',
  'c#': 'csharp', csharp: 'csharp', visualbasic: 'csharp', ruby: 'ruby',
  php: 'php', go: 'go', dart: 'dart',
};

/** SCIP indexers may omit language; extensions and C-family evidence are authoritative. */
export function inferLoreLanguage(
  scipLanguage: string,
  relativePath: string,
  cFamilyEvidence?: CFamilyLanguageEvidence,
): string | null {
  if (scipLanguage) {
    const mapped = SCIP_LANG_MAP[scipLanguage.toLowerCase()];
    if (mapped === 'c' || mapped === 'cpp') {
      return detectLanguageForPath(relativePath, undefined, { scipLanguage: mapped, cFamilyEvidence }) ?? mapped;
    }
    if (mapped) return mapped;
  }
  return detectLanguageForPath(relativePath, undefined, { cFamilyEvidence }) ?? null;
}
