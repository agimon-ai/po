/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * shape, so no Storybook types are needed.
 */
import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
import { useEffect, type ReactNode } from 'react';

import type { BrowserIdentityView } from '../_lib/browseModel';
import { ACTIVE_IDENTITY, ASLEEP_IDENTITY, CRASHED_IDENTITY, IDLE_IDENTITY } from './browser.fixture';
import { BrowsersPanelView, FramePlaceholder, type BrowsersPanelViewProps } from './BrowsersPanelView';

const meta = {
  title: 'Browser/BrowsersPanel',
  component: BrowsersPanelView,
  tags: ['style-system', 'mockup', 'web'],
};

export default meta;

/** A drawn page, so the story never depends on a network image. */
function MockFrame() {
  return (
    <div className="absolute inset-0 flex flex-col gap-2 bg-white p-3">
      <div className="h-2.5 w-20 rounded-xs bg-neutral-800" />
      <div className="h-2 w-32 rounded-xs bg-neutral-300" />
      <div className="mt-1 h-5 w-full rounded-xs border border-neutral-300" />
      <div className="h-5 w-full rounded-xs border-2 border-blue-500" />
      <div className="mt-auto h-5 w-20 self-end rounded-xs bg-neutral-800" />
    </div>
  );
}

const EVERY_STATE: BrowserIdentityView[] = [ACTIVE_IDENTITY, IDLE_IDENTITY, ASLEEP_IDENTITY, CRASHED_IDENTITY];

/** The research tab has no frame yet, so its placeholder shows beside drawn frames. */
const renderFrame: BrowsersPanelViewProps['renderFrame'] = (identity) =>
  identity.id === IDLE_IDENTITY.id ? undefined : <MockFrame />;

function Surface({
  dark = false,
  width = 'w-[960px]',
  children,
}: {
  dark?: boolean;
  width?: string;
  children: ReactNode;
}) {
  useEffect(() => {
    applyTheme(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!, document.documentElement);
  }, [dark]);
  return <div className={`flex h-[760px] ${width} flex-col bg-po-bg`}>{children}</div>;
}

export const Playground = {
  render: () => (
    <Surface>
      <BrowsersPanelView identities={EVERY_STATE} renderFrame={renderFrame} onSnapshot={() => undefined} />
    </Surface>
  ),
};

/** Settings in the header, a copied URL said in place, and a preview that stopped answering. */
export const Feedback = {
  render: () => (
    <Surface>
      <BrowsersPanelView
        identities={EVERY_STATE}
        renderFrame={(identity) =>
          identity.id === IDLE_IDENTITY.id ? <FramePlaceholder unavailable /> : <MockFrame />
        }
        tabNotice={{ [ACTIVE_IDENTITY.tabs[0]!.id]: 'URL copied' }}
        onOpenSettings={() => undefined}
        onSnapshot={() => undefined}
      />
    </Surface>
  ),
};

/** The browser menu on a working browser: window, sleep, close. */
export const BrowserMenu = {
  render: () => (
    <Surface>
      <BrowsersPanelView
        identities={[ACTIVE_IDENTITY, ASLEEP_IDENTITY]}
        renderFrame={renderFrame}
        onSnapshot={() => undefined}
        openMenu={`identity:${ACTIVE_IDENTITY.id}`}
      />
    </Surface>
  ),
};

/** The asleep browser's menu: wake or close. */
export const AsleepMenu = {
  render: () => (
    <Surface>
      <BrowsersPanelView identities={[ASLEEP_IDENTITY]} openMenu={`identity:${ASLEEP_IDENTITY.id}`} />
    </Surface>
  ),
};

/** The tab menu on the tab Po is working in. */
export const TabMenu = {
  render: () => (
    <Surface>
      <BrowsersPanelView
        identities={[ACTIVE_IDENTITY]}
        renderFrame={renderFrame}
        onSnapshot={() => undefined}
        openMenu={`tab:${ACTIVE_IDENTITY.tabs[0]?.id}`}
      />
    </Surface>
  ),
};

/** Waking a browser, and a close the browser refused. */
export const Pending = {
  render: () => (
    <Surface>
      <BrowsersPanelView
        identities={[ACTIVE_IDENTITY, ASLEEP_IDENTITY]}
        renderFrame={renderFrame}
        busy={{ [ASLEEP_IDENTITY.id]: 'Waking up' }}
        error="Po could not close this tab."
      />
    </Surface>
  ),
};

/** A container workspace has no screen, so the menu offers no window toggle. */
export const NoWindowHost = {
  render: () => (
    <Surface>
      <BrowsersPanelView identities={[IDLE_IDENTITY]} canShowWindow={false} openMenu={`identity:${IDLE_IDENTITY.id}`} />
    </Surface>
  ),
};

export const Narrow = {
  render: () => (
    <Surface width="w-[420px]">
      <BrowsersPanelView identities={EVERY_STATE} renderFrame={renderFrame} />
    </Surface>
  ),
};

export const Empty = {
  render: () => (
    <Surface>
      <BrowsersPanelView identities={[]} />
    </Surface>
  ),
};

export const Dark = {
  render: () => (
    <Surface dark>
      <BrowsersPanelView identities={EVERY_STATE} renderFrame={renderFrame} onSnapshot={() => undefined} />
    </Surface>
  ),
};
