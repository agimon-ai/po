import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
/**
 * E2E tests for BackgroundServiceManager
 *
 * Tests service lifecycle: start, ready-check, and stop
 * using real background processes.
 */

import { describe, expect, it } from 'vitest';

import type { ServiceDef } from '../../../src/schemas/workflowEngine';
import { BackgroundServiceManager } from '../../../src/services/BackgroundServiceManager';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

const REPO_ROOT = resolve(import.meta.dirname, '../../../../..');

function createSilentLogger() {
  const lines: string[] = [];
  return {
    logger: {
      info: (msg: string) => lines.push(msg),
      error: (msg: string) => lines.push(msg),
      warn: (msg: string) => lines.push(msg),
    },
    lines,
  };
}

describe('BackgroundServiceManager E2E', () => {
  describe('startService (dry-run)', () => {
    it('should log service info in dry-run without starting', async () => {
      const { logger, lines } = createSilentLogger();
      const manager = new BackgroundServiceManager(createRuntime(), logger);

      const service: ServiceDef = { name: 'test-svc', run: 'sleep 999' };
      const result = await manager.startService(service, {}, REPO_ROOT, true);

      expect(result).toBeNull();
      expect(lines.some((l) => l.includes('dry'))).toBe(true);
      expect(lines.some((l) => l.includes('test-svc'))).toBe(true);
      expect(manager.getRunningServices()).toHaveLength(0);
    });
  });

  describe('startService (live)', () => {
    it('should start a background service and track it', async () => {
      const { logger } = createSilentLogger();
      const manager = new BackgroundServiceManager(createRuntime(), logger);

      const service: ServiceDef = { name: 'echo-svc', run: 'sleep 10' };
      const result = await manager.startService(service, {}, REPO_ROOT, false);

      expect(result).not.toBeNull();
      expect(result!.name).toBe('echo-svc');
      expect(manager.getRunningServices()).toHaveLength(1);

      // Clean up
      await manager.stopAll();
      expect(manager.getRunningServices()).toHaveLength(0);
    });
  });

  describe('stopAll', () => {
    it('should stop all running services', async () => {
      const { logger, lines } = createSilentLogger();
      const manager = new BackgroundServiceManager(createRuntime(), logger);

      await manager.startService({ name: 'svc-1', run: 'sleep 10' }, {}, REPO_ROOT, false);
      await manager.startService({ name: 'svc-2', run: 'sleep 10' }, {}, REPO_ROOT, false);

      expect(manager.getRunningServices()).toHaveLength(2);

      await manager.stopAll();

      expect(manager.getRunningServices()).toHaveLength(0);
      expect(lines.some((l) => l.includes('Stopping services'))).toBe(true);
    });

    it('should be a no-op when no services are running', async () => {
      const { logger, lines } = createSilentLogger();
      const manager = new BackgroundServiceManager(createRuntime(), logger);

      await manager.stopAll();

      // Should not log anything about stopping
      expect(lines.some((l) => l.includes('Stopping'))).toBe(false);
    });
  });

  describe('waitForServiceReady', () => {
    it('should return true when ready-check passes', async () => {
      const { logger, lines } = createSilentLogger();
      const manager = new BackgroundServiceManager(createRuntime(), logger);

      const service: ServiceDef = {
        name: 'ready-svc',
        run: 'sleep 10',
        'ready-check': 'true',
        'ready-timeout': 5,
      };

      const ready = await manager.waitForServiceReady(service, REPO_ROOT, {});

      expect(ready).toBe(true);
      expect(lines.some((l) => l.includes('ready'))).toBe(true);
    });

    it('should return true when no ready-check is defined', async () => {
      const { logger } = createSilentLogger();
      const manager = new BackgroundServiceManager(createRuntime(), logger);

      const service: ServiceDef = { name: 'no-check-svc', run: 'sleep 10' };
      const ready = await manager.waitForServiceReady(service, REPO_ROOT, {});

      expect(ready).toBe(true);
    });

    it('should return false when ready-check times out', async () => {
      const { logger, lines } = createSilentLogger();
      const manager = new BackgroundServiceManager(createRuntime(), logger);

      const service: ServiceDef = {
        name: 'slow-svc',
        run: 'sleep 10',
        'ready-check': 'false',
        'ready-timeout': 2,
      };

      const ready = await manager.waitForServiceReady(service, REPO_ROOT, {});

      expect(ready).toBe(false);
      expect(lines.some((l) => l.includes('timeout'))).toBe(true);
    }, 15_000);

    it('should return false when aborted while waiting for readiness', async () => {
      const { logger, lines } = createSilentLogger();
      const manager = new BackgroundServiceManager(createRuntime(), logger);

      const service: ServiceDef = {
        name: 'abortable-svc',
        run: 'sleep 10',
        'ready-check': 'false',
        'ready-timeout': 5,
      };

      let aborted = false;
      setTimeout(() => {
        aborted = true;
      }, 50);

      const ready = await manager.waitForServiceReady(service, REPO_ROOT, {}, () => aborted);

      expect(ready).toBe(false);
      expect(lines.some((l) => l.includes('timeout'))).toBe(false);
    });
  });
});

function createRuntime() {
  return createTestWorkflowRuntime({
    cwd: REPO_ROOT,
    homeDirectory: tmpdir(),
    temporaryDirectory: tmpdir(),
    baseEnvironment: { ...process.env },
  });
}

it('uses the admitted shell for readiness, preserving zsh syntax when available', async () => {
  const { logger } = createSilentLogger();
  const runtime = createRuntime();
  const manager = new BackgroundServiceManager(runtime, logger);
  expect(
    await manager.waitForServiceReady(
      {
        name: 'shell-check',
        run: 'unused',
        'ready-check':
          runtime.workflowHost.shellPath === '/bin/zsh'
            ? 'setopt NO_NOMATCH; [[ "$READY_VALUE" == expected ]]'
            : '[ "$READY_VALUE" = expected ]',
        'ready-timeout': 1,
      },
      REPO_ROOT,
      { READY_VALUE: 'expected' },
    ),
  ).toBe(true);
});
