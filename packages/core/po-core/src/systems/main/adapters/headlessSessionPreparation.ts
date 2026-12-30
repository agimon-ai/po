import { PO_PROMPT_ADMISSION_CONTRACT } from '../../../schemas/promptAdmission';
import { observe } from '../../../services/serverTelemetry';
import type { HeadlessSessionState } from './headlessSessionState';

type Phase = 'preparing' | 'ready' | 'failed' | 'superseded' | 'disposed';

/** A host owns exactly one activation. Waiters can leave independently and never own activation. */
export function createSessionPreparation(shared: HeadlessSessionState) {
  const started = performance.now();
  const generation: symbol = Symbol('session activation');
  const waiters = new Set<() => void>();
  const opening = new Set<Promise<void>>();
  let phase: Phase = 'preparing';
  let failure: unknown;
  let revision = 0;
  const startup = shared.options.startupSignal;
  const supersede = () => finish('superseded', startup?.reason);
  function finish(next: Exclude<Phase, 'preparing'>, cause?: unknown) {
    if (phase !== 'preparing' && phase !== 'ready') return;
    phase = next;
    failure = cause;
    startup?.removeEventListener('abort', supersede);
    for (const wake of waiters) wake();
    waiters.clear();
  }
  if (startup?.aborted) supersede();
  else startup?.addEventListener('abort', supersede, { once: true });

  function assertReady() {
    if (phase !== 'ready' || shared.disposed || shared.runtime.storageQuarantined)
      throw new Error('Headless capability preparation is not ready.', { cause: failure });
  }
  async function awaitContextReady(signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (phase === 'preparing') {
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener('abort', cancel);
          resolve();
        };
        const cancel = () => {
          waiters.delete(wake);
          reject(signal?.reason);
        };
        waiters.add(wake);
        signal?.addEventListener('abort', cancel, { once: true });
      });
    }
    signal?.throwIfAborted();
    assertReady();
  }
  const settings = () => JSON.stringify(shared.runtime.settingsSwitch?.revisions?.() ?? {});
  const admission = () => shared.mcpServiceRoot?.resolve(PO_PROMPT_ADMISSION_CONTRACT);
  function capture() {
    assertReady();
    const host = shared.headlessHost;
    if (!host?.status.ready) throw new Error('Headless capability preparation is not ready.');
    return Object.freeze({
      generation,
      compositionRevision: host.promptCompositionRevision,
      preparedContextRevision: revision,
      selectedModel: shared.currentModel && JSON.stringify([shared.currentModel.provider, shared.currentModel.id]),
      settings: settings(),
      activeTools: shared.surfaceRevision,
      admissionBindings: admission(),
    });
  }
  const assertCurrent = (expected?: ReturnType<typeof capture>) => {
    assertReady();
    if (shared.promptPreparationFailed)
      throw new Error('Headless capability preparation failed.', { cause: shared.promptPreparationError });
    if (!expected) return;
    const current = capture();
    if (
      current.generation !== expected.generation ||
      current.compositionRevision !== expected.compositionRevision ||
      current.preparedContextRevision !== expected.preparedContextRevision ||
      current.selectedModel !== expected.selectedModel ||
      current.settings !== expected.settings ||
      current.activeTools !== expected.activeTools ||
      current.admissionBindings !== expected.admissionBindings
    )
      throw new Error('Selection changed while preparing the system prompt');
  };
  let sent = false;
  const onSend = () => {
    if (sent) return;
    sent = true;
    observe(
      Promise.resolve().then(() =>
        shared.options.telemetry?.recordEvent?.('po_server.session_wake', {
          phase: 'first_dispatch',
          duration_ms: performance.now() - started,
          session_id: shared.options.sessionId,
        }),
      ),
    );
  };
  const bindDispatch = () => {
    const snapshot = capture();
    const verify = () => assertCurrent(snapshot);
    return {
      verify,
      async authorize() {
        verify();
        const identity = shared.options.workflowContext?.identity;
        if (identity !== undefined) {
          if (!snapshot.admissionBindings) throw new Error('Required model admission is unavailable.');
          await snapshot.admissionBindings.assertReady(identity);
          verify();
        }
      },
      onSend,
    };
  };
  return {
    bindDispatch,
    track(settlement: Promise<void>) {
      opening.add(settlement);
      const forget = () => opening.delete(settlement);
      void settlement.then(forget, forget);
    },
    async drainFailedOpening() {
      if (phase !== 'ready') await Promise.allSettled(opening);
    },
    get phase() {
      return phase;
    },
    awaitContextReady,
    assertReady,
    assertCurrent,
    capture,
    rendered() {
      revision++;
      return capture();
    },
    publish() {
      if (phase !== 'preparing') throw new Error('Session activation is no longer current.', { cause: failure });
      if (shared.disposed || shared.runtime.storageQuarantined) throw new Error('Session activation unavailable.');
      finish('ready');
    },
    fail: (cause: unknown) => finish('failed', cause),
    dispose: () => finish('disposed'),
  };
}
