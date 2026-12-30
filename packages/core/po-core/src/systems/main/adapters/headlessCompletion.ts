import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { Effect } from 'effect';

import type { PoHeadlessSession } from '../../../exports/headless';
import { runPoBoundaryPromise } from '../../../schemas/effectBoundary';
import { generationContext } from '../../../server/generationGate';
import { CompletionOutboxDoc } from '../../../services/durableQueue/docs';
import type { AgentMessage } from '../../../types/server/directHarnessRuntime';
import type { SessionServices } from './headlessSessionServices';
import type { HeadlessSessionState } from './headlessSessionState';

type Completion = { id: string; lane: HeadlessSessionState['runtime']['lane']['id']; message: AgentMessage };

/** Transfer only validated custom messages, never a callback, tool, prompt or sender's borrows. */
export function completionSender(
  shared: HeadlessSessionState,
  services: SessionServices,
  assertReady: () => void,
  submit: (message: AgentMessage, id: string) => Promise<void>,
): NonNullable<PoHeadlessSession['bindCompletion']> {
  const {
    runtime,
    admissionLifecycle: { signal },
  } = shared;
  const active = new Map<string, Promise<void>>();
  const update = (item: Completion, acknowledge: boolean) =>
    runtime.harness.commit(async (tx) => {
      const doc = await tx.doc(CompletionOutboxDoc);
      const items = JSON.parse(doc.json) as Completion[];
      const existing = items.find((entry) => entry.id === item.id);
      if (item.lane !== runtime.lane.id || (existing && existing.lane !== item.lane))
        throw new Error('Completion belongs to a different conversation.');
      // A crash can occur between durable admission and removing the outbox entry.
      if (acknowledge || (await tx.submissionByRequest(runtime.lane.id, item.id))) {
        if (existing) doc.json = JSON.stringify(items.filter((entry) => entry.id !== item.id));
        return undefined;
      }
      if (!existing) doc.json = JSON.stringify([...items, item]);
      return existing ?? item;
    }, BACKGROUND_CONTEXT);

  const send = (item: Completion) => {
    const pending = active.get(item.id);
    if (pending) return pending;
    const work = generationContext
      .run(undefined, async () => {
        signal.throwIfAborted();
        const staged = await update(item, false);
        if (!staged) return;
        for (let attempt = 0; ; attempt++) {
          try {
            await services.settleHost();
            signal.throwIfAborted();
            assertReady();
            if (runtime.lane.id !== staged.lane) throw new Error('Completion conversation changed.');
            await submit(staged.message, staged.id);
            break;
          } catch (error) {
            if (attempt >= 2 || signal.aborted || !shared.canAdmit()) throw error;
            await runPoBoundaryPromise(Effect.sleep(100 * (attempt + 1)));
            // A lost receipt is not permission to submit the same message again.
            if (!(await update(staged, false))) return;
          }
        }
        await update(staged, true);
      })
      .finally(() => active.delete(item.id));
    active.set(item.id, work);
    return work;
  };
  // Ready fires after startup and recovery. A replaced producer need not still exist.
  shared.admissionListeners.add(() => {
    void generationContext
      .run(undefined, async () => {
        const doc = await runtime.harness.snapshot(CompletionOutboxDoc, BACKGROUND_CONTEXT);
        for (const item of JSON.parse(doc?.json ?? '[]') as Completion[]) {
          if (signal.aborted) return;
          if (item.lane !== runtime.lane.id) continue;
          await send(item).catch((error) => shared.reportFailure('Completion pending: ' + item.id, error));
        }
      })
      .catch((error) => shared.reportFailure('Completion recovery failed', error));
  });
  return () => {
    const caller = generationContext.current();
    if (caller?.kind === 'request' && !caller.scope.active)
      throw new Error('The submitting request is no longer active.');
    signal.throwIfAborted();
    const lane = runtime.lane.id;
    return async (message, id) => {
      if (typeof id !== 'string' || !id.trim()) throw new TypeError('A completion requires a stable request ID.');
      await send({ id, lane, message: services.informationalMessage(message) });
    };
  };
}
