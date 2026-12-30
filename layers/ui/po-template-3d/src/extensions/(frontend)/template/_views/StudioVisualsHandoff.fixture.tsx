import { Button } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { advanceHandoff, eligible, type Handoff } from '../_domain/handoff';

const design = { workspaceId: 'atlas', sessionId: 'design', name: 'Design', canInteract: true, attach: 'attached' };
export const destinations = [
  design,
  { ...design, sessionId: 'sketch', name: 'Sketchbook' },
  { ...design, sessionId: 'archive', name: 'Archive', dormant: true },
  { ...design, sessionId: 'offline', name: 'Offline', attach: 'detached' },
  { ...design, sessionId: 'notes', name: 'Notes', workspaceId: 'other' },
  { ...design, sessionId: 'reader', name: 'Review', canInteract: false },
].filter((session) => eligible(session, 'atlas'));

function open(destination: typeof design, prompt: string, previous: Handoff, requestId: string) {
  return advanceHandoff(previous, { type: 'start', workspaceId: 'atlas', destination, prompt, requestId, now: 0 });
}

export function HandoffFixture({
  prompt,
  initial,
  onReturn,
}: {
  prompt: string;
  initial: 'idle' | 'pending' | 'timeout';
  onReturn: (id: string) => void;
}) {
  const [destination, setDestination] = useState(design);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draft = drafts[destination.sessionId] ?? 'Keep the warm lighting.';
  const [handoff, setHandoff] = useState<Handoff>(() => {
    if (initial === 'idle') return { phase: 'idle' };
    const pending = open(design, prompt, { phase: 'idle' }, 'first');
    return initial === 'pending' ? pending : check(pending, 4000, null);
  });
  const [copy, setCopy] = useState('Copy prompt');
  function check(state: Handoff, now: number, tabOwnerId: string | null) {
    if (state.phase !== 'pending') return state;
    return advanceHandoff(state, {
      type: 'check',
      requestId: state.requestId,
      workspaceId: 'atlas',
      destination,
      activeId: destination.sessionId,
      tabOwnerId,
      draft,
      now,
    });
  }
  function start() {
    setCopy('Copy prompt');
    setHandoff((previous) =>
      open(
        destination,
        previous.phase === 'refused' ? previous.prompt : prompt,
        previous,
        previous.phase === 'idle' ? 'open' : previous.requestId + '-retry',
      ),
    );
  }
  function finish() {
    const next = check(handoff, 300, destination.sessionId);
    if (next.phase !== 'appending') {
      setHandoff(next);
      return;
    }
    const appended = next.before + ' ' + next.prompt.trim();
    setDrafts({ ...drafts, [destination.sessionId]: appended });
    setHandoff(advanceHandoff(next, { type: 'verify', requestId: next.requestId, draft: appended }));
  }
  const inserted = handoff.phase === 'idle' && handoff.lastRequestId;
  return (
    <section className="grid min-w-0 content-start gap-3">
      <h2 className="text-lg font-semibold">1. Prepare a draft</h2>
      <p>{handoff.phase === 'idle' ? prompt : handoff.prompt}</p>
      {handoff.phase === 'idle' && !inserted && (
        <>
          <label className="grid gap-1">
            Destination session
            <select
              className="min-h-11 rounded-md border border-po-border bg-po-panel px-2"
              value={destination.sessionId}
              onChange={(event) =>
                setDestination(destinations.find((session) => session.sessionId === event.target.value)!)
              }
            >
              {destinations.map((session) => (
                <option key={session.sessionId} value={session.sessionId}>
                  {session.name}
                </option>
              ))}
            </select>
          </label>
          <Button className="min-h-11 text-po-hi" onClick={start}>
            Open {destination.name} &amp; insert draft
          </Button>
          <p>Review and send it yourself. Promote the PNG in the conversation, then return here.</p>
        </>
      )}
      {(handoff.phase === 'pending' || inserted) && (
        <>
          <p className="font-mono text-sm">/session/{destination.sessionId}</p>
          <div className="rounded-md bg-po-deep p-3">
            <strong>Unsent draft</strong>
            <p>{draft}</p>
          </div>
        </>
      )}
      {handoff.phase === 'pending' && (
        <>
          <output>Waiting for {destination.name} to own the tab.</output>
          <div className="flex flex-wrap gap-2">
            <Button className="min-h-11 text-po-hi" onClick={finish}>
              Confirm tab owner
            </Button>
            <Button className="min-h-11 text-po-hi" onClick={() => setHandoff(check(handoff, 4000, 'other'))}>
              Simulate 4s timeout
            </Button>
          </div>
        </>
      )}
      {inserted && (
        <Button
          className="min-h-11 text-po-hi"
          onClick={() => {
            onReturn(destination.sessionId);
            setHandoff({ phase: 'idle' });
          }}
        >
          Back to studio
        </Button>
      )}
      {handoff.phase === 'refused' && (
        <>
          <p role="alert">Couldn't add the draft. Open {destination.name} and try again.</p>
          <div className="flex flex-wrap gap-2">
            <Button
              className="min-h-11 text-po-hi"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(handoff.prompt);
                  setCopy('Copied');
                } catch {
                  setCopy('Select the prompt to copy');
                }
              }}
            >
              {copy}
            </Button>
            <Button className="min-h-11 text-po-hi" onClick={start}>
              Retry
            </Button>
          </div>
        </>
      )}
    </section>
  );
}
