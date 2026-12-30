import type { ReactNode } from 'react';

import { remoteView, seedRemoteStory } from '../../_components/Remote.fixture';
import { StoryFrame } from '../../_components/Story.fixture';
import { RemoteRailStatus } from './RemoteRailStatus';

const meta = { title: 'Web/Remote/RemoteRailStatus', component: RemoteRailStatus, tags: ['style-system'] };
export default meta;

type Status = 'off' | 'on' | 'failed';

function seed(status: Status, extra: Partial<typeof remoteView> = {}): void {
  seedRemoteStory({
    view: {
      ...remoteView,
      status,
      ...(status === 'on' ? { publicUrl: 'https://po.example' } : {}),
      ...(status === 'failed' ? { error: 'the tunnel stopped' } : {}),
      ...extra,
    },
  });
}

/** One rail-status spot as a template places it, inside the element that names it. */
function Spot({ name, className, children }: { name: string; className: string; children?: ReactNode }) {
  return (
    <div className={className}>
      {children}
      <div data-rail-status={name} className="contents">
        <RemoteRailStatus />
      </div>
    </div>
  );
}

/** Elegant: the compact shield button in the rail header, beside the Po brand. */
function Elegant({ status }: { status: Status }) {
  seed(status);
  return (
    <StoryFrame className="min-h-screen bg-po-bg p-6">
      <div className="flex w-80 flex-col bg-po-rail font-sans text-po-text">
        <Spot name="elegant-action" className="flex items-center justify-end gap-1 px-3 pt-4 pb-3" />
      </div>
    </StoryFrame>
  );
}

/** Advanced: the outline button in the rail header, and the banner in its sticky footer. */
function Advanced({ status, extra }: { status: Status; extra?: Partial<typeof remoteView> }) {
  seed(status, extra);
  return (
    <StoryFrame className="min-h-screen bg-po-bg p-6">
      <div className="flex w-[320px] flex-col gap-6 bg-po-rail font-sans text-po-text">
        <Spot name="advanced-action" className="flex min-h-16 items-center justify-end gap-1 px-5 py-3" />
        <Spot name="advanced-banner" className="contents" />
      </div>
    </StoryFrame>
  );
}

/** Desktop: the shield in the bar, beside the clock and the rail tabs. */
function Desktop({ status }: { status: Status }) {
  seed(status);
  return (
    <StoryFrame className="min-h-screen bg-po-bg p-6">
      <Spot name="desktop-action" className="flex h-14 w-80 items-center gap-1 rounded-2xl bg-po-rail px-2" />
    </StoryFrame>
  );
}

export const ElegantOn = { render: () => <Elegant status="on" /> };
export const ElegantFailed = { render: () => <Elegant status="failed" /> };
export const ElegantOff = { render: () => <Elegant status="off" /> };
export const AdvancedOn = { render: () => <Advanced status="on" /> };
export const AdvancedFailed = { render: () => <Advanced status="failed" /> };
export const AdvancedOff = { render: () => <Advanced status="off" /> };
export const DesktopOn = { render: () => <Desktop status="on" /> };
export const DesktopFailed = { render: () => <Desktop status="failed" /> };
/** Quick saved while Tailcat still runs: the banner names Tailcat and keeps its dial address private. */
export const AdvancedRunningDiffersFromSaved = {
  render: () => <Advanced status="on" extra={{ runningTunnel: { kind: 'tailcat' }, restartRequired: true }} />,
};
