import { Data, Effect, Result } from 'effect';
import { Base64 } from 'effect/encoding';

import { cliHost, type BrokerLockOwnership } from '../../bin/hostBootstrap';
import type { OrgLibraryAccount, OrgLibrarySnapshot } from '../../composition/orgPluginLibrary';

type Transport = Pick<typeof process, 'send' | 'connected' | 'on' | 'off'> & {
  readonly versions?: Partial<Record<string, string | undefined>>;
  readonly env?: Record<string, string | undefined>;
};

function parseBrokerLock(value: unknown): BrokerLockOwnership | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.ownerId !== 'string' ||
    record.ownerId.length === 0 ||
    typeof record.generation !== 'number' ||
    !Number.isInteger(record.generation) ||
    record.generation < 1
  ) {
    return undefined;
  }
  return { ownerId: record.ownerId, generation: record.generation };
}

class OrgPluginLibraryFailure extends Data.TaggedError('OrgPluginLibraryFailure')<{ readonly cause: unknown }> {}

/** The inherited parent IPC channel (Mode 1 po-web or Mode 2 Desktop) is the authority, not an env flag or browser key. */
export function createOrgPluginLibraryBinding(
  transport: Transport,
  environment?: Record<string, string | undefined>,
): OrgLibraryAccount | undefined {
  const isElectron = Boolean(transport.versions?.electron);
  // An admitted environment is authoritative; the process environment is only the default, never a fallback for it.
  const isNodeBroker = (environment ?? transport.env)?.PO_ORG_LIBRARY_IPC === '1';
  if (!transport.send || !transport.connected || (!isElectron && !isNodeBroker)) return undefined;
  const call = async (action: string, pin?: unknown): Promise<unknown> => {
    const outcome = await cliHost.run(
      Effect.callback<unknown, OrgPluginLibraryFailure>((resume) => {
        const requestId = crypto.randomUUID();
        let settled = false;
        const cleanup = () => {
          clearTimeout(timer);
          transport.off('message', onMessage);
          transport.off('disconnect', onDisconnect);
        };
        const finish = (error?: unknown, value?: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (error !== undefined) resume(Effect.fail(new OrgPluginLibraryFailure({ cause: error })));
          else resume(Effect.succeed(value));
        };
        const onDisconnect = () => finish(new Error('Desktop account disconnected.'));
        const onMessage = (value: unknown) => {
          if (!value || typeof value !== 'object') return;
          const message = value as Record<string, unknown>;
          if (message.type !== 'po:org-library:response' || message.version !== 1 || message.requestId !== requestId)
            return;
          if (message.ok !== true)
            finish(
              Object.assign(new Error(typeof message.error === 'string' ? message.error : 'Plugin library failed.'), {
                status: message.status,
                offline: message.offline,
              }),
            );
          else finish(undefined, message.value);
        };
        const timer = setTimeout(
          () => finish(Object.assign(new Error('Desktop library request timed out.'), { offline: true })),
          65_000,
        );
        transport.on('message', onMessage);
        transport.on('disconnect', onDisconnect);
        try {
          transport.send!(
            { type: 'po:org-library:request', version: 1, requestId, action, ...(pin ? { pin } : {}) },
            (error: Error | null) => {
              if (error) finish(error);
            },
          );
        } catch (error) {
          finish(error);
        }
        return Effect.sync(() => {
          settled = true;
          cleanup();
        });
      }).pipe(Effect.result),
    );
    if (Result.isFailure(outcome)) throw outcome.failure.cause;
    return outcome.success;
  };
  return {
    onChanged(callback) {
      const listener = (value: unknown) => {
        const message = value as { type?: unknown; version?: unknown } | null;
        if (message?.type === 'po:org-library:changed' && message.version === 1) callback();
      };
      transport.on('message', listener);
      return () => {
        transport.off('message', listener);
      };
    },
    async status() {
      const value = (await call('status')) as {
        signedIn?: unknown;
        verified?: unknown;
        offline?: unknown;
        unavailable?: unknown;
        issuer?: unknown;
        org?: unknown;
        subject?: unknown;
        cloud?: unknown;
        brokerLock?: unknown;
      } | null;
      if (
        !value ||
        typeof value.signedIn !== 'boolean' ||
        (value.signedIn && (typeof value.issuer !== 'string' || typeof value.org !== 'string'))
      )
        throw new Error('Invalid Desktop account status.');
      const brokerLock = parseBrokerLock(value.brokerLock);
      return {
        signedIn: value.signedIn && value.cloud !== false,
        ...(typeof value.verified === 'boolean' ? { verified: value.verified } : {}),
        ...(typeof value.offline === 'boolean' ? { offline: value.offline } : {}),
        ...(typeof value.unavailable === 'boolean' ? { unavailable: value.unavailable } : {}),
        ...(typeof value.issuer === 'string' ? { issuer: value.issuer } : {}),
        ...(typeof value.subject === 'string' ? { subject: value.subject } : {}),
        ...(typeof value.org === 'string' ? { org: value.org } : {}),
        ...(brokerLock ? { brokerLock } : {}),
      };
    },
    async list() {
      return (await call('list')) as OrgLibrarySnapshot;
    },
    async download(pin) {
      const value = await call('download', pin);
      if (typeof value !== 'string' || value.length > 45 * 1024 * 1024)
        throw new Error('Invalid Desktop plugin archive.');
      return Result.getOrThrow(Base64.decode(value));
    },
  };
}
