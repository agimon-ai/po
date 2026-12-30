import { writeSync, fstatSync } from 'node:fs';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { isRegistryRequest } from '@agimon-ai/po-contract/registry';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNodeHttpServerHost } from '../../src/bin/nodeHost.js';
import { HttpServerManager, LOG_SINK_HTTP_CLAIM_TOKEN_ENV } from '../../src/services/HttpServerManager.js';
import { confirm, fingerprint } from '../../src/utils/collectorRegistry.js';
function createTestHost(home?: string) {
  return { ...createNodeHttpServerHost(home), env: { LOG_SINK_INSTANCE: 'global' }, spawn: vi.fn() };
}
describe('HttpServerManager', () => {
  let tempDir: string;
  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'collector-'));
  });
  afterEach(async () => {
    vi.useRealTimers();
    await rm(tempDir, { force: true, recursive: true });
  });
  const lease = { pid: 77, port: 4318, processLeaseId: 'writer' };
  async function fixture() {
    const db = path.join(tempDir, 'session.db');
    const host = createTestHost(tempDir);
    const check = vi
      .fn()
      .mockResolvedValue({ healthy: true, serviceName: 'log-sink-mcp-http', dbPathHash: await fingerprint(db) });
    const request = vi.fn().mockImplementation(async (op, body) => {
      expect(isRegistryRequest(op, body)).toBe(true);
      expect(body).toMatchObject({ tool: 'po-logsink', resourceKey: 'global' });
      switch (op) {
        case 'lease/lookup':
          return { lease };
        case 'lock/acquire':
          return { fencingToken: 3, expiresAt: 100 };
        case 'port/claim':
          return { leaseId: 'claim', generation: 1, port: body.port, expiresAt: 100 };
        case 'process/register':
          return { leaseId: 'writer', generation: 2 };
        default:
          return { confirmed: true };
      }
    });
    const manager = () => new HttpServerManager({ check } as never, tempDir, { request }, host);
    return { db, host, check, request, manager };
  }
  it('requests shutdown only for the verified lease and waits for release', async () => {
    const { manager, host, request } = await fixture();
    const replacement = vi.fn();
    const stopOther = await host.watchShutdown('replacement', replacement);
    const stop = await host.watchShutdown('writer', () => request.mockResolvedValue({ lease: null }));
    try {
      expect(await manager().stop()).toBe(true);
      expect(await manager().stop()).toBe(false);
      expect(replacement).not.toHaveBeenCalled();
      expect(request.mock.calls.every(([op]) => op === 'lease/lookup')).toBe(true);
    } finally {
      stop();
      stopOther();
    }
  });
  it('rediscovers a verified collector after server restart without acquiring a second writer', async () => {
    const { manager, db, host, check, request } = await fixture();
    for (let run = 0; run < 2; run++)
      expect(await manager().ensureRunning(undefined, db)).toMatchObject({ running: true, pid: 77, port: 4318 });
    expect(request.mock.calls.map(([op]) => op)).toEqual([
      'lease/lookup',
      'lease/lookup',
      'lease/lookup',
      'lease/lookup',
    ]);
    expect(check).toHaveBeenCalledTimes(2);
    expect(host.spawn).not.toHaveBeenCalled();
  });
  it('coalesces starts, transfers claims privately, and releases with original credentials', async () => {
    const { manager, db, host, request } = await fixture();
    request.mockResolvedValueOnce({ lease: null });
    let fd: number;
    host.spawn.mockImplementation((_cmd, _args, opts) => {
      fd = opts.stdio[1];
      expect(opts.stdio[2]).toBe(fd);
      writeSync(fd, 'collector');
      return { pid: 77, unref: vi.fn() };
    });
    const parent = manager();
    const started = parent.ensureRunning(4318, db);
    expect(parent.ensureRunning(4318, db)).toBe(started);
    expect(await started).toMatchObject({ running: true });
    expect(() => fstatSync(fd)).toThrow();
    expect(await readFile(path.join(tempDir, 'http.log'), 'utf8')).toBe('collector');
    expect(host.spawn).toHaveBeenCalledOnce();
    const [, args, opts] = host.spawn.mock.calls[0];
    const handoff = opts.env[LOG_SINK_HTTP_CLAIM_TOKEN_ENV];
    expect(args.join(' ')).not.toContain(JSON.parse(handoff).portClaim.claimToken);
    const child = await confirm({ request }, 'global', 77, 4318, handoff);
    await child.release();
    expect(request.mock.calls.map(([op]) => op)).toEqual([
      'lease/lookup',
      'lock/acquire',
      'port/claim',
      'lease/lookup',
      'port/confirm',
      'process/register',
      'lock/confirm',
      'port/release',
      'lock/release',
      'process/release',
    ]);
    expect(request.mock.calls[9][1].leaseToken).toBe(request.mock.calls[5][1].leaseToken);
  });
  it('waits for a competing startup rather than spawning', async () => {
    const { manager, db, host, request } = await fixture();
    request.mockResolvedValueOnce({ lease: null }).mockRejectedValueOnce({ code: 'PO_REGISTRY_CONFLICT' });
    expect(await manager().ensureRunning(undefined, db)).toMatchObject({ running: true });
    expect(host.spawn).not.toHaveBeenCalled();
  });
  it('fails explicitly offline without spawning', async () => {
    const { manager, db, host, request } = await fixture();
    request.mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'PO_SERVER_UNAVAILABLE' }));
    expect((await manager().ensureRunning(undefined, db)).error).toContain('PO_SERVER_UNAVAILABLE');
    expect(host.spawn).not.toHaveBeenCalled();
  });
  it('cleans up startup claims on spawn failure', async () => {
    const { manager, db, host, request } = await fixture();
    request.mockResolvedValueOnce({ lease: null });
    host.spawn.mockImplementation(() => {
      throw new Error('spawn failed');
    });
    expect((await manager().ensureRunning(undefined, db)).running).toBe(false);
    expect(request.mock.calls.slice(-2).map(([op]) => op)).toEqual(['port/release', 'lock/release']);
  });
  it('rejects stale port confirmation before registering a process', async () => {
    const { request } = await fixture();
    request
      .mockResolvedValueOnce({ fencingToken: 3 })
      .mockResolvedValueOnce({ leaseId: 'p', generation: 1 })
      .mockRejectedValueOnce(new Error('stale'));
    await expect(confirm({ request }, 'global', 77, 4318)).rejects.toThrow('stale');
    expect(request.mock.calls.map(([op]) => op)).not.toContain('process/register');
  });
  it('shares one health timer across borrowers and releases it only after the last borrower', async () => {
    vi.useFakeTimers();
    const manager = new HttpServerManager({ check: vi.fn() } as never, tempDir, undefined, createTestHost());
    const status = vi.spyOn(manager, 'getStatus').mockResolvedValue({ running: true });
    const first = manager.startHealthMonitor(path.join(tempDir, 'session.db'), 100);
    const second = manager.startHealthMonitor(path.join(tempDir, 'session.db'), 100);
    await vi.advanceTimersByTimeAsync(100);
    expect(status).toHaveBeenCalledOnce();
    first();
    first();
    await vi.advanceTimersByTimeAsync(100);
    expect(status).toHaveBeenCalledTimes(2);
    second();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not restart the daemon when a health probe finishes after its final borrower leaves', async () => {
    vi.useFakeTimers();
    const manager = new HttpServerManager({ check: vi.fn() } as never, tempDir, undefined, createTestHost());
    let finish!: (status: { running: boolean }) => void;
    vi.spyOn(manager, 'getStatus').mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const start = vi.spyOn(manager, 'ensureRunning').mockResolvedValue({ running: true });
    const stop = manager.startHealthMonitor(path.join(tempDir, 'session.db'), 100);
    await vi.advanceTimersByTimeAsync(100);
    stop();
    finish({ running: false });
    await Promise.resolve();
    expect(start).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
