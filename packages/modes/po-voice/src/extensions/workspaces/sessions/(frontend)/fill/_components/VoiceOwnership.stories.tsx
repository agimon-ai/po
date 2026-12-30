import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { Panel } from '@agimon-ai/po-web-components';
import { useState, type CSSProperties } from 'react';

import type { VoiceOwnershipDevice } from '../../../../../../types/voiceOwnership';
import type { VoiceReceiptKind } from '../../../../../../types/voiceReceipt';
import { VoiceActivityCard } from './VoiceActivityCard';
import { VoiceDeviceSelector, VoiceOwnershipView } from './VoiceOwnershipView';

export default { title: 'Voice/Voice ownership', tags: ['style-system', 'mockup'] };
type State = 'conflict' | 'stale' | 'standby' | 'live';
// Canonical registry names and observed generations are fixed fixtures, never inferred from a tab label.
function Target({
  state = 'conflict',
  dark = false,
  receipt,
}: {
  state?: State;
  dark?: boolean;
  receipt?: VoiceReceiptKind;
}) {
  return (
    <div
      style={themeCssVariables(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!) as CSSProperties}
      className="min-h-screen bg-po-bg p-6 font-sans text-po-text"
    >
      <Panel className="max-w-sm p-4">
        <VoiceOwnershipView
          receipt={receipt}
          state={{
            kind: state === 'live' ? 'deviceLive' : state,
            ownerName: state === 'stale' ? 'Travel phone' : 'Desk Mac',
            deviceName: 'Mac · Chrome',
          }}
          takeOver={() => undefined}
          mute={() => undefined}
          end={() => undefined}
        />
      </Panel>
    </div>
  );
}
export const Playground = { render: () => <Target /> };
export const ConflictDark = { render: () => <Target dark /> };
export const StaleTakeover = { render: () => <Target state="stale" /> };
export const SameDeviceStandby = { render: () => <Target state="standby" /> };
export const DeviceLive = { render: () => <Target state="live" /> };
export const DeviceLiveDark = { render: () => <Target state="live" dark /> };
export const WaitingForCurrentTool = { render: () => <Target state="live" receipt="waiting_for_tool" /> };
export const ExplicitQueue = { render: () => <Target state="live" receipt="queued" /> };
export const TransferHeld = { render: () => <Target state="live" receipt="transfer" /> };
export const ApprovalBlocked = { render: () => <Target state="live" receipt="approval" /> };

const destinations: VoiceOwnershipDevice[] = ['Travel phone', 'Studio tablet'].map((label, index) => ({
  logicalDeviceId: 'device' + index,
  registrationId: 'endpoint' + index,
  registrationGeneration: 1,
  label,
  deviceCatalogRevision: 'v1',
}));
function DeviceSelector({ dark = false }: { dark?: boolean }) {
  const [selected, select] = useState(destinations[0]);
  const [moving, setMoving] = useState(false);
  return (
    <div
      style={themeCssVariables(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!) as CSSProperties}
      data-theme={dark ? 'po-nord-dark' : 'po-one-light'}
      className="min-h-screen bg-po-bg p-6 font-sans text-po-text"
    >
      <Panel className="flex max-w-sm flex-col gap-3 p-4 text-sm">
        {moving && selected ? (
          <VoiceActivityCard
            state={{ kind: 'live-elsewhere' }}
            actions={{}}
            pending={false}
            error={null}
            handoff={{
              devices: destinations,
              selected,
              select,
              pending: false,
              secondsLeft: 12,
              sourceLabel: 'Research',
              targetLabel: 'Planning',
              transfer: {
                mode: 'live',
                phase: 'held',
                sourceSessionId: 'research',
                targetSessionId: 'planning',
                transferId: 'move',
                heldCount: 0,
                heldBytes: 0,
                deadlineMs: 12000,
                targetDeviceId: selected.logicalDeviceId,
                terminalOutcome: null,
              },
              cancel: () => setMoving(false),
            }}
          />
        ) : (
          <VoiceDeviceSelector
            deviceName="Desk Mac"
            hostLabel="Studio"
            handoff={{
              mode: 'live',
              sourceLabel: 'Research',
              devices: destinations,
              selected,
              select,
              pending: false,
              secondsLeft: 0,
              move: () => setMoving(true),
            }}
          />
        )}
      </Panel>
    </div>
  );
}
export const AuthorizedDeviceSelector = { render: () => <DeviceSelector /> };
export const AuthorizedDeviceSelectorDark = { render: () => <DeviceSelector dark /> };
