/**
 * @module version
 *
 * Single source of truth for the Lore package version, loaded from package.json.
 * Zero internal dependencies so every layer (indexer, server, CLI) can share it.
 */

import * as fs from 'node:fs';

function loadPackageVersion(): string {
  try {
    const raw = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // fallback if package.json is unavailable in a bundled context
  }
  return '0.0.0';
}

export const LORE_VERSION: string = loadPackageVersion();
