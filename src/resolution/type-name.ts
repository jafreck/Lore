/** Produce a bare type name for fallback matching, without storage dependencies. */
export function normalizeTypeName(raw: string): string {
  let name = raw;
  name = name.replace(/\b(const|volatile|restrict|mutable)\b/g, '');
  name = name.replace(/\b(struct|enum|union|class)\b/g, '');
  name = name.replace(/^&'[a-zA-Z_]\w*\s+(mut\s+)?/, '');
  name = name.replace(/^&mut\s+/, '');
  name = name.replace(/^&/, '');
  name = name.replace(/[*&[\]?]+$/, '');
  if (/\(\s*\*\s*\)/.test(name)) return '';
  const generic = name.indexOf('<');
  if (generic !== -1) name = name.slice(0, generic);
  const colon = name.lastIndexOf('::');
  if (colon !== -1) name = name.slice(colon + 2);
  else {
    const dot = name.lastIndexOf('.');
    if (dot !== -1) name = name.slice(dot + 1);
  }
  return name.trim();
}
