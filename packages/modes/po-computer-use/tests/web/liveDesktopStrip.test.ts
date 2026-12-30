import { driveChannel, renderPlugin, slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { webPlugin } from '../../generated/web';
import {
  computerUse,
  computerUseChannel,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/computerUseStore';
import { liveDesktopActions } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/useLiveDesktop';

const id = 'strip';
function publish(owner = false, phase = 'paused_takeover') {
  driveChannel(computerUseChannel, id, {
    owner: owner || undefined,
    targets: [],
    state: {
      sessionId: id,
      wake: 1,
      revision: 1,
      phase,
      requestId: 'r',
      epoch: 2,
      expiresAt: Date.now() + 200000,
      target: { applicationName: 'Reports', windowTitle: 'Private window', displayName: 'Secret display' },
      live: {
        retention: 'record',
        control: true,
        cursorSpeed: 'normal',
        latestAction: { kind: 'private payload', operation: 'act', outcome: 'uncertain', timestamp: 1234 },
      },
    },
  });
}
function render() {
  const fill = webPlugin.session!.fills!.find((item) => item.slot === 'conversation-strip');
  const result = renderPlugin(fill!.component!, slotPropsFixture({ sessionId: id }).props);
  expect(result.error).toBeUndefined();
  return result.html;
}
afterEach(() => computerUse.reset());
describe('Live Desktop conversation strip', () => {
  it('stays out of inactive conversations', () => expect(render()).not.toContain('Live Desktop'));
  it('shows only the app to a viewer, with Stop and redacted uncertainty', () => {
    publish();
    const html = render();
    for (const text of ['Reports', 'Recording', 'Uncertain', '>Stop<']) expect(html).toContain(text);
    for (const text of ['Private window', 'Secret display', 'private payload', 'Resume control'])
      expect(html).not.toContain(text);
  });
  it.each(['paused_takeover', 'sealed'])('offers the verified owner conditional Resume when %s', (phase) => {
    publish(true, phase);
    const html = render();
    expect(html).toContain('Private window');
    expect(html).toContain('Resume control');
  });
  it('shows pending, warning and retry without claiming success before confirmation', () => {
    publish(true);
    const actions = () =>
      liveDesktopActions(id, () => {}, computerUse, computerUse.select(computerUse.store.state, id));
    actions().stop();
    expect(render()).toContain('Waiting for Stop confirmation');
    computerUse.update(id, (current) => ({ ...current, pending: { action: 'stop', deadline: 0, failed: true } }));
    const warning = render();
    expect(warning).toContain('10 seconds');
    expect(warning).toContain('Retry Stop');
    expect(warning).not.toContain('Resume control');
    actions().stop();
    expect(render()).toContain('Waiting for Stop confirmation');
    driveChannel(computerUseChannel, id, {
      targets: [],
      state: { sessionId: id, wake: 2, revision: 2, phase: 'inactive' },
    });
    expect(render()).not.toContain('Live Desktop');
  });
});
