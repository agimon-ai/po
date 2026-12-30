import {
  gateApproval,
  PO_APPROVAL_CONTRACT,
  type PoApprovalPolicy,
  type PoApprovalService,
} from '@agimon-ai/po-core/approval';
import type { PoComputerUseSessionAccess, PoComputerUsePolicy } from '@agimon-ai/po-core/hubChannel';
import {
  LIVE_ACTIVATION_CONTEXT_CONTRACT,
  type LiveActivationContext,
  type LiveActivationProposal,
  type LiveComputerUseService,
} from '@agimon-ai/po-core/liveDesktop';
import { Value } from 'typebox/value';

import { LiveActivationSchema, LiveProposalSchema } from '../../schemas/apiContracts';
import { COMPUTER_USE_CONFIRMATION_WINDOW_MS as lifetimeMs } from '../../types/computerUseApi';
import { isComputerRetired } from '../computerEffects';
import type { ComputerUseScope } from '../computerUseServer';
import { liveShareable } from '../liveTargets';

export const LIVE_TOOL = 'computer_live_request';
const conflictKey = 'computer-use-live-activation';
/** The approval names who receives the screen in words a person knows. */
export const liveProviderName = (provider: string) =>
  ({ 'codex-hybrid': 'ChatGPT', 'openai-realtime': 'OpenAI' })[provider] ?? provider;
const targetSchema = LiveActivationSchema.properties.target;

export interface ResolvedLiveRequest extends Omit<LiveActivationProposal, 'target'>, LiveActivationContext {
  readonly target: Record<string, unknown>;
  readonly requestedAt: number;
  readonly activationExpiresAt: number;
  readonly recordingAudio: 'none';
  readonly keepTrace: false;
  readonly cursorSpeed: PoComputerUsePolicy['liveDesktop']['cursorSpeed'];
  readonly consentId: string;
}

export interface LiveActivationLease {
  readonly request: ResolvedLiveRequest;
  readonly approvalId: string;
  readonly signal: AbortSignal;
  verify(): Promise<void>;
}

interface LiveBinding {
  sessionId: string;
  desktop: PoComputerUseSessionAccess;
  scope: ComputerUseScope;
  enabled: () => boolean;
  activate: (lease: LiveActivationLease) => Promise<void>;
  broker: Omit<LiveComputerUseService, 'requestActivation'>;
  warn: (message: string, detail?: unknown) => void;
}

function unavailable(): never {
  throw new Error('Live Desktop is unavailable. Request fresh approval on a connected local session.');
}

function snapshot(context?: LiveActivationContext): LiveActivationContext | undefined {
  if (!context) return;
  const {
    provider,
    model,
    billingSource,
    sessionIncarnation,
    activationId,
    mediaLeaseId,
    connectionId,
    routeGeneration,
    mediaGeneration,
  } = context;
  if (
    ![provider, model, billingSource, sessionIncarnation, activationId, mediaLeaseId, connectionId].every(
      (value) => typeof value === 'string' && value.trim() && value.length <= 1024,
    ) ||
    ![routeGeneration, mediaGeneration].every((value) => Number.isSafeInteger(value) && value >= 0)
  )
    return;
  return {
    provider,
    model,
    billingSource,
    sessionIncarnation,
    activationId,
    mediaLeaseId,
    connectionId,
    routeGeneration,
    mediaGeneration,
  };
}

function proposalOf(request: ResolvedLiveRequest): LiveActivationProposal {
  const { target, reason, retention, capabilities, durationMinutes } = request;
  if (!Value.Check(targetSchema, target)) unavailable();
  return {
    target:
      'displayId' in target
        ? { scope: 'display', displayId: target.displayId }
        : { scope: 'window', windowId: target.windowId },
    reason,
    retention,
    capabilities,
    durationMinutes,
  };
}

