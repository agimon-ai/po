import { readFileSync } from 'node:fs';

import * as nativeCore from '@agimon-ai/po-core/native';
import { nativeApiTransport } from '@agimon-ai/po-core/web';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SealedHttpRequest } from '../src/adapters/remoteHttp';
import {
  apiTransportForHost,
  bindCloudApi,
  createHostApiTransport,
  hostApiPath,
  hostApiTransport,
  settingsTransportForHost,
  transportForHost,
} from '../src/services/apiTransport';
import { evaluateComposition } from '../src/services/compositionLoader';
import { currentSession, fetchWithStepUp, loadHost } from '../src/services/deviceTrust';

// The sealed channel and Face ID belong to deviceTrust; these tests cover the fetch-shaped mapping.
vi.mock('../src/services/deviceTrust', () => ({
  fetchWithStepUp: vi.fn(),
  currentSession: vi.fn(),
  loadHost: vi.fn(),
}));
const account = vi.hoisted(() => ({
  request: vi.fn(),
  hydrate: vi.fn(),
  sign: vi.fn(),
  grant: vi.fn(),
}));
// po-identity's own tests cover the signed-in check and token minting; here they are plain stand-ins.
vi.mock('../src/services/accountClient', () => ({
  signedInAccount: async (issuer: string) => ({
    auth: { request: account.request },
    record: await account.hydrate(issuer),
  }),
  identityToken: async (auth: { request: (path: string) => Promise<unknown> }) => auth.request('/identity-token'),
  accountTrust: { request: account.sign },
  accountGrants: { onJobCreated: account.grant },
}));

const sent = vi.fn<(request: SealedHttpRequest) => Promise<Response>>();
const transport = createHostApiTransport(sent);

beforeEach(() => {
  sent.mockReset();
  sent.mockResolvedValue(new Response(null, { status: 204 }));
  vi.mocked(fetchWithStepUp).mockReset();
});

