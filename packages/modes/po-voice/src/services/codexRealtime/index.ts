// Copyright 2025 OpenAI
// SPDX-License-Identifier: Apache-2.0
// Modified for Po from codex-rs realtime call creation.

import { CHATGPT_SIGN_IN_HINT } from '@agimon-ai/po-core/chatgptAuth';
import { Context, Effect } from 'effect';

import { LIVE_CANDIDATE_MODEL, LIVE_DEFAULT_MODEL, LIVE_DEFAULT_VOICE } from '../../constants/voice';
import { RealtimeCallError } from '../../dataTypes/voiceServiceErrors';
import type { RealtimeAuth, RealtimeCredentials, RealtimeProvider } from '../../types/realtime';
import { REALTIME_LIMITS } from '../../types/realtime';

const ENDPOINT = 'https://chatgpt.com/backend-api/codex/realtime/calls?intent=quicksilver&architecture=avas';
const DEFAULT_CALL_DEADLINE_MS = 15_000;
const MAX_CALL_DEADLINE_MS = 30_000;
const ORIGINATOR = 'codex_cli_rs';
const USER_AGENT = 'codex_cli_rs/0.180.0 (Mac OS; arm64)';

export interface RealtimeSessionSettings {
  voice?: string;
  model?: string;
}

export interface CodexRealtimeQualificationOptions {
  /** Explicitly opt in to using `gpt-live-1.1-codex` during gated qualification runs. */
  allowCandidateModel?: boolean;
  /** Optional per-call model override for qualification; never changes `LIVE_DEFAULT_MODEL`. */
  model?: string;
}

export interface CodexRealtimeProviderOptions {
  auth: RealtimeAuth;
  fetch: typeof globalThis.fetch;
  deadlineMs?: number;
  /** Read on every call so a settings change reaches the next conversation; unset fields use the defaults. */
  session?: () => RealtimeSessionSettings | Promise<RealtimeSessionSettings>;
  /** Gated model qualification options for verifying candidate models without changing the default. */
  qualification?: CodexRealtimeQualificationOptions;
}

function assertBoundedRequest(sdp: string, instructions: string): void {
  if (!sdp || new TextEncoder().encode(sdp).byteLength > REALTIME_LIMITS.sdpBytes) {
    throw new RealtimeCallError({ message: 'Realtime call SDP is empty or exceeds the configured limit.' });
  }
  if (instructions.length > REALTIME_LIMITS.instructionsCharacters) {
    throw new RealtimeCallError({ message: 'Realtime call instructions exceed the configured limit.' });
  }
}

function abortError(): RealtimeCallError {
  return new RealtimeCallError({ message: 'Realtime call request aborted.' });
}

function cancelResponseBody(response: Response): void {
  if (!response.body || response.body.locked) return;
  void response.body.cancel().catch(() => undefined);
}

function validatedHeader(value: string, label: string): string {
  if (typeof value !== 'string' || !value || value.trim() !== value || /[\r\n\0]/u.test(value)) {
    throw new RealtimeCallError({ message: `Realtime ${label} is invalid.` });
  }
  return value;
}

function requestHeaders(credentials: RealtimeCredentials): Headers {
  const accessToken = validatedHeader(credentials.accessToken, 'access token');
  const accountId = validatedHeader(credentials.accountId, 'account ID');
  return new Headers({
    authorization: `Bearer ${accessToken}`,
    'chatgpt-account-id': accountId,
    'content-type': 'application/json',
    'openai-alpha': 'quicksilver=v2',
    originator: ORIGINATOR,
    'user-agent': USER_AGENT,
  });
}

function loadCredentials(auth: RealtimeAuth, refresh: boolean) {
  return Effect.tryPromise({
    try: (signal) => (refresh ? auth.refresh(signal) : auth.credentials(signal)),
    catch: () => new RealtimeCallError({ message: 'Realtime authorization is unavailable. ' + CHATGPT_SIGN_IN_HINT }),
  });
}

function resolveRealtimeModel(
  settings: RealtimeSessionSettings,
  qualification?: CodexRealtimeQualificationOptions,
): string {
  const model = qualification?.model ?? settings.model ?? LIVE_DEFAULT_MODEL;
  if (typeof model !== 'string' || !model.trim() || model.trim() !== model || /[\r\n\0]/u.test(model)) {
    throw new RealtimeCallError({ message: 'Realtime call model is invalid.' });
  }
  if (model === LIVE_CANDIDATE_MODEL && qualification?.allowCandidateModel !== true) {
    throw new RealtimeCallError({ message: 'Candidate realtime model requires explicit qualification gating.' });
  }
  return model;
}

function requestBody(sdp: string, instructions: string, settings: RealtimeSessionSettings, model: string): string {
  return JSON.stringify({
    sdp,
    session: {
      instructions,
      audio: { output: { voice: settings.voice ?? LIVE_DEFAULT_VOICE } },
      delegation: { type: 'client' },
      model,
    },
  });
}

