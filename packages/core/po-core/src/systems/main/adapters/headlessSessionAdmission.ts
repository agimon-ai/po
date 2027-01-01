import { CODEX_PROVIDER_ID } from '@agimon-ai/po-provider';
import {
  CodexBackendNotReadyError,
  createCodexBackendService,
  type CodexBackendService,
} from '@agimon-ai/po-provider/chatgptAuth';
import { Effect } from 'effect';

import { PoHeadlessPromptAdmissionError, type PoHeadlessSession } from '../../../exports/headless';
import { generationContext } from '../../../server/generationGate';
import { resolveVoiceAdmissionActor } from '../../../server/voiceAdmissionAuthority';
import type { HeadlessSessionHost } from '../types/headlessSessionHost';
import { completionSender } from './headlessCompletion';
import { entryWriteOptions, internalArgs } from './headlessSessionHistory';
import type { SessionServices } from './headlessSessionServices';
import type { HeadlessSessionState } from './headlessSessionState';
import type { waitReader } from './scopedWaitFacts';

export function sessionAdmission(
  shared: HeadlessSessionState,
  services: SessionServices,
  assertReady: () => void,
): Pick<
  PoHeadlessSession,
  'onAdmissionReady' | 'bindCompletion' | 'admitMessage' | 'admitVoicePrompt' | 'admitPrompt'
