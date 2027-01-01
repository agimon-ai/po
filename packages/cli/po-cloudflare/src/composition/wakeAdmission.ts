import type { PoHubSessionExecutionState } from '@agimon-ai/po-core/hubChannel';
import type { WakeAdmission } from '@agimon-ai/po-wake';

export interface WakeAdmissionStarter {
  readonly issuer: string;
  readonly subject: string;
}

export interface WakeAdmissionMessage {
  readonly role: 'custom';
  readonly customType: string;
  readonly content: string;
  readonly display: boolean;
  readonly details?: unknown;
  readonly timestamp: number;
}

export interface WakeAdmissionRuntime {
  submitWorkflowPrompt(
    message: WakeAdmissionMessage,
    actor: { kind: 'member'; issuer: string; subject: string },
    requestId: string,
    verify: () => Promise<void>,
  ): ReturnType<WakeAdmission['submit']>;
}

export interface WakeAdmissionOptions {
  readonly readExecutionState: () => Promise<PoHubSessionExecutionState | undefined>;
  readonly recordedStarter: WakeAdmissionStarter | undefined;
  readonly currentStarter: () => Promise<WakeAdmissionStarter | undefined>;
  readonly getRuntime: () => WakeAdmissionRuntime | undefined;
  readonly assertAuthorized: () => Promise<void>;
  readonly isRefused: () => boolean;
  readonly onRefused: () => Promise<void>;
  readonly setRefusalNotice: (notify: () => Promise<void>) => () => void;
  readonly now?: () => number;
}

/**
 * Shared WakeAdmission factory for PoSessionObject and workerd fixture tests.
 * Enforces refusal latching, starter-takeover fencing, runtime identity checks,
 * and verifyFresh rechecks both before and inside submitWorkflowPrompt.
 */
function hasStarterIdentity(starter: WakeAdmissionStarter | undefined): starter is WakeAdmissionStarter {
  return Boolean(
    starter &&
    typeof starter.issuer === 'string' &&
    starter.issuer.trim().length > 0 &&
    typeof starter.subject === 'string' &&
    starter.subject.trim().length > 0,
  );
}

export function createWakeAdmission(options: WakeAdmissionOptions): WakeAdmission {
  let notified = false;
  const now = options.now ?? Date.now;
  // Cloud cannot isolate a turn from pending decisions. Recheck after async authorization and at placement.
  const requireNormal = async () => {
    const state = await options.readExecutionState();
    if (state?.isIdle !== true || state.hasPendingMessages !== false) throw new Error('session_busy');
    if (state.awaitingInput === true || (state.pendingApprovalCount ?? 0) > 0) throw new Error('host_unattested');
    if (state.awaitingInput !== false || state.pendingApprovalCount !== 0) throw new Error('unscoped_wait');
  };
  const authorize = async () => {
    try {
      await options.assertAuthorized();
      return true;
    } catch {
      await options.onRefused();
      return false;
    }
  };
  const sameStarter = async () => {
    const recorded = options.recordedStarter;
    if (!hasStarterIdentity(recorded)) return false;
    const current = await options.currentStarter();
    if (!hasStarterIdentity(current)) return false;
    return current.issuer === recorded.issuer && current.subject === recorded.subject;
  };
  return {
    onRefused: (notify) => {
      const once = async () => {
        if (notified) return;
        notified = true;
        await notify();
      };
      return options.setRefusalNotice(once);
    },
    authorize,
    submit: async (message, requestId, verifyFresh) => {
      const recordedStarter = options.recordedStarter;
      // A shared wake acts as the recorded member without granting access to private storage.
      if (!(await authorize()) || !hasStarterIdentity(recordedStarter)) return false;
      // Authority reads the stored starter; this runtime submits as the starter it booted with. A take-over
      // that moved the starter leaves this runtime stale until it closes, so it must not wake as anyone.
      if (!(await sameStarter())) return false;
      if (verifyFresh && !(await verifyFresh())) return false;
      await requireNormal();
      const runtime = options.getRuntime();
      if (!runtime) throw new Error('Assistant wake runtime is unavailable.');
      const stale = new Error('Assistant wake is no longer current.');
      const verify = async () => {
        if (!(await authorize()) || !(await sameStarter()) || options.getRuntime() !== runtime)
          throw new Error('Assistant wake authority is unavailable.');
        if (verifyFresh && !(await verifyFresh())) throw stale;
        await requireNormal();
      };
      try {
        return await runtime.submitWorkflowPrompt(
          {
            role: 'custom',
            customType: message.type,
            content: message.text,
            display: message.display ?? true,
            ...(message.details === undefined ? {} : { details: message.details }),
            timestamp: now(),
          },
          { kind: 'member', issuer: recordedStarter.issuer, subject: recordedStarter.subject },
          requestId,
          verify,
        );
      } catch (error) {
        if (options.isRefused() || error === stale) return false;
        throw error instanceof Error ? error : new Error(String(error), { cause: error });
      }
    },
  };
}
