import { Button } from '@agimon-ai/po-web-components';
import { composerStore, sessionsStore, usePluginSlotProps } from '@agimon-ai/po-web-dashboard';
import { useStore } from '@tanstack/react-store';
import { useLayoutEffect, useRef, useState } from 'react';

import { advanceHandoff, eligible, type Handoff } from '../_domain/handoff';

function destination(sessionId: string) {
  const entry = sessionsStore.state.byId[sessionId];
  return entry
    ? {
        sessionId,
        name: entry.summary.name || sessionId,
        workspaceId: entry.summary.workspaceId ?? null,
        canInteract: entry.canInteract === true,
        attach: entry.attach,
        dormant: !!entry.summary.dormant,
      }
    : null;
}
export function choices(workspaceId: string) {
  return sessionsStore.state.order.flatMap((id) => {
    const entry = destination(id);
    return entry && eligible(entry, workspaceId) ? [entry] : [];
  });
}
export type Choice = ReturnType<typeof choices>[number];

export function Pending({
  request,
  workspaceId,
  finish,
}: {
  request: Extract<Handoff, { phase: 'pending' | 'refused' }>;
  workspaceId: string | null;
  finish: (state: Handoff) => void;
}) {
  const { targetSessionId: id, requestId } = request;
  const { handoffComposerDraft } = usePluginSlotProps(id);
  const sessions = useStore(sessionsStore, (s) => s);
  const done = useRef(false);
  useLayoutEffect(() => {
    if (done.current) return;
    const draft = () => composerStore.state[id]?.draft ?? '';
    const { activeId, tabOwnerId } = sessionsStore.state;
    const next = advanceHandoff(request, {
      type: 'check',
      requestId,
      now: Date.now(),
      workspaceId,
      destination: destination(id),
      activeId,
      tabOwnerId: tabOwnerId ?? null,
      draft: draft(),
    });
    if (next.phase === 'pending') {
      const timeout = setTimeout(
        () => finish(advanceHandoff(request, { type: 'cancel', requestId })),
        Math.max(0, request.deadline - Date.now()),
      );
      return () => clearTimeout(timeout);
    }
    done.current = true;
    if (next.phase === 'appending') {
      try {
        handoffComposerDraft?.(next.prompt);
      } catch {
        // Reveal can fail after append. Verify the actual draft before offering retry.
      }
      finish(advanceHandoff(next, { type: 'verify', requestId, draft: draft() }));
    } else finish(next);
    return;
  }, [sessions, request, workspaceId, handoffComposerDraft, finish, id, requestId]);
  return (
    <div className="fixed inset-x-3 bottom-3 z-50 mx-auto flex max-w-lg items-center justify-between gap-2 rounded-xl border border-po-border bg-po-panel p-3 text-sm text-po-hi">
      <output>Waiting for the session to own the tab.</output>
      <Button
        className="min-h-11 text-po-hi"
        onClick={() => finish(advanceHandoff(request, { type: 'cancel', requestId }))}
      >
        Cancel
      </Button>
    </div>
  );
}

export function Refusal({
  name,
  prompt,
  retry,
  close,
}: {
  name: string;
  prompt: string;
  retry: (() => void) | undefined;
  close: () => void;
}) {
  const [copy, setCopy] = useState('Copy prompt');
  return (
    <section
      role="alert"
      className="fixed inset-x-3 bottom-3 z-50 mx-auto grid max-w-lg gap-2 rounded-xl border border-po-border bg-po-panel p-4 text-sm text-po-hi"
    >
      <p>Couldn't add the draft. Open {name} and try again.</p>
      <p className="select-text">{prompt}</p>
      <div className="flex flex-wrap gap-2">
        <Button
          className="min-h-11 text-po-hi"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(prompt);
              setCopy('Copied');
            } catch {
              setCopy('Select the prompt to copy');
            }
          }}
        >
          {copy}
        </Button>
        <Button className="min-h-11 text-po-hi" disabled={!retry} onClick={retry}>
          Retry
        </Button>
        <Button className="min-h-11 text-po-hi" onClick={close}>
          Dismiss
        </Button>
      </div>
    </section>
  );
}