> {
  const { runtime } = shared;
  const { settleHost, informationalMessage } = services;
  const submitInternal = (...args: Parameters<typeof runtime.submitInternalMessage>) => {
    const caller = generationContext.current();
    if (caller?.kind !== 'request') return runtime.submitInternalMessage(...internalArgs(args));
    if (!caller.scope.active) throw new Error('The submitting request is no longer active.');
    // The admitted turn outlives its sender. Its resources and tools acquire their own leases.
    return generationContext.run(undefined, () => runtime.submitInternalMessage(...internalArgs(args)));
  };
  // Track settlement separately. The sender can acknowledge as soon as admission is durable.
  const confirmAdmission = async ({ settled, admitted }: Awaited<ReturnType<typeof runtime.submitInternalMessage>>) => {
    void settled.catch((error: unknown) =>
      shared.client!.client.notify({
        body: error instanceof Error ? error.message : String(error),
        level: 'error',
      }),
    );
    await admitted;
  };
  return {
    onAdmissionReady(listener: () => void) {
      if (shared.disposed) return () => {};
      let queued = false;
      const notify = () => {
        if (queued) return;
        queued = true;
        void Promise.resolve()
          .then(() => {
            queued = false;
            if (shared.admissionListeners.has(notify) && shared.admissionOpen && shared.canAdmit()) return listener();
          })
          .catch((error: unknown) => shared.reportFailure('Admission listener failed', error));
      };
      shared.admissionListeners.add(notify);
      if (shared.admissionOpen && shared.canAdmit()) notify();
      return () => {
        shared.admissionListeners.delete(notify);
      };
    },
    bindCompletion: completionSender(shared, services, assertReady, async (message, id) => {
      await confirmAdmission(await submitInternal(message, 'steer', id));
    }),
    async admitMessage(message, delivery = 'followUp', requestId = crypto.randomUUID(), placementGuard, options) {
      try {
        // An approved call can change tool restrictions just before reporting its outcome.
        await settleHost();
        assertReady();
        if (delivery !== 'steer' && delivery !== 'followUp' && delivery !== 'nextTurn')
          throw new TypeError('Custom message delivery must be steer, followUp or nextTurn.');
        if (typeof requestId !== 'string' || !requestId.trim())
          throw new TypeError('Custom message requestId must be a non-empty string.');
        const submission = await submitInternal(
          informationalMessage(message),
          delivery,
          requestId,
          placementGuard,
          entryWriteOptions(message?.metadata, options?.peerQueued),
        );
        await confirmAdmission(submission);
        const { settled, heldAtAdmission } = submission;
        return { requestId, settled, ...(heldAtAdmission ? { heldAtAdmission } : {}) };
      } catch (error) {
        throw new PoHeadlessPromptAdmissionError({ cause: error });
      }
    },
    // A call outlives the request that started it, so its speech must not depend on that request.
    // Authority comes from the live registration, checked again at admission and placement.
    admitVoicePrompt: (request) =>
      generationContext.run(undefined, async () => {
        try {
          const {
            registration,
            text,
            requestId,
            requestedDelivery,
            expectedRunId,
            clientMetadata,
            displayedRevisions,
            context,
            isCurrent,
            onAdmission,
            onPlacement,
            onSettlement,
          } = request;
          if (typeof requestId !== 'string' || !requestId.trim() || typeof text !== 'string' || !text.trim())
            throw new TypeError('Voice prompts require a non-empty requestId and text.');
          if (requestedDelivery !== 'steer' && requestedDelivery !== 'interrupt' && requestedDelivery !== 'followUp')
            throw new TypeError('Unsupported voice prompt delivery.');
          if (context && context.type !== 'voice-context') throw new TypeError('Unsupported voice context.');
          const resolveActor = () => {
            if (shared.disposed || (isCurrent && !isCurrent())) return undefined;
            return resolveVoiceAdmissionActor(registration, runtime.sessionId);
          };
          const admission = {
            requestId,
            requestedDelivery,
            expectedRunId,
            ...(context
              ? { context: informationalMessage({ type: 'voice-context', text: context.text, display: false }) }
              : {}),
            isAuthorized: () => !!resolveActor(),
            onAdmission,
            onPlacement,
            onSettlement,
          };
          await settleHost();
          assertReady();
          const actor = resolveActor();
          if (!actor) throw new Error('Voice admission is not authorized for this session.');
          if (requestedDelivery === 'followUp')
            return await runtime.followUp(text, undefined, actor, displayedRevisions, admission);
          const submission =
            requestedDelivery === 'interrupt'
              ? await runtime.submitUserPrompt(
                  text,
                  undefined,
                  'reject',
                  actor,
                  expectedRunId,
                  displayedRevisions,
                  admission,
                )
              : await runtime.submitPrompt(
                  text,
                  undefined,
                  'steer',
                  clientMetadata,
                  actor,
                  displayedRevisions,
                  registration,
                  admission,
                );
          await confirmAdmission(submission);
          if (!submission.receipt) throw new Error('Voice admission did not return a receipt.');
          return submission.receipt;
        } catch (error) {
          throw new PoHeadlessPromptAdmissionError({ cause: error });
        }
      }),
    async admitPrompt(text, delivery, origin, requestId, placementGuard, entryOptions) {
      try {
        if (placementGuard !== undefined && (origin === 'operator' || delivery === 'interrupt'))
          throw new Error('Peer input cannot use operator authority.');
        if (entryOptions?.metadata !== undefined && (origin === 'operator' || delivery === 'interrupt'))
          throw new Error('Entry metadata is only for environmental input.');
        if (origin === 'operator' && delivery === 'followUp') {
          await runtime.followUp(text);
          return;
        }
        const submission =
          delivery === 'interrupt'
            ? await runtime.submitUserPrompt(text)
            : origin === 'operator'
              ? await runtime.submitPrompt(text, undefined, delivery === 'steer' ? 'steer' : undefined)
              : await submitInternal(
                  text,
                  delivery === 'steer' ? 'steer' : 'followUp',
                  requestId,
                  placementGuard,
                  entryWriteOptions(entryOptions?.metadata, entryOptions?.peerQueued),
                );
        await confirmAdmission(submission);
      } catch (error) {
        throw new PoHeadlessPromptAdmissionError({ cause: error });
      }
    },
  };
}

