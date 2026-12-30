import { describe, expect, it, vi } from 'vitest';

import { createCodeReviewChannel } from '../../src/services/codeReviewChannel';

describe('the vibe-lint hub channel', () => {
  it('relays a session view, replays the latest, and forgets a removed session', () => {
    const listeners = new Map<string, (payload: unknown) => void>();
    const unsubscribe = vi.fn();
    const publish = vi.fn();
    const host = {
      publish,
      directEvents: {
        subscribe: (_type: string, sessionId: string, listener: (payload: unknown) => void) => {
          listeners.set(sessionId, listener);
          return unsubscribe;
        },
      },
    };
    const source = createCodeReviewChannel().start(host as never);
    source.sessionAdded?.({ sessionId: 's1' } as never);
    const view = { reviewer: 'available', reviewing: [], waiting: [], reviewed: 0, failed: 0, findings: [] };
    listeners.get('s1')!({ junk: true });
    expect(publish).not.toHaveBeenCalled();
    listeners.get('s1')!(view);
    expect(publish).toHaveBeenCalledWith('s1', view);
    expect(source.payloadFor({ sessionId: 's1' } as never)).toEqual(view);
    source.sessionRemoved?.('s1');
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(source.payloadFor({ sessionId: 's1' } as never)).toBeUndefined();
  });
});
