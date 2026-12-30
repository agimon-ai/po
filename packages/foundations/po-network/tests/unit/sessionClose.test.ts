import { describe, expect, it, vi } from 'vitest';

import { createNodeSessionOperations } from '../../src/services/sessionsNamespace/nodeOperations';

type Scope = { sessionId: string; parentSessionId?: string; cwd: string };

function fixture(options: { scopes?: Scope[]; staysLive?: boolean; state?: 'open' | 'reported' | 'delivered' } = {}) {
  const live = new Set((options.scopes ?? []).map((item) => item.sessionId));
  const release = vi.fn(async (sessionId: string, input?: { parentSessionId?: string; onlyIfIdle?: boolean }) => {
    if (!live.has(sessionId)) throw new Error('The session is not live.');
    const child = options.scopes?.find((item) => item.sessionId === sessionId);
    if (child?.parentSessionId !== input?.parentSessionId)
      throw new Error('Only the parent session can drive this session.');
    if (!options.staysLive) live.delete(sessionId);
  });
  const sessionService = {
    isLive: (sessionId: string) => live.has(sessionId),
    scopes: () => (options.scopes ?? []).filter((item) => live.has(item.sessionId)),
    release,
  };
  const reportState = vi.fn(async () => options.state);
  const operations = createNodeSessionOperations(
    { context: { sessionService } } as never,
    { resolve: () => undefined } as never,
    'parent',
    undefined,
    undefined,
    undefined,
    reportState,
  );
  return { operations, release, reportState, live };
}

const signal = () => new AbortController().signal;
const kid: Scope = { sessionId: 'kid', parentSessionId: 'parent', cwd: '/w' };

describe('node sessions close', () => {
  it('releases an idle child as dormant with the caller as parent', async () => {
    const f = fixture({ scopes: [kid], state: 'delivered' });
    await expect(f.operations.close!('kid', signal())).resolves.toEqual({ sessionId: 'kid', closed: true });
    expect(f.release).toHaveBeenCalledWith('kid', { parentSessionId: 'parent', onlyIfIdle: true });
    expect(f.live.has('kid')).toBe(false);
  });

  it("throws the host errors for a session that is not live or not this caller's child", async () => {
    const f = fixture({ scopes: [{ sessionId: 'other', parentSessionId: 'someone', cwd: '/w' }], state: 'open' });
    await expect(f.operations.close!('missing', signal())).rejects.toThrow('The session is not live.');
    await expect(f.operations.close!('other', signal())).rejects.toThrow(
      'Only the parent session can drive this session.',
    );
    expect(f.reportState).not.toHaveBeenCalled();
    expect(f.release).not.toHaveBeenCalled();
  });

  it('refuses while the child still owes its report', async () => {
    const f = fixture({ scopes: [kid], state: 'open' });
    await expect(f.operations.close!('kid', signal())).resolves.toEqual({
      sessionId: 'kid',
      closed: false,
      reason: 'awaiting-report',
    });
    expect(f.release).not.toHaveBeenCalled();
  });

  it('refuses while the child has live children of its own', async () => {
    const f = fixture({ scopes: [kid, { sessionId: 'grandkid', parentSessionId: 'kid', cwd: '/w' }] });
    await expect(f.operations.close!('kid', signal())).resolves.toEqual({
      sessionId: 'kid',
      closed: false,
      reason: 'has-children',
    });
    expect(f.release).not.toHaveBeenCalled();
  });

  it('reports busy when the host leaves the child live', async () => {
    const f = fixture({ scopes: [kid], staysLive: true, state: 'reported' });
    await expect(f.operations.close!('kid', signal())).resolves.toEqual({
      sessionId: 'kid',
      closed: false,
      reason: 'busy',
    });
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.live.has('kid')).toBe(true);
  });

  it('stops before any host call once cancelled', async () => {
    const f = fixture({ scopes: [kid] });
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    await expect(f.operations.close!('kid', controller.signal)).rejects.toThrow('cancelled');
    expect(f.release).not.toHaveBeenCalled();
  });
});
