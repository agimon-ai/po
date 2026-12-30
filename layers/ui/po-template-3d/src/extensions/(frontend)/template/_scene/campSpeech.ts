import { waitWithAbortSignal } from '@agimon-ai/po-core/web';
import { invokeServerMethod } from '@agimon-ai/po-web-dashboard';

/** The session RPC has no per-call cancellation. Stop waiting and discard late audio on selection changes. */
export async function requestCampSpeech(
  sessionId: string,
  phrase: number | 'working',
  signal: AbortSignal,
): Promise<Blob | null> {
  if (signal.aborted || !sessionId || (phrase !== 'working' && (!Number.isInteger(phrase) || phrase < 0 || phrase > 4)))
    return null;
  const stop = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
  try {
    const result = await waitWithAbortSignal(
      invokeServerMethod({
        mount: { scope: 'session', sessionId },
        service: 'voice',
        method: phrase === 'working' ? 'workCue' : 'greeting',
        input: phrase === 'working' ? { cue: phrase } : { phrase },
      }),
      stop,
    );
    if (stop.aborted || !result || typeof result !== 'object' || !('wav' in result)) return null;
    const { wav } = result;
    if (typeof wav !== 'string' || !wav || wav.length > 256_000) return null;
    const bytes = Uint8Array.from(atob(wav), (character) => character.charCodeAt(0));
    return new Blob([bytes], { type: 'audio/wav' });
  } catch {
    // Voice is optional, including on hosts without these methods.
    return null;
  }
}
