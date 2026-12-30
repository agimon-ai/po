import type { PoHostTelemetryService } from '@agimon-ai/po-contract';
import { collaborationStoresFor } from '@agimon-ai/po-persist';
import { Effect } from 'effect';

import type { HumanActor } from '../schemas/humanIdentity';
import type { PoSessionStorage } from '../schemas/platform';
import { openParticipation } from './assistantParticipation';
import type { LaneRuntimeScope } from './directHarnessRuntimeScope';

type Decide = (
  id: string,
  revision: number,
  decision: 'approve' | 'deny',
  context: {
    actor: HumanActor;
    hostOwner: boolean;
    recheck(sessionId: string): Promise<boolean>;
  },
) => Promise<void>;

type SessionParticipation =
  | {
      telemetry?: PoHostTelemetryService;
      decide?: Decide;
      bindDecision: (sessionId: string, handler: Decide) => () => void;
      controller: Awaited<ReturnType<typeof openParticipation>>;
      stores: NonNullable<ReturnType<typeof collaborationStoresFor>>;
      sessionId: string;
      assertWritable: PoSessionStorage['assertWritable'];
    }
  | undefined;
async function initialize(
  storage: PoSessionStorage,
  sessionId: string,
  telemetry?: PoHostTelemetryService,
): Promise<SessionParticipation> {
  const stores = collaborationStoresFor(storage.storage, sessionId);
  if (!stores) return undefined;
  const { participation } = stores;
  const controller = await openParticipation({
    read: () => Effect.runPromise(participation.readInternal()),
    finishDrain: async (revision) => {
      await storage.assertWritable();
      return Effect.runPromise(participation.finishDrainInternal(revision));
    },
    hold: async (ids) => {
      await storage.assertWritable();
      return Effect.runPromise(participation.holdInternal(ids));
    },
    save: async (access, revision, state, heldIds) => {
      await storage.assertWritable();
      return Effect.runPromise(participation.compareAndSet(access, revision, state, heldIds));
    },
  });
  const binding: NonNullable<SessionParticipation> = {
    ...(telemetry ? { telemetry } : {}),
    controller,
    stores,
    sessionId,
    assertWritable: () => storage.assertWritable(),
    bindDecision(id, handler) {
      if (id !== sessionId) throw new Error('Approval session mismatch.');
      binding.decide = handler;
      return () => {
        if (binding.decide === handler) delete binding.decide;
      };
    },
  };
  return binding;
}

// The runtime is the generation key. A replacement cannot inherit an old lease or its guards.
const byRuntime = new WeakMap<object, SessionParticipation>();
const byLease = new WeakMap<PoSessionStorage, Promise<SessionParticipation>>();
export function sessionParticipation(runtime: object): SessionParticipation {
  return byRuntime.get(runtime);
}
export async function prepareSessionParticipation(
  storage: PoSessionStorage,
  sessionId: string | undefined,
  telemetry?: PoHostTelemetryService,
) {
  let pending = byLease.get(storage);
  if (!pending && sessionId) {
    pending = initialize(storage, sessionId, telemetry);
    byLease.set(storage, pending);
  }
  const binding = await pending;
  if (!binding) return undefined;
  const { controller } = binding;
  return {
    async watchDrain<T extends object | undefined>(
      scope: Pick<LaneRuntimeScope<T>, 'readLifecycle' | 'publish' | 'emit'>,
    ) {
      const settle = () => controller.settle(scope.readLifecycle);
      const publish = scope.publish;
      scope.publish = async () => {
        const lifecycle = await publish();
        if (!lifecycle.operation) void settle().catch((error) => scope.emit({ type: 'error', error: String(error) }));
        return lifecycle;
      };
      await settle();
    },
    attach(runtime: object) {
      byRuntime.set(runtime, binding);
    },
    hooks: {
      assistantParticipation: async () => controller.state(),
      canDispatchAssistantInput: async (id: string) => controller.canDispatch(id),
      onAssistantInputsHeld: controller.hold,
    },
  };
}
