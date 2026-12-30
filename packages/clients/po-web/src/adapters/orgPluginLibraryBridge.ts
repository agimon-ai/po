import type { BrokerLockOwnership } from '@agimon-ai/po-host-node';
import { Base64 } from 'effect/encoding';

import type { BrowserAccount } from '../types/browserAccount';
import { defaultWebLogger } from '../types/logger';

export const DEFAULT_MAX_PENDING_REQUESTS = 8;
export const DEFAULT_MAX_QUEUED_RESPONSES = 16;

export interface OrgPluginLibraryBridgeOptions {
  /** Maximum number of concurrent in-flight IPC requests (default 8). */
  maxPendingRequests?: number;
  /** Maximum number of queued IPC responses awaiting backpressure drain (default 16). */
  maxQueuedResponses?: number;
  onNotice?: (message: string) => void;
}

export interface OrgPluginLibraryBridgeHandle {
  notifyChanged(): void;
}

function resolvePositiveInt(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < 1) {
    throw new RangeError(`${name} must be a positive integer.`);
  }
  return resolved;
}

/** Minimal parent-side IPC channel shape satisfied by Node's ChildProcess and test fakes. */
export interface OrgPluginLibraryIpcChild {
  readonly connected: boolean;
  on(event: 'message', listener: (value: unknown) => void): unknown;
  once(event: 'disconnect' | 'exit' | 'close', listener: () => void): unknown;
  off(event: 'message', listener: (value: unknown) => void): unknown;
  off(event: 'disconnect' | 'exit' | 'close', listener: () => void): unknown;
  send(message: Record<string, unknown>, callback?: (error: Error | null) => void): boolean;
}

/** Attaches the Mode 1 parent IPC bridge for po:org-library:* without serializing cookies over IPC. */
export function attachOrgPluginLibraryBridge(
  child: OrgPluginLibraryIpcChild,
  account: () => BrowserAccount | undefined,
  brokerLock?: BrokerLockOwnership,
  options: OrgPluginLibraryBridgeOptions = {},
): OrgPluginLibraryBridgeHandle {
  const maxPendingRequests = resolvePositiveInt(
    options.maxPendingRequests,
    DEFAULT_MAX_PENDING_REQUESTS,
    'maxPendingRequests',
  );
  const maxQueuedResponses = resolvePositiveInt(
    options.maxQueuedResponses,
    DEFAULT_MAX_QUEUED_RESPONSES,
    'maxQueuedResponses',
  );
  const bridgeAbort = new AbortController();
  const responseQueue: Record<string, unknown>[] = [];
  let pending = 0;
  let closed = false;
  let nextSendId = 0;
  let waitingSendId: number | undefined;
  let changedQueued = false;

  const cancel = (): void => {
    if (closed) return;
    closed = true;
    waitingSendId = undefined;
    changedQueued = false;
    responseQueue.length = 0;
    bridgeAbort.abort(new Error('IPC channel disconnected.'));
    child.off('message', onMessage);
    child.off('disconnect', cancel);
    child.off('exit', cancel);
    child.off('close', cancel);
  };

  const warn = options.onNotice ?? ((message: string) => defaultWebLogger.warn(message));
  const sendFailure = 'Org plugin library IPC send failed; bridge closed.';
  const drain = (): void => {
    while (!closed && waitingSendId === undefined && responseQueue.length > 0) {
      if (!child.connected) {
        cancel();
        return;
      }
      const next = responseQueue.shift()!;
      if (next.type === 'po:org-library:changed') changedQueued = false;
      const sendId = ++nextSendId;
      let settled = false;
      let ok = true;
      try {
        ok = child.send(next, (error) => {
          if (settled || closed) return;
          if (error) {
            cancel();
            return warn(sendFailure);
          }
          settled = true;
          if (waitingSendId === sendId) {
            waitingSendId = undefined;
            drain();
          }
        });
      } catch {
        cancel();
        return warn(sendFailure);
      }
      if (!closed && !ok && !settled) {
        waitingSendId = sendId;
      }
    }
  };

  const enqueue = (payload: Record<string, unknown>): void => {
    if (closed) return;
    if (!child.connected) {
      cancel();
      return;
    }
    if (payload.type === 'po:org-library:changed') {
      if (changedQueued) return;
      if (responseQueue.length >= maxQueuedResponses) return;
      changedQueued = true;
      responseQueue.push(payload);
    } else {
      if (responseQueue.length >= maxQueuedResponses) return;
      responseQueue.push(payload);
    }
    drain();
  };

  const onMessage = (value: unknown): void => {
    if (closed) return;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const message = value as Record<string, unknown>;
    if (
      message.type !== 'po:org-library:request' ||
      message.version !== 1 ||
      typeof message.requestId !== 'string' ||
      message.requestId.length > 128
    ) {
      return;
    }
    const respond = (result: Record<string, unknown>) => {
      enqueue({ type: 'po:org-library:response', version: 1, requestId: message.requestId, ...result });
    };
    if (pending >= maxPendingRequests) {
      respond({ ok: false, error: 'Plugin library is busy.' });
      return;
    }
    pending += 1;
    void (async () => {
      try {
        const owner = account();
        if (!owner) throw new Error('Local cloud account is not ready.');
        if (closed || !child.connected) return;
        if (message.action === 'status') {
          const state = await owner.state();
          if (closed || !child.connected) return;
          respond({
            ok: true,
            value: {
              ...state.account,
              ...(brokerLock ? { brokerLock } : {}),
            },
          });
        } else if (message.action === 'list') {
          const list = await owner.listOrgPlugins(bridgeAbort.signal);
          if (closed || !child.connected) return;
          respond({ ok: true, value: list });
        } else if (message.action === 'download') {
          const input = message.pin as Record<string, unknown> | undefined;
          const snapshot = await owner.listOrgPlugins(bridgeAbort.signal);
          if (closed || !child.connected) return;
          const release = snapshot.releases.find(
            (candidate) =>
              !candidate.removed &&
              input?.issuer === snapshot.origin &&
              ['org', 'personalOwner', 'name', 'version', 'sha256', 'integrity'].every(
                (key) => input?.[key] === candidate[key as keyof typeof candidate],
              ),
          );
          if (!release) throw new Error('This exact release is not in the signed-in library.');
          const bytes = await owner.downloadOrgPlugin(snapshot.origin, release, bridgeAbort.signal);
          if (closed || !child.connected) return;
          respond({ ok: true, value: Base64.encode(bytes) });
        } else {
          throw new Error('Invalid plugin library action.');
        }
      } catch (error) {
        if (closed || !child.connected) return;
        respond({
          ok: false,
          error: error instanceof Error ? error.message : 'Plugin library request failed.',
          status: (error as { status?: unknown }).status,
          offline: error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError'),
        });
      } finally {
        pending -= 1;
      }
    })();
  };

  child.on('message', onMessage);
  child.once('disconnect', cancel);
  child.once('exit', cancel);
  child.once('close', cancel);

  return {
    notifyChanged() {
      enqueue({ type: 'po:org-library:changed', version: 1 });
    },
  };
}
