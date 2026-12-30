import { sessionsStore, splitHostId } from '@agimon-ai/po-web-dashboard';
import { applySessionFrame } from '@agimon-ai/po-web-dashboard';

import { observeProtocolOwnership, startProtocolRuntime, type TranscriptHandoff } from './protocolRuntime';
import { scheduleTail } from './tailScheduler';
import { attachTranscriptHistory } from './transcriptHistory';

/**
 * Keeps another session's transcript store filled while a plugin panel shows it.
 *
 * The page's own protocol runtime follows one session, the focused one, and a
 * hub subscription carries only plugin channels. A child session drawn inside
 * its parent's panel therefore gets a runtime of its own. Local history stays
 * on HTTP while a second connection streams updates when the agent is live.
 * The focused session needs nothing, since the page already follows it.
 */
export function watchSessionTranscript(sessionId: string): () => void {
  if (sessionsStore.state.activeId === sessionId) return () => {};
  const watcher = followTranscript(sessionId, 'interactive');
  return () => watcher.dispose();
}

const transcriptFrames = new Set([
  'message_start',
  'message_update',
  'message_end',
  'entry_appended',
  'tool_execution_start',
  'tool_execution_update',
  'tool_execution_end',
  'agent_settled',
]);

const peeks = new Map<string, { readers: number; dispose(): void }>();

function followTranscript(sessionId: string, mode: 'interactive' | 'readOnly') {
  const applyFrame = (target: string, frame: Record<string, unknown>, replay: boolean): void => {
    if (mode === 'interactive' || transcriptFrames.has(String(frame.type)))
      applySessionFrame(target, frame, { replay, scheduleTail });
  };

  const handoff: TranscriptHandoff = { sessionId };
  let busy = false;
  let current: 'saved' | 'offline' | 'live' | undefined;
  let stop: (() => void) | undefined;
  const dispose = () => {
    stop?.();
    stop = undefined;
    handoff.detach?.();
    handoff.detach = undefined;
    handoff.transcript?.dispose();
    handoff.transcript = undefined;
  };
  const sync = () => {
    const { activeId, byId } = sessionsStore.state;
    const meta = byId[sessionId];
    const next =
      busy || activeId === sessionId || !meta || meta.attach === 'refused'
        ? undefined
        : !meta.summary.dormant
          ? 'live'
          : meta.attach === 'offline'
            ? 'offline'
            : 'saved';
    if (next === current) return;
    current = next;
    if (!next) return dispose();
    stop?.();
    stop = undefined;
    if (next === 'offline' || splitHostId(sessionId)) {
      handoff.detach?.();
      handoff.detach = undefined;
    }
    if (next === 'saved') handoff.detach ??= attachTranscriptHistory(handoff, applyFrame);
    if (next === 'live') {
      const runtime = startProtocolRuntime(window.location, applyFrame, undefined, undefined, mode);
      runtime.focus(sessionId, handoff);
      stop = () => {
        runtime.focus(null, handoff);
        runtime.stop();
      };
    }
  };
  const unsubscribe =
    mode === 'readOnly'
      ? observeProtocolOwnership(sessionId, (owned) => {
          busy = owned;
          sync();
        })
      : undefined;
  sync();
  const subscription = sessionsStore.subscribe(sync);
  return {
    readers: 0,
    dispose() {
      subscription.unsubscribe();
      unsubscribe?.();
      dispose();
    },
  };
}

/** Shared across views. A pinned session yields to the focused binding in both directions. */
export function watchLocalTranscriptReadOnly(sessionId: string): () => void {
  if (splitHostId(sessionId) || !sessionsStore.state.byId[sessionId]) return () => undefined;
  let peek = peeks.get(sessionId);
  if (!peek) {
    if (peeks.size >= 2) return () => undefined;
    peek = followTranscript(sessionId, 'readOnly');
    peeks.set(sessionId, peek);
  }
  peek.readers++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--peek.readers === 0) {
      peeks.delete(sessionId);
      peek.dispose();
    }
  };
}
