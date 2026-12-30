/**
 * WebServerManager Tests
 *
 * TESTING PATTERNS:
 * - Unit tests with mocked dependencies
 * - Isolated subprocess tests using ephemeral localhost ports
 * - Test each method independently
 * - Cover success cases, edge cases, and error handling
 *
 * CODING STANDARDS:
 * - Use descriptive test names (should...)
 * - Arrange-Act-Assert pattern
 * - Test behavior, not implementation
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNodeWebServerProcessHost } from '../../src/bin/transportHost';
import {
  type WebServerChildProcess,
  WebServerManager,
  type WebServerProcessHost,
  type WebServerProcessSignal,
} from '../../src/services/WebServerManager';

// Save real fetch for isolated localhost subprocess tests
const realFetch = globalThis.fetch;
// Mock fetch globally for unit tests
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to resolve ephemeral port')));
        return;
      }
      const { port } = address;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid: number, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isPidAlive(pid);
}

describe('WebServerManager', () => {
  let service: WebServerManager;
  let tempDirs: string[];

  beforeEach(() => {
    vi.spyOn(process, 'on').mockReturnValue(process);
    service = new WebServerManager({ processHost: createNodeWebServerProcessHost() }, path);
    tempDirs = [];
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await service.stopServer();
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'ws-manager-test-'));
    tempDirs.push(dir);
    return dir;
  }

  describe('isServerRunning', () => {
    it('should return true when server responds with 200', async () => {
      mockFetch.mockResolvedValueOnce({ status: 200 });

      const result = await service.isServerRunning('http://localhost:3000');

      expect(result).toBe(true);
      expect(mockFetch).toHaveBeenCalledWith(
        expect.objectContaining({ href: 'http://localhost:3000/' }),
        expect.objectContaining({
          method: 'HEAD',
          signal: expect.any(AbortSignal),
        }),
      );
    });

    it('should return true when server responds with 302 redirect', async () => {
      mockFetch.mockResolvedValueOnce({ status: 302 });

      const result = await service.isServerRunning('http://localhost:3000');

      expect(result).toBe(true);
    });

    it('should return false when server responds with 404', async () => {
      mockFetch.mockResolvedValueOnce({ status: 404 });

      const result = await service.isServerRunning('http://localhost:3000');

      expect(result).toBe(false);
    });

    it('should return false when server responds with 500', async () => {
      mockFetch.mockResolvedValueOnce({ status: 500 });

      const result = await service.isServerRunning('http://localhost:3000');

      expect(result).toBe(false);
    });

    it('should return false when fetch throws an error', async () => {
      mockFetch.mockRejectedValueOnce(new Error('Connection refused'));

      const result = await service.isServerRunning('http://localhost:3000');

      expect(result).toBe(false);
    });

    it('should clear HEAD abort timer when fetch fails', async () => {
      vi.useFakeTimers();
      const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
      mockFetch.mockRejectedValueOnce(new Error('ECONNREFUSED'));

      const result = await service.isServerRunning('http://localhost:3000');

      expect(result).toBe(false);
      expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('should return false immediately and leave no timers when signal is already aborted', async () => {
      vi.useFakeTimers();
      const controller = new AbortController();
      controller.abort();

      const result = await service.isServerRunning('http://localhost:3000', controller.signal);

      expect(result).toBe(false);
      expect(mockFetch).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('waitForServer', () => {
    it('should return true immediately when server is running', async () => {
      mockFetch.mockResolvedValueOnce({ status: 200 });

      const result = await service.waitForServer('http://localhost:3000', 5000);

      expect(result).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('should poll and return true when server becomes available', async () => {
      mockFetch
        .mockRejectedValueOnce(new Error('Connection refused'))
        .mockRejectedValueOnce(new Error('Connection refused'))
        .mockResolvedValueOnce({ status: 200 });

      const result = await service.waitForServer('http://localhost:3000', 5000);

      expect(result).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it('should return false when timeout is reached', async () => {
      mockFetch.mockRejectedValue(new Error('Connection refused'));

      const result = await service.waitForServer('http://localhost:3000', 300);

      expect(result).toBe(false);
    });

    it('should stop polling promptly when aborted', async () => {
      mockFetch.mockRejectedValue(new Error('Connection refused'));
      const controller = new AbortController();

      const waitPromise = service.waitForServer('http://localhost:3000', 30000, controller.signal);
      setTimeout(() => controller.abort(), 50);

      const start = Date.now();
      const result = await waitPromise;
      const elapsed = Date.now() - start;

      expect(result).toBe(false);
      expect(elapsed).toBeLessThan(2000);
    });
  });

  describe('getCurrentUrl', () => {
    it('should return null when no server is managed', () => {
      const result = service.getCurrentUrl();

      expect(result).toBeNull();
    });
  });

  describe('stopServer', () => {
    it('should resolve immediately when no server is running', async () => {
      await expect(service.stopServer()).resolves.toBeUndefined();
    });
  });

  describe('registerProcessCleanup', () => {
    it('should not register process listeners implicitly on construction', () => {
      const onSpy = vi.mocked(process.on);
      onSpy.mockClear();

      const instance = new WebServerManager({ processHost: createNodeWebServerProcessHost() }, path);

      expect(instance.getCurrentUrl()).toBeNull();
      expect(onSpy).not.toHaveBeenCalled();
    });

    it('should fail explicitly when no process host is provided', () => {
      const instance = new WebServerManager({}, path);
      expect(() => instance.registerProcessCleanup()).toThrow(/WebServerProcessHost/);
    });

    it('should register exit, SIGINT, and SIGTERM listeners once when explicitly called', () => {
      const onSpy = vi.mocked(process.on);
      onSpy.mockClear();

      service.registerProcessCleanup();
      service.registerProcessCleanup();

      expect(onSpy).toHaveBeenCalledTimes(3);
      expect(onSpy).toHaveBeenCalledWith('exit', expect.any(Function));
      expect(onSpy).toHaveBeenCalledWith('SIGINT', expect.any(Function));
      expect(onSpy).toHaveBeenCalledWith('SIGTERM', expect.any(Function));
    });
  });

  describe('startServer', () => {
    it('should reuse existing server when reuseExistingServer is true and server is running', async () => {
      mockFetch.mockResolvedValueOnce({ status: 200 });

      const result = await service.startServer(
        {
          command: 'npm run dev',
          url: 'http://localhost:3000',
          reuseExistingServer: true,
        },
        '/project',
      );

      expect(result).toEqual({
        started: false,
        url: 'http://localhost:3000',
        reused: true,
      });
      expect(service.getCurrentUrl()).toBe('http://localhost:3000');
    });

    it('should drain heavy stdout/stderr without blocking when starting a server', async () => {
      mockFetch.mockImplementation(realFetch);
      const dir = makeTempDir();
      const port = await getFreePort();
      const url = `http://127.0.0.1:${port}`;
      const script = join(dir, 'noisy-server.mjs');
      writeFileSync(
        script,
        [
          "import { createServer } from 'node:http';",
          "const chunk = 'X'.repeat(16 * 1024) + '\\n';",
          'for (let i = 0; i < 10; i++) {',
          '  process.stdout.write(chunk);',
          '  process.stderr.write(chunk);',
          '}',
          "const server = createServer((_req, res) => { res.writeHead(200); res.end('ok'); });",
          `server.listen(${port}, '127.0.0.1');`,
          "process.on('SIGTERM', () => server.close(() => process.exit(0)));",
        ].join('\n'),
      );

      const result = await service.startServer({ command: `node ${script}`, url, timeout: 5000 }, dir);

      expect(result).toEqual({ started: true, url, reused: false });
      expect(service.getCurrentUrl()).toBe(url);

      await service.stopServer();
      expect(service.getCurrentUrl()).toBeNull();
    });

    it('should cap captured stderr tail to 32 KiB when server exits early', async () => {
      mockFetch.mockImplementation(realFetch);
      const dir = makeTempDir();
      const port = await getFreePort();
      const url = `http://127.0.0.1:${port}`;
      const script = join(dir, 'fail-server.mjs');
      writeFileSync(
        script,
        [
          "process.stderr.write('EARLY_MARKER_SHOULD_BE_DROPPED\\n');",
          "process.stderr.write('Z'.repeat(40 * 1024));",
          "process.stderr.write('\\nLATE_MARKER_SHOULD_REMAIN');",
          'process.exit(1);',
        ].join('\n'),
      );

      let caughtError: Error | null = null;
      try {
        await service.startServer({ command: `node ${script}`, url, timeout: 5000 }, dir);
      } catch (err) {
        caughtError = err instanceof Error ? err : new Error(String(err));
      }

      expect(caughtError).not.toBeNull();
      expect(caughtError!.message).toContain('LATE_MARKER_SHOULD_REMAIN');
      expect(caughtError!.message).not.toContain('EARLY_MARKER_SHOULD_BE_DROPPED');
      expect(caughtError!.message.length).toBeLessThan(34 * 1024);
      expect(service.getCurrentUrl()).toBeNull();
    });

    it('should cancel in-flight startServer promptly when stopServer is called', async () => {
      mockFetch.mockRejectedValue(new Error('Connection refused'));
      const dir = makeTempDir();
      const pidFile = join(dir, 'child.pid');
      const script = join(dir, 'slow-server.mjs');
      writeFileSync(
        script,
        [
          "import { writeFileSync } from 'node:fs';",
          `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
          'setInterval(() => {}, 1000);',
        ].join('\n'),
      );

      const startTime = Date.now();
      const startPromise = service.startServer(
        { command: `node ${script}`, url: 'http://127.0.0.1:1', timeout: 30000 },
        dir,
      );

      await new Promise((resolve) => setTimeout(resolve, 150));
      const stopPromise = service.stopServer();

      await expect(startPromise).rejects.toThrow(/cancelled/i);
      await stopPromise;

      const elapsed = Date.now() - startTime;
      expect(elapsed).toBeLessThan(5000);
      expect(service.getCurrentUrl()).toBeNull();

      try {
        const pid = Number(readFileSync(pidFile, 'utf8').trim());
        if (pid > 0) {
          expect(await waitForPidExit(pid)).toBe(true);
        }
      } catch {
        // Process exited before writing pid file; acceptable.
      }
    });

    it('should terminate the spawned process tree on stopServer', async () => {
      mockFetch.mockImplementation(realFetch);
      const dir = makeTempDir();
      const port = await getFreePort();
      const url = `http://127.0.0.1:${port}`;
      const pidFile = join(dir, 'pids.json');
      const script = join(dir, 'tree-server.mjs');
      writeFileSync(
        script,
        [
          "import { spawn } from 'node:child_process';",
          "import { writeFileSync } from 'node:fs';",
          "import { createServer } from 'node:http';",
          "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
          `writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ parentPid: process.pid, childPid: child.pid }));`,
          "const server = createServer((_req, res) => { res.writeHead(200); res.end('ok'); });",
          `server.listen(${port}, '127.0.0.1');`,
        ].join('\n'),
      );

      const result = await service.startServer({ command: `node ${script}`, url, timeout: 5000 }, dir);
      expect(result.started).toBe(true);

      const { parentPid, childPid } = JSON.parse(readFileSync(pidFile, 'utf8')) as {
        parentPid: number;
        childPid: number;
      };
      expect(isPidAlive(parentPid)).toBe(true);
      expect(isPidAlive(childPid)).toBe(true);

      await service.stopServer();

      expect(await waitForPidExit(parentPid)).toBe(true);
      expect(await waitForPidExit(childPid)).toBe(true);
    });

    it('should not kill a reused external server when stopServer is called', async () => {
      mockFetch.mockImplementation(realFetch);
      const externalServer = createServer((_req, res) => {
        res.writeHead(200);
        res.end('external');
      });
      await new Promise<void>((resolve) => externalServer.listen(0, '127.0.0.1', () => resolve()));
      const address = externalServer.address();
      if (!address || typeof address === 'string') {
        externalServer.close();
        throw new Error('Failed to bind external server');
      }
      const url = `http://127.0.0.1:${address.port}`;

      try {
        const result = await service.startServer(
          { command: 'node -e "process.exit(1)"', url, reuseExistingServer: true },
          tmpdir(),
        );
        expect(result).toEqual({ started: false, url, reused: true });

        await service.stopServer();

        const stillUp = await realFetch(url, { method: 'HEAD' });
        expect(stillUp.status).toBe(200);
      } finally {
        await new Promise<void>((resolve) => externalServer.close(() => resolve()));
      }
    });

    it('should escalate to SIGKILL after stopGracePeriodMs when process ignores SIGTERM', async () => {
      mockFetch.mockImplementation(realFetch);
      const dir = makeTempDir();
      const port = await getFreePort();
      const url = `http://127.0.0.1:${port}`;
      const pidFile = join(dir, 'stubborn.pid');
      const script = join(dir, 'stubborn-server.mjs');
      writeFileSync(
        script,
        [
          "import { writeFileSync } from 'node:fs';",
          "import { createServer } from 'node:http';",
          "process.on('SIGTERM', () => {});",
          `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
          "const server = createServer((_req, res) => { res.writeHead(200); res.end('ok'); });",
          `server.listen(${port}, '127.0.0.1');`,
        ].join('\n'),
      );

      const fastStopService = new WebServerManager(
        { stopGracePeriodMs: 150, processHost: createNodeWebServerProcessHost() },
        path,
      );
      try {
        // Keep the stubborn server as the managed process so sh cannot exit on SIGTERM first.
        const command = process.platform === 'win32' ? `node "${script}"` : `exec node "${script}"`;
        await fastStopService.startServer({ command, url, timeout: 5000 }, dir);
        const pid = Number(readFileSync(pidFile, 'utf8').trim());
        expect(isPidAlive(pid)).toBe(true);

        const stopStart = Date.now();
        await fastStopService.stopServer();
        const elapsed = Date.now() - stopStart;

        expect(elapsed).toBeLessThan(3000);
        expect(await waitForPidExit(pid)).toBe(true);
      } finally {
        await fastStopService.stopServer();
      }
    });

    it('should serialize concurrent startServer calls without orphaning the first process', async () => {
      mockFetch.mockImplementation(realFetch);
      const dir = makeTempDir();
      const port1 = await getFreePort();
      const port2 = await getFreePort();
      const pidFile1 = join(dir, 's1.pid');
      const pidFile2 = join(dir, 's2.pid');
      const makeScript = (port: number, pidFile: string): string => {
        const scriptPath = join(dir, `server-${port}.mjs`);
        writeFileSync(
          scriptPath,
          [
            "import { writeFileSync } from 'node:fs';",
            "import { createServer } from 'node:http';",
            `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
            "const server = createServer((_req, res) => { res.writeHead(200); res.end('ok'); });",
            `server.listen(${port}, '127.0.0.1');`,
            "process.on('SIGTERM', () => server.close(() => process.exit(0)));",
          ].join('\n'),
        );
        return scriptPath;
      };
      const script1 = makeScript(port1, pidFile1);
      const script2 = makeScript(port2, pidFile2);
      const url1 = `http://127.0.0.1:${port1}`;
      const url2 = `http://127.0.0.1:${port2}`;

      const [res1, res2] = await Promise.all([
        service.startServer({ command: `node ${script1}`, url: url1, timeout: 5000 }, dir),
        service.startServer({ command: `node ${script2}`, url: url2, timeout: 5000 }, dir),
      ]);

      expect(res1.started).toBe(true);
      expect(res2.started).toBe(true);
      expect(service.getCurrentUrl()).toBe(url2);

      const pid1 = Number(readFileSync(pidFile1, 'utf8').trim());
      const pid2 = Number(readFileSync(pidFile2, 'utf8').trim());
      expect(await waitForPidExit(pid1)).toBe(true);
      expect(isPidAlive(pid2)).toBe(true);

      await service.stopServer();
      expect(await waitForPidExit(pid2)).toBe(true);
    });
  });

  describe('cleanup signal error handling', () => {
    function createMockProcess(
      pid: number,
      onKill: (signal?: WebServerProcessSignal) => boolean,
    ): { proc: WebServerChildProcess; emitExit: () => void } {
      let exitListener: ((code: number | null, signal: string | null) => void) | undefined;
      let exitCode: number | null = null;
      const proc: WebServerChildProcess = {
        pid,
        get exitCode() {
          return exitCode;
        },
        signalCode: null,
        stdout: null,
        stderr: null,
        once(event, listener) {
          if (event === 'exit') {
            exitListener = listener as (code: number | null, signal: string | null) => void;
          }
          return proc;
        },
        kill: vi.fn((signal?: WebServerProcessSignal) => onKill(signal)),
      };
      return {
        proc,
        emitExit: () => {
          exitCode = 0;
          exitListener?.(0, null);
        },
      };
    }

    it('should log safe redacted warnings via injected logger and fall back to direct child kill when group signalling fails', async () => {
      const warn = vi.fn();
      const mockChild = createMockProcess(424242, (signal) => {
        if (signal === 'SIGTERM') {
          mockChild.emitExit();
          return true;
        }
        return true;
      });
      const hostKill = vi.fn((targetPid: number, signal: WebServerProcessSignal | 0) => {
        if (signal === 0) return;
        if (targetPid === -424242) {
          throw Object.assign(new Error('secret-group-error-details'), { code: 'EPERM' });
        }
      });
      const mockHost: WebServerProcessHost = {
        platform: 'linux',
        pid: 1,
        spawn: vi.fn(() => mockChild.proc),
        kill: hostKill,
        onExitSignal: vi.fn(),
      };
      const manager = new WebServerManager({ processHost: mockHost, stopGracePeriodMs: 100, logger: { warn } }, path);
      mockFetch.mockResolvedValue({ ok: true, status: 200 });

      await manager.startServer({ command: 'node dev.mjs', url: 'http://127.0.0.1:43210', timeout: 1000 }, '/tmp');
      await manager.stopServer();

      expect(hostKill).toHaveBeenCalledWith(-424242, 'SIGTERM');
      expect(mockChild.proc.kill).toHaveBeenCalledWith('SIGTERM');
      expect(warn).toHaveBeenCalledWith('[WebServerManager] Failed to send SIGTERM to process-group during cleanup.', {
        code: 'EPERM',
      });
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-group-error-details');
    });

    it('should not warn on ESRCH while still falling back to direct child kill', async () => {
      const warn = vi.fn();
      const mockChild = createMockProcess(424243, () => {
        mockChild.emitExit();
        return true;
      });
      const hostKill = vi.fn((targetPid: number, signal: WebServerProcessSignal | 0) => {
        if (signal === 0) return;
        if (targetPid === -424243) {
          throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
        }
      });
      const mockHost: WebServerProcessHost = {
        platform: 'linux',
        pid: 1,
        spawn: vi.fn(() => mockChild.proc),
        kill: hostKill,
        onExitSignal: vi.fn(),
      };
      const manager = new WebServerManager({ processHost: mockHost, stopGracePeriodMs: 100, logger: { warn } }, path);
      mockFetch.mockResolvedValue({ ok: true, status: 200 });

      await manager.startServer({ command: 'node dev.mjs', url: 'http://127.0.0.1:43211', timeout: 1000 }, '/tmp');
      await manager.stopServer();

      expect(mockChild.proc.kill).toHaveBeenCalledWith('SIGTERM');
      expect(warn).not.toHaveBeenCalled();
    });

    it('should log redacted warnings and fall through to direct kill during cleanupSync without throwing', async () => {
      const warn = vi.fn();
      let exitHandler: (() => void) | undefined;
      const mockChild = createMockProcess(424244, () => {
        throw new Error('sensitive-direct-kill-failure');
      });
      const hostKill = vi.fn((targetPid: number, signal: WebServerProcessSignal | 0) => {
        if (signal === 0) return;
        if (targetPid === -424244) {
          throw Object.assign(new Error('sensitive-sync-group-failure'), { code: 'EPERM' });
        }
      });
      const mockHost: WebServerProcessHost = {
        platform: 'linux',
        pid: 1,
        spawn: vi.fn(() => mockChild.proc),
        kill: hostKill,
        onExitSignal: vi.fn((event, listener) => {
          if (event === 'exit') exitHandler = listener;
        }),
      };
      const manager = new WebServerManager({ processHost: mockHost, stopGracePeriodMs: 100, logger: { warn } }, path);
      mockFetch.mockResolvedValue({ ok: true, status: 200 });

      manager.registerProcessCleanup();
      await manager.startServer({ command: 'node dev.mjs', url: 'http://127.0.0.1:43212', timeout: 1000 }, '/tmp');

      expect(() => exitHandler?.()).not.toThrow();
      expect(hostKill).toHaveBeenCalledWith(-424244, 'SIGKILL');
      expect(mockChild.proc.kill).toHaveBeenCalledWith('SIGKILL');
      expect(warn).toHaveBeenCalledWith('[WebServerManager] Failed to send SIGKILL to process-group during cleanup.', {
        code: 'EPERM',
      });
      expect(warn).toHaveBeenCalledWith(
        '[WebServerManager] Failed to send SIGKILL to managed-process during cleanup.',
        { errorKind: 'Error' },
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain('sensitive-sync-group-failure');
      expect(JSON.stringify(warn.mock.calls)).not.toContain('sensitive-direct-kill-failure');
    });
  });
});
