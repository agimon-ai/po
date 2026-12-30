import { voice } from '../../../../../../generated/client';
import { voiceLiveStart } from './voiceMediaWakeStore';

/** A slower start is dropped, so the microphone never opens long after the person asked. */
const LIVE_START_MAX_AGE_MS = 10_000;

/** Asks the Voice group to start Live when it is this session's voice mode. False leaves the switch to Daily Work. */
export async function requestDefaultLive(sessionId: string): Promise<boolean> {
  const at = Date.now();
  const status = await voice.session(sessionId).status();
  if (!status.ok || status.data.mode !== 'live' || !status.data.media.realtime) return false;
  voiceLiveStart.update(() => ({ sessionId, at }));
  return true;
}

/** Claims a request for this session once. A late one is dropped. */
export function takeLiveStart(sessionId: string): boolean {
  const request = voiceLiveStart.store.state;
  if (request?.sessionId !== sessionId || request.claimed) return false;
  const fresh = Date.now() - request.at <= LIVE_START_MAX_AGE_MS;
  if (fresh) voiceLiveStart.update(() => ({ ...request, claimed: true }));
  else voiceLiveStart.reset();
  return fresh;
}

/** Ends this session's request, once Live is open or the person cancelled. */
export function finishLiveStart(sessionId: string | null): void {
  if (voiceLiveStart.store.state?.sessionId === sessionId) voiceLiveStart.reset();
}
