import type { SessionRef } from '@agimon-ai/po-core/sessionProtocol';
import { Button } from '@agimon-ai/po-web-components';
import { bindSessionProtocol, sessionStoreFor } from '@agimon-ai/po-web-dashboard';
import { seedStorySession, STORY_SESSION_ID } from '@agimon-ai/po-web-dashboard/testing';
import { DialogOverlay, SessionTranscriptView } from '@agimon-ai/po-web-dashboard/views';
import { useEffect, useState } from 'react';

import { attentionTotals, classifyAttention } from '../_domain/attention';
import { DeskStoryFrame, transcripts, watchFixtureTranscript } from './deskStory.fixture';

const meta = { title: 'Studio/StationMonitor', tags: ['style-system', 'mockup'] };
export default meta;

const question = {
  id: 'caption',
  method: 'confirm',
  title: 'Use the new trail names?',
  message: 'The map and guide will use the same names.',
  options: [],
  placeholder: '',
  prefill: '',
} as const;
function Attention() {
  const [pending, setPending] = useState(true);
  const [selected, setSelected] = useState('');
  useEffect(() => {
    // Only the focused dialog responds locally. Background peeks have no command channel.
    const responder = { extensionUiResponse: () => setPending(false) };
    return bindSessionProtocol(STORY_SESSION_ID, responder as unknown as SessionRef, () => {});
  }, []);
  const rows = ['Po', 'Moth', 'Kira', 'Tuck', 'Vex', 'Bram'].map((name) => ({
    name,
    card: classifyAttention({
      sessionId: name,
      activeId: 'Po',
      canInteract: true,
      attach: name === 'Bram' ? 'offline' : 'attached',
      summary: {
        phase: 'idle',
        pendingApprovalCount: name === 'Moth' ? 2 : Number(name === 'Bram'),
        awaitingInput: name === 'Tuck',
        activity: name === 'Vex' ? { attention: true, tone: 'failed' } : undefined,
      },
      contributedCounts: new Map([
        ['approval', Number(['Moth', 'Kira', 'Vex'].includes(name))],
        ['feedback', Number(name === 'Po')],
      ]),
      dialog: name === 'Po' && pending ? question : null,
    }),
  }));
  const totals = attentionTotals(rows.map(({ card }) => card));
  return (
    <section className="rounded-xl border border-po-border bg-po-bg p-4">
      <h2 className="flex flex-wrap gap-4 font-semibold">
        <span className="text-po-magenta">{totals.waiting} need attention</span>
        <span className="text-po-red">{totals.failed} failed</span>
        <span>{totals.offline} offline</span>
      </h2>
      {rows.map(({ name, card }) => (
        <div key={name} className="flex min-h-12 flex-wrap items-center gap-2 border-b border-po-border-soft py-1">
          <strong className="mr-auto text-po-hi">{name}</strong>
          {card.failed && <span className="text-po-red">Export failed</span>}
          {card.offline && <span className="text-po-dim">Offline (cached)</span>}
          {[...card.groups].map(([group, count]) => (
            <Button
              key={group}
              variant="ghost"
              className="text-po-magenta"
              onClick={() => setSelected(name + ' · ' + group)}
            >
              {count} {group}
              {count > 1 ? 's' : ''}
              {card.offline ? ' (cached)' : ''}
            </Button>
          ))}
          {card.focusedDialog && (
            <Button
              variant="outline"
              onClick={() =>
                sessionStoreFor(STORY_SESSION_ID).setState((state) => ({
                  ...state,
                  dialog: { ...question, options: [] },
                }))
              }
            >
              Answer question
            </Button>
          )}
          {card.residualWaitingCount > 0 && (
            <Button variant="outline" onClick={() => setSelected(name + ' · Waiting for input')}>
              Waiting for input
            </Button>
          )}
        </div>
      ))}
      {selected && (
        <aside className="mt-2 flex items-center justify-between rounded-lg bg-po-rail p-3">
          <span>Activity · {selected}</span>
          <Button variant="ghost" onClick={() => setSelected('')}>
            Close
          </Button>
        </aside>
      )}
      <DialogOverlay />
    </section>
  );
}

