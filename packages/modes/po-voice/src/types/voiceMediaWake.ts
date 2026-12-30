import { isPoClientToken, poClientMetadataFrom, type SessionStore } from '@agimon-ai/po-core/native';
import { Context, Deferred, Effect } from 'effect';

import type { VoiceMediaWake } from './clientMedia';

export function parseVoiceMediaWakePayload(input: unknown): VoiceMediaWake | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  if (Object.keys(record).some((key) => !['deviceId', 'eventEpoch', 'sequence'].includes(key))) return null;
  if (
    (record.deviceId !== undefined && !isPoClientToken(record.deviceId)) ||
    typeof record.eventEpoch !== 'string' ||
    record.eventEpoch.length === 0 ||
    record.eventEpoch.length > 200 ||
    !Number.isSafeInteger(record.sequence) ||
    (record.sequence as number) < 0
  )
    return null;
  return {
    eventEpoch: record.eventEpoch,
    sequence: record.sequence as number,
    ...(record.deviceId === undefined ? {} : { deviceId: record.deviceId as string }),
  };
}

export function waitForMediaWake(
  wakes: SessionStore<VoiceMediaWake | undefined>,
  sessionId: string,
  eventEpoch: string,
  after: number,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<VoiceMediaWake | undefined> {
  const matchingWake = (): VoiceMediaWake | undefined => {
    const wake = wakes.select(wakes.store.state, sessionId);
    return wake?.eventEpoch === eventEpoch && wake.sequence > after ? wake : undefined;
  };
  const current = matchingWake();
  if (current !== undefined || signal.aborted) return Promise.resolve(current);

  const wait = Effect.scoped(
    Effect.gen(function* () {
      const wake = Deferred.makeUnsafe<VoiceMediaWake>();
      const check = (): void => {
        const value = matchingWake();
        if (value) Deferred.doneUnsafe(wake, Effect.succeed(value));
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => wakes.store.subscribe(check)),
        (subscription) => Effect.sync(() => subscription.unsubscribe()),
      );
      check();
      return yield* Deferred.await(wake);
    }),
  );
  return Effect.runPromiseWith(Context.empty())(
    wait.pipe(Effect.timeoutOrElse({ duration: timeoutMs, orElse: () => Effect.undefined })),
    { signal },
  ).catch((error: unknown) => {
    if (signal.aborted) return undefined;
    throw error;
  });
}

/** Defense in depth for page stores receiving device-filtered hub frames. */
export function voiceMediaDeviceMatchesClient(
  deviceId: string | undefined,
  encodedMetadata: string | undefined,
): boolean {
  const client = poClientMetadataFrom({ header: encodedMetadata });
  return client.status === 'ok' && client.metadata.deviceId === deviceId;
}
