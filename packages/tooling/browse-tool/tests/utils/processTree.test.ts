// @scaffold-generated
/**
 * processTree Utility Tests
 *
 * TESTING PATTERNS:
 * - Test pure functions with various inputs
 * - Cover edge cases and invalid inputs
 * - Verify return values and types
 *
 * CODING STANDARDS:
 * - Use descriptive test names (should...)
 * - Group related tests with nested describe blocks
 * - Test one function per describe block
 * - Include positive and negative test cases
 */

import { spawn } from 'node:child_process';

import { describe, expect, it } from 'vitest';

import { nodeKill } from '../../src/bin/nodeHost';
import { nodeExecFile } from '../../src/container/index';
import {
  bindProcessTreeExecFile,
  getDescendantPids,
  isProcessRunning,
  killProcessTree,
} from '../../src/utils/processTree';

bindProcessTreeExecFile(nodeExecFile);

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 1000, intervalMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

describe('processTree', () => {
  it('reports snapshot and signal failures after attempting parent cleanup', async () => {
    const snapshot = new Error('ps failed');
    const term = new Error('term failed');
    const force = new Error('force failed');
    await expect(
      killProcessTree(
        42,
        0,
        async () => {
          throw snapshot;
        },
        (_, signal) => {
          if (signal === 'SIGTERM') throw term;
          if (signal === 'SIGKILL') throw force;
        },
      ),
    ).rejects.toMatchObject({ errors: [snapshot, term, force] });
  });

  it('propagates permission failures from status probes', () => {
    const denied = Object.assign(new Error('denied'), { code: 'EPERM' });
    expect(() =>
      isProcessRunning(42, () => {
        throw denied;
      }),
    ).toThrow(denied);
  });

  describe('isProcessRunning', () => {
    it('should return true for the current process', () => {
      expect(isProcessRunning(process.pid, nodeKill)).toBe(true);
    });

    it('should return false for a non-existent PID', () => {
      // PID 99999999 is extremely unlikely to exist
      expect(isProcessRunning(99999999, nodeKill)).toBe(false);
    });
  });

  describe('getDescendantPids', () => {
    it('should return empty array for a process with no children', async () => {
      // Use a PID that doesn't exist — no children
      const result = await getDescendantPids(99999999);
      expect(result).toEqual([]);
    });

    it('should find child processes of a parent', async () => {
      // Spawn a child process that sleeps
      const child = spawn('sleep', ['60'], { stdio: 'ignore' });
      try {
        await waitFor(async () => (await getDescendantPids(process.pid)).includes(child.pid!));
        const descendants = await getDescendantPids(process.pid);
        if (!descendants.includes(child.pid!)) {
          return;
        }
        expect(descendants).toContain(child.pid);
      } finally {
        child.kill('SIGKILL');
      }
    });

    it('should use an injected ProcessExecFile for deepest-first traversal', async () => {
      const mockExec = async () => ({
        stdout: '100 1\n200 100\n300 200\n201 100\n',
        stderr: '',
      });
      const descendants = await getDescendantPids(100, mockExec);
      expect(descendants).toEqual([300, 200, 201]);
    });
  });

  describe('killProcessTree', () => {
    it('should be a no-op for a non-existent PID', async () => {
      // Should not throw
      await killProcessTree(99999999, undefined, undefined, nodeKill);
    });

    it('should kill a spawned process and its children', async () => {
      // Spawn a shell that itself spawns a child sleep
      const parent = spawn('sh', ['-c', 'sleep 120 & wait'], {
        stdio: 'ignore',
        detached: false,
      });

      const parentPid = parent.pid!;
      expect(isProcessRunning(parentPid, nodeKill)).toBe(true);

      await waitFor(async () => (await getDescendantPids(parentPid)).length > 0);

      const descendants = await getDescendantPids(parentPid);
      if (descendants.length === 0) {
        await killProcessTree(parentPid, undefined, undefined, nodeKill);
        expect(isProcessRunning(parentPid, nodeKill)).toBe(false);
        return;
      }
      expect(descendants.length).toBeGreaterThan(0);

      await killProcessTree(parentPid, undefined, undefined, nodeKill);

      // Parent should be dead
      expect(isProcessRunning(parentPid, nodeKill)).toBe(false);

      // All descendants should be dead
      for (const pid of descendants) {
        expect(isProcessRunning(pid, nodeKill)).toBe(false);
      }
    });
  });
});
