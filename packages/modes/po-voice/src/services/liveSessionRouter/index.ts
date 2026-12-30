import { PO_APPROVAL_CONTRACT } from '@agimon-ai/po-core/approval';
import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import {
  LIVE_COMPUTER_USE_CONTRACT,
  LIVE_BROWSE_CONTRACT,
  type LiveActivationContext,
  type LiveActivationContextService,
  type LiveScreen,
} from '@agimon-ai/po-core/liveDesktop';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import type { LiveProposal, LiveScreenRequest, LiveScrollRequest, LiveSpeechStart } from '../globalLiveCompanion/type';
import { browseAction } from './browse';
import { createStepLimit, executeScreenPlan, executeScroll, type LiveStageSink, type Proposed } from './execution';
import { allowedComputerAction, approvalPin, liveImpact } from './guard';
import { settleAction, type LiveFence } from './settlement';

const blocked = (reason = 'live_proposal_not_admitted') => ({ outcome: 'blocked', reason });
/** An early read older than this no longer describes the screen the person spoke about. */
const EARLY_READ_MS = 1000;
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Only attached local endpoints can supply route state. Never accept it from a provider proposal. */
export function createLiveSessionRouter(
  scope: Pick<PoServerScopeService, 'resolve'>,
  host: Pick<PoHeadlessHostService, 'context' | 'runOperation'>,
  lifetime: AbortSignal,
  stage: LiveStageSink = () => {},
) {
  let current: LiveActivationContext | undefined;
  /** The broker serves one request at a time, so an early read must finish before anything else starts. */
  let running = 0;
  let early: { grantId: string; epoch: number; screen: Promise<LiveScreen | undefined> } | undefined;
  const limits = createStepLimit(approvalPin);
  const erase = (screen: LiveScreen | undefined) => {
    if (!screen) return;
    screen.controls.length = 0;
    screen.revision = '';
    delete screen.screenshot;
    delete screen.focusedRef;
  };
  const dropEarly = () => {
    const entry = early;
    early = undefined;
    void entry?.screen.then(erase);
  };
  async function exclusive<T>(work: () => Promise<T>): Promise<T> {
    running += 1;
    try {
      return await work();
    } finally {
      running -= 1;
    }
  }
  let route = new AbortController();
  const listeners = new Set<() => void>();
  const requests = new Set<string>();
  const pending = new Map<string, NonNullable<LiveActivationContextService['settle']>>();
  const desktop = () => scope.resolve(LIVE_COMPUTER_USE_CONTRACT);
  const setLiveContext = (next: LiveActivationContext | undefined) => {
    if (next && lifetime.aborted) return;
    if (
      current === next ||
      (current &&
        next &&
        Object.keys(current).every(
          (k) => current![k as keyof LiveActivationContext] === next[k as keyof LiveActivationContext],
        ))
    )
      return;
    const previous = route;
    current = next && Object.freeze({ ...next });
    route = new AbortController();
    requests.clear();
    pending.clear();
    limits.clear();
    dropEarly();
    previous.abort();
    for (const notify of listeners) notify();
  };
  lifetime.addEventListener('abort', () => setLiveContext(undefined), { once: true });
  const service: LiveActivationContextService = {
    read: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async settle(lease, action, signal, dispatch) {
      const policy = pending.get(lease.requestId);
      if (!policy) return 'cancelled';
      pending.delete(lease.requestId);
      return policy(lease, action, signal, dispatch);
    },
  };
  function matching(input: Omit<LiveProposal, 'action' | 'requestId'>) {
    const ctx = current;
    const broker = desktop();
    const { grantId, epoch } = input;
    if (
      !ctx ||
      !Number.isSafeInteger(epoch) ||
      typeof grantId !== 'string' ||
      !grantId.trim() ||
      !broker ||
      ctx.activationId !== input.activationId ||
      ctx.routeGeneration !== input.routeGeneration ||
      ctx.sessionIncarnation !== input.sessionIncarnation
    )
      return;
    const grant = broker.context?.({ grantId, epoch });
    if (
      !grant ||
      !Object.keys(ctx).every((k) => ctx[k as keyof LiveActivationContext] === grant[k as keyof LiveActivationContext])
    )
      return;
    return { ctx, broker, grant };
  }
  function admit(input: Omit<LiveProposal, 'action'>, incoming: AbortSignal) {
    const { grantId, epoch, requestId } = input;
    const lease = Object.freeze({ grantId, epoch, requestId });
    if (
      incoming.aborted ||
      typeof requestId !== 'string' ||
      !requestId.trim() ||
      requestId.length > 256 ||
      requestId.includes('\0') ||
      requests.has(requestId) ||
      requests.size >= 4096
    )
      return;
    const matched = matching(input);
    if (!matched) return;
    const { ctx, broker, grant } = matched;
    requests.add(requestId);
    const signal = AbortSignal.any([lifetime, route.signal, incoming, grant.signal, AbortSignal.timeout(60_000)]);
    return { ctx, broker, lease, grant, signal };
  }
  /** Local only: nothing is shown, sent or logged. The result is erased if no command uses it. */
  async function prepareLive(input: LiveSpeechStart) {
    if (early || running) return;
    const matched = matching(input);
    if (!matched?.grant.capabilities.vision || lifetime.aborted || !input.current()) return;
    const { grantId, epoch } = input;
    const started = performance.now();
    // Pass only the grant's signal. The broker ends the grant when a dispatched request is cancelled.
    const screen = matched.broker
      .readScreen({ grantId, epoch }, { includeScreenshot: false }, matched.grant.signal)
      .then(
        (value) => {
          stage('early_read', performance.now() - started);
          return value;
        },
        () => undefined,
      );
    const entry = { grantId, epoch, screen };
    early = entry;
    await screen;
    setTimeout(() => {
      if (early === entry) dropEarly();
    }, EARLY_READ_MS);
  }
  const settleEarly = async (lease?: { grantId: string; epoch: number }) => {
    const entry = early;
    early = undefined;
    const screen = await entry?.screen;
    if (lease && screen && entry?.grantId === lease.grantId && entry.epoch === lease.epoch) return screen;
    erase(screen);
    return;
  };
  const confirmed = (ctx: LiveActivationContext, broker: unknown, signal: AbortSignal, proof: () => boolean) => () =>
    !signal.aborted && current === ctx && desktop() === broker && proof();
  /** Runs an exact spoken scroll command. Refuses instead of queueing, so nothing moves later by surprise. */
  async function scrollLive(input: LiveScrollRequest, incoming: AbortSignal) {
    if (running) return 'I am still working on your last request.';
    return exclusive(async () => {
      const ahead = await settleEarly(input);
      try {
        const admitted = admit(input, incoming);
        if (!admitted || admitted.ctx.provider !== 'codex-hybrid' || !admitted.grant.capabilities.vision)
          return 'I could not confirm that.';
        const proof = confirmed(admitted.ctx, admitted.broker, admitted.signal, input.current);
        return await executeScroll(
          input.direction,
          admitted,
          proof,
          proposer(admitted, proof),
          limits.for(admitted.lease),
          stage,
          ahead,
        );
      } finally {
        erase(ahead);
      }
    });
  }
  const planLive = (input: LiveScreenRequest, incoming: AbortSignal) =>
    exclusive(async () => {
      await settleEarly();
      return plan(input, incoming);
    });
  async function plan(input: LiveScreenRequest, incoming: AbortSignal) {
    const admitted = admit(input, incoming);
    if (!admitted || admitted.ctx.provider !== 'codex-hybrid' || !admitted.grant.capabilities.vision)
      return 'I could not confirm that.';
    const currentProof = confirmed(admitted.ctx, admitted.broker, admitted.signal, input.current);
    return executeScreenPlan(
      input,
      admitted,
      currentProof,
      proposer(admitted, currentProof),
      limits.for(admitted.lease),
      stage,
    );
  }
  function proposer(admitted: NonNullable<ReturnType<typeof admit>>, currentProof: () => boolean) {
    return async (action: unknown, signal: AbortSignal): Promise<Proposed> => {
      const result = await propose(
        {
          ...admitted.lease,
          activationId: admitted.ctx.activationId,
          routeGeneration: admitted.ctx.routeGeneration,
          sessionIncarnation: admitted.ctx.sessionIncarnation,
          requestId: crypto.randomUUID(),
          action,
        },
        signal,
        currentProof,
      );
      if (result.outcome === 'executed')
        return { settlement: 'executed', before: 'before' in result ? result.before : undefined };
      if ('settlement' in result) {
        const { settlement } = result;
        if (settlement === 'refused' || settlement === 'timeout' || settlement === 'cancelled') return { settlement };
        return { settlement: 'uncertain' };
      }
      return { settlement: result.outcome === 'blocked' ? 'cancelled' : 'uncertain' };
    };
  }
  const proposeLive = (input: LiveProposal, incoming: AbortSignal, proof?: () => boolean) =>
    exclusive(async () => {
      if (early) await settleEarly();
      const result = await propose(input, incoming, proof);
      // Screen content stays inside the router.
      if (!('before' in result)) return result;
      const { before: _before, ...rest } = result;
      return rest;
    });
  async function propose(input: LiveProposal, incoming: AbortSignal, proof?: () => boolean) {
    const started = Date.now();
    if (proof && !proof()) return blocked();
    const admitted = admit(input, incoming);
    if (!admitted) return blocked();
    const { ctx, broker, lease, grant, signal } = admitted;
    const { grantId, epoch, requestId } = lease;
    let expectedPhase: 'active' | 'paused_approval' = 'active';
    const fence: LiveFence = {
      sessionId: host.context.sessionId,
      liveFenceId: crypto.randomUUID(),
      signal,
      firstDeadlineAt: started + 60_000,
      service: scope.resolve(PO_APPROVAL_CONTRACT),
      async revalidate() {
        if (signal.aborted || (proof && !proof())) return false;
        const status = await broker.status();
        return (
          !signal.aborted &&
          (!proof || proof()) &&
          current === ctx &&
          broker === desktop() &&
          fence.service === scope.resolve(PO_APPROVAL_CONTRACT) &&
          Date.now() < started + 60_000 &&
          status.phase === expectedPhase &&
          status.grantId === grantId &&
          status.epoch === epoch
        );
      },
    };
    const proposal: unknown = structuredClone(input.action);
    if (!record(proposal) || !(await fence.revalidate())) return blocked();
    if (proposal.kind === 'annotate' && grant.capabilities.vision) {
      await broker.annotate(lease, proposal.annotation, signal);
      return { outcome: 'executed' };
    }
    if (
      proposal.kind === 'browse' &&
      grant.capabilities.vision &&
      typeof proposal.name === 'string' &&
      record(proposal.args)
    )
      return browseAction(fence, host, scope.resolve(LIVE_BROWSE_CONTRACT), grant, proposal.name, proposal.args);
    // Coding, workflows and waits stay on the ordinary Pi route. No fallback from a rejected Desktop call.
    if (
      proposal.kind !== 'computer' ||
      !grant.capabilities.vision ||
      !grant.capabilities.control ||
      !record(proposal.action)
    )
      return blocked();
    const action = proposal.action;
    if ('targetLabel' in action || 'targetRole' in action) return blocked();
    const kind = action.kind;
    if (typeof kind !== 'string' || !allowedComputerAction(kind)) return blocked();
    const original = JSON.stringify(action);
    const policy: NonNullable<LiveActivationContextService['settle']> = async (bound, frozen, cancel, dispatch) => {
      if (bound.grantId !== grantId || bound.epoch !== epoch || JSON.stringify(frozen) !== original) return 'cancelled';
      // The broker alone moves the exact admitted lease to paused_approval before calling this policy.
      expectedPhase = 'paused_approval';
      const asked = performance.now();
      const combined = AbortSignal.any([cancel, signal]);
      const revalidate = async () => (await fence.revalidate()) && !combined.aborted;
      const execute = async (authorizedAt?: number) => {
        if (!(await revalidate())) throw new Error('stale_live_lease');
        if (authorizedAt !== undefined) stage('approval', performance.now() - asked);
        const sent = performance.now();
        try {
          await dispatch({
            ...lease,
            authorizedAt: authorizedAt ?? started,
            expiresAt: fence.firstDeadlineAt,
            ...(authorizedAt === undefined ? {} : { approvedFenceId: fence.liveFenceId }),
          });
        } finally {
          stage('act', performance.now() - sent);
        }
        if (combined.aborted) throw new Error('interrupted_live_dispatch');
      };
      if (!(await revalidate())) return 'cancelled';
      const impact = liveImpact(kind, frozen, bound.targetRole, bound.targetLabel);
      if (impact === 'blocked') return 'cancelled';
      if (impact === 'high') {
        const settled = await settleAction(
          { ...fence, signal: combined, revalidate },
          'computer',
          kind,
          [bound, frozen],
          execute,
        );
        return settled.status === 'active' ? 'executed' : settled.status;
      }
      if (!(await revalidate())) return 'cancelled';
      try {
        await execute();
        return 'executed';
      } catch {
        return 'uncertain';
      }
    };
    pending.set(requestId, policy);
    try {
      return await broker.proposeAct({ ...lease, liveFenceId: fence.liveFenceId }, action, signal);
    } finally {
      if (pending.get(requestId) === policy) pending.delete(requestId);
    }
  }
  return { service, desktop, setLiveContext, proposeLive, planLive, prepareLive, scrollLive };
}
