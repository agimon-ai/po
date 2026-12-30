import type { HeadlessChildSessionService } from '@agimon-ai/po-core/server';
import type { ExecutionAdmission, ExecutionReceipt, HostRef, SessionTarget } from '@agimon-ai/po-core/sharedModels';
import type { FederationCaller } from '@agimon-ai/po-web-security/deviceProof';

type Lanes = Pick<
  HeadlessChildSessionService,
  'get' | 'start' | 'restore' | 'abandon' | 'delegatedRun' | 'harnessSessionId'
>;
type Delegation = { delegationId: string; parentGeneration: number };
type Operation = 'probe' | 'admit' | 'read' | 'observe' | 'cancel';
/** Only a host-verified delegation may supply a dedicated durable mirror of this exact parent.
 * Never borrow a coordinator's Harness or infer launch rights from workspace access. */
export type ChildParentResolver = (
  binding: Delegation & {
    caller: FederationCaller;
    parent: SessionTarget;
    destination: HostRef;
  },
) => Promise<
  | {
      service: Lanes;
      capacity?(): Promise<boolean>;
      reserve?(runId: string): Promise<boolean>;
      release?(runId: string): Promise<void>;
      /** Live delegation, inherited parent share and data policy. No independent child ACL. */
      authorize(operation: Operation, prompt?: string): Promise<boolean>;
      /** Revocation of this generation, not transport disconnect or process shutdown. */
      revoked: AbortSignal;
      exportAnswer(answer: string): string | undefined;
    }
  | undefined
>;

export function executionChild(options: {
  resolve: ChildParentResolver;
  caller: FederationCaller;
  parent: SessionTarget;
  destination: HostRef;
  generation: number;
  current(): boolean;
  capacity(): boolean;
  authorized(): Promise<boolean>;
  localId(id: string): string;
}) {
  const { parent, destination, generation, caller } = options;
  // This adapter is request-scoped. A policy revision changed while awaiting approval must not
  // silently substitute a different mirror for the authority that passed the admission gate.
  let mirrorId: string | undefined;
  async function bind(key: Delegation | undefined, operation: Operation, prompt?: string) {
    if (!key || key.parentGeneration !== generation) return;
    const mirror = await options.resolve({
      parent,
      destination,
      caller,
      delegationId: key.delegationId,
      parentGeneration: generation,
    });
    const service = mirror?.service;
    if (
      !mirror ||
      !service?.harnessSessionId ||
      (mirrorId !== undefined && mirrorId !== service.harnessSessionId) ||
      !service.delegatedRun ||
      !service.start ||
      !service.get ||
      !service.restore ||
      !service.abandon ||
      !mirror.exportAnswer ||
      !(await mirror.authorize(operation, prompt)) ||
      !(await options.authorized()) ||
      mirror.revoked.aborted
    )
      return;
    mirrorId = service.harnessSessionId;
    return mirror;
  }
  const receipt = (attemptId: string): ExecutionReceipt => ({
    attemptId,
    state: 'registered',
    generation,
    ref: {
      kind: 'child',
      target: { ...destination, workspaceId: parent.workspaceId, sessionId: options.localId(attemptId) },
    },
  });
  async function stop(service: Lanes, id: string, key: Delegation) {
    const handle = service.get(id);
    if (handle) await handle.stop();
    else if ((await service.delegatedRun(id, parent.sessionId, key))?.state === 'running') await service.abandon!(id);
  }
  function supervise(mirror: NonNullable<Awaited<ReturnType<typeof bind>>>, id: string) {
    const handle = mirror.service.get(id);
    if (!handle) return;
    const revoke = () => {
      void handle.stop().catch(() => {});
    };
    if (mirror.revoked.aborted) return revoke();
    mirror.revoked.addEventListener('abort', revoke, { once: true });
    handle.subscribe(({ state }) => {
      if (state !== 'starting' && state !== 'running') mirror.revoked.removeEventListener('abort', revoke);
    });
  }
  return {
    bind,
    revision: () => mirrorId,
    async commit(input: Extract<ExecutionAdmission, { kind: 'child' }>): Promise<ExecutionReceipt> {
      const { attemptId, prompt } = input;
      const mirror = await bind(input, 'admit', prompt);
      if (!mirror || !options.current() || !options.capacity() || mirror.revoked.aborted)
        return { attemptId, state: 'rejected', reason: 'denied' };
      const runId = options.localId(attemptId);
      if (mirror.reserve && !(await mirror.reserve(runId))) return { attemptId, state: 'rejected', reason: 'quota' };
      if (
        !options.current() ||
        !options.capacity() ||
        mirror.revoked.aborted ||
        !(await options.authorized()) ||
        !(await mirror.authorize('admit', prompt)) ||
        !options.current() ||
        !options.capacity() ||
        mirror.revoked.aborted
      ) {
        await mirror.release?.(runId);
        return { attemptId, state: 'rejected', reason: 'denied' };
      }
      // A restrictive subset of every parent's authority. No fork, tool, MCP, profile or ambient data.
      await mirror.service.start(
        {
          runId,
          parentSessionId: parent.sessionId,
          scope: { rootSessionId: parent.sessionId, scopeKey: runId },
          source: { kind: 'fresh' },
          agent: 'remote-child',
          task: prompt,
          cwd: '',
          environment: {},
          tools: [],
          extensions: [],
          skills: [],
          mcpDirectTools: [],
          capabilityCeiling: {
            allowedTools: [],
            effects: [],
            allowMcpTools: false,
            allowedExternalProfiles: [],
            denyExtensions: true,
          },
          meta: { parentGeneration: generation, delegationId: input.delegationId },
        },
        mirror.revoked,
      );
      supervise(mirror, runId);
      return receipt(attemptId);
    },
    async reconcile(
      attemptId: string,
      key: Delegation & { cancelled: boolean },
      operation: 'read' | 'observe' | 'cancel',
    ) {
      const mirror = await bind(key, operation);
      if (!mirror) throw new Error('Unavailable');
      const id = options.localId(attemptId);
      const service = mirror.service;
      const run = await service.delegatedRun(id, parent.sessionId, key);
      if (!run || mirror.revoked.aborted || !options.current()) return;
      if (key.cancelled) await stop(service, id, key);
      else if (run.state === 'running' && !service.get(id)) {
        await service.restore!(id);
        supervise(mirror, id);
      }
      if (
        mirror.revoked.aborted ||
        !(await options.authorized()) ||
        !(await mirror.authorize(operation)) ||
        mirror.revoked.aborted
      )
        throw new Error('Unavailable');
      const state = key.cancelled ? 'stopped' : run.state;
      const answer =
        operation === 'observe' && state === 'completed' && run.answer
          ? mirror.exportAnswer(run.answer.slice(0, 4000))
          : undefined;
      return {
        receipt: receipt(attemptId),
        state,
        snapshot: JSON.stringify({ state, answer: answer?.slice(0, 4000) }),
      };
    },
  };
}
