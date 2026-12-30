import { afterEach, describe, expect, it, vi } from 'vitest';

import { qualifyHostId, splitHostId, localHostId } from '../../src/web/lib/hostIdentity';
import {
  bindHostTransport,
  transportForHost,
  sendHubFrame,
  watchHubThread,
  bindTransport,
  createDashboardTransport,
  invokeServerMethod,
  releaseTransport,
} from '../../src/web/lib/transport';

afterEach(releaseTransport);

describe('plugin method transport', () => {
  it.each([
    { scope: 'host' as const },
    { scope: 'workspace' as const, workspaceId: 'workspace-a' },
    { scope: 'session' as const, sessionId: 'session-b' },
  ])('forwards the exact $scope mount and method input', async (mount) => {
    const invoke = vi.fn().mockResolvedValue({ accepted: true });
    bindTransport(vi.fn(), invoke);
    const call = { mount, service: 'documents', method: 'open', input: { path: 'README.md' } };
    await expect(invokeServerMethod(call)).resolves.toEqual({ accepted: true });
    expect(invoke).toHaveBeenCalledExactlyOnceWith(call);
  });

  it.each([
    { scope: 'host' as const },
    { scope: 'workspace' as const, workspaceId: 'workspace-a' },
    { scope: 'session' as const, sessionId: 'session-b' },
  ])('forwards AbortSignal for $scope mounts without adding an extra arg when omitted', async (mount) => {
    const invoke = vi.fn().mockResolvedValue({ accepted: true });
    bindTransport(vi.fn(), invoke);
    const call = { mount, service: 'browse', method: 'frame', input: { tabId: 'tab-1' } };
    const signal = new AbortController().signal;
    await expect(invokeServerMethod(call, signal)).resolves.toEqual({ accepted: true });
    expect(invoke).toHaveBeenCalledExactlyOnceWith(call, signal);
    await expect(invokeServerMethod(call)).resolves.toEqual({ accepted: true });
    expect(invoke).toHaveBeenLastCalledWith(call);
    expect(invoke.mock.calls[1]).toHaveLength(1);
  });

  it('uses the replacement invoker and rejects calls after release', async () => {
    const old = vi.fn().mockResolvedValue('old');
    const current = vi.fn().mockResolvedValue('current');
    const call = { mount: { scope: 'host' as const }, service: 'documents', method: 'list', input: {} };
    bindTransport(vi.fn(), old);
    bindTransport(vi.fn(), current);
    await expect(invokeServerMethod(call)).resolves.toBe('current');
    expect(old).not.toHaveBeenCalled();
    releaseTransport();
    await expect(invokeServerMethod(call)).rejects.toThrow('not connected');
    expect(current).toHaveBeenCalledOnce();
  });
});

describe('host transport ownership', () => {
  it('isolates bindings, releases and connection listeners between hosts', async () => {
    const first = createDashboardTransport();
    const second = createDashboardTransport();
    const sendFirst = vi.fn();
    const sendSecond = vi.fn();
    const connectedFirst = vi.fn();
    const connectedSecond = vi.fn();
    const call = { mount: { scope: 'host' as const }, service: 'demo', method: 'read', input: {} };
    first.bindTransport(sendFirst, async () => 'first');
    second.bindTransport(sendSecond, async () => 'second');
    first.onHubConnected(connectedFirst);
    second.onHubConnected(connectedSecond);
    first.notifyHubConnected();
    expect(connectedFirst).toHaveBeenCalledOnce();
    expect(connectedSecond).not.toHaveBeenCalled();
    await expect(first.invokeServerMethod(call)).resolves.toBe('first');
    await expect(second.invokeServerMethod(call)).resolves.toBe('second');
    first.releaseTransport();
    first.sendHubFrame({ type: 'demo' });
    second.sendHubFrame({ type: 'demo' });
    expect(sendFirst).not.toHaveBeenCalled();
    expect(sendSecond).toHaveBeenCalledExactlyOnceWith({ type: 'demo' });
    await expect(first.invokeServerMethod(call)).rejects.toThrow('not connected');
    await expect(second.invokeServerMethod(call)).resolves.toBe('second');
  });
});

it('routes qualified keys without putting host identity on the wire', async () => {
  const first = vi.fn();
  const second = vi.fn();
  const invoke = vi.fn().mockResolvedValue('ok');
  const watcher = vi.fn(() => () => undefined);
  const releaseFirst = bindHostTransport('11111111-1111-1111-1111-111111111111', first);
  const releaseOld = bindHostTransport('22222222-2222-2222-2222-222222222222', vi.fn());
  const releaseSecond = bindHostTransport('22222222-2222-2222-2222-222222222222', second, invoke, watcher);
  releaseOld();
  sendHubFrame({ type: 'channel', sessionId: '22222222-2222-2222-2222-222222222222/same', payload: {} });
  expect(first).not.toHaveBeenCalled();
  expect(second).toHaveBeenCalledExactlyOnceWith({ type: 'channel', sessionId: 'same', payload: {} });
  await invokeServerMethod({
    mount: { scope: 'workspace', workspaceId: '22222222-2222-2222-2222-222222222222/workspace' },
    service: 'demo',
    method: 'read',
    input: {},
  });
  expect(invoke).toHaveBeenCalledWith({
    mount: { scope: 'workspace', workspaceId: 'workspace' },
    service: 'demo',
    method: 'read',
    input: {},
  });
  const signal = new AbortController().signal;
  await invokeServerMethod(
    {
      mount: { scope: 'session', sessionId: '22222222-2222-2222-2222-222222222222/session' },
      service: 'browse',
      method: 'frame',
      input: { tabId: 'tab-1' },
    },
    signal,
  );
  expect(invoke).toHaveBeenLastCalledWith(
    {
      mount: { scope: 'session', sessionId: 'session' },
      service: 'browse',
      method: 'frame',
      input: { tabId: 'tab-1' },
    },
    signal,
  );
  await transportForHost('22222222-2222-2222-2222-222222222222').invokeServerMethod({
    mount: { scope: 'host' },
    service: 'demo',
    method: 'read',
    input: {},
  });
  watchHubThread('22222222-2222-2222-2222-222222222222/same', 'thread');
  expect(watcher).toHaveBeenCalledWith('same', 'thread');
  releaseFirst();
  releaseSecond();
  sendHubFrame({ type: 'channel', sessionId: '22222222-2222-2222-2222-222222222222/same' });
  expect(second).toHaveBeenCalledOnce();
});

it('preserves legacy local IDs containing slashes', () => {
  const hostId = '11111111-1111-1111-1111-111111111111';
  expect(splitHostId('w/1')).toBeUndefined();
  expect(localHostId(hostId, 'w/1')).toBe('w/1');
  expect(qualifyHostId(hostId, 'w/1')).toBe(`${hostId}/w/1`);
  expect(splitHostId(`${hostId}/w/1`)).toEqual({ hostId, localId: 'w/1' });
  expect(() => qualifyHostId('w', '1')).toThrow('Invalid host');
});
