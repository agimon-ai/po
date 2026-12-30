import { AudioLinesIcon, Button, RadioGroup, RadioGroupCard, StatusDisclosure } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { ShellTheme } from '../_views/StudioShell.fixture';

const receipts = {
  waiting: [
    'Waiting for current tool',
    'Your request was received. It will take effect after the file search finishes.',
  ],
  queued: ['Queued', 'Your request will run after the current turn.'],
  transfer: ['Transfer pending', 'Daily Work will move to Harbour after the final spoken reply.'],
  approval: ['Approval needed', 'Review the proposed file changes before the assistant can apply them.'],
};

function DockReceipt({ state, dark }: { state: keyof typeof receipts; dark?: boolean }) {
  const [label, detail] = receipts[state];
  return (
    <ShellTheme dark={dark}>
      <div className="flex min-h-screen flex-col items-center justify-end gap-2 p-3">
        <StatusDisclosure
          icon={<AudioLinesIcon aria-hidden className="size-6" />}
          label="Voice details"
          context="Daily Work"
          status={label}
          detail={detail}
        />
      </div>
    </ShellTheme>
  );
}

export const meta = { title: 'Studio/StudioDock', component: DockReceipt, tags: ['style-system', 'mockup'] };
export default meta;
export const Playground = { render: () => <DockReceipt state="waiting" /> };
export const WaitingForCurrentTool = { render: () => <DockReceipt state="waiting" /> };
export const WaitingForCurrentToolDark = { render: () => <DockReceipt state="waiting" dark /> };
export const Queued = { render: () => <DockReceipt state="queued" /> };
export const TransferPending = { render: () => <DockReceipt state="transfer" /> };
export const ApprovalNeeded = { render: () => <DockReceipt state="approval" /> };

const devices = [
  { id: 'studio-mac', label: 'Studio Mac', status: 'This device' },
  { id: 'personal-phone', label: 'My iPhone', status: 'Online' },
];

type DockState = 'devices' | 'muted' | 'held' | 'move';

function DockHandoff({ state }: { state: DockState }) {
  const [session, setSession] = useState('Harbour');
  const [targetDeviceId, setTargetDeviceId] = useState(devices[1].id);
  const [result, setResult] = useState('');
  const target = devices.find((device) => device.id === targetDeviceId);
  const muted = state === 'muted';
  const waiting = state === 'held';
  return (
    <ShellTheme>
      <div className="flex min-h-screen flex-col items-center justify-end gap-3 p-3">
        <section
          aria-label="Voice handoff"
          className="flex w-full max-w-sm flex-col gap-3 rounded-2xl border border-po-border bg-po-panel p-4"
        >
          <h2 className="flex items-center gap-2 text-base font-semibold">
            <AudioLinesIcon aria-hidden className="size-5 text-po-green" />
            {muted ? 'Daily Work muted in Ridge' : waiting ? 'Moving from Ridge to Harbour' : 'Move voice to Harbour'}
          </h2>
          {muted ? (
            <p>Viewing {session}. Switching sessions keeps voice in Ridge on Studio Mac.</p>
          ) : waiting ? (
            <>
              <div className="flex flex-col gap-1">
                <h3 className="font-semibold">Daily Work{result ? '' : ' · Waiting for the final reply'}</h3>
                {result ? (
                  <output>{result}</output>
                ) : (
                  <>
                    <p>
                      12 seconds left. If the reply isn’t ready, voice stays in Ridge. Moving now skips the reply but
                      keeps tools running.
                    </p>
                    <div className="mt-2 flex justify-end gap-2">
                      <Button
                        className="min-h-11"
                        onClick={() => setResult('Move canceled. Daily Work stayed in Ridge.')}
                      >
                        Cancel
                      </Button>
                      <Button
                        className="min-h-11"
                        variant="primary"
                        onClick={() => setResult('Daily Work moved to Harbour. Tools are still running in Ridge.')}
                      >
                        Move now
                      </Button>
                    </div>
                  </>
                )}
              </div>
              <div className="flex flex-col gap-1 border-t border-po-border pt-3">
                <h3 className="font-semibold">Live · 3 of 16 requests held</h3>
                <p>8 of 64 KiB used. Requests resume in Harbour when connected, or in Ridge if the move fails.</p>
              </div>
            </>
          ) : result ? (
            <output>{result}</output>
          ) : (
            <>
              <p>Voice is in Ridge on Studio Mac.</p>
              {state === 'devices' && (
                <>
                  <h3 className="font-semibold">Authorized devices · Studio host</h3>
                  <p className="text-po-dim">Host online · Daily Work and Live available</p>
                  <RadioGroup aria-label="Authorized devices" value={targetDeviceId} onValueChange={setTargetDeviceId}>
                    {devices.map((device) => (
                      <RadioGroupCard
                        key={device.id}
                        value={device.id}
                        className="flex min-h-11 items-center justify-between gap-2 px-3"
                      >
                        <span className="font-medium">{device.label}</span>
                        <span>{device.id === targetDeviceId ? 'Selected' : device.status}</span>
                      </RadioGroupCard>
                    ))}
                  </RadioGroup>
                </>
              )}
              <div className="flex flex-col gap-2">
                <Button
                  className="min-h-11"
                  variant="primary"
                  onClick={() => setResult('Daily Work moved to Harbour on ' + target?.label + '.')}
                >
                  Move Daily Work to {target?.label}
                </Button>
                <Button
                  className="min-h-11"
                  onClick={() => setResult('Live routed to Harbour on ' + target?.label + '.')}
                >
                  Route Live to {target?.label}
                </Button>
              </div>
            </>
          )}
        </section>
        {muted && (
          <nav aria-label="Browse sessions" className="flex gap-2">
            {['Ridge', 'Harbour', 'Grove'].map((name) => (
              <Button
                key={name}
                className="min-h-11"
                aria-current={session === name ? 'page' : undefined}
                variant={session === name ? 'primary' : 'outline'}
                onClick={() => setSession(name)}
              >
                {name}
              </Button>
            ))}
          </nav>
        )}
      </div>
    </ShellTheme>
  );
}

export const AuthorizedDeviceSelector = { render: () => <DockHandoff state="devices" /> };
export const MutedBrowsingUnblocked = { render: () => <DockHandoff state="muted" /> };
export const HeldTransferAndLiveBuffer = { render: () => <DockHandoff state="held" /> };
export const ExplicitMoveControls = { render: () => <DockHandoff state="move" /> };