const readBoundedSdp = Effect.fnUntraced(function* (response: Response) {
  const declaredLength = response.headers.get('content-length');
  const bytes = Number(declaredLength);
  if (declaredLength !== null && (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > REALTIME_LIMITS.sdpBytes)) {
    return yield* Effect.fail(
      new RealtimeCallError({ message: 'Realtime call response exceeds the configured limit.' }),
    );
  }
  const body = response.body;
  if (!body) return yield* Effect.fail(new RealtimeCallError({ message: 'Realtime call response has no SDP.' }));
  const unreadable = () => new RealtimeCallError({ message: 'Realtime call response could not be read.' });
  let complete = false;
  const reader = yield* Effect.acquireRelease(
    Effect.try({ try: () => body.getReader(), catch: unreadable }),
    (reader) =>
      Effect.sync(() => {
        // A stream source can ignore cancellation. Never let it block a provider deadline.
        if (!complete) void reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }),
  );
  const buffer = new Uint8Array(REALTIME_LIMITS.sdpBytes);
  let offset = 0;
  while (true) {
    const { done, value } = yield* Effect.tryPromise({ try: () => reader.read(), catch: unreadable });
    if (done) {
      complete = true;
      break;
    }
    if (value.byteLength > buffer.length - offset)
      return yield* Effect.fail(
        new RealtimeCallError({ message: 'Realtime call response exceeds the configured limit.' }),
      );
    buffer.set(value, offset);
    offset += value.byteLength;
  }
  const sdp = yield* Effect.try({
    try: () => new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset)),
    catch: () => new RealtimeCallError({ message: 'Realtime call response is not valid UTF-8 SDP.' }),
  });
  if (!sdp) return yield* Effect.fail(new RealtimeCallError({ message: 'Realtime call response has no SDP.' }));
  return sdp;
}, Effect.scoped);

function callIdFromLocation(location: string | null): string {
  if (!location) throw new RealtimeCallError({ message: 'Realtime call response is missing its call ID.' });
  const path = location.split('?', 1)[0] ?? '';
  const callId = path
    .split('/')
    .reverse()
    .find((segment) => /^rtc_.+$/u.test(segment) || /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(segment));
  if (!callId || callId.length > REALTIME_LIMITS.identifierCharacters) {
    throw new RealtimeCallError({ message: 'Realtime call response has an invalid call ID.' });
  }
  return callId;
}

function assertNoEndpointOverride(options: CodexRealtimeProviderOptions): void {
  if ('endpoint' in options) throw new RealtimeCallError({ message: 'Realtime call endpoint cannot be overridden.' });
}

export function createCodexRealtimeProvider(options: CodexRealtimeProviderOptions): RealtimeProvider {
  assertNoEndpointOverride(options);
  const deadlineMs = options.deadlineMs ?? DEFAULT_CALL_DEADLINE_MS;

  return {
    terminationMode: 'client_peer_close',
    async createCall(request, signal) {
      assertBoundedRequest(request.sdp, request.instructions);
      if (!Number.isInteger(deadlineMs) || deadlineMs <= 0 || deadlineMs > MAX_CALL_DEADLINE_MS) {
        throw new RealtimeCallError({ message: 'Realtime call deadline is outside the supported range.' });
      }
      if (signal.aborted) throw abortError();
      const program = Effect.gen(function* () {
        const settings = yield* Effect.tryPromise({
          try: () => Promise.resolve(options.session?.() ?? {}),
          catch: () => new RealtimeCallError({ message: 'Realtime call settings are unavailable.' }),
        });
        const model = yield* Effect.try({
          try: () => resolveRealtimeModel(settings, options.qualification),
          catch: (error) =>
            error instanceof RealtimeCallError
              ? error
              : new RealtimeCallError({ message: 'Realtime call model is invalid.' }),
        });
        const body = requestBody(request.sdp, request.instructions, settings, model);
        for (let attempt = 0; attempt < 2; attempt++) {
          const credentials = yield* loadCredentials(options.auth, attempt === 1);
          // A transport can resolve after interruption. Transfer response ownership
          // before resuming the fiber, or cancel it if its scope already closed.
          let received: Response | undefined;
          let closed = false;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              closed = true;
              if (received && !received.bodyUsed) cancelResponseBody(received);
            }),
          );
          const response = yield* Effect.tryPromise({
            try: (owned) =>
              options
                .fetch(ENDPOINT, {
                  method: 'POST',
                  headers: requestHeaders(credentials),
                  body,
                  redirect: 'error',
                  signal: owned,
                })
                .then((value) => {
                  if (closed || owned.aborted || signal.aborted) cancelResponseBody(value);
                  else received = value;
                  return value;
                }),
            catch: () => new RealtimeCallError({ message: 'Realtime call request failed.' }),
          });
          if (response.redirected || (response.status >= 300 && response.status < 400)) {
            return yield* Effect.fail(new RealtimeCallError({ message: 'Realtime call redirect was rejected.' }));
          }
          if (response.status === 401 && attempt === 0) {
            cancelResponseBody(response);
            received = undefined;
            continue;
          }
          if (!response.ok)
            return yield* Effect.fail(
              new RealtimeCallError({ message: 'Realtime call failed with HTTP ' + response.status + '.' }),
            );
          const sdp = yield* readBoundedSdp(response);
          const callId = yield* Effect.try({
            try: () => callIdFromLocation(response.headers.get('location')),
            catch: (error) =>
              error instanceof RealtimeCallError
                ? error
                : new RealtimeCallError({ message: 'Realtime call response has an invalid call ID.' }),
          });
          return { sdp, callId };
        }
        return yield* Effect.fail(new RealtimeCallError({ message: 'Realtime call authorization failed.' }));
      }).pipe(Effect.scoped, Effect.timeoutOrElse({ duration: deadlineMs, orElse: () => Effect.fail(abortError()) }));
      try {
        const call = await Effect.runPromiseWith(Context.empty())(program, { signal });
        if (signal.aborted) throw abortError();
        return call;
      } catch (error) {
        if (signal.aborted) throw abortError();
        throw error;
      }
    },
  };
}
