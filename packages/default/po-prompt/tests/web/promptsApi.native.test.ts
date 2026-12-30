import { bindNativeApiTransport, bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  deleteSavedPrompt,
  fetchSavedPrompts,
  saveSavedPrompt,
} from '../../src/extensions/workspaces/sessions/(frontend)/fill/_lib/promptsApi.native';

const host = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>();

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  host.mockReset();
  bindNativeApiTransport(host);
  bindSessionApiWorkspace(() => 'work');
});

afterEach(() => bindNativeApiTransport(undefined));

describe('native prompt library calls', () => {
  it('lists a session library through its workspace', async () => {
    const prompts = [{ name: 'review', description: 'r', text: 'r' }];
    host.mockResolvedValue(json({ prompts }));

    await expect(fetchSavedPrompts(undefined, 's1')).resolves.toEqual({ prompts });
    expect(host).toHaveBeenCalledWith('/api/workspaces/work/sessions/s1/plugins/prompts/prompts', { method: 'GET' });
  });

  it('reports a dead hub, a refusal and a malformed list in words', async () => {
    host.mockRejectedValueOnce(new TypeError('network down'));
    await expect(fetchSavedPrompts()).resolves.toEqual({ error: 'The hub did not answer.' });

    host.mockResolvedValueOnce(json({ error: 'not a usable prompt name' }, 400));
    await expect(saveSavedPrompt('Bad', 'body')).resolves.toEqual({ error: 'not a usable prompt name' });

    host.mockResolvedValueOnce(new Response('<html>', { status: 502 }));
    await expect(deleteSavedPrompt('review')).resolves.toEqual({ error: 'The hub answered 502.' });

    host.mockResolvedValueOnce(json(['not', 'a', 'record']));
    await expect(fetchSavedPrompts()).resolves.toEqual({ error: 'The hub sent a malformed prompt list.' });
  });

  it('saves and removes in a session, and reads a list without prompts as empty', async () => {
    host.mockImplementation(() => Promise.resolve(json({})));

    await expect(saveSavedPrompt('ship', 'go', 's1')).resolves.toBeUndefined();
    await expect(deleteSavedPrompt('ship', 's1')).resolves.toBeUndefined();
    await expect(fetchSavedPrompts()).resolves.toEqual({ prompts: [] });
  });

  it('treats an abort as no answer rather than a failure to show', async () => {
    const controller = new AbortController();
    host.mockImplementation(() => {
      controller.abort();
      return Promise.reject(new Error('aborted'));
    });

    await expect(fetchSavedPrompts(controller.signal)).resolves.toEqual({ error: '' });
  });
});
