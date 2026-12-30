// @vitest-environment jsdom
import { TooltipProvider } from '@agimon-ai/po-web-components';
import * as views from '@agimon-ai/po-web-dashboard/views';
import type { Store } from '@tanstack/react-store';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { ElegantRailedLayout } from '../../src/extensions/(frontend)/template/_components/ElegantConversation';

vi.mock('@agimon-ai/po-web-dashboard', () => ({}));
vi.mock('@agimon-ai/po-web-dashboard/views', async (importOriginal) => {
  const { Store, useStore } = await import('@tanstack/react-store');
  const { templateRailStub } = await import('@agimon-ai/po-web-dashboard/testing');
  const railPushes = new Store(0);
  // The real sheet: the rail docks in it, and this test counts rail renders, not sheet ones.
  const { DockedSheet } = await importOriginal<typeof import('@agimon-ai/po-web-dashboard/views')>();
  const railRenders = { count: 0 };
  return {
    DockedSheet,
    railPushes,
    railRenders,
    useHomeAttentionCount: () => 0,
    useSessionRail: () => {
      useStore(railPushes, (pushes) => pushes);
      railRenders.count += 1;
      return { ...templateRailStub().rail, workspaces: [] };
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
          <ElegantRailedLayout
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
