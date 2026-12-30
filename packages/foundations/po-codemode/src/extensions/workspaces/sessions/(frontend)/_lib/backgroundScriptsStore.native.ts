import { defineSessionStore, type SessionFrameSender } from '@agimon-ai/po-core/native';

import { CODEMODE_BACKGROUND_TYPE, CODEMODE_STOP_COMMAND } from '../../../../../constants/backgroundScripts';
import type { BackgroundScriptsPayload } from '../../../../../types/backgroundScripts';
import {
  type BackgroundScriptsSession,
  EMPTY_BACKGROUND_SCRIPTS,
  nextBackgroundScriptsWakeupAt,
  parseBackgroundScripts,
  reconcileBackgroundScriptsAt,
  reduceBackgroundScripts,
  withStopRequested,
} from './backgroundScriptsFeed';

export const backgroundScripts = defineSessionStore<BackgroundScriptsSession>(EMPTY_BACKGROUND_SCRIPTS);

const wakeupState: { timer: ReturnType<typeof setTimeout> | undefined } = { timer: undefined };

/** Schedules one wakeup timer across all sessions for recent-script expiry and stop-ack timeouts. */
export function scheduleBackgroundScriptsWakeup(): void {
  clearTimeout(wakeupState.timer);
  wakeupState.timer = undefined;
  let earliest = Infinity;
  for (const session of Object.values(backgroundScripts.store.state)) {
    if (!session) continue;
    const at = nextBackgroundScriptsWakeupAt(session);
    if (at !== undefined) earliest = Math.min(earliest, at);
  }
  if (!Number.isFinite(earliest)) return;
  const delay = Math.max(0, Math.min(earliest - Date.now(), 2_147_483_647));
  wakeupState.timer = setTimeout(() => {
    wakeupState.timer = undefined;
    const now = Date.now();
    for (const [sessionId, session] of Object.entries(backgroundScripts.store.state)) {
      if (!session) continue;
      const next = reconcileBackgroundScriptsAt(session, now);
      if (next !== session) backgroundScripts.update(sessionId, () => next);
    }
    scheduleBackgroundScriptsWakeup();
  }, delay);
}

backgroundScripts.store.subscribe(() => {
  scheduleBackgroundScriptsWakeup();
});

/** Asks the session to stop one script; the request holds until acknowledged or timed out on upgraded hosts. */
export function requestScriptStop(send: SessionFrameSender, sessionId: string, id: string): void {
  const current = backgroundScripts.select(backgroundScripts.store.state, sessionId);
  const running = current.scripts.find((script) => script.id === id && script.status === 'running');
  if (running?.stopping === true || current.stopRequested.includes(id)) return;
  backgroundScripts.update(sessionId, (session) => withStopRequested(session, id));
  send(sessionId, { type: 'prompt', message: `/${CODEMODE_STOP_COMMAND} ${id}` });
}

/** The session's background-script channel: 'codemode_background' payloads into the store. */
export const backgroundScriptsChannel = backgroundScripts.channel<BackgroundScriptsPayload>({
  channel: CODEMODE_BACKGROUND_TYPE,
  parse: parseBackgroundScripts,
  reduce: (current, payload) => reduceBackgroundScripts(current, payload),
});
