import { storyTheme } from '@agimon-ai/po-web-dashboard/testing';
import { useState } from 'react';

import type { VoiceHandoff } from '../../_lib/voiceHandoff';
import { OutbackHandoff, OutbackProgress } from './OutbackHandoff';

const meta = { title: 'Voice/OutbackVoiceControls', component: OutbackHandoff, tags: ['style-system', 'mockup'] };
export default meta;

const sessions = ['Ridge', 'Harbour', 'Grove'].map((name) => ({ id: name, name }));
const devices = ['Studio Mac', 'My iPhone'].map((label, index) => ({
  label,
  logicalDeviceId: 'device' + index,
  registrationId: 'registration' + index,
  registrationGeneration: 1,
  deviceCatalogRevision: 'catalog',
}));
const waiting = {
  transferId: 'daily',
  mode: 'dailyWork',
  phase: 'waiting',
  sourceSessionId: 'Ridge',
  targetSessionId: 'Harbour',
  targetDeviceId: 'device1',
  heldCount: 1,
  deadlineMs: 12000,
  terminalOutcome: null,
} as const;

function Fixture({ state }: { state: 'devices' | 'muted' | 'held' | 'move' }) {
  const [session, openSession] = useState('Harbour');
  const [selected, select] = useState(devices[1]);
  const [result, setResult] = useState('');
  const handoff: VoiceHandoff = {
    devices: state === 'move' ? [devices[1]!] : devices,
    selected,
    select,
    mode: 'dailyWork',
    localDeviceId: 'device0',
    sourceSessionId: 'Ridge',
    muted: state === 'muted',
    pending: false,
    secondsLeft: 12,
    transfer: state === 'held' ? waiting : undefined,
    cancel: () => setResult('Move canceled. Daily Work stayed in Ridge.'),
    moveNow: () => setResult('Daily Work moved to Harbour. Tools are still running in Ridge.'),
  };
  return (
    <div
      data-theme="po-one-light"
      style={storyTheme('light')}
      className="min-h-screen w-screen bg-po-bg text-sm text-po-hi"
    >
      <div className="flex min-h-screen flex-col items-center justify-end gap-3 p-3">
        {result ? (
          <output>{result}</output>
        ) : (
          <OutbackHandoff
            handoff={handoff}
            source="Ridge"
            destination={session}
            hostLabel="Studio"
            deviceName="Studio Mac"
            sessionId={session}
            sessions={sessions}
            openSession={openSession}
            moveDailyWorkHere={() => setResult('Daily Work moved to Harbour on ' + selected?.label + '.')}
            routeLiveHere={() => setResult('Live routed to Harbour on ' + selected?.label + '.')}
          >
            {state === 'held' && (
              <OutbackProgress
                handoff={{
                  ...handoff,
                  cancel: undefined,
                  transfer: {
                    ...waiting,
                    transferId: 'live',
                    mode: 'live',
                    phase: 'held',
                    heldCount: 3,
                    heldBytes: 8192,
                  },
                }}
                source="Ridge"
                destination={session}
              />
            )}
          </OutbackHandoff>
        )}
      </div>
    </div>
  );
}
export const Playground = { render: () => <Fixture state="devices" /> };
export const AuthorizedDeviceSelector = { render: () => <Fixture state="devices" /> };
export const ExplicitMoveControls = { render: () => <Fixture state="move" /> };
export const MutedBrowsingUnblocked = { render: () => <Fixture state="muted" /> };
export const HeldTransferAndLiveBuffer = { render: () => <Fixture state="held" /> };
