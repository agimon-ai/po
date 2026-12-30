/*
 * Portions of this file are adapted from OpenAI Codex at commit 5ecb3afd1b, by way of po-voice.
 * Copyright OpenAI. Licensed under the Apache License, Version 2.0.
 */

import { Cause, Effect, Exit, Schema } from 'effect';

import { CredentialReadFailure } from '../../dataTypes/CredentialReadFailure';
import { PoFeatureAuthError } from '../../dataTypes/PoFeatureAuthError';
import { CODEX_PROVIDER_ID, isPoFeatureAuthError, type PoFeatureAuthProviderId } from '../../schemas/featureAuth';

export const CHATGPT_AUTH_PROVIDER_NAME = 'OpenAI Codex';
export const CHATGPT_SIGN_IN_HINT = `Sign in to ${CHATGPT_AUTH_PROVIDER_NAME} under Settings > Providers.`;

/** Where a feature reads the shared sign-in: a session's or the hub's Pi model runtime. */
export interface ChatgptAuthSource {
  readonly providerId?: PoFeatureAuthProviderId;
  available(): boolean;
  getAuth(signal?: AbortSignal): Promise<{ auth: { apiKey?: string } } | undefined>;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads a JSON body without buffering more than `limit` bytes. Errors are generic; callers map them. */
export async function readBoundedJson(response: Response, limit: number, signal?: AbortSignal): Promise<unknown> {
  if (!response.body) throw new Error('Response has no body.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let text = '';
  let length = 0;
  // Cancel a pending read even if the response body is not wired to the fetch signal.
  const cancel = () => reader.cancel().catch(() => undefined);
  let abortCleanup: Promise<void> | undefined;
  const onAbort = () => {
    abortCleanup = cancel();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    while (true) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > limit) throw new Error('Response body is too large.');
      text += decoder.decode(value, { stream: true });
    }
    signal?.throwIfAborted();
    return JSON.parse(text + decoder.decode()) as unknown;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await (abortCleanup ?? cancel()); // Response cleanup never replaces the operation error.
    reader.releaseLock();
  }
}

/** The ChatGPT account claim of an access token, or undefined when it is missing or malformed. */
export function accountIdOf(token: string): string | undefined {
  try {
    const payload: unknown = JSON.parse(Schema.decodeSync(Schema.StringFromBase64Url)(token.split('.')[1] ?? ''));
    const auth = record(payload) ? payload['https://api.openai.com/auth'] : undefined;
    const id = record(auth) ? auth.chatgpt_account_id : undefined;
    return typeof id === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(id) ? id : undefined;
  } catch {
    return undefined; // Documented fallback: a malformed token has no account, which callers treat as signed out.
  }
}

/** Resolves the subscription token and account claim without exposing provider errors. */
export async function chatgptCredentials(
  source: ChatgptAuthSource,
  loginMessage: string,
  signal?: AbortSignal,
): Promise<{ token: string; accountId: string }> {
  const providerId = source.providerId ?? CODEX_PROVIDER_ID;
  const signInError = () =>
    new PoFeatureAuthError({ message: loginMessage, authFailure: { kind: 'sign_in_required', providerId } });
  const exit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      if (!source.available()) return yield* Effect.fail(signInError());
      const token = yield* Effect.tryPromise({
        try: async (abort) => (await source.getAuth(abort))?.auth.apiKey,
        catch: (cause) => new CredentialReadFailure({ cause }),
      });
      const accountId = token ? accountIdOf(token) : undefined;
      if (!token || !accountId) return yield* Effect.fail(signInError());
      return { token, accountId };
    }),
    { signal },
  );
  if (Exit.isSuccess(exit)) {
    signal?.throwIfAborted();
    return exit.value;
  }
  if (Cause.hasInterruptsOnly(exit.cause)) signal?.throwIfAborted();
  const [failure] = exit.cause.reasons;
  if (exit.cause.reasons.length === 1 && failure !== undefined && Cause.isFailReason(failure)) {
    if (!(failure.error instanceof CredentialReadFailure)) throw failure.error;
    signal?.throwIfAborted();
    if (isPoFeatureAuthError(failure.error.cause)) throw failure.error.cause;
    throw signInError();
  }
  throw new Error('Unable to read ChatGPT credentials.');
}
