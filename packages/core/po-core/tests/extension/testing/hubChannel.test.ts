import { describe, expect, it } from 'vitest';

import type { PoHubChannel, PoHubChannelHost } from '../../../src/schemas/hubChannel';
import { poHubChannelHarness } from '../../../src/services/hubChannelHarness';

function runsChannel(): PoHubChannel {
  return {
    frameType: 'demo_runs',
    start(host: PoHubChannelHost) {
      const known = new Map(host.sessions().map((scope) => [scope.sessionId, scope.cwd]));
      return {
        payloadFor: (scope) => (known.has(scope.sessionId) ? { items: [known.get(scope.sessionId)] } : undefined),
        sessionAdded: (scope) => {
          known.set(scope.sessionId, scope.cwd);
          host.publish(scope.sessionId, { items: [scope.cwd] });
        },
        sessionRemoved: (sessionId) => {
          known.delete(sessionId);
          host.onNotice(`forgot ${sessionId}`);
        },
        close: () => host.onNotice('closed'),
      };
    },
  };
}

describe('poHubChannelHarness', () => {
  it('covers snapshots, pushes, removal, and cleanup', () => {
    const harness = poHubChannelHarness(runsChannel(), { sessions: [{ sessionId: 's1', cwd: '/repo' }] });
    expect(harness.snapshot('s1')).toEqual({ items: ['/repo'] });

    harness.addSession({ sessionId: 's2', cwd: '/other' });
    expect(harness.published).toEqual([{ type: 'demo_runs', sessionId: 's2', payload: { items: ['/other'] } }]);

    harness.removeSession('s2');
    harness.removeSession('s1');
    expect(harness.snapshot('s1')).toBeUndefined();
    expect(harness.notices).toEqual(['forgot s2', 'forgot s1']);

    harness.close();
    expect(harness.notices).toEqual(['forgot s2', 'forgot s1', 'closed']);
  });
});
