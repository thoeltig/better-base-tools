import { existsSync, readFileSync, writeFileSync, unlinkSync, statSync, realpathSync } from 'fs';
import { join, resolve } from 'path';

const LOCK_FILE = 'summaries.lock';
const LOCK_MAX_AGE_MS = 60 * 60 * 1000; // 1 hour
// An unparsable lock may be mid-write by its creator; only an older one counts as abandoned.
const CORRUPT_LOCK_GRACE_MS = 5_000;

// Lock files held by this process with their acquire count. Reentrant so a caller holding a base's lock
// across awaits (sampling scan) can still merge into it; safe because every section between a successful
// acquire and its release runs synchronously.
const heldLocks = new Map<string, number>();

function isLockStale(lock: { pid: number; startedAt: string }): boolean {
  try {
    process.kill(lock.pid, 0);
    return Date.now() - new Date(lock.startedAt).getTime() > LOCK_MAX_AGE_MS;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException).code !== 'EPERM'; // ESRCH = dead; EPERM = alive, no permission
  }
}

function isLockFileStale(lockPath: string): boolean {
  try {
    return isLockStale(JSON.parse(readFileSync(lockPath, 'utf-8')) as { pid: number; startedAt: string });
  } catch {
    try { return Date.now() - statSync(lockPath).mtimeMs > CORRUPT_LOCK_GRACE_MS; }
    catch { return true; }
  }
}

// Resolved so differently spelled paths of one directory (8.3 names, case, junctions) share one key.
function lockPathOf(knowledgeDir: string): string {
  let dir = resolve(knowledgeDir);
  try { dir = realpathSync.native(dir); } catch { /* directory missing, keep the resolved path */ }
  return join(dir, LOCK_FILE);
}

export function acquireLock(knowledgeDir: string): boolean {
  const lockPath = lockPathOf(knowledgeDir);
  const held = heldLocks.get(lockPath);
  if (held !== undefined) {
    heldLocks.set(lockPath, held + 1);
    return true;
  }
  if (existsSync(lockPath)) {
    if (!isLockFileStale(lockPath)) return false;
    try { unlinkSync(lockPath); } catch { /* already removed by another process */ }
  }
  try {
    // 'wx' fails when another process created the lock since the check above
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), { flag: 'wx' });
    heldLocks.set(lockPath, 1);
    return true;
  } catch {
    return false;
  }
}

export function releaseLock(knowledgeDir: string): void {
  const lockPath = lockPathOf(knowledgeDir);
  const held = heldLocks.get(lockPath);
  if (held === undefined) return;
  if (held > 1) {
    heldLocks.set(lockPath, held - 1);
    return;
  }
  heldLocks.delete(lockPath);
  try { unlinkSync(lockPath); } catch { /* ignore */ }
}

/** Drops every lock this process holds, whatever the count; for shutdown. */
export function releaseAllLocks(): void {
  for (const lockPath of heldLocks.keys()) {
    try { unlinkSync(lockPath); } catch { /* ignore */ }
  }
  heldLocks.clear();
}

export async function acquireLockWithWait(knowledgeDir: string, timeoutMs = 10_000, intervalMs = 200): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (acquireLock(knowledgeDir)) return true;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return false;
}
