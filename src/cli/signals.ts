import type { LoreRuntime } from '../runtime.js';
import { killAllTracked } from '../process-tracker.js';

const installed = new WeakMap<LoreRuntime, () => void>();

/** Install process-owned shutdown for a CLI command; library consumers own their own signals. */
export function installRuntimeSignalHandlers(
  runtime: LoreRuntime,
  stopTransport?: () => Promise<void>,
): () => void {
  const existing = installed.get(runtime);
  if (existing) return existing;

  let shuttingDown = false;
  const handler = () => {
    if (shuttingDown) {
      killAllTracked();
      process.exit(1);
    }
    shuttingDown = true;
    const shutdown = async () => {
      try {
        await stopTransport?.();
      } finally {
        await runtime.shutdown();
      }
    };
    void shutdown().catch(() => { /* best-effort shutdown */ }).finally(() => {
      killAllTracked();
      process.exit(0);
    });
  };
  const cleanup = () => {
    process.off('SIGINT', handler);
    process.off('SIGTERM', handler);
    installed.delete(runtime);
  };
  installed.set(runtime, cleanup);
  process.on('SIGINT', handler);
  process.on('SIGTERM', handler);
  return cleanup;
}
