import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const request = vi.fn();
vi.mock('../../src', () => ({
  generateServerId: vi.fn((): string => 'generated'),
  RuntimeStateService: vi.fn(),
  StopServerService: vi.fn(),
}));

import { createNodeProxyHost } from '../../src/bin/nodeHost';
import {
  findHealthyExistingRuntime,
  isCompatibleModernRuntime,
  probeRuntimeHealth,
} from '../../src/commands/http-runtime';
import { HTTP_RUNTIME_COMPATIBILITY_EPOCH, MODERN_PROTOCOL_VERSION } from '../../src/transports/http';

const proxyHost = { ...createNodeProxyHost(), registry: { request } };

const compatibleHealth = {
  status: 'ok',
  transport: 'http',
  protocolVersion: MODERN_PROTOCOL_VERSION,
  runtimeEpoch: HTTP_RUNTIME_COMPATIBILITY_EPOCH,
};

describe('probeRuntimeHealth', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns ok with the parsed payload on success', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ status: 'ok', transport: 'http', serverId: 'x' }), { status: 200 }),
    );

    const result = await probeRuntimeHealth('localhost', 3000);

    expect(result.ok).toBe(true);
    expect(result.payload?.serverId).toBe('x');
    expect(result.attempts).toBe(1);
  });

  it('retries after a transient failure and then succeeds', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));

    const result = await probeRuntimeHealth('localhost', 3000, { retryDelayMs: 1 });

    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(2);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('gives up after every attempt fails', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('refused'));

    const result = await probeRuntimeHealth('localhost', 3000, { retries: 2, retryDelayMs: 1 });

    expect(result.ok).toBe(false);
    expect(result.attempts).toBe(3);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(result.error).toContain('refused');
  });

  it('treats a non-ok status as unhealthy', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('nope', { status: 503 }));

    const result = await probeRuntimeHealth('localhost', 3000, { retries: 0 });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('503');
  });

  it('requires a modern protocol and matching runtime epoch for reuse', () => {
    expect(isCompatibleModernRuntime({ ok: true, attempts: 1, payload: compatibleHealth })).toBe(true);
    expect(isCompatibleModernRuntime({ ok: true, attempts: 1, payload: { status: 'ok', transport: 'http' } })).toBe(
      false,
    );
    expect(
      isCompatibleModernRuntime({ ok: true, attempts: 1, payload: { ...compatibleHealth, runtimeEpoch: 'old' } }),
    ).toBe(false);
    expect(isCompatibleModernRuntime({ ok: false, attempts: 1, payload: compatibleHealth })).toBe(false);
  });
});

describe('findHealthyExistingRuntime', () => {
  beforeEach(() => {
    request.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses only the scoped server lease', async () => {
    request.mockResolvedValue({ lease: null });
    await expect(findHealthyExistingRuntime('/repo', proxyHost)).resolves.toBeNull();
    expect(request).toHaveBeenCalledWith('lease/lookup', {
      tool: 'po-mcp-proxy',
      resourceKey: 'http:' + proxyHost.crypto.sha256Hex('/repo'),
    });
  });
  it('requires modern health before reusing a registered endpoint', async () => {
    request.mockResolvedValue({ lease: { pid: 2, port: 3001, processLeaseId: 'p' } });
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ status: 'ok', transport: 'http' }))
      .mockResolvedValueOnce(
        Response.json({ ...compatibleHealth, serverId: 'srv', runtimeLifecycle: 'stdio-http-managed' }),
      );
    await expect(findHealthyExistingRuntime('/repo', proxyHost)).resolves.toBeNull();
    await expect(findHealthyExistingRuntime('/repo', proxyHost)).resolves.toMatchObject({
      port: 3001,
      serverId: 'srv',
      runtimeLifecycle: 'stdio-http-managed',
    });
  });
});
