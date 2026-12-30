import type { ChildProcess } from 'node:child_process';
import { Writable } from 'node:stream';

import { ComputerUseHost } from '../services/computerUseHost';
import {
  COMPUTER_USE_IPC_CANCEL,
  COMPUTER_USE_IPC_REQUEST,
  COMPUTER_USE_IPC_RESPONSE,
  COMPUTER_USE_IPC_VERSION,
  COMPUTER_USE_MAX_IPC_BYTES,
  type ComputerUseDesktopOperation,
  type ComputerUseDesktopRequest,
} from '../types/computerUse';
import { DESKTOP_PERMISSIONS_IPC_REQUEST, type DesktopPermission, isDesktopPermission } from '../types/permissions';

const OPERATIONS = new Set<ComputerUseDesktopOperation>(['status', 'targets', 'activate', 'observe', 'act', 'stop']);
const CONTROLS = new Set(['pause', 'resume', 'seal', 'set_cursor_speed', 'lease_status', 'resync_sequence']);
const MAX_ACTIVE_REQUESTS = 128;

function messageBytes(value: unknown): number {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? Number.POSITIVE_INFINITY : new TextEncoder().encode(json).byteLength;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function parseRequest(value: unknown, version: number): ComputerUseDesktopRequest | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  if (messageBytes(value) > COMPUTER_USE_MAX_IPC_BYTES) return undefined;
  const candidate = value as Record<string, unknown>;
  if (
    candidate.version !== version ||
    typeof candidate.requestId !== 'string' ||
    candidate.requestId === '' ||
    candidate.requestId.length > 128 ||
    typeof candidate.sessionId !== 'string' ||
    candidate.sessionId === '' ||
    candidate.sessionId.length > 256 ||
    typeof candidate.operation !== 'string' ||
    !(
      (candidate.type === COMPUTER_USE_IPC_REQUEST &&
        (OPERATIONS.has(candidate.operation as ComputerUseDesktopOperation) ||
          (version === 2 && (candidate.operation === 'annotate' || candidate.operation === 'verify_window')))) ||
      (version === 2 &&
        ((candidate.type === 'po:computer-use:control' && CONTROLS.has(candidate.operation)) ||
          (candidate.type === 'po:computer-use:emergency-stop' && candidate.operation === 'emergency_stop')))
    )
  ) {
    return undefined;
  }
  return candidate as unknown as ComputerUseDesktopRequest;
}

function cancelledRequestId(value: unknown): string | undefined {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    messageBytes(value) > COMPUTER_USE_MAX_IPC_BYTES
  )
    return undefined;
  const candidate = value as Record<string, unknown>;
  return candidate.type === COMPUTER_USE_IPC_CANCEL &&
    (candidate.version === 1 || candidate.version === 2) &&
    typeof candidate.requestId === 'string' &&
    candidate.requestId.length > 0 &&
    candidate.requestId.length <= 128
    ? candidate.requestId
    : undefined;
}

/** A permissions read (no `permission`) or one permission request; undefined when malformed. */
function permissionsRequest(value: unknown): { requestId: string; permission?: DesktopPermission } | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  if (messageBytes(value) > COMPUTER_USE_MAX_IPC_BYTES) return undefined;
  const candidate = value as Record<string, unknown>;
  if (
    candidate.type !== DESKTOP_PERMISSIONS_IPC_REQUEST ||
    (candidate.version !== 1 && candidate.version !== 2) ||
    typeof candidate.requestId !== 'string' ||
    candidate.requestId === '' ||
    candidate.requestId.length > 128 ||
    (candidate.permission !== undefined && !isDesktopPermission(candidate.permission))
  ) {
    return undefined;
  }
  return candidate.permission === undefined
    ? { requestId: candidate.requestId }
    : { requestId: candidate.requestId, permission: candidate.permission as DesktopPermission };
}
export interface ComputerUseHostBridge {
  close(): Promise<void>;
}