describe('createHostApiTransport', () => {
  it('carries the method, every header and a text body', async () => {
    await transport('/api/workspaces/w1/plugins/git/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Trace': '1' },
      body: '{"branch":"main"}',
    });
    expect(sent).toHaveBeenCalledWith({
      method: 'POST',
      target: '/api/workspaces/w1/plugins/git/sessions',
      headers: [
        ['content-type', 'application/json'],
        ['x-trace', '1'],
      ],
      body: '{"branch":"main"}',
    });
  });

  it('sends a bare GET with neither headers nor a body', async () => {
    await transport('/api/workspaces');
    expect(sent).toHaveBeenCalledWith({ method: 'GET', target: '/api/workspaces' });
  });

  it('carries raw bytes exactly, from a buffer, a view or a blob', async () => {
    const bytes = Uint8Array.of(0, 1, 2, 255, 7);
    await transport('/api/a', { method: 'PUT', body: bytes.buffer });
    await transport('/api/a', { method: 'PUT', body: new DataView(bytes.buffer, 1, 3) });
    await transport('/api/a', { method: 'PUT', body: new Blob([bytes], { type: 'image/png' }) });

    const bodies = sent.mock.calls.map(([request]) => request.body);
    expect(bodies).toEqual([bytes, Uint8Array.of(1, 2, 255), bytes]);
    expect(sent.mock.calls[2]?.[0].headers).toEqual([['content-type', 'image/png']]);
  });

  it('encodes URL search params as a form unless the caller named a type', async () => {
    await transport('/api/a', { method: 'POST', body: new URLSearchParams({ q: 'a b' }) });
    expect(sent).toHaveBeenLastCalledWith({
      method: 'POST',
      target: '/api/a',
      headers: [['content-type', 'application/x-www-form-urlencoded;charset=UTF-8']],
      body: 'q=a+b',
    });
  });

  it('refuses form parts rather than sending an empty body', async () => {
    const form = new FormData();
    form.set('file', 'x');
    await expect(transport('/api/a', { method: 'POST', body: form })).rejects.toThrow(TypeError);
    expect(sent).not.toHaveBeenCalled();
  });

  it('hands back the host response untouched, so a raw route can read its bytes', async () => {
    const response = new Response(Uint8Array.of(9, 8, 7), { status: 200, headers: { 'x-digest': 'abc' } });
    sent.mockResolvedValueOnce(response);
    const answered = await transport('/api/workspaces/w1/sessions/s1/file');
    expect(answered).toBe(response);
    expect(new Uint8Array(await answered.arrayBuffer())).toEqual(Uint8Array.of(9, 8, 7));
  });

  it('sends nothing for a signal already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(transport('/api/a', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(sent).not.toHaveBeenCalled();
  });

  it('rejects the caller at once when aborted mid-exchange', async () => {
    sent.mockReturnValueOnce(new Promise<Response>(() => undefined));
    const controller = new AbortController();
    const pending = transport('/api/a', { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('rejects the caller when aborted synchronously inside the send', async () => {
    const controller = new AbortController();
    sent.mockImplementationOnce(() => {
      controller.abort();
      return new Promise<Response>(() => undefined);
    });
    await expect(transport('/api/a', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('rejects the caller when the send throws before returning a promise', async () => {
    const controller = new AbortController();
    sent.mockImplementationOnce(() => {
      throw new Error('No trusted session is active.');
    });
    await expect(transport('/api/a', { signal: controller.signal })).rejects.toThrow('No trusted session is active.');
  });

  it('hands the signal to the send, so a step-up can stop before its retry', async () => {
    const controller = new AbortController();
    await transport('/api/a', { signal: controller.signal });
    expect(sent).toHaveBeenCalledWith({ method: 'GET', target: '/api/a' }, controller.signal);
  });

  it('names the error itself when the React Native signal drops the reason', async () => {
    sent.mockReturnValueOnce(new Promise<Response>(() => undefined));
    const signal = new EventTarget() as AbortSignal & { aborted: boolean; reason: unknown };
    Object.assign(signal, { aborted: false, reason: undefined });
    const pending = transport('/api/a', { signal });
    signal.aborted = true;
    signal.dispatchEvent(new Event('abort'));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError', message: 'The request was cancelled.' });
  });
});

describe('the bound shell transport', () => {
  it('keeps a CJS composition on the bound native SDK instance', async () => {
    // Metro's native-only modules cannot run in Node. Check the map's SDK import,
    // then exercise the real built SDK through the actual composition evaluator.
    const map = readFileSync(new URL('../src/services/hostModules/index.ts', import.meta.url), 'utf8');
    expect(map).toContain("import * as nativeCore from '@agimon-ai/po-core/native'");
    expect(map).toContain("'@agimon-ai/po-core/native': nativeCore");
    expect(map).not.toContain("require('@agimon-ai/po-core/native')");
    const request = evaluateComposition('module.exports = require("@agimon-ai/po-core/native").nativeApiTransport', {
      '@agimon-ai/po-core/native': nativeCore,
    }) as typeof nativeApiTransport;
    expect(request).toBe(nativeApiTransport);
    vi.mocked(fetchWithStepUp).mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect((await request('/api/workspaces')).status).toBe(204);
    expect(fetchWithStepUp).toHaveBeenCalledWith({ method: 'GET', target: '/api/workspaces' });
  });

  it('sends a composition request through the step-up aware sealed channel', async () => {
    vi.mocked(fetchWithStepUp).mockResolvedValueOnce(new Response('{}', { status: 200 }));
    const response = await nativeApiTransport('/api/workspaces/w1/plugins/prompts/prompts', { method: 'GET' });
    expect(response.status).toBe(200);
    expect(fetchWithStepUp).toHaveBeenCalledWith({
      method: 'GET',
      target: '/api/workspaces/w1/plugins/prompts/prompts',
    });
  });

  it('carries the caller signal into the step-up', async () => {
    vi.mocked(fetchWithStepUp).mockResolvedValueOnce(new Response(null, { status: 204 }));
    const controller = new AbortController();
    await nativeApiTransport('/api/workspaces', { signal: controller.signal });
    expect(fetchWithStepUp).toHaveBeenCalledWith(
      { method: 'GET', target: '/api/workspaces' },
      undefined,
      controller.signal,
    );
  });

  it('never lets a composition reach the device-trust routes', async () => {
    await expect(nativeApiTransport('/api/remote/trusted-devices/d1', { method: 'DELETE' })).rejects.toThrow();
    expect(fetchWithStepUp).not.toHaveBeenCalled();
  });
});

describe('reviewed coordination writes', () => {
  const hostId = '11111111-1111-4111-8111-111111111111';
  it.each([
    ['PATCH', `/api/workspaces/${hostId}%2Fplatform`, '/api/workspaces/platform', '{"coordination":null}'],
    [
      'POST',
      `/api/workspaces/${hostId}%2Fplatform/sessions/${hostId}%2Frowan/role`,
      '/api/workspaces/platform/sessions/rowan/role',
      '{"coordinator":false,"expectedCoordinatorSessionIds":["rowan"]}',
    ],
  ])('routes %s only through the selected host step-up', async (method, path, target, body) => {
    const signal = new AbortController().signal;
    vi.mocked(fetchWithStepUp).mockResolvedValueOnce(new Response(null, { status: 200 }));
    await apiTransportForHost(hostId, { pairedOnly: true })(path, {
      method,
      headers: { 'if-match': '"review"' },
      body,
      signal,
    });
    expect(fetchWithStepUp).toHaveBeenCalledExactlyOnceWith(
      { method, target, body, headers: [['if-match', '"review"']] },
      undefined,
      signal,
      hostId,
    );
  });

  it('does not fall back to Cloud or to the retained paired socket when the selected host is Cloud bound', async () => {
    const send = vi.fn();
    const unbind = bindCloudApi('studio', send);
    try {
      await expect(
        apiTransportForHost('studio', { pairedOnly: true })('/api/workspaces/platform', { method: 'PATCH' }),
      ).rejects.toThrow();
      expect(send).not.toHaveBeenCalled();
      expect(fetchWithStepUp).not.toHaveBeenCalled();
    } finally {
      unbind();
    }
  });
});

describe('the Settings transport for one host', () => {
  it('reaches that host remote-access routes, which a composition never may', async () => {
    vi.mocked(fetchWithStepUp).mockResolvedValue(Response.json({ state: {} }));
    await settingsTransportForHost('b')('/api/remote');
    await settingsTransportForHost('b')('/api/remote/trusted-devices/d1', { method: 'DELETE' });
    expect(
      vi.mocked(fetchWithStepUp).mock.calls.map(([request, , , hostId]) => [request.method, request.target, hostId]),
    ).toEqual([
      ['GET', '/api/remote', 'b'],
      ['DELETE', '/api/remote/trusted-devices/d1', 'b'],
    ]);
    await expect(apiTransportForHost('b')('/api/remote')).rejects.toThrow('Expected a Po API route.');
  });

  it('sends every other route through that host composition transport', async () => {
    vi.mocked(fetchWithStepUp).mockResolvedValue(Response.json({ providers: [] }));
    await settingsTransportForHost('b')('/api/plugins/po/providers');
    expect(fetchWithStepUp).toHaveBeenCalledWith(
      { method: 'GET', target: '/api/plugins/po/providers' },
      undefined,
      undefined,
      'b',
    );
  });
});

describe('session file routing to the owning host', () => {
  const hostId = '11111111-1111-4111-8111-111111111111';
  it.each([
    [
      `/api/plugins/space/sessions/${hostId}%2Frowan/content?space=team&path=a.md`,
      '/api/plugins/space/sessions/rowan/content?space=team&path=a.md',
    ],
    [
      `/api/workspaces/${hostId}%2Fplatform/sessions/${hostId}%2Frowan/attachments?path=a%2Fb.png`,
      '/api/workspaces/platform/sessions/rowan/attachments?path=a%2Fb.png',
    ],
  ])('sends %s to its host with the host prefix stripped', async (path, target) => {
    vi.mocked(currentSession).mockReturnValue({ hostId } as NonNullable<ReturnType<typeof currentSession>>);
    vi.mocked(fetchWithStepUp).mockResolvedValueOnce(new Response(null, { status: 200 }));
    await hostApiTransport(path);
    expect(fetchWithStepUp).toHaveBeenCalledExactlyOnceWith({ method: 'GET', target }, undefined, undefined, hostId);
  });

  it('refuses a Space read whose session names another host', () => {
    expect(() =>
      hostApiPath(hostId, '/api/plugins/space/sessions/22222222-2222-4222-8222-222222222222%2Frowan/content'),
    ).toThrow('another host');
  });
});

describe('native named-host calendar transport', () => {
  it('routes a named host through that host sealed transport', async () => {
    vi.mocked(currentSession).mockReturnValue({ hostId: 'studio' } as NonNullable<ReturnType<typeof currentSession>>);
    vi.mocked(fetchWithStepUp).mockResolvedValue(new Response(null, { status: 204 }));
    await transportForHost('studio')('/api/plugins/calendar/events');
    expect(currentSession).toHaveBeenCalledWith('studio');
    expect(fetchWithStepUp).toHaveBeenCalledWith(
      { method: 'GET', target: '/api/plugins/calendar/events' },
      undefined,
      undefined,
      'studio',
    );
  });

  it('refuses an unknown host without falling back to the supplying host', async () => {
    vi.mocked(currentSession).mockReturnValue(undefined);
    await expect(transportForHost('unknown')('/api/plugins/calendar/events')).rejects.toThrow('unavailable');
    expect(fetchWithStepUp).not.toHaveBeenCalled();
  });

  it('reaches a computer linked through Po Cloud by its own sign-in, not a paired channel', async () => {
    vi.mocked(currentSession).mockReturnValue(undefined);
    const cloud = vi.fn(async () => new Response(null, { status: 204 }));
    const unbind = bindCloudApi('linked', cloud);
    try {
      expect((await transportForHost('linked')('/api/plugins/space/host/list')).status).toBe(204);
      expect(cloud).toHaveBeenCalledOnce();
      expect(fetchWithStepUp).not.toHaveBeenCalled();
    } finally {
      unbind();
    }
  });

  it('signs the exact create body with matching provider, target and event id in the grant', async () => {
    const person = { issuer: 'https://identity.example', subject: 'person' };
    vi.mocked(currentSession).mockReturnValue({ hostId: 'phone-pin' } as NonNullable<
      ReturnType<typeof currentSession>
    >);
    vi.mocked(loadHost).mockResolvedValue({ id: 'phone-pin', person } as NonNullable<
      Awaited<ReturnType<typeof loadHost>>
    >);
    account.hydrate.mockResolvedValue(person);
    account.request.mockImplementation(async (path: string) =>
      path === '/identity-token' ? 'identity-token' : { devices: [] },
    );
    account.sign.mockResolvedValue({ signed: true });
    account.grant.mockImplementation(async (_issuer: string, _work: string, scope: object) => ({ payload: scope }));
    vi.mocked(fetchWithStepUp).mockImplementation(async (request) =>
      request.target === '/api/compositions'
        ? new Response(JSON.stringify({ network: { hostId: 'target-hub', networkId: 'network' } }))
        : new Response('[]'),
    );
    const path = '/api/network/workspaces/work/calendar/create';
    await transportForHost('phone-pin')(path, {
      method: 'POST',
      body: JSON.stringify({
        destinationHostId: 'calendar-provider',
        input: {
          event: { title: 'Review', prompt: 'Review', target: { kind: 'existingSession', sessionId: 'session' } },
        },
      }),
    });
    const scope = account.grant.mock.calls[0]![2];
    const eventId = scope.constraints.eventId;
    expect(eventId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(account.grant).toHaveBeenCalledWith(person.issuer, `calendar-provider/${eventId}`, {
      networkId: 'network',
      workspaceId: 'work',
      callingHostId: 'calendar-provider',
      targetHostId: 'target-hub',
      operations: ['fire'],
      constraints: { package: '@agimon-ai/po-calendar', eventId },
    });
    const signed = account.sign.mock.calls[0]![2];
    const sentRequest = vi.mocked(fetchWithStepUp).mock.calls.find(([request]) => request.target === path)![0];
    expect(signed.body).toBe(sentRequest.body);
    expect(signed.destinationHostId).toBe('target-hub');
    const body = JSON.parse(String(sentRequest.body));
    expect(body.destinationHostId).toBe(scope.callingHostId);
    expect(body.input.event.target.hostId).toBe(scope.targetHostId);
    expect(body.input.event.grant.payload.constraints.eventId).toBe(eventId);
    expect(body.input.event.destinationHostId).toBe('calendar-provider');
  });
});

describe('a signed-in Po Cloud host', () => {
  it('answers Settings calls when no computer is paired, and never takes the calls of a paired computer', async () => {
    const cloud = vi.fn(async () => Response.json({ providers: [] }));
    const unbind = bindCloudApi('cloud', cloud);
    vi.mocked(currentSession).mockReturnValue(undefined);
    // Named, and unnamed while it is the only host.
    expect((await settingsTransportForHost('cloud')('/api/plugins/po/providers')).status).toBe(200);
    expect((await hostApiTransport('/api/plugins/po/providers')).status).toBe(200);
    expect(cloud).toHaveBeenCalledTimes(2);
    expect(cloud).toHaveBeenLastCalledWith({ method: 'GET', target: '/api/plugins/po/providers' }, undefined);
    expect(fetchWithStepUp).not.toHaveBeenCalled();
    // Another host is never answered by Po Cloud.
    vi.mocked(fetchWithStepUp).mockResolvedValue(new Response(null, { status: 204 }));
    await apiTransportForHost('studio')('/api/a');
    // A paired computer keeps its own sealed channel, named or not.
    vi.mocked(currentSession).mockReturnValue({} as ReturnType<typeof currentSession>);
    await hostApiTransport('/api/a');
    expect(cloud).toHaveBeenCalledTimes(2);
    expect(fetchWithStepUp).toHaveBeenCalledTimes(2);
    vi.mocked(currentSession).mockReturnValue(undefined);
    unbind();
    await hostApiTransport('/api/a');
    expect(cloud).toHaveBeenCalledTimes(2);
    expect(fetchWithStepUp).toHaveBeenCalledTimes(3);
  });
});
