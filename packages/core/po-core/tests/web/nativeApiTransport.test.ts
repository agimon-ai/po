import { afterEach, describe, expect, it, vi } from 'vitest';

import * as nativeSdk from '../../src/exports/native';
import { apiResponse, createApiClient, defineApiRoutes, nativeApiTransport } from '../../src/exports/native';
import { bindNativeApiTransport, isNativeApiTarget } from '../../src/web/services/nativeApiTransport';

afterEach(() => {
  bindNativeApiTransport(undefined);
});

describe('the native API target bound', () => {
  it.each([
    '/api',
    '/api/workspaces/ws-1/sessions/s-1/plugins/prompts/prompts?scope=a%20b',
    '/api/workspaces/a%2Fb/plugins/log',
    '/api/workspaces/ws-1/plugins/remote',
  ])('admits %s', (target) => {
    expect(isNativeApiTarget(target)).toBe(true);
  });

  it.each([
    'https://evil.example/api',
    '//evil.example/api',
    'api/workspaces',
    '/apix',
    '/health',
    '/api/remote',
    '/api/remote/trusted-devices/d-1',
    '/api/%72emote/trusted-devices',
    '/api/workspaces/../remote',
    '/api/remote%2Ftrusted-devices',
    '/api/%2Fremote/trusted-devices',
    '/api/workspaces/ws%2F..%2F..%2Fremote/trusted-devices',
    '/api/workspaces/ws%5C1',
    '/api/workspaces/ws%00x',
    '/api/workspaces/%2E%2E/sessions',
    '/api/workspaces//sessions',
    '/api/workspaces/ws-1/',
    '/api/workspaces/%E0%A4%A',
    '/api/workspaces/ws\\1',
    '/api/workspaces/ws-1#x',
    '/api/workspaces/ws 1',
  ])('refuses %s', (target) => {
    expect(isNativeApiTarget(target)).toBe(false);
  });
});

describe('nativeApiTransport', () => {
  it('shares the host binding with the native SDK without exposing its binder', () => {
    expect(nativeSdk.nativeApiTransport).toBe(nativeApiTransport);
    expect(nativeSdk).not.toHaveProperty('bindNativeApiTransport');
    expect(nativeSdk).not.toHaveProperty('bindSessionApiWorkspace');
    expect(nativeSdk.sessionApiAddress).toBeTypeOf('function');
  });
  it('refuses before the shell binds a transport', async () => {
    await expect(nativeApiTransport('/api/workspaces')).rejects.toThrow('not connected');
  });

  it('never reaches the shell for a target outside /api', async () => {
    const shell = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    bindNativeApiTransport(shell);
    await expect(nativeApiTransport('/api/remote/trusted-devices', { method: 'DELETE' })).rejects.toThrow(
      'not a Po API route',
    );
    expect(shell).not.toHaveBeenCalled();
  });

  it('carries a generated client call through the bound shell unchanged', async () => {
    const shell = vi.fn((_input: string, _init?: RequestInit) =>
      Promise.resolve(new Response('{"saved":true}', { status: 200 })),
    );
    bindNativeApiTransport(shell);
    const api = createApiClient(
      defineApiRoutes({ save: { method: 'PUT', path: '/prompts/:name', response: apiResponse<{ saved: boolean }>() } }),
      {
        scopes: ['session'],
        basePath: 'prompts',
        transport: nativeApiTransport,
        sessionAddress: (sessionId) => ({ scope: 'session', workspaceId: 'ws-1', sessionId }),
      },
    );
    const controller = new AbortController();
    const result = await api.session('s-1').save({
      params: { name: 'a b' },
      body: { text: 'hi' },
      headers: { 'x-trace': '1' },
      signal: controller.signal,
    });

    expect(result).toMatchObject({ ok: true, status: 200, data: { saved: true } });
    expect(shell).toHaveBeenCalledWith('/api/workspaces/ws-1/sessions/s-1/plugins/prompts/prompts/a%20b', {
      method: 'PUT',
      signal: controller.signal,
      headers: { 'content-type': 'application/json', 'x-trace': '1' },
      body: '{"text":"hi"}',
    });
  });

  it('reports a refused scope as an unanswered call rather than a request elsewhere', async () => {
    const shell = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    bindNativeApiTransport(shell);
    const api = createApiClient(defineApiRoutes({ detail: { method: 'GET', path: '/detail' } }), {
      scopes: ['session'],
      basePath: 'file-edits',
      transport: nativeApiTransport,
      sessionAddress: (sessionId) => ({ scope: 'session', workspaceId: '..', sessionId }),
    });
    expect(await api.session('s-1').detail()).toMatchObject({ ok: false, status: 0 });
    expect(shell).not.toHaveBeenCalled();
  });
});
