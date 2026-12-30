// @vitest-environment jsdom
import { TooltipProvider } from '@agimon-ai/po-web-components';
import {
  HOST_SLOTS,
  installHostWebPlugins,
  removeHostWebPlugins,
  resetWebPlugins,
  webPluginRegistryForHost,
} from '@agimon-ai/po-web-dashboard';
import * as views from '@agimon-ai/po-web-dashboard/views';
import { Store } from '@tanstack/react-store';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { AdvancedRailedLayout } from '../../src/extensions/(frontend)/template/_components/AdvancedConversation';

const openHome = vi.hoisted(() => vi.fn());

vi.mock('@agimon-ai/po-web-dashboard/views', async (importOriginal) => {
  const { Store, useStore } = await import('@tanstack/react-store');
  const { templateRailStub } = await import('@agimon-ai/po-web-dashboard/testing');
  const railPushes = new Store(0);
  const railRenders = { count: 0 };
  return {
    ...(await importOriginal<typeof views>()),
    railPushes,
    railRenders,
    PluginSurface: () => null,
    useSessionRail: () => {
      useStore(railPushes, (pushes) => pushes);
      railRenders.count += 1;
      return { ...templateRailStub({ workspaces: [], actions: { openHome } }).rail };
    },
  };
});
const { railPushes, railRenders } = views as unknown as { railPushes: Store<number>; railRenders: { count: number } };

it("re-renders the rail on another session's push, not the focused conversation", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const renderConversation = vi.fn(() => <article>Conversation</article>);
  function Conversation() {
    return renderConversation();
  }
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <TooltipProvider>
          <AdvancedRailedLayout
            view="conversation"
            navigationOpen={false}
            desktopActivityOpen={false}
            mobileActivityOpen={false}
            onNavigationOpenChange={() => {}}
            onDesktopActivityOpenChange={() => {}}
            onMobileActivityOpenChange={() => {}}
            onDismiss={() => {}}
            slots={{
              header: () => null,
              notices: null,
              content: <Conversation />,
              composer: null,
              controls: null,
              activity: null,
            }}
          />
        </TooltipProvider>,
      ),
    );
    await act(async () => railPushes.setState((pushes) => pushes + 1));
    expect(railRenders.count).toBe(2);
    expect(renderConversation).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Conversation');
  } finally {
    await act(async () => root.unmount());
  }
});

it('counts admitted Home cards live and keeps the badge when opening Home', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const fill = (id: string, count: Store<number>) => ({
    id,
    host: {
      fills: [
        {
          slot: HOST_SLOTS.homeAttention,
          id,
          component: () => null,
          data: {
            subscribe: (listener: () => void) => {
              const subscription = count.subscribe(listener);
              return () => subscription.unsubscribe();
            },
            getSnapshot: () => count.state,
          },
        },
      ],
    },
  });
  const approvals = new Store(0);
  const feedback = new Store(0);
  const remote = '11111111-1111-4111-8111-111111111111';
  const container = document.createElement('div');
  const view = createRoot(container);
  try {
    installHostWebPlugins([fill('approval', approvals)]);
    webPluginRegistryForHost(remote).installHostWebPlugins([
      fill('feedback', feedback),
      fill('not-admitted', new Store(5)),
    ]);
    await act(async () =>
      view.render(
        <TooltipProvider>
          <AdvancedRailedLayout
            view="conversation"
            homeHosts={[
              { id: 'local', name: 'Local' },
              { id: remote, name: 'Remote', admittedPluginIds: ['feedback'] },
            ]}
            navigationOpen={false}
            desktopActivityOpen={false}
            mobileActivityOpen={false}
            onNavigationOpenChange={() => {}}
            onDesktopActivityOpenChange={() => {}}
            onMobileActivityOpenChange={() => {}}
            onDismiss={() => {}}
            slots={{ header: () => null, notices: null, content: null, composer: null, controls: null, activity: null }}
          />
        </TooltipProvider>,
      ),
    );
    const home = container.querySelector<HTMLButtonElement>('[data-testid="home-open"]')!;
    const badge = () => home.querySelector('[data-slot="nav-tab-badge"]')?.textContent;
    expect(badge()).toBeUndefined();
    await act(async () => approvals.setState(() => 2));
    expect(badge()).toBe('2');
    await act(async () => feedback.setState(() => 1));
    expect(badge()).toBe('3');
    expect(home.textContent).toContain('3 waiting for you');
    await act(async () => home.click());
    expect(openHome).toHaveBeenCalledOnce();
    expect(badge()).toBe('3');
    await act(async () => approvals.setState(() => 0));
    expect(badge()).toBe('1');
    await act(async () => feedback.setState(() => 0));
    expect(badge()).toBeUndefined();
  } finally {
    await act(async () => view.unmount());
    removeHostWebPlugins(remote);
    resetWebPlugins();
  }
});
