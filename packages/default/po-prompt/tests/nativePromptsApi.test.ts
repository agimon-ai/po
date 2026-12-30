import { bindNativeApiTransport, bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { api, apiScopes } from '../generated/client.native';

/**
 * The generated native client, driven through the real native transport.
 *
 * The phone shell binds its sealed transport into po-core; this binds a spy the
 * same way, so every URL below passed the native `/api` capability check before
 * reaching it.
 */

const host = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>();

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
  host.mockReset();
  bindNativeApiTransport(host);
  bindSessionApiWorkspace((sessionId) => (sessionId === 'orphan' ? undefined : 'work/space'));
});

afterEach(() => {
  bindNativeApiTransport(undefined);
});

describe('native prompt client addressing', () => {
  it('mounts at every scope the server tree serves', () => {
    expect(apiScopes).toEqual(['host', 'workspace', 'session']);
  });

  it('lists the hub library at the host mount', async () => {
    host.mockResolvedValue(jsonResponse({ prompts: [{ name: 'review', description: 'r', text: 'r' }] }));

    const result = await api.host.list();

    expect(host).toHaveBeenCalledWith('/api/plugins/prompts/prompts', { method: 'GET' });
    expect(result).toMatchObject({
      ok: true,
      status: 200,
      data: { prompts: [{ name: 'review', description: 'r', text: 'r' }] },
    });
  });

  it('addresses a workspace mount with an encoded workspace id', async () => {
    host.mockResolvedValue(jsonResponse({ prompts: [] }));

    await api.workspace('work/space').list();

    expect(host).toHaveBeenCalledWith('/api/workspaces/work%2Fspace/plugins/prompts/prompts', { method: 'GET' });
  });

  it('addresses a session through the workspace the host says owns it', async () => {
    host.mockResolvedValue(jsonResponse({ prompts: [] }));

    await api.session('session/a').list();

    expect(host).toHaveBeenCalledWith('/api/workspaces/work%2Fspace/sessions/session%2Fa/plugins/prompts/prompts', {
      method: 'GET',
    });
  });

  it('refuses a session whose owner is unknown instead of guessing a scope', () => {
    expect(() => api.session('orphan')).toThrow("Workspace is unavailable for session 'orphan'.");
    expect(host).not.toHaveBeenCalled();
  });
});

describe('native prompt client writes', () => {
  it('puts the prompt text as JSON under its encoded name', async () => {
    host.mockResolvedValue(jsonResponse({ prompt: { name: 'a/b', description: '', text: 'body' }, replaced: true }));

    const result = await api.session('session-a').save({ params: { name: 'a/b' }, body: { text: 'body' } });

    expect(host).toHaveBeenCalledWith('/api/workspaces/work%2Fspace/sessions/session-a/plugins/prompts/prompts/a%2Fb', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'body' }),
    });
    expect(result).toMatchObject({
      ok: true,
      data: { prompt: { name: 'a/b', description: '', text: 'body' }, replaced: true },
    });
  });

  it('deletes by encoded name with no body', async () => {
    host.mockResolvedValue(jsonResponse({ name: 'a b' }));

    const result = await api.host.remove({ params: { name: 'a b' } });

    expect(host).toHaveBeenCalledWith('/api/plugins/prompts/prompts/a%20b', { method: 'DELETE' });
    expect(result.ok).toBe(true);
  });

  it('keeps a dot-segment name inside the prompts route', async () => {
    host.mockResolvedValue(jsonResponse({ name: '..' }));

    // An encoded '..' would decode to a traversal; the native boundary refuses
    // it before the host transport sees it.
    const result = await api.host.remove({ params: { name: '..' } });

    expect(result).toEqual({ ok: false, status: 0, error: '', data: undefined });
    expect(host).not.toHaveBeenCalled();
  });
});

describe('native prompt client failures', () => {
  it('surfaces the message a refusal carries', async () => {
    host.mockResolvedValue(jsonResponse({ error: 'not a usable prompt name' }, 400));

    const result = await api.host.save({ params: { name: 'Bad' }, body: { text: 'body' } });

    expect(result).toMatchObject({ ok: false, status: 400, error: 'not a usable prompt name' });
  });

  it('reports a refusal without a message as an empty error with its status', async () => {
    host.mockResolvedValue(new Response('<html>', { status: 502 }));

    const result = await api.host.list();

    expect(result).toMatchObject({ ok: false, status: 502, error: '', data: undefined });
  });

  it('reports a malformed list body as answered with no data', async () => {
    host.mockResolvedValue(new Response('not json', { status: 200 }));

    const result = await api.host.list();

    expect(result).toMatchObject({ ok: true, status: 200, data: undefined });
  });

  it('reports an unbound shell as no answer', async () => {
    bindNativeApiTransport(undefined);

    await expect(api.host.list()).resolves.toEqual({ ok: false, status: 0, error: '', data: undefined });
  });

  it('reports a host transport failure as no answer', async () => {
    host.mockRejectedValue(new TypeError('network down'));

    await expect(api.host.remove({ params: { name: 'review' } })).resolves.toEqual({
      ok: false,
      status: 0,
      error: '',
      data: undefined,
    });
  });
});

describe('native prompt client cancellation', () => {
  it('passes the caller signal to the host transport', async () => {
    const controller = new AbortController();
    host.mockResolvedValue(jsonResponse({ prompts: [] }));

    await api.host.list({ signal: controller.signal });

    expect(host).toHaveBeenCalledWith('/api/plugins/prompts/prompts', { method: 'GET', signal: controller.signal });
  });

  it('reports an aborted call as no answer, leaving the caller signal to tell it apart', async () => {
    const controller = new AbortController();
    host.mockImplementation((_input, init) => {
      controller.abort();
      return Promise.reject(init?.signal?.reason ?? new Error('not aborted'));
    });

    const result = await api.session('session-a').list({ signal: controller.signal });

    expect(result).toEqual({ ok: false, status: 0, error: '', data: undefined });
    expect(controller.signal.aborted).toBe(true);
  });
});
