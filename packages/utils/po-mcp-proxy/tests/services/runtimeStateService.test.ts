import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createNodeProxyHost } from '../../src/bin/nodeHost';
import { RuntimeStateService } from '../../src/services/RuntimeStateService';
import type { RuntimeStateRecord } from '../../src/types';

describe('RuntimeStateService', () => {
  let runtimeDir: string;
  let service: RuntimeStateService;

  beforeEach(async () => {
    runtimeDir = await mkdtemp(join(tmpdir(), 'mcp-proxy-runtime-state-'));
    service = new RuntimeStateService(runtimeDir, console, createNodeProxyHost());
  });

  afterEach(async () => {
    await rm(runtimeDir, { recursive: true, force: true });
  });

  function createRecord(overrides: Partial<RuntimeStateRecord>): RuntimeStateRecord {
    return {
      serverId: 'runtime-a',
      host: 'localhost',
      port: 3210,
      transport: 'http',
      shutdownToken: 'shutdown-token',
      startedAt: new Date().toISOString(),
      pid: process.pid,
      ...overrides,
    };
  }

  it('should prune runtime records whose pid is no longer alive', async () => {
    const liveRecord = createRecord({ serverId: 'live-runtime', pid: process.pid });
    const staleRecord = createRecord({ serverId: 'stale-runtime', pid: 999_999_999 });

    await service.write(liveRecord);
    await service.write(staleRecord);

    const removed = await service.pruneStale();
    const remaining = await service.list();

    expect(removed).toEqual([staleRecord]);
    expect(remaining).toEqual([liveRecord]);
  });

  it('should persist and read runtime lifecycle', async () => {
    const record = createRecord({
      serverId: 'managed-runtime',
      runtimeLifecycle: 'stdio-http-managed',
    });

    await service.write(record);

    await expect(service.read('managed-runtime')).resolves.toEqual(record);
  });

  it('should read legacy runtime records without lifecycle', async () => {
    const record = createRecord({ serverId: 'legacy-runtime' });
    const { runtimeLifecycle: _runtimeLifecycle, ...legacyRecord } = record;

    await service.write(legacyRecord);

    await expect(service.read('legacy-runtime')).resolves.toEqual(legacyRecord);
  });

  it('should propagate chmod errors when writing runtime state', async () => {
    const chmodError = new Error('EPERM: operation not permitted, chmod');
    const host = createNodeProxyHost();
    const failingService = new RuntimeStateService(runtimeDir, console, {
      ...host,
      fs: {
        ...host.fs,
        chmod: async () => {
          throw chmodError;
        },
      },
    });

    await expect(failingService.write(createRecord({ serverId: 'chmod-fail' }))).rejects.toBe(chmodError);
  });
});