function Monitor({ replace, mixed, remote }: { replace?: boolean; mixed?: boolean; remote?: boolean }) {
  const [pins, setPins] = useState(['Kira', 'Tuck']);
  const [candidate, setCandidate] = useState(replace ? 'Moth' : '');
  const [connecting, setConnecting] = useState(false);
  return (
    <main className="mx-auto flex max-w-5xl flex-col gap-4 p-4 md:p-6">
      <header className="flex flex-wrap items-center gap-3">
        <h1 className="mr-auto text-xl font-semibold text-po-hi">Station monitor</h1>
        {!remote && (
          <>
            <span className="text-sm text-po-dim">Read-only · {pins.length} of 2</span>
            {Object.keys(transcripts)
              .filter((id) => !pins.includes(id))
              .map((id) => (
                <Button
                  key={id}
                  variant="outline"
                  onClick={() => (pins.length === 2 ? setCandidate(id) : setPins([...pins, id]))}
                >
                  Pin {id}
                </Button>
              ))}
          </>
        )}
      </header>
      {candidate && (
        <section className="flex flex-wrap items-center gap-2 rounded-xl border border-po-border bg-po-panel p-3">
          <h2 className="mr-auto">Make room for {candidate}?</h2>
          {pins.map((id) => (
            <Button
              key={id}
              variant="outline"
              onClick={() => {
                setPins(pins.map((pin) => (pin === id ? candidate : pin)));
                setCandidate('');
              }}
            >
              Replace {id}
            </Button>
          ))}
          <Button variant="ghost" onClick={() => setCandidate('')}>
            Cancel
          </Button>
        </section>
      )}
      {!remote && (
        <div className="grid gap-3 md:grid-cols-2">
          {pins.map((id) => (
            <section
              key={id}
              className="flex h-64 min-w-0 flex-col overflow-hidden rounded-xl border border-po-border bg-po-bg"
            >
              <header className="flex items-center gap-2 border-b border-po-border-soft px-4 py-2">
                <h2 className="mr-auto font-semibold text-po-hi">{id}</h2>
                <Button
                  variant="ghost"
                  aria-label={'Unpin ' + id}
                  onClick={() => {
                    setCandidate('');
                    setPins(pins.filter((pin) => pin !== id));
                  }}
                >
                  Unpin
                </Button>
              </header>
              <div className="relative flex min-h-0 flex-1 flex-col">
                <SessionTranscriptView sessionId={id} options={{ compact: true }} watch={watchFixtureTranscript} />
              </div>
            </section>
          ))}
        </div>
      )}
      {mixed && <Attention />}
      {remote && (
        <section className="flex flex-wrap items-center gap-3 rounded-xl border border-po-border bg-po-bg p-4">
          <div className="mr-auto">
            <h2 className="font-semibold text-po-hi">Kira · Remote studio</h2>
            <p className="text-sm text-po-dim">Checking the phone layout · Summary only</p>
          </div>
          <Button variant="outline" onClick={() => setConnecting(!connecting)}>
            {connecting ? 'Cancel' : 'Open to connect'}
          </Button>
          {connecting && <output className="w-full">Connecting to Remote studio…</output>}
        </section>
      )}
    </main>
  );
}
function preview(options: Parameters<typeof Monitor>[0] = {}, dark = false) {
  seedStorySession();
  return (
    <DeskStoryFrame dark={dark}>
      <Monitor {...options} />
    </DeskStoryFrame>
  );
}
export const Playground = { render: () => preview({ mixed: true }) };
export const ReadOnlyTwoPeeks = { render: () => preview() };
export const ThirdPinReplacePrompt = { render: () => preview({ replace: true }) };
export const MixedAttentionAndFailure = { render: () => preview({ mixed: true }) };
export const RemoteSummaryOnly = { render: () => preview({ remote: true }) };
export const PlaygroundDark = { render: () => preview({ mixed: true }, true) };
export const ReadOnlyTwoPeeksDark = { render: () => preview({}, true) };
export const ThirdPinReplacePromptDark = { render: () => preview({ replace: true }, true) };
export const MixedAttentionAndFailureDark = { render: () => preview({ mixed: true }, true) };
export const RemoteSummaryOnlyDark = { render: () => preview({ remote: true }, true) };
