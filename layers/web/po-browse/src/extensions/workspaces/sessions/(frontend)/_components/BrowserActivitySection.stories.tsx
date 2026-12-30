/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * shape, so no Storybook types are needed.
 */
import type { ReactNode } from 'react';

import type { BrowserIdentityView } from '../_lib/browseModel';
import { ACTIVE_IDENTITY, ASLEEP_IDENTITY, CRASHED_IDENTITY, IDLE_IDENTITY } from './browser.fixture';
import { BrowserActivitySection } from './BrowserActivitySection';

const meta = {
  title: 'Browser/BrowserActivitySection',
  component: BrowserActivitySection,
  tags: ['style-system'],
};

export default meta;

/** The session from the reported screenshot: four asleep scratch browsers with long names. */
const asleep = (id: string, lastUsed: string, title: string, path: string): BrowserIdentityView => ({
  id,
  name: id,
  state: 'asleep',
  window: 'headless',
  lastUsed,
  tabs: [{ id: `${id}.1`, title, url: `http://127.0.0.1:4173${path}`, current: true }],
});

const REAL_SESSION: BrowserIdentityView[] = [
  { ...ACTIVE_IDENTITY, lastUsed: 'now' },
  asleep('browser-mutation', 'just now', 'Fixture /two', '/two'),
  asleep('codemode-boundaries', '14 min ago', 'Fixture /boundaries', '/boundaries'),
  asleep('codemode-missing-target', '13 min ago', 'Fixture /missing-target', '/missing-target'),
  asleep('codemode-scratch', '21 min ago', 'Scratch two', '/scratch'),
];

const noop = () => undefined;
const HANDLERS = {
  onOpenTab: noop,
  onCloseTab: noop,
  onCloseBrowser: noop,
  onCloseAsleep: noop,
  onWakeBrowser: noop,
  onDismissBrowser: noop,
};

function Frame({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <span className="text-sm text-po-dim">{label}</span>
      <div className="w-72 rounded-md border border-po-border bg-po-panel p-2">{children}</div>
    </div>
  );
}

export const Playground = {
  render: () => (
    <div className="flex flex-wrap gap-8 bg-po-bg p-6">
      <Frame label="Every state, working browser expanded">
        <BrowserActivitySection
          identities={[ACTIVE_IDENTITY, IDLE_IDENTITY, ASLEEP_IDENTITY, CRASHED_IDENTITY]}
          {...HANDLERS}
        />
      </Frame>
      <Frame label="No browser yet">
        <BrowserActivitySection identities={[]} {...HANDLERS} />
      </Frame>
    </div>
  ),
};

export const ReportedSession = {
  render: () => (
    <div className="bg-po-bg p-6">
      <Frame label="One working, four asleep scratch browsers">
        <BrowserActivitySection identities={REAL_SESSION} {...HANDLERS} />
      </Frame>
    </div>
  ),
};

export const CloseFailed = {
  render: () => (
    <div className="bg-po-bg p-6">
      <Frame label="A close the daemon refused">
        <BrowserActivitySection
          identities={[ACTIVE_IDENTITY, ASLEEP_IDENTITY]}
          error="Po could not close this browser."
          {...HANDLERS}
        />
      </Frame>
    </div>
  ),
};

export const RecoveryStates = {
  tags: ['mockup'],
  render: () => (
    <div className="flex flex-wrap gap-8 bg-po-bg p-6">
      <Frame label="List not updating, last one kept">
        <BrowserActivitySection identities={[ACTIVE_IDENTITY, IDLE_IDENTITY]} stale {...HANDLERS} />
      </Frame>
      <Frame label="Asleep browser waking, crashed one can be dismissed">
        <BrowserActivitySection
          identities={[ASLEEP_IDENTITY, CRASHED_IDENTITY]}
          busy={{ [ASLEEP_IDENTITY.id]: 'Waking up' }}
          {...HANDLERS}
        />
      </Frame>
      <Frame label="Asleep and crashed, actions at rest">
        <BrowserActivitySection identities={[ASLEEP_IDENTITY, CRASHED_IDENTITY]} {...HANDLERS} />
      </Frame>
    </div>
  ),
};
