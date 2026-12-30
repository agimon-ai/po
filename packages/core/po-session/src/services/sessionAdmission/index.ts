import type { PoHeadlessSession } from '@agimon-ai/po-core/headless';
import { Effect } from 'effect';

import { SessionAdmissionError } from '../../dataTypes/sessionErrors';
/** Wait for a retry opportunity, not a reservation. Legacy sessions can try immediately. */
export function awaitSessionAdmission(
  session: Pick<PoHeadlessSession, 'admissionReady' | 'admissionSignal' | 'onAdmissionReady'>,
): Effect.Effect<void, SessionAdmissionError> {
  return Effect.suspend(() => {
    const signal = session.admissionSignal;
    const disposed = () =>
      Effect.fail(new SessionAdmissionError({ message: 'Session disposed while waiting for admission' }));
    if (signal?.aborted) return disposed();
    if (session.admissionReady) return Effect.void;
    if (!session.onAdmissionReady) {
      return session.admissionReady === false
        ? Effect.fail(new SessionAdmissionError({ message: 'Session admission notifications unavailable' }))
        : Effect.void;
    }

    let unsubscribe: (() => void) | undefined;
    let onAbort: (() => void) | undefined;
    let settled = false;
    return Effect.callback<void, SessionAdmissionError>((resume) => {
      const finish = (effect: Effect.Effect<void, SessionAdmissionError>) => {
        if (settled) return;
        settled = true;
        resume(effect);
      };
      onAbort = () => finish(disposed());
      signal?.addEventListener('abort', onAbort, { once: true });
      unsubscribe = session.onAdmissionReady?.(() => finish(Effect.void));
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          settled = true;
          if (onAbort) signal?.removeEventListener('abort', onAbort);
          unsubscribe?.();
        }),
      ),
    );
  });
}
