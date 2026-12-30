import { renderPlugin, slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { afterEach, expect, it, vi } from 'vitest';

import {
  computerUse,
  computerUseChannel,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/computerUseStore.native';
import { LiveDesktopStrip } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/LiveDesktopStrip.native';

vi.mock('@agimon-ai/po-native-components', () => ({ Badge: 'span', Button: 'button' }));
vi.mock('react-native', () => ({ Text: ({ children }: { children: unknown }) => children, View: 'div' }));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
afterEach(() => computerUse.reset());

it('renders the Native warning and retry without leaking the private target or action', () => {
  const id = 'native-strip';
  computerUseChannel.apply(id, {
    targets: [],
    state: {
      sessionId: id,
      wake: 1,
      revision: 1,
      phase: 'stopping',
      target: { applicationName: 'Reports', windowTitle: 'Acme' },
      live: {
        retention: 'ephemeral',
        control: true,
        cursorSpeed: 'normal',
        latestAction: { kind: 'secret', operation: 'act', outcome: 'uncertain', timestamp: 100 },
      },
    },
  });
  computerUse.update(id, (current) => ({ ...current, pending: { action: 'stop', deadline: 0, failed: true } }));
  const { error, html } = renderPlugin(LiveDesktopStrip, slotPropsFixture({ sessionId: id }).props);
  expect(error).toBeUndefined();
  for (const copy of ['Reports', 'Ephemeral', 'Outcome uncertain', '10 seconds', 'Retry Stop'])
    expect(html).toContain(copy);
  for (const copy of ['Acme', 'secret', 'Resume Control']) expect(html).not.toContain(copy);
});
