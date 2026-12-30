import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
import { SmartphoneIcon } from '@agimon-ai/po-web-components';
import { useLayoutEffect, useState } from 'react';

import { ACTIVITY_STATES, BUILD, inventoryFixture, type ActivityState } from './ios.fixture';
import { IosActivityView } from './IosActivityView';

function Activity({ state = 'ready' }: { state?: ActivityState }) {
  const [notice, setNotice] = useState<{ text: string; tone: 'info' | 'error' }>();
  const details = ACTIVITY_STATES[state];
  const explain = (action: string) =>
    setNotice({ text: `Mockup: ${action}. No device, file or link was changed.`, tone: 'info' });
  const stateNotice =
    state === 'remote-off'
      ? {
          text: 'Remote access is off for this computer. Turn it on in Settings to share build links. You can still open it in Po.',
          tone: 'error' as const,
        }
      : state === 'build-changed'
        ? {
            text: 'This build changed or can no longer be opened. Ask Po to register it again.',
            tone: 'error' as const,
          }
        : state === 'offline'
          ? { text: 'Po could not prepare a link on this computer.', tone: 'error' as const }
          : notice;
  return (
    <IosActivityView
      inventoryNote={state === 'pending' ? 'Checking iOS on this host.' : undefined}
      devices={
        state === 'empty' || state === 'pending'
          ? []
          : [
              {
                id: 'phone',
                kind: 'device',
                state: state === 'other-session' ? 'other-session' : state === 'unavailable' ? 'disconnected' : 'owned',
                name: 'iPhone 15 Pro',
                detail: state === 'approval-pending' ? 'Approval pending' : 'iOS 18.5',
                canView: false,
              },
              {
                id: 'simulator',
                kind: 'simulator',
                state: 'owned',
                name: 'iPhone 16 Pro',
                detail: state === 'offline' ? 'Last known' : 'iOS 18.5 · Running',
                canView: state !== 'offline',
              },
            ]
      }
      build={
        state === 'empty' || state === 'pending'
          ? undefined
          : { name: BUILD.name, detail: `Build ${BUILD.number} · ${BUILD.size}` }
      }
      details={details}
      busy={state === 'preparing-link' ? 'download' : undefined}
      canOpen={state !== 'empty' && state !== 'pending' && state !== 'offline'}
      notice={stateNotice}
      footer="Design mockup · No live devices or download links."
      onView={() => explain('View screen opens a temporary view-only simulator tab')}
      onDownload={() => explain('a unique short-lived streaming URL would be prepared for download')}
      onCopy={() => explain('a fresh download link would be resolved and copied')}
      onOpen={() => explain('the durable session artifact opens inside Po, not Finder')}
    />
  );
}
function Frame({ state, dark = false }: { state?: ActivityState; dark?: boolean }) {
  useLayoutEffect(() => {
    applyTheme(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!, document.documentElement);
  }, [dark]);
  return (
    <div className="min-h-screen w-screen bg-po-bg p-4">
      <Activity state={state} />
    </div>
  );
}
const meta = { title: 'Ios/Activity', component: Activity, tags: ['style-system', 'mockup'] };
export default meta;
export const Playground = { render: () => <Frame /> };
export const Dark = { render: () => <Frame dark /> };
export const Empty = { render: () => <Frame state="empty" /> };
export const Pending = { render: () => <Frame state="pending" /> };
export const ApprovalPending = { render: () => <Frame state="approval-pending" /> };
export const PreparingLink = { render: () => <Frame state="preparing-link" /> };
export const Expired = { render: () => <Frame state="expired" /> };
export const Revoked = { render: () => <Frame state="revoked" /> };
export const BuildChanged = { render: () => <Frame state="build-changed" /> };
export const RemoteOff = { render: () => <Frame state="remote-off" /> };
export const Offline = { render: () => <Frame state="offline" /> };
export const OtherSession = { render: () => <Frame state="other-session" /> };
export const Unavailable = { render: () => <Frame state="unavailable" /> };

function InventoryTarget({
  card = false,
  dark = false,
  count = 2,
  withBuild = false,
}: {
  card?: boolean;
  dark?: boolean;
  count?: number;
  withBuild?: boolean;
}) {
  useLayoutEffect(() => {
    applyTheme(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!, document.documentElement);
  }, [dark]);
  const content = (
    <IosActivityView
      variant={card ? 'card' : 'tab'}
      devices={inventoryFixture(count)}
      build={withBuild ? { name: BUILD.name, detail: `Build ${BUILD.number} · ${BUILD.size}` } : undefined}
      details={ACTIVITY_STATES.ready}
      canOpen={withBuild}
      onView={() => {}}
      onOpenTab={card ? () => {} : undefined}
      onDownload={() => {}}
      onCopy={() => {}}
      onOpen={() => {}}
    />
  );
  return card ? (
    <div className="min-h-screen w-screen bg-po-bg p-4">
      <section
        aria-label="iOS activity"
        className="max-w-sm space-y-2 rounded-lg border border-po-border bg-po-panel p-4"
      >
        <h2 className="flex items-center gap-2 font-semibold text-po-hi">
          <SmartphoneIcon aria-hidden className="size-4" />
          iOS
        </h2>
        {content}
      </section>
    </div>
  ) : (
    <main className="flex h-screen w-screen bg-po-bg">{content}</main>
  );
}

export const InventoryTab = { render: () => <InventoryTarget /> };
export const InventoryTabDark = { render: () => <InventoryTarget dark /> };
export const InventoryLong = { render: () => <InventoryTarget count={16} /> };
export const InventoryDock = { render: () => <InventoryTarget card /> };
export const InventoryDockDark = { render: () => <InventoryTarget card dark /> };
export const InventoryDockWithBuild = { render: () => <InventoryTarget card withBuild /> };