export function createLiveDesktop({ sessionId, desktop, scope, enabled, activate, broker, warn }: LiveBinding) {
  let generation = new AbortController();
  // Keep replay tied to the exact proposal resolved in this context. A context
  // change or plugin restart must not make an old approval executable again.
  const proposals = new Map<string, { request: ResolvedLiveRequest; digest: string }>();
  const resolvePin = (input: unknown) => {
    const pin = input as { consentId?: string; digest?: string };
    const proposal = proposals.get(pin?.consentId ?? '');
    if (!proposal || !Value.Equal(pin, { consentId: proposal.request.consentId, digest: proposal.digest }))
      unavailable();
    return proposal.request;
  };
  let disposed = false;
  let bound: LiveActivationContext | undefined;
  let started = false;
  const approvals = () => scope.resolve(PO_APPROVAL_CONTRACT);
  const policySnapshot = () =>
    desktop.policy?.enabled === true && desktop.policy.liveDesktop.enabled === true
      ? desktop.policy.liveDesktop
      : undefined;
  let hostPolicy = policySnapshot();
  const speed = ({ vision, control, hybridInput }: LiveActivationProposal['capabilities']) => {
    const flags = policySnapshot();
    if (
      !flags ||
      !Value.Equal(flags, hostPolicy) ||
      !desktop.subscribeFrames ||
      !desktop.subscribeControlEvents ||
      (vision && !flags.vision) ||
      (control && !flags.control) ||
      (hybridInput && !flags.hybridInput)
    )
      unavailable();
    return flags.cursorSpeed;
  };
  const read = () =>
    !disposed && enabled() && policySnapshot()
      ? snapshot(scope.resolve(LIVE_ACTIVATION_CONTEXT_CONTRACT)?.read())
      : undefined;
  const current = () => {
    const context = read();
    if (!context || !Value.Equal(context, bound)) unavailable();
    return context;
  };
  const withdrawStale = async (service: PoApprovalService) => {
    const records = await service.listDecisions?.({ operationKind: 'tool', operationName: LIVE_TOOL, conflictKey });
    for (const record of records ?? []) {
      if (record.correlationId && !['pending', 'approved', 'running'].includes(record.state))
        proposals.delete(record.correlationId);
      if (record.state === 'pending' && (disposed || !proposals.has(record.correlationId ?? '')))
        await service.withdraw?.(record.approvalId);
    }
  };
  const cleanup = (service?: PoApprovalService) => {
    if (!service) return;
    void withdrawStale(service).catch((error) => {
      if (!disposed && !isComputerRetired(error)) warn('Could not withdraw stale Live approvals.', error);
    });
  };
  const invalidate = () => {
    const old = generation;
    generation = new AbortController();
    proposals.clear();
    old.abort();
    if (started) {
      started = false;
      void broker.stop().catch((error) => {
        if (!disposed && !isComputerRetired(error)) warn('Could not confirm Live Desktop stop.', error);
      });
    }
    cleanup(approvals());
  };
  const refresh = () => {
    const context = read();
    const policy = policySnapshot();
    if (Value.Equal(bound, context) && Value.Equal(policy, hostPolicy)) return;
    hostPolicy = policy;
    bound = context;
    invalidate();
  };
  const unsubscribePolicy = desktop.subscribePolicy?.(refresh);
  const unfollowContext = scope.follow(LIVE_ACTIVATION_CONTEXT_CONTRACT, (service) => {
    const unsubscribe = service.subscribe(refresh);
    refresh();
    return () => {
      unsubscribe();
      bound = undefined;
      invalidate();
    };
  });
  const unfollowApproval = scope.follow(PO_APPROVAL_CONTRACT, (service) => {
    cleanup(service);
    const unsubscribe = service.onChanged?.(() => cleanup(service));
    return () => {
      unsubscribe?.();
      invalidate();
      cleanup(service);
    };
  });
  const locate = async (proposal: LiveActivationProposal, signal: AbortSignal) => {
    signal.throwIfAborted();
    const targets = await desktop.targets?.(signal);
    signal.throwIfAborted();
    if (!Array.isArray(targets)) unavailable();
    const matches = targets.filter(
      (candidate) =>
        Value.Check(targetSchema, candidate) &&
        (proposal.target.scope === 'window'
          ? 'windowId' in candidate && candidate.windowId === proposal.target.windowId
          : 'displayId' in candidate && candidate.displayId === proposal.target.displayId),
    );
    if (matches.length !== 1) unavailable();
    const target = structuredClone(matches[0]) as Record<string, unknown>;
    if (!liveShareable(target)) throw new Error('Po cannot share macOS security windows.');
    return target;
  };
  const check = (request: ResolvedLiveRequest) => {
    const now = Date.now();
    if (
      !Value.Equal(proposals.get(request.consentId)?.request, request) ||
      request.keepTrace !== false ||
      request.recordingAudio !== 'none' ||
      (request.retention === 'record' && !request.capabilities.vision) ||
      request.cursorSpeed !== speed(request.capabilities) ||
      !Number.isSafeInteger(request.requestedAt) ||
      now < request.requestedAt ||
      now >= request.activationExpiresAt ||
      request.activationExpiresAt !== request.requestedAt + lifetimeMs ||
      !Value.Equal(current(), snapshot(request)) ||
      !Value.Check(LiveProposalSchema, proposalOf(request))
    )
      unavailable();
  };
  const policy: PoApprovalPolicy = {
    requirement: 'human',
    ownerOnly: true,
    conflictKey,
    correlationId: (input) => (input as ResolvedLiveRequest).consentId,
    async resolve([input]) {
      const context = current();
      const service = approvals();
      if (!service?.decisionStatus || !service.withdraw || !Value.Check(LiveProposalSchema, input)) unavailable();
      const proposal = structuredClone(input) as LiveActivationProposal;
      if (proposal.capabilities.hybridInput || (proposal.target.scope === 'display' && proposal.capabilities.control))
        unavailable();
      if (proposal.retention === 'record' && !proposal.capabilities.vision) unavailable();
      const requestedAt = Date.now();
      const consentId = crypto.randomUUID();
      const route = generation.signal;
      const request: ResolvedLiveRequest = {
        ...proposal,
        ...context,
        consentId,
        requestedAt,
        activationExpiresAt: requestedAt + lifetimeMs,
        recordingAudio: 'none',
        keepTrace: false,
        cursorSpeed: speed(proposal.capabilities),
        target: await locate(proposal, route),
      };
      route.throwIfAborted();
      if (proposals.size >= 128) unavailable();
      const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(request)));
      const digest = Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
      route.throwIfAborted();
      proposals.set(consentId, { request, digest });
      const expires = AbortSignal.timeout(Math.max(0, request.activationExpiresAt - Date.now()));
      expires.addEventListener(
        'abort',
        () => {
          if (proposals.delete(consentId)) cleanup(service);
        },
        { once: true, signal: route },
      );
      check(request);
      return [{ consentId, digest }];
    },
    describe(input) {
      const request = resolvePin(input);
      check(request);
      const { provider, capabilities, retention, durationMinutes } = request;
      return {
        source: 'Live Desktop',
        title: 'Allow Live Desktop access?',
        summary:
          'For ' +
          durationMinutes +
          ' minutes: ' +
          (capabilities.vision
            ? 'While Live Desktop is on, each finished request sends control names and visible values from the selected ' +
              (request.target.scope === 'display' ? 'display' : 'window') +
              ', and sometimes one image, to ' +
              liveProviderName(provider) +
              '. '
            : 'No visual stream. ') +
          (capabilities.control ? 'Allow control. ' : 'No control. ') +
          (retention === 'record'
            ? 'Save silent video to session artifacts accessible to the assistant and paired clients.'
            : 'No recording or trace saved.'),
      };
    },
  };
  const requestActivation: LiveComputerUseService['requestActivation'] = async (proposal, signal) => {
    current();
    const service = approvals();
    if (!service?.withdraw) unavailable();
    const caller = AbortSignal.any([generation.signal, signal]);
    const result = await gateApproval({
      policy,
      sessionId,
      service,
      operation: { kind: 'tool', name: LIVE_TOOL },
      toolCallId: crypto.randomUUID(),
      input: proposal,
      arguments: proposal,
      signal: caller,
      caller: 'main',
    });
    if (result.ok || !result.pending) throw new Error(result.ok ? 'Live approval required.' : result.reason);
    if (caller.aborted || !Value.Equal(bound, read())) {
      await service.withdraw(result.approvalId);
      unavailable();
    }
    return { approvalId: result.approvalId };
  };
  async function execute(input: unknown, approvalId: string | undefined, caller: AbortSignal) {
    if (!approvalId) unavailable();
    const request = structuredClone(resolvePin(input));
    check(request);
    const deadline = AbortSignal.timeout(Math.max(0, request.activationExpiresAt - Date.now()));
    // Execution cancellation and the two-minute deadline govern activation only. The
    // context generation continues to fence the active grant until its own expiry.
    const pending = AbortSignal.any([caller, deadline]);
    pending.throwIfAborted();
    const cancellation = new AbortController();
    const abort = () => cancellation.abort();
    pending.addEventListener('abort', abort, { once: true });
    const signal = AbortSignal.any([generation.signal, cancellation.signal]);
    const lease: LiveActivationLease = {
      signal,
      approvalId,
      request,
      async verify() {
        signal.throwIfAborted();
        check(request);
        const status = await approvals()?.decisionStatus?.(approvalId);
        signal.throwIfAborted();
        check(request);
        if (
          !status ||
          status.approvalId !== approvalId ||
          status.operation.kind !== 'tool' ||
          status.operation.name !== LIVE_TOOL ||
          status.correlationId !== request.consentId ||
          status.conflictKey !== conflictKey ||
          (status.state !== 'approved' && status.state !== 'running') ||
          status.requirement !== 'human' ||
          status.decidedBy !== 'host:owner' ||
          (status.decidedChannel !== 'web' && status.decidedChannel !== 'phone')
        )
          unavailable();
      },
    };
    try {
      await lease.verify();
      const target = await locate(proposalOf(request), signal);
      await lease.verify();
      if (!Value.Equal(target, request.target)) unavailable();
      signal.throwIfAborted();
      started = true;
      await activate(lease);
      signal.throwIfAborted();
    } catch (error) {
      abort();
      throw error;
    } finally {
      pending.removeEventListener('abort', abort);
      if (started) proposals.delete(request.consentId);
    }
  }
  const service: LiveComputerUseService = {
    ...broker,
    requestActivation,
    async status() {
      return !started && !read() ? { phase: 'unavailable' } : broker.status();
    },
    async stopGrant(target) {
      const key = { ...target };
      const current = broker.currentGrant?.();
      if (!broker.stopGrant || disposed) return false;
      if (
        current &&
        key.activationAttemptId === current.activationAttemptId &&
        (key.grantId === undefined || key.grantId === current.grantId)
      ) {
        started = false;
        invalidate();
      }
      return broker.stopGrant(key);
    },
    async stop() {
      started = false;
      invalidate();
      await broker.stop();
    },
  };
  return {
    service,
    async privateDetails(
      approvalId: string,
      actionDetails: (fence: string) => unknown,
      viewer: { connectionId: string; channel: 'web' | 'phone' },
    ) {
      // Optional, host-only extension. Older approval services cannot authorize private review.
      const service = approvals() as
        | (PoApprovalService & {
            reviewLive?(
              request: typeof viewer & {
                approvalId: string;
                read(input: unknown): Record<string, unknown> | undefined;
              },
            ): Promise<unknown>;
          })
        | undefined;
      const status = await service?.decisionStatus?.(approvalId);
      if (
        !service?.reviewLive ||
        status?.approvalId !== approvalId ||
        status.state !== 'pending' ||
        status.requirement !== 'human'
      )
        return;
      const { liveFenceId, liveExpiresAt } = status;
      if (
        status.operation.kind === 'grant' &&
        status.operation.name === 'live_desktop.high_impact_act' &&
        liveFenceId &&
        liveExpiresAt
      ) {
        const pending = actionDetails(liveFenceId) as { recipient: unknown; action: { kind: string } } | undefined;
        if (!pending || !['press', 'type'].includes(pending.action.kind)) return;
        const value = [
          liveFenceId,
          liveExpiresAt,
          status.operation.name,
          pending.action.kind,
          [pending.recipient, pending.action],
        ];
        const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
        const pin =
          'po-live-pin-v1:' + Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
        return service.reviewLive({
          ...viewer,
          approvalId,
          read(input) {
            const envelope = input as { liveFenceId: string; liveExpiresAt: number; grant: { pin: string } };
            if (
              envelope?.liveFenceId !== liveFenceId ||
              envelope.liveExpiresAt !== liveExpiresAt ||
              Date.now() >= liveExpiresAt ||
              envelope.grant?.pin !== pin
            )
              return;
            const current = actionDetails(liveFenceId) as Record<string, unknown> | undefined;
            if (!current) return;
            const { recipient: _recipient, ...details } = current;
            return details;
          },
        });
      }
      if (status.operation.kind !== 'tool' || status.operation.name !== LIVE_TOOL || status.conflictKey !== conflictKey)
        return;
      return service.reviewLive({
        ...viewer,
        approvalId,
        read(input) {
          const proposal = proposals.get(status.correlationId ?? '');
          if (!proposal || !Value.Equal(input, { consentId: status.correlationId, digest: proposal.digest })) return;
          check(proposal.request);
          const { target, provider, model, billingSource, reason, retention, durationMinutes, capabilities } =
            proposal.request;
          return structuredClone({
            target,
            provider,
            model,
            billingSource,
            reason,
            retention,
            durationMinutes,
            capabilities,
          });
        },
      });
    },
    policy,
    execute,
    refresh,
    dispose() {
      disposed = true;
      unsubscribePolicy?.();
      unfollowContext();
      unfollowApproval();
      invalidate();
    },
  };
}
