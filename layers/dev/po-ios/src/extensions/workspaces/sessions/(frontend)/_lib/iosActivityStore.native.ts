import { t } from '@agimon-ai/po-core/native';
import { defineHostStore, defineSessionStore, type WebPluginRuntime } from '@agimon-ai/po-core/native';
import { useSyncExternalStore } from 'react';

import {
  iosActivityChannel as channel,
  iosLifecycles,
  iosUiService,
  type IosActivityPayload,
  type IosBuildShareReply,
  type IosFrameReply,
} from '../../../../../types/iosUi';
import { shareFailureNotice, type IosShareReason } from './iosViewModel';

export const iosActivityPending: IosActivityPayload = { supported: false, devices: [] };

export const iosActivity = defineSessionStore<IosActivityPayload>(iosActivityPending);

export function useIosActivity(sessionId: string | null): IosActivityPayload {
  const snapshot = () => iosActivity.select(iosActivity.store.state, sessionId);
  return useSyncExternalStore(iosActivitySource.subscribe, snapshot, snapshot);
}

export const iosActivityChannel = iosActivity.channel<IosActivityPayload>({
  channel,
  parse(input) {
    if (typeof input !== 'object' || input === null) return null;
    const value = input as IosActivityPayload;
    if (typeof value.supported !== 'boolean' || !Array.isArray(value.devices)) return null;
    if (
      !value.devices.every(
        (device) =>
          device &&
          typeof device.id === 'string' &&
          typeof device.name === 'string' &&
          typeof device.detail === 'string' &&
          ['simulator', 'device'].includes(device.kind) &&
          ['owned', 'other-session', 'available', 'disconnected'].includes(device.state) &&
          ['available', 'unsupported'].includes(device.capture) &&
          (device.leaseId === undefined || typeof device.leaseId === 'string') &&
          (device.model === undefined || typeof device.model === 'string') &&
          (device.runtime === undefined || typeof device.runtime === 'string') &&
          (device.lifecycle === undefined || (iosLifecycles as readonly string[]).includes(device.lifecycle)),
      )
    )
      return null;
    if (
      value.build &&
      (typeof value.build.id !== 'string' ||
        typeof value.build.name !== 'string' ||
        typeof value.build.artifactPath !== 'string' ||
        typeof value.build.size !== 'number' ||
        typeof value.build.registeredAt !== 'string')
    )
      return null;
    // Reconstruct the admitted DTO. Bearer URLs and other wire fields never enter the store.
    return {
      supported: value.supported,
      devices: value.devices.map(({ id, name, detail, model, runtime, lifecycle, kind, state, capture, leaseId }) => ({
        id,
        name,
        detail,
        ...(model !== undefined ? { model } : {}),
        ...(runtime !== undefined ? { runtime } : {}),
        ...(lifecycle !== undefined ? { lifecycle } : {}),
        kind,
        state,
        capture,
        ...(state === 'owned' && leaseId ? { leaseId } : {}),
      })),
      ...(value.build
        ? {
            build: {
              id: value.build.id,
              name: value.build.name,
              size: value.build.size,
              artifactPath: value.build.artifactPath,
              registeredAt: value.build.registeredAt,
            },
          }
        : {}),
      ...(typeof value.error === 'string' ? { error: value.error } : {}),
    };
  },
  reduce: (_current, payload) => payload,
});

export const iosActivitySource = {
  subscribe: (listener: () => void) => {
    const subscription = iosActivity.store.subscribe(listener);
    return () => subscription.unsubscribe();
  },
  isActive(sessionId: string | null) {
    return iosActivity.select(iosActivity.store.state, sessionId).devices.some((device) => device.state === 'owned');
  },
};

const invoker = defineHostStore<WebPluginRuntime['invokeServerMethod'] | undefined>(undefined);

export function startIosRuntime(runtime: WebPluginRuntime): () => void {
  const invoke: WebPluginRuntime['invokeServerMethod'] = (call) => runtime.invokeServerMethod(call);
  invoker.update(() => invoke);
  return () => invoker.update((current) => (current === invoke ? undefined : current));
}

async function call(sessionId: string, method: 'frame' | 'shareBuild', input: unknown): Promise<unknown> {
  const invoke = invoker.store.state;
  if (!invoke) throw new Error(t('ios.ui.iOSIsNotConnected', 'iOS is not connected.'));
  return invoke({ mount: { scope: 'session', sessionId }, service: iosUiService, method, input });
}

export async function fetchIosFrame(sessionId: string, leaseId: string, since?: string): Promise<IosFrameReply> {
  try {
    const reply = (await call(sessionId, 'frame', { leaseId, ...(since ? { since } : {}) })) as IosFrameReply;
    if (
      reply?.state === 'ok' &&
      typeof reply.src === 'string' &&
      /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(reply.src) &&
      typeof reply.hash === 'string' &&
      typeof reply.capturedAt === 'number'
    )
      return reply;
    if (
      reply?.state === 'unchanged' &&
      since !== undefined &&
      typeof reply.hash === 'string' &&
      typeof reply.capturedAt === 'number'
    )
      return reply;
    if (reply?.state === 'released') return { state: 'released' };
    if (reply?.state === 'capture-unavailable')
      return {
        state: 'capture-unavailable',
        get message() {
          return t('ios.ui.screenCaptureIsUnavailable', 'Screen capture is unavailable.');
        },
      };
  } catch {
    /* Transport failure is shown without retaining server errors or URLs. */
  }
  return {
    state: 'error',
    get message() {
      return t('ios.ui.couldNotReachTheSimulatorWaitingTo', 'Could not reach the simulator. Waiting to reconnect.');
    },
  };
}

/** Action-local only. The ephemeral URL is never written to plugin state or logs. */
export async function shareIosBuild(sessionId: string, buildId: string): Promise<IosBuildShareReply> {
  try {
    const reply = (await call(sessionId, 'shareBuild', { buildId })) as IosBuildShareReply;
    if (
      reply?.ok === true &&
      typeof reply.url === 'string' &&
      /^https?:\/\//.test(reply.url) &&
      typeof reply.expiresAt === 'number' &&
      reply.expiresAt > Date.now()
    )
      return reply;
    if (
      reply?.ok === false &&
      (reply.reason === 'remote-off' ||
        reply.reason === 'changed' ||
        reply.reason === 'missing' ||
        reply.reason === 'unavailable')
    ) {
      const reason: IosShareReason = reply.reason;
      return {
        ok: false,
        reason,
        get message() {
          return shareFailureNotice(reason, false, t);
        },
      };
    }
  } catch {
    /* No bearer URLs in exception text. */
  }
  return {
    ok: false,
    reason: 'unavailable',
    get message() {
      return shareFailureNotice('unavailable', false, t);
    },
  };
}
