import type { PoHubSessionService } from '@agimon-ai/po-core/hubChannel';
import { describe, expect, it, vi } from 'vitest';

import { sendToSession } from '../../src/extensions/(backend)/_lib/sendToSession.server';

function hub(steer: PoHubSessionService['steer'] = vi.fn(async () => undefined)) {
  return {
    steer,
    scopes: () => [
      { sessionId: 'a', name: 'git', cwd: '/repo' },
      { sessionId: 'b', name: 'Release notes', cwd: '/docs' },
    ],
  } as unknown as PoHubSessionService;
}

describe('sendToSession', () => {
  it('steers the trimmed text into the other session, attributed to the person', async () => {
    const service = hub();
    await expect(sendToSession(service, { from: 'a', to: 'b', text: '  rebase first \n' })).resolves.toEqual({
      to: 'b',
      name: 'Release notes',
    });
    expect(service.steer).toHaveBeenCalledWith('b', {
      text: 'rebase first',
      sender: { kind: 'human', name: 'From you, via git' },
    });
  });

  it.each([{ destination: 'people_only' }, { quotes: [{ sourceJournal: 'people_only' }] }])(
    'rejects protected drafts before steering',
    async (metadata) => {
      const service = hub();
      const draft = { from: 'a', to: 'b', text: 'PRIVATE_SENTINEL', ...metadata };
      await expect(sendToSession(service, draft)).rejects.toThrow('Only a plain message');
      expect(service.steer).not.toHaveBeenCalled();
    },
  );

  it('refuses with a reason the dialog can show', async () => {
    await expect(sendToSession(hub(), { from: 'a', to: 'b', text: '   ' })).rejects.toThrow('Write something');
    await expect(sendToSession(hub(), { from: 'a', to: 'a', text: 'hi' })).rejects.toThrow('That is this session');
    await expect(sendToSession(hub(), { from: 'a', to: 'gone', text: 'hi' })).rejects.toThrow('not running');
    await expect(sendToSession(undefined, { from: 'a', to: 'b', text: 'hi' })).rejects.toThrow('cannot deliver');
    const failing = hub(vi.fn(async () => Promise.reject(new Error('The session is not live.'))));
    await expect(sendToSession(failing, { from: 'a', to: 'b', text: 'hi' })).rejects.toThrow(
      'Release notes could not take the message: The session is not live.',
    );
  });
});
