import type { WebPluginRuntime } from '@agimon-ai/po-core/web';
import { describe, expect, it, vi } from 'vitest';

import {
  requestSendToSession,
  sendToSession,
  startSendToSessionRuntime,
  subscribeSendToSessionRequest,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/sendToSessionRequest';

const runtime = (invokeServerMethod: WebPluginRuntime['invokeServerMethod']) =>
  ({ invokeServerMethod }) as WebPluginRuntime;

describe('send to session request', () => {
  it('hands a request to the dialog once, even if it was published before the dialog mounted', () => {
    requestSendToSession('ship it');
    const listener = vi.fn();
    const stop = subscribeSendToSessionRequest(listener);
    requestSendToSession('again');
    stop();
    requestSendToSession('after');

    expect(listener.mock.calls).toEqual([[{ text: 'ship it' }], [{ text: 'again' }]]);
  });

  it('keeps the text when Po is not connected', async () => {
    expect(await sendToSession({ from: 'a', to: 'b', text: 'hi' })).toContain('not connected');
  });

  it('steers through the global sessions method and shows the server refusal', async () => {
    const invoke = vi.fn().mockResolvedValueOnce({ to: 'b', name: 'B' });
    const stop = startSendToSessionRuntime(runtime(invoke));

    expect(await sendToSession({ from: 'a', to: 'b', text: 'hi' })).toBeUndefined();
    expect(invoke).toHaveBeenCalledWith({
      mount: { scope: 'host' },
      service: 'sessions',
      method: 'sendToSession',
      input: { from: 'a', to: 'b', text: 'hi' },
    });

    invoke.mockRejectedValueOnce(new Error('That session is not running.'));
    expect(await sendToSession({ from: 'a', to: 'b', text: 'hi' })).toBe('That session is not running.');

    stop();
    expect(await sendToSession({ from: 'a', to: 'b', text: 'hi' })).toContain('not connected');
  });

  it('leaves a newer runtime in place when an older one stops', async () => {
    const stopOld = startSendToSessionRuntime(runtime(vi.fn()));
    const stopNew = startSendToSessionRuntime(runtime(vi.fn().mockResolvedValue({})));
    stopOld();

    expect(await sendToSession({ from: 'a', to: 'b', text: 'hi' })).toBeUndefined();
    stopNew();
  });

  it('sends through the computer that owns the sending session, with its local ids', async () => {
    const host = '11111111-2222-4333-8444-555555555555';
    const local = vi.fn().mockResolvedValue({});
    const remote = vi.fn().mockResolvedValue({});
    const stopLocal = startSendToSessionRuntime(runtime(local));
    const stopRemote = startSendToSessionRuntime({
      invokeServerMethod: remote,
      localSessionId: (id: string) => (id.startsWith(`${host}/`) ? id.slice(host.length + 1) : id),
    } as unknown as WebPluginRuntime);

    await sendToSession({ from: `${host}/a`, to: `${host}/b`, text: 'hi' });
    expect(remote).toHaveBeenCalledWith(expect.objectContaining({ input: { from: 'a', to: 'b', text: 'hi' } }));
    expect(local).not.toHaveBeenCalled();
    stopLocal();
    stopRemote();
  });

  it('keeps an unqualified sender on the local hub even when a remote computer started later', async () => {
    const host = '11111111-2222-4333-8444-555555555555';
    const local = vi.fn().mockResolvedValue({});
    const remote = vi.fn().mockResolvedValue({});
    const stopLocal = startSendToSessionRuntime(runtime(local));
    const stopRemote = startSendToSessionRuntime({
      invokeServerMethod: remote,
      qualifySessionId: (id: string) => (id.startsWith(`${host}/`) ? id : `${host}/${id}`),
      localSessionId: (id: string) => (id.startsWith(`${host}/`) ? id.slice(host.length + 1) : id),
    } as unknown as WebPluginRuntime);

    await sendToSession({ from: 'a', to: 'b', text: 'hi' });
    expect(local).toHaveBeenCalledWith(expect.objectContaining({ input: { from: 'a', to: 'b', text: 'hi' } }));
    expect(remote).not.toHaveBeenCalled();
    stopLocal();
    stopRemote();
  });
});
