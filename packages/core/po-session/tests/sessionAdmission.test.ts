import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { awaitSessionAdmission } from '../src/services/sessionAdmission';

function waitingSession() {
  const controller = new AbortController();
  const listeners = new Set<() => void>();
  const removed = vi.spyOn(controller.signal, 'removeEventListener');
  const session = {
    admissionSignal: controller.signal,
    onAdmissionReady(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return { controller, listeners, removed, session };
}

describe('awaitSessionAdmission', () => {
  it('waits for recovery and removes both observers', async () => {
    const { session, listeners, removed } = waitingSession();
    const result = Effect.runPromise(awaitSessionAdmission(session));
    expect(listeners.size).toBe(1);
    listeners.forEach((notify) => notify());
    await result;
    expect(listeners.size).toBe(0);
    expect(removed).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('unsubscribes on interruption without waiting for recovery', async () => {
    const { session, listeners, removed } = waitingSession();
    const caller = new AbortController();
    const result = Effect.runPromise(awaitSessionAdmission(session), { signal: caller.signal });
    expect(listeners.size).toBe(1);
    caller.abort();
    await expect(result).rejects.toThrow();
    expect(listeners.size).toBe(0);
    expect(removed).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('fails pending and future waits on disposal', async () => {
    const { controller, session, listeners, removed } = waitingSession();
    const wait = awaitSessionAdmission(session);
    const result = Effect.runPromise(wait);
    controller.abort();
    await expect(result).rejects.toThrow(/disposed/);
    await expect(Effect.runPromise(wait)).rejects.toThrow(/disposed/);
    expect(listeners.size).toBe(0);
    expect(removed).toHaveBeenCalledTimes(1);
  });

  it('does not block ready or legacy sessions', async () => {
    await Effect.runPromise(awaitSessionAdmission({ admissionReady: true }));
    await Effect.runPromise(awaitSessionAdmission({}));
    await expect(Effect.runPromise(awaitSessionAdmission({ admissionReady: false }))).rejects.toThrow(/unavailable/);
  });
});
