import type { PoHubChannelHost, PoHubSessionScope } from '@agimon-ai/po-core/hubChannel';
import { expect, it, vi } from 'vitest';

import { createWorkflowChannel } from '../../src/services/workflowChannel';

it('replays exact session state, ignores stale and foreign frames, and releases subscriptions', () => {
  const listeners: ((value: unknown) => void)[] = [];
  const dispose = vi.fn();
  const publish = vi.fn();
  const host = {
    publish,
    directEvents: {
      subscribe: vi.fn((_frame: string, _session: string, listener: (value: unknown) => void) => {
        listeners.push(listener);
        return dispose;
      }),
    },
  } as unknown as PoHubChannelHost;
  const source = createWorkflowChannel().start(host);
  const first: PoHubSessionScope = { sessionId: 'one', cwd: '/one' };
  const second: PoHubSessionScope = { sessionId: 'two', cwd: '/two' };
  source.sessionAdded!(first);
  source.sessionAdded!(second);
  expect(host.directEvents.subscribe).toHaveBeenCalledWith('dynamic_workflow_runs', 'one', expect.any(Function), {
    replayLatest: true,
  });
  const frame = { version: 1, revision: 1, sessionId: 'one', runs: [] };
  listeners[0]!(frame);
  expect(source.payloadFor(first)).toEqual(frame);
  expect(source.payloadFor(second)).toBeUndefined();
  expect(publish).toHaveBeenCalledWith('one', frame);
  listeners[1]!(frame);
  expect(publish).toHaveBeenCalledTimes(1);
  frame.revision = 100;
  expect(source.payloadFor(first)).toMatchObject({ revision: 1 });
  source.sessionRemoved!('one');
  expect(source.payloadFor(first)).toBeUndefined();
  listeners[0]!({ ...frame, revision: 2 });
  expect(publish).toHaveBeenCalledTimes(1);
  source.close();
  source.close();
  expect(dispose).toHaveBeenCalledTimes(2);
});
