import { describe, it, beforeEach, afterEach } from 'node:test';
import { expect } from '../tests/helpers/expect.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { acquireLock, releaseLock, releaseAllLocks, acquireLockWithWait } from './lock.js';

const LOCK_FILE = 'summaries.lock';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-test-'));
});

afterEach(() => {
  releaseAllLocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('acquireLock', () => {
  it('creates lock file and returns true when directory is free', () => {
    const result = acquireLock(tmpDir);
    expect(result).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, LOCK_FILE))).toBe(true);
  });

  it('lock file contains current pid and a valid ISO timestamp', () => {
    acquireLock(tmpDir);
    const content = JSON.parse(fs.readFileSync(path.join(tmpDir, LOCK_FILE), 'utf-8')) as { pid: number; startedAt: string };
    expect(content.pid).toBe(process.pid);
    expect(() => new Date(content.startedAt)).not.toThrow();
    expect(new Date(content.startedAt).getTime()).toBeGreaterThan(Date.now() - 5000);
  });

  it('returns false when lock is held by the current live process', () => {
    // Write a fresh lock as the current process — looks live to isLockStale
    const lockPath = path.join(tmpDir, LOCK_FILE);
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    expect(acquireLock(tmpDir)).toBe(false);
  });

  it('takes over a lock held by a dead process (non-existent pid)', () => {
    const lockPath = path.join(tmpDir, LOCK_FILE);
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, startedAt: new Date().toISOString() }));
    expect(acquireLock(tmpDir)).toBe(true);
  });

  it('takes over a corrupt lock file older than the grace period', () => {
    const lockPath = path.join(tmpDir, LOCK_FILE);
    fs.writeFileSync(lockPath, 'not valid json{{{');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, old, old);
    expect(acquireLock(tmpDir)).toBe(true);
  });

  it('does not take over a fresh corrupt lock file, its creator may still be writing it', () => {
    fs.writeFileSync(path.join(tmpDir, LOCK_FILE), '');
    expect(acquireLock(tmpDir)).toBe(false);
  });

  it('takes over a lock that has exceeded the max age (1 hour)', () => {
    const staleStart = new Date(Date.now() - 61 * 60 * 1000).toISOString();
    fs.writeFileSync(path.join(tmpDir, LOCK_FILE), JSON.stringify({ pid: process.pid, startedAt: staleStart }));
    expect(acquireLock(tmpDir)).toBe(true);
  });
});

describe('releaseLock', () => {
  it('removes the lock file after acquire', () => {
    acquireLock(tmpDir);
    const lockPath = path.join(tmpDir, LOCK_FILE);
    expect(fs.existsSync(lockPath)).toBe(true);
    releaseLock(tmpDir);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('does not throw when called with no active lock', () => {
    expect(() => { releaseLock(tmpDir); }).not.toThrow();
  });

  it('allows re-acquisition after release', () => {
    acquireLock(tmpDir);
    releaseLock(tmpDir);
    expect(acquireLock(tmpDir)).toBe(true);
  });

  it('is reentrant: the file stays until the last release', () => {
    const lockPath = path.join(tmpDir, LOCK_FILE);
    expect(acquireLock(tmpDir)).toBe(true);
    expect(acquireLock(tmpDir)).toBe(true);
    releaseLock(tmpDir);
    expect(fs.existsSync(lockPath)).toBe(true);
    releaseLock(tmpDir);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('releasing one directory does not affect another', () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-test-other-'));
    try {
      acquireLock(tmpDir);
      acquireLock(other);
      releaseLock(other);
      expect(fs.existsSync(path.join(tmpDir, LOCK_FILE))).toBe(true);
      expect(fs.existsSync(path.join(other, LOCK_FILE))).toBe(false);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});

describe('releaseAllLocks', () => {
  it('removes every held lock regardless of count', () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-test-other-'));
    try {
      acquireLock(tmpDir);
      acquireLock(tmpDir);
      acquireLock(other);
      releaseAllLocks();
      expect(fs.existsSync(path.join(tmpDir, LOCK_FILE))).toBe(false);
      expect(fs.existsSync(path.join(other, LOCK_FILE))).toBe(false);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});

describe('acquireLockWithWait', () => {
  it('returns true when the directory is free', async () => {
    const result = await acquireLockWithWait(tmpDir, 1000, 50);
    expect(result).toBe(true);
  });

  it('returns false when lock is held and timeout expires', { timeout: 2000 }, async () => {
    // Write a live lock so acquireLock always returns false
    const lockPath = path.join(tmpDir, LOCK_FILE);
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    const result = await acquireLockWithWait(tmpDir, 150, 50);
    expect(result).toBe(false);
    fs.unlinkSync(lockPath);
  });

  it('returns true if lock is released mid-wait', { timeout: 2000 }, async () => {
    // Hold the lock for 100ms then release it; acquireLockWithWait should succeed
    const lockPath = path.join(tmpDir, LOCK_FILE);
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    setTimeout(() => { fs.unlinkSync(lockPath); }, 100);
    const result = await acquireLockWithWait(tmpDir, 1000, 60);
    expect(result).toBe(true);
  });
});