export function attachComputerUseHostBridge(
  child: ChildProcess,
  host: ComputerUseHost,
  onNotice: (message: string) => void = () => undefined,
  desktopToken?: string,
): ComputerUseHostBridge {
  if (typeof child.send !== 'function') {
    throw new Error('Desktop computer-use requires the headless server IPC boundary.');
  }
  let closed = false;
  let version: 1 | 2 = 1;
  let negotiated = false;
  let emergencyBusy = false;
  const pipe = child.stdio?.[4];
  const frames = pipe instanceof Writable ? pipe : undefined;
  frames?.on('error', () => {
    onNotice('Desktop frame channel closed.');
    void host.revoke('frame_pipe_lost');
  });
  const unsubscribePolicy = host.subscribePolicy((change) => {
    if (version === 2 && !closed && child.connected)
      child.send?.({ type: 'po:computer-use:policy', version, ...change });
  });
  const unsubscribeLive = host.subscribeLive((sessionId, value) => {
    if (closed || !child.connected || version !== 2) return;
    child.send?.({ type: 'po:computer-use:control-event', version, sessionId, ...value });
  });
  let normalCount = 0,
    controlCount = 0;
  const activeRequests = new Map<string, AbortController>();
  const revokeHost = (reason: string): void => {
    for (const controller of activeRequests.values()) controller.abort();
    activeRequests.clear();
    void host.revoke(reason);
  };
  const unsubscribeAvailability = host.subscribeAvailability(() => {
    if (!closed && child.connected)
      child.send?.({
        type: 'po:computer-use:availability',
        version: COMPUTER_USE_IPC_VERSION,
        enabled: host.enabled,
      });
  });
  const revoke = (): void => {
    unsubscribeAvailability();
    unsubscribePolicy();
    unsubscribeLive();
    revokeHost('headless_disconnected');
  };
  const onMessage = (value: unknown): void => {
    if (closed) return;
    // The Electron bridge shares this channel and answers its own messages.
    if (String((value as { type?: unknown } | null)?.type).startsWith('po:electron:')) return;
    if (desktopToken !== undefined && typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const hello = value as Record<string, unknown>;
      if (
        !negotiated &&
        hello.type === 'po:computer-use:hello' &&
        hello.version === COMPUTER_USE_IPC_VERSION &&
        typeof hello.requestId === 'string' &&
        hello.requestId.length > 0 &&
        hello.requestId.length <= 128 &&
        messageBytes(value) <= COMPUTER_USE_MAX_IPC_BYTES
      ) {
        negotiated = true;
        version = Array.isArray(hello.versions) && hello.versions.includes(2) ? 2 : 1;
        child.send?.({
          type: 'po:computer-use:ready',
          version,
          ...(version === 2 ? { liveDesktopProtocol: 11, policy: host.policy, ...(frames ? { frameFd: 4 } : {}) } : {}),
          requestId: hello.requestId,
          token: desktopToken,
          enabled: host.enabled,
        });
        return;
      }
    }
    if (
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      messageBytes(value) <= COMPUTER_USE_MAX_IPC_BYTES &&
      (value as Record<string, unknown>).type === 'po:computer-use:close' &&
      (value as Record<string, unknown>).version === version
    ) {
      revokeHost('headless_closed');
      return;
    }
    if ((value as { version?: unknown } | null)?.version !== version) return;
    const permissions = host.permissions;
    const permissionsMessage = permissions === undefined ? undefined : permissionsRequest(value);
    if (permissions !== undefined && permissionsMessage !== undefined) {
      const { requestId, permission } = permissionsMessage;
      const reply = (body: { ok: true; result: unknown } | { ok: false; error: string }): void => {
        if (!closed)
          child.send?.({
            type: COMPUTER_USE_IPC_RESPONSE,
            version: (value as { version: number }).version,
            requestId,
            ...body,
          });
      };
      void (
        permission === undefined ? Promise.resolve().then(() => permissions.read()) : permissions.request(permission)
      ).then(
        (result) => reply({ ok: true, result }),
        (error: unknown) => reply({ ok: false, error: error instanceof Error ? error.message : String(error) }),
      );
      return;
    }
    const cancelled = cancelledRequestId(value);
    if (cancelled !== undefined) {
      activeRequests.get(cancelled)?.abort();
      return;
    }
    const request = parseRequest(value, version);
    const control = request?.type === 'po:computer-use:control',
      normal = request?.type === COMPUTER_USE_IPC_REQUEST,
      emergency = request?.type === 'po:computer-use:emergency-stop';
    if (
      request === undefined ||
      activeRequests.has(request.requestId) ||
      (normal && normalCount >= MAX_ACTIVE_REQUESTS) ||
      (control && controlCount >= 16) ||
      (emergency && emergencyBusy)
    ) {
      onNotice('rejected an invalid computer-use IPC message');
      return;
    }
    if (emergency) emergencyBusy = true;
    if (normal) normalCount++;
    if (control) controlCount++;
    const controller = new AbortController();
    activeRequests.set(request.requestId, controller);
    void host
      .handle(request, controller.signal)
      .then(
        (response) => {
          if (!closed && child.connected !== false) child.send?.(response);
        },
        (error: unknown) =>
          onNotice(`computer-use host request failed (${error instanceof Error ? error.message : String(error)})`),
      )
      .finally(() => {
        if (emergency) emergencyBusy = false;
        if (normal) normalCount--;
        if (control) controlCount--;
        activeRequests.delete(request.requestId);
      });
  };

  child.on('message', onMessage);
  child.on('disconnect', revoke);
  child.on('exit', revoke);

  return {
    async close() {
      if (closed) return;
      closed = true;
      unsubscribeAvailability();
      unsubscribePolicy();
      unsubscribeLive();
      child.off('message', onMessage);
      child.off('disconnect', revoke);
      child.off('exit', revoke);
      for (const controller of activeRequests.values()) controller.abort();
      activeRequests.clear();
      await host.revoke('desktop_stopping');
    },
  };
}