/** Session-guarded Codex backend transport bound to `PO_CODEX_BACKEND_CONTRACT`. */
export function createSessionCodexBackend(
  shared: HeadlessSessionState,
  services: SessionServices,
): CodexBackendService {
  const { chatgptLifecycle } = shared;
  const { settleHost } = services;
  const featureAuth = shared.models.featureAuth ?? {
    providerId: CODEX_PROVIDER_ID,
    available: () => false,
    getAuth: async () => undefined,
  };
  const backend = shared.models.codexBackend ?? createCodexBackendService(featureAuth);

  return {
    available: Effect.suspend(() => (shared.disposed ? Effect.succeed(false) : backend.available)),
    request: (req) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => settleHost());
        if (
          shared.disposed ||
          shared.preparation.phase !== 'ready' ||
          shared.runtime.storageQuarantined ||
          !shared.headlessReady ||
          shared.promptPreparationFailed ||
          !shared.headlessHost?.status.ready
        ) {
          return yield* new CodexBackendNotReadyError({
            message: 'Headless capability preparation is not ready.',
          });
        }
        const binding = shared.preparation.bindDispatch();
        const { signal } = chatgptLifecycle;
        const closed = Effect.callback<never>((resume) => {
          const cancel = () => resume(Effect.die(signal.reason));
          if (signal.aborted) return cancel();
          signal.addEventListener('abort', cancel, { once: true });
          return Effect.sync(() => signal.removeEventListener('abort', cancel));
        });
        return yield* Effect.raceFirst(
          backend.request({
            ...req,
            poBeforeSend: async () => {
              signal.throwIfAborted();
              await binding.authorize();
              return () => {
                signal.throwIfAborted();
                binding.verify();
                binding.onSend();
              };
            },
          }),
          closed,
        );
      }),
  };
}

/** Wakes have no queue fallback. Bind inside the durable placement authority, before the run exists. */
export function scopedSubmission(
  shared: HeadlessSessionState,
  services: SessionServices,
  waits: ReturnType<typeof waitReader>,
): NonNullable<HeadlessSessionHost['submitScoped']> {
  const { runtime } = shared;
  return async (current, id, message, requestId, attestation, verify) => {
    if (id !== runtime.sessionId || !requestId.trim() || !runtime.registerInputAuthority) return false;
    await services.settleHost();
    if (verify && !(await verify())) return false;
    const host = shared.headlessHost;
    if (!host || !shared.canAdmit() || !current()) return false;
    if (
      attestation &&
      (attestation.supported !== true ||
        attestation.isolatedFromPendingApprovals !== true ||
        !Number.isSafeInteger(attestation.attestedAt) ||
        !Number.isSafeInteger(attestation.maxStaleMs) ||
        attestation.maxStaleMs <= 0)
    )
      return false;
    const revision = attestation?.attestationRevision;
    const proof = crypto.randomUUID();
    let placed = false;
    let release: (() => void) | undefined;
    const valid = () => current() && shared.canAdmit() && host === shared.headlessHost;
    const unregister = runtime.registerInputAuthority('wake', (token) => {
      if (token !== proof || placed || !valid()) return false;
      const facts = waits();
      if (!attestation) return facts.awaitingInput === false && facts.pendingApprovalCount === 0;
      const fresh = facts.scopedWaitAdmission;
      const age = Date.now() - attestation.attestedAt;
      if (
        !fresh ||
        revision !== fresh.attestationRevision ||
        !(age >= 0 && age <= Math.min(attestation.maxStaleMs, fresh.maxStaleMs))
      )
        return false;
      release = host.bindScopedWaitFence(
        fresh,
        () => valid() && waits().scopedWaitAdmission?.attestationRevision === revision,
      );
      placed = true;
      return true;
    });
    let handedOff = false;
    try {
      let pending: ReturnType<typeof runtime.submitInternalMessage> | undefined;
      const input = services.informationalMessage(message);
      await runtime.runIfIdle(() => {
        if (valid())
          pending = generationContext.run(undefined, () =>
            runtime.submitInternalMessage(
              input,
              'followUp',
              attestation ? 'scoped-wake:' + requestId : requestId,
              'wake:' + proof,
            ),
          );
      });
      if (!pending) return false;
      const receipt = await pending;
      if (receipt.heldAtAdmission || (attestation && !placed)) return false;
      handedOff = true;
      const settled = receipt.settled.finally(() => release?.());
      void settled.catch(() => {});
      return { settled };
    } finally {
      unregister();
      if (!handedOff) release?.();
    }
  };
}
