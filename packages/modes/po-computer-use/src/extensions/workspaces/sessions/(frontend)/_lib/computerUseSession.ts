import type {
  defineSessionStore,
  liveDesktopConsent,
  SessionChannelContribution,
  SessionStore,
} from '@agimon-ai/po-core/web';

import {
  computerUseChannelType,
  type ComputerUseChannelPayload,
  type CursorSpeed,
} from '../../../../../types/computerUseApi';

export const LIVE_COMMAND_TIMEOUT_MS = 10_000;

export interface ComputerUseSession extends ComputerUseChannelPayload {
  readonly pending?: {
    readonly action: 'stop' | 'resume' | 'set_cursor_speed';
    readonly speed?: CursorSpeed;
    readonly deadline: number;
    readonly failed?: boolean;
    readonly sendFailed?: boolean;
  };
  readonly stopConfirmed?: true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function reconcile(current: ComputerUseSession, payload: ComputerUseChannelPayload): ComputerUseSession {
  const { pending } = current;
  const { state } = payload;
  // A Stop from Voice, another viewer or Desktop needs the same escalation timer.
  if (
    state.live &&
    state.phase === 'stopping' &&
    (pending?.action !== 'stop' || state.requestId !== current.state.requestId)
  )
    return { ...payload, pending: { action: 'stop', deadline: Date.now() + LIVE_COMMAND_TIMEOUT_MS } };
  if (state.phase === 'inactive' && (pending?.action === 'stop' || current.stopConfirmed))
    return { ...payload, stopConfirmed: true };
  if (!pending || state.requestId !== current.state.requestId) return payload;
  if (
    pending.action !== 'stop' &&
    (payload.owner !== true ||
      state.epoch !== current.state.epoch ||
      state.phase !== current.state.phase ||
      (pending.speed && state.live?.cursorSpeed === pending.speed))
  )
    return payload;
  return { ...payload, pending };
}

export function createComputerUseStore(
  define: typeof defineSessionStore,
  consent: typeof liveDesktopConsent,
): {
  computerUse: SessionStore<ComputerUseSession>;
  computerUseChannel: SessionChannelContribution;
} {
  const store = define<ComputerUseSession>({
    state: { sessionId: '', revision: 0, wake: 0, phase: 'inactive' },
    targets: [],
  });
  const channel = store.channel<ComputerUseChannelPayload>({
    channel: computerUseChannelType,
    parse(input) {
      if (!isRecord(input) || !isRecord(input.state) || !Array.isArray(input.targets)) return null;
      if (typeof input.state.phase !== 'string' || typeof input.state.revision !== 'number') return null;
      const { pending: _pending, stopConfirmed: _confirmed, ...payload } = input;
      return payload as unknown as ComputerUseChannelPayload;
    },
    reduce: reconcile,
  });
  return {
    computerUse: {
      ...store,
      drop(sessionId: string) {
        store.drop(sessionId);
        consent.drop(sessionId);
      },
      reset() {
        store.reset();
        consent.reset();
      },
    },
    computerUseChannel: {
      ...channel,
      drop(sessionId: string) {
        channel.drop(sessionId);
        consent.drop(sessionId);
      },
      apply(sessionId: string, payload: unknown) {
        if (isRecord(payload) && 'liveDetails' in payload) {
          const reply = payload.liveDetails;
          if (payload.owner === true && isRecord(reply) && typeof reply.approvalId === 'string') {
            consent.privateReplies.publish(sessionId, reply.approvalId, reply.details);
          }
          return;
        }
        channel.apply(sessionId, payload);
        const { owner, liveEnabled, liveControl, vision, busy, state, targets } = store.select(
          store.store.state,
          sessionId,
        );
        if (owner !== true) {
          consent.drop(sessionId);
          return;
        }
        const { phase, target, live } = state;
        consent.update(sessionId, () => ({
          owner,
          liveEnabled,
          liveControl,
          vision,
          busy,
          targets,
          state: {
            sessionId,
            phase,
            target,
            ...(live ? { live: { retention: live.retention, control: live.control } } : {}),
          },
        }));
      },
    },
  };
}
