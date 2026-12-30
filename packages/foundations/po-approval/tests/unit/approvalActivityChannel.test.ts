import { describe, expect, it, vi } from 'vitest';

import { createApprovalActivityChannel } from '../../src/extensions/workspaces/sessions/(backend)/channel/_lib/approval-activity.server';

const card = {
  id: 'a1',
  toolCallId: 'c',
  operation: { kind: 'tool', name: 'deploy' },
  requirement: 'human',
  title: 'Deploy?',
  summary: '',
  sessionId: 's1',
  revision: 1,
  state: 'pending',
} as const;

type Session = { cards: () => Promise<readonly unknown[]>; onChanged: () => () => void };

function harness(initial: Session | undefined) {
  let current = initial;
  const listeners = new Set<() => void>();
  const channel = createApprovalActivityChannel({
    current: () => current as never,
    onChanged: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as never);
  const publish = vi.fn();
  const instance = channel.start({ publish, directEvents: { publish: vi.fn() }, onNotice: vi.fn() } as never);
  return {
    instance,
    publish,
    bind(next: Session | undefined) {
      current = next;
      for (const listener of listeners) listener();
    },
  };
}

const session = (cards: readonly unknown[]): Session => ({
  cards: async () => cards,
  onChanged: () => () => undefined,
});
const scope = { sessionId: 's1' } as never;
const owner = { isHostOwner: true } as never;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('approval activity channel while the session is unbound', () => {
  it('publishes nothing and replays nothing when no session is bound', async () => {
    const { instance, publish } = harness(undefined);
    instance.sessionAdded!(scope);
    await settle();
    expect(publish).not.toHaveBeenCalled();
    expect(instance.payloadFor(scope, owner)).toBeUndefined();
    instance.close();
  });

  it('keeps the last bound list through an unbind and publishes a genuine empty list after rebinding', async () => {
    const { instance, publish, bind } = harness(session([card]));
    instance.sessionAdded!(scope);
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    expect(publish.mock.calls[0]?.[1]).toMatchObject({ approvals: [{ id: 'a1' }] });

    bind(undefined);
    await settle();
    expect(publish).toHaveBeenCalledTimes(1);
    expect(instance.payloadFor(scope, owner)).toMatchObject({ approvals: [{ id: 'a1' }] });

    bind(session([]));
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
    expect(publish.mock.calls[1]?.[1]).toEqual({ approvals: [] });
    expect(instance.payloadFor(scope, owner)).toEqual({ approvals: [] });
    instance.close();
  });
});
