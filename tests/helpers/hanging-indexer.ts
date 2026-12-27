import * as fs from 'node:fs';
import { join } from 'node:path';

export interface HangingScipIndexer {
  fakeHome: string;
  readyFile: string;
  waitForReady: (timeoutMs?: number) => Promise<void>;
  resetReady: () => void;
  kill: () => void;
}

export function createHangingScipIndexer(dir: string, command = 'scip-typescript'): HangingScipIndexer {
  const fakeHome = fs.realpathSync(dir);
  const binDir = join(fakeHome, '.lore', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const readyFile = join(fakeHome, 'indexer.pid');
  const fakeIndexer = join(binDir, command);
  const escapedReady = readyFile.replaceAll("'", "'\\''");
  fs.writeFileSync(fakeIndexer, `#!/bin/sh\necho "$$" > '${escapedReady}'\nexec sleep 30\n`, { mode: 0o755 });

  const readPid = (): number | null => {
    if (!fs.existsSync(readyFile)) return null;
    const pid = Number(fs.readFileSync(readyFile, 'utf8').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  };

  const kill = (): void => {
    const pid = readPid();
    if (pid === null) return;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already exited
    }
  };

  const resetReady = (): void => {
    fs.rmSync(readyFile, { force: true });
  };

  const waitForReady = async (timeoutMs = 5000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (readPid() === null && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    if (readPid() === null) {
      throw new Error(`Timed out waiting for fake ${command} indexer to start (${readyFile})`);
    }
  };

  return { fakeHome, readyFile, waitForReady, resetReady, kill };
}
