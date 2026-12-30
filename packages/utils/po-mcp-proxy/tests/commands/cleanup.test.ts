import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNodeProxyHost } from '../../src/bin/nodeHost';
import { reapRuntimes } from '../../src/commands/cleanup';
import type { ProxyHostService } from '../../src/host';
import type { StopServerService } from '../../src/services';
import { RuntimeStateService } from '../../src/services/RuntimeStateService';
import type { RuntimeStateRecord } from '../../src/types';

interface RegistryEntry {
  tags?: string[];
  metadata?: Record<string, unknown>;
  pid?: number;
}

/** Stands in for a pid the registry mock treats as gone, mirroring its liveOnly filter. */
const DEAD_PID = 1_000_000;

interface DepsOverrides {
  httpEntries?: RegistryEntry[];
  bridges?: RegistryEntry[];
  probeOk?: boolean;
  dryRun?: boolean;
}

describe('reapRuntimes', () => {
  let runtimeDir: string;
  let runtimeState: RuntimeStateService;

  beforeEach(async () => {
    runtimeDir = await mkdtemp(join(tmpdir(), 'mcp-proxy-cleanup-'));
    runtimeState = new RuntimeStateService(runtimeDir, undefined, createNodeProxyHost());
  });

  afterEach(async () => {
    await rm(runtimeDir, { recursive: true, force: true });
  });

  function record(overrides: Partial<RuntimeStateRecord>): RuntimeStateRecord {
    return {
      serverId: 'rt',
      resourceKey: 'http:workspace',
      processLeaseId: 'process',
      host: 'localhost',
      port: 3000,
      transport: 'http',
      shutdownToken: 'tok',
      startedAt: new Date().toISOString(),
      pid: process.pid,
      ...overrides,
    };
  }

  function makeDeps(overrides: DepsOverrides): {
    runtimeStateService: RuntimeStateService;
    host: ProxyHostService;
    stopServerService: { stop: ReturnType<typeof vi.fn<StopServerService['stop']>> };
    probe: (host: string, port: number) => Promise<boolean>;
    dryRun?: boolean;
  } {
    const stop = vi.fn<StopServerService['stop']>();
    const request = vi.fn().mockImplementation(async (op: string, body: { leaseId: string }) => {
      if (op === 'process/status' && body.leaseId !== 'bridgeCount')
        return { alive: overrides.httpEntries?.some((entry) => entry.pid === process.pid) ?? false };
      if (op === 'process/status')
        return { alive: overrides.bridges?.some((entry) => entry.pid === process.pid) ?? false };
      throw new Error(op);
    });
    return {
      runtimeStateService: runtimeState,
      host: { ...createNodeProxyHost(), registry: { request } },
      stopServerService: { stop },
      probe: async (): Promise<boolean> => overrides.probeOk ?? true,
      dryRun: overrides.dryRun,
    };
  }

  it('stops an orphaned stdio-http-managed runtime with no live bridges', async () => {
    await runtimeState.write(record({ serverId: 'orphan', port: 3015, runtimeLifecycle: 'stdio-http-managed' }));
    const deps = makeDeps({ httpEntries: [], bridges: [], probeOk: true });

    const report = await reapRuntimes(deps);

    expect(deps.stopServerService.stop).toHaveBeenCalledWith({ serverId: 'orphan', force: true });
    expect(report.stopped.map((item) => item.serverId)).toEqual(['orphan']);
    await expect(runtimeState.read('orphan')).resolves.toBeNull();
  });

  it('reports a state removal failure separately from a successful stop', async () => {
    await runtimeState.write(record({ serverId: 'orphan', port: 3015, runtimeLifecycle: 'stdio-http-managed' }));
    const deps = makeDeps({ httpEntries: [], bridges: [], probeOk: true });
    vi.spyOn(runtimeState, 'remove').mockRejectedValueOnce(new Error('permission denied'));

    const report = await reapRuntimes(deps);

    expect(report.stopped[0]?.reason).toContain('failed to remove runtime state: permission denied');
    expect(report.kept).toEqual([]);
    await expect(runtimeState.read('orphan')).resolves.not.toBeNull();
  });

  it('keeps a manual runtime untouched', async () => {
    await runtimeState.write(record({ serverId: 'manual', runtimeLifecycle: 'manual' }));
    const deps = makeDeps({ probeOk: true });

    const report = await reapRuntimes(deps);

    expect(deps.stopServerService.stop).not.toHaveBeenCalled();
    expect(report.kept.map((item) => item.serverId)).toEqual(['manual']);
    await expect(runtimeState.read('manual')).resolves.not.toBeNull();
  });

  it('keeps a managed runtime that still has live bridges', async () => {
    await runtimeState.write(record({ serverId: 'busy', runtimeLifecycle: 'stdio-http-managed' }));
    const deps = makeDeps({
      bridges: [{ tags: ['mcp-proxy-stdio-http-bridge', 'runtime:busy'], pid: process.pid }],
      probeOk: true,
    });

    const report = await reapRuntimes(deps);

    expect(deps.stopServerService.stop).not.toHaveBeenCalled();
    expect(report.kept.map((item) => item.serverId)).toEqual(['busy']);
  });

  it('removes the state file of an unreachable runtime', async () => {
    await runtimeState.write(record({ serverId: 'dead', runtimeLifecycle: 'stdio-http-managed' }));
    const deps = makeDeps({ probeOk: false });

    const report = await reapRuntimes(deps);

    expect(deps.stopServerService.stop).not.toHaveBeenCalled();
    expect(report.removedFiles.map((item) => item.serverId)).toEqual(['dead']);
    await expect(runtimeState.read('dead')).resolves.toBeNull();
  });

  it('never touches a runtime tracked by a live process-registry entry', async () => {
    await runtimeState.write(record({ serverId: 'tracked', runtimeLifecycle: 'stdio-http-managed' }));
    const deps = makeDeps({ httpEntries: [{ metadata: { serverId: 'tracked' }, pid: process.pid }], probeOk: true });

    const report = await reapRuntimes(deps);

    expect(deps.stopServerService.stop).not.toHaveBeenCalled();
    expect(report.stopped).toEqual([]);
    expect(report.removedFiles).toEqual([]);
    expect(report.kept).toEqual([]);
    await expect(runtimeState.read('tracked')).resolves.not.toBeNull();
  });

  it('reaps a runtime whose process-registry row is left over from a dead process', async () => {
    await runtimeState.write(record({ serverId: 'stale-row', runtimeLifecycle: 'stdio-http-managed' }));
    const deps = makeDeps({
      httpEntries: [{ metadata: { serverId: 'stale-row' }, pid: DEAD_PID }],
      bridges: [{ tags: ['mcp-proxy-stdio-http-bridge', 'runtime:stale-row'], pid: DEAD_PID }],
      probeOk: true,
    });

    const report = await reapRuntimes(deps);

    expect(deps.stopServerService.stop).toHaveBeenCalledWith({ serverId: 'stale-row', force: true });
    expect(report.stopped.map((item) => item.serverId)).toEqual(['stale-row']);
  });

  it('dry-run reports without stopping or removing anything', async () => {
    await runtimeState.write(record({ serverId: 'orphan', runtimeLifecycle: 'stdio-http-managed' }));
    const deps = makeDeps({ probeOk: true, dryRun: true });

    const report = await reapRuntimes(deps);

    expect(deps.stopServerService.stop).not.toHaveBeenCalled();
    expect(report.stopped.map((item) => item.serverId)).toEqual(['orphan']);
    await expect(runtimeState.read('orphan')).resolves.not.toBeNull();
  });
});
