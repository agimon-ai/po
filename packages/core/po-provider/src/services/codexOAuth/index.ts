/*
 * Portions of this file are adapted from OpenAI Codex at commit 5ecb3afd1b, by way of po-voice.
 * Copyright OpenAI. Licensed under the Apache License, Version 2.0.
 */

import type { Credential, OAuthCredential } from '@earendil-works/pi-ai';
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex';
import type { ModelRuntime, ProviderConfig } from '@earendil-works/pi-coding-agent';
import { Cause, Context, Effect, Exit, References } from 'effect';
import { Base64Url } from 'effect/encoding';

import { CodexTokenRequestFailure } from '../../dataTypes/CodexTokenRequestFailure';
import { PoFeatureAuthError } from '../../dataTypes/PoFeatureAuthError';
import {
  CODEX_PROVIDER_ID,
  PO_CODEX_BASE_SCOPES,
  PO_CODEX_CONNECTOR_SCOPES,
  type PoFeatureAuthSource,
  type PoFeatureScopeStatus,
} from '../../schemas/featureAuth';
import { accountIdOf, readBoundedJson } from '../chatgptAuth';

const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const AUTH_ORIGIN = 'https://auth.openai.com';
const TOKEN_URL = `${AUTH_ORIGIN}/oauth/token`;
export const CODEX_OAUTH_CALLBACK_HOST = '127.0.0.1';
export const CODEX_OAUTH_CALLBACK_PORT = 1455;
export const CODEX_OAUTH_CALLBACK_PATH = '/auth/callback';
export const CODEX_OAUTH_REDIRECT_URI = `http://localhost:${CODEX_OAUTH_CALLBACK_PORT}${CODEX_OAUTH_CALLBACK_PATH}`;
const MAX_TOKEN_RESPONSE_BYTES = 1024 * 1024;
const TOKEN_TIMEOUT_MS = 30_000;
const DEFAULT_LOG_CONTEXT: Context.Context<never> = Context.make(References.MinimumLogLevel, 'Info');

type CodexOAuth = NonNullable<ProviderConfig['oauth']>;
type LoginCallbacks = Parameters<CodexOAuth['login']>[0];
type OAuthCredentials = Awaited<ReturnType<CodexOAuth['login']>>;

/** Host-bound loopback callback server that captures the OAuth redirect code on Node hosts. */
export interface CodexOAuthCallbackServer {
  readonly code: Promise<string>;
  close(): void;
}

/** Host-supplied loopback listener factory; omitted on edge hosts where only manual paste applies. */
export type CodexOAuthListenForCode = (options: {
  readonly state: string;
  readonly redirectUri: string;
  readonly callbackHost: string;
  readonly callbackPort: number;
  readonly callbackPath: string;
  readonly parseRedirect: (url: URL) => string;
  readonly matchesState: (supplied: string | null) => boolean;
  readonly signal: AbortSignal | undefined;
}) => Promise<CodexOAuthCallbackServer>;

/** Host-bound persistence for Pi's `auth.json` credential map. */
export interface CodexAuthFileStore {
  read(authPath: string): Promise<Record<string, Credential>>;
  write(authPath: string, entries: Record<string, Credential>): Promise<void>;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Host-native constant-time byte comparison for OAuth state verification. */
export type CodexOAuthTimingSafeEqual = (left: Uint8Array, right: Uint8Array) => boolean;

function sameState(
  supplied: string | null,
  expected: string,
  timingSafeEqual: CodexOAuthTimingSafeEqual | undefined,
): boolean {
  if (typeof timingSafeEqual !== 'function' || supplied === null) return false;
  const encoder = new TextEncoder();
  const left = encoder.encode(supplied);
  const right = encoder.encode(expected);
  if (left.length !== right.length) return false;
  try {
    return timingSafeEqual(left, right) === true;
  } catch {
    return false;
  }
}

function codeFromRedirect(url: URL, state: string, timingSafeEqual: CodexOAuthTimingSafeEqual | undefined): string {
  for (const name of ['state', 'code', 'error']) {
    if (url.searchParams.getAll(name).length > 1) throw new Error('The sign-in address is invalid.');
  }
  if (!sameState(url.searchParams.get('state'), state, timingSafeEqual)) {
    throw new Error('The sign-in address does not match this attempt.');
  }
  if (url.searchParams.get('error')) throw new Error('ChatGPT sign-in was declined.');
  const code = url.searchParams.get('code');
  if (!code || code.trim() !== code) throw new Error('The sign-in address has no authorization code.');
  return code;
}

async function requestTokens(
  body: URLSearchParams,
  requestedScopes: readonly string[],
  signal: AbortSignal | undefined,
  logContext: Context.Context<never>,
): Promise<OAuthCredentials> {
  const bounded = AbortSignal.any([AbortSignal.timeout(TOKEN_TIMEOUT_MS), ...(signal ? [signal] : [])]);
  const exit = await Effect.runPromiseExitWith(logContext)(
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const response = yield* restore(
          Effect.tryPromise({
            try: (abort) =>
              fetch(TOKEN_URL, {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                body,
                redirect: 'error',
                // The deadline also owns the response body after fetch has returned its headers.
                signal: AbortSignal.any([abort, bounded]),
              }),
            catch: () =>
              new CodexTokenRequestFailure({ message: 'OpenAI Codex sign-in could not reach the token endpoint.' }),
          }),
        );
        if (!response.ok) {
          // Complete cleanup before returning the HTTP refusal, even on abort.
          const cancelled = yield* Effect.result(
            Effect.tryPromise({
              try: async () => {
                await response.body?.cancel();
              },
              catch: () =>
                new CodexTokenRequestFailure({ message: 'OpenAI Codex token response body did not cancel.' }),
            }),
          );
          // The HTTP refusal stays the primary error; a failed cancel is only logged.
          if (cancelled._tag === 'Failure')
            yield* Effect.logWarning('OpenAI Codex token response body did not cancel.');
          return yield* new CodexTokenRequestFailure({
            message: `OpenAI Codex sign-in was rejected (HTTP ${response.status}). Sign in again.`,
          });
        }
        const invalidResponse = 'OpenAI Codex sign-in returned an invalid token response.';
        // The bounded signal stops the read; wait for cancellation and lock release before exiting.
        const parsed = yield* Effect.result(
          Effect.tryPromise({
            try: () => readBoundedJson(response, MAX_TOKEN_RESPONSE_BYTES, bounded),
            catch: () => new CodexTokenRequestFailure({ message: invalidResponse }),
          }),
        );
        if (bounded.aborted) return yield* Effect.interrupt;
        if (parsed._tag === 'Failure') return yield* parsed.failure;
        const json = parsed.success;
        const access = record(json) ? json.access_token : undefined;
        const refresh = record(json) ? json.refresh_token : undefined;
        const expiresIn = record(json) ? json.expires_in : undefined;
        if (
          typeof access !== 'string' ||
          typeof refresh !== 'string' ||
          typeof expiresIn !== 'number' ||
          expiresIn <= 0
        ) {
          return yield* new CodexTokenRequestFailure({ message: invalidResponse });
        }
        const accountId = accountIdOf(access);
        if (!accountId)
          return yield* new CodexTokenRequestFailure({
            message: 'OpenAI Codex sign-in did not include a ChatGPT account.',
          });
        // Keep request history distinct from any narrower scope list the issuer reports.
        const reported = record(json) ? json.scope : undefined;
        return {
          access,
          refresh,
          expires: Date.now() + expiresIn * 1000,
          accountId,
          poScopes: [...requestedScopes],
          ...(reported === undefined
            ? {}
            : { poReportedScopes: typeof reported === 'string' ? reported.split(' ') : [] }),
        };
      }),
    ),
    { signal: bounded },
  );
  if (Exit.isSuccess(exit)) return exit.value;
  // The combined signal keeps the first reason: caller cancellation or the native deadline.
  if (Cause.hasInterruptsOnly(exit.cause)) bounded.throwIfAborted();
  // A later abort during response cleanup must not replace an already established refusal.
  const failures = exit.cause.reasons.filter(Cause.isFailReason);
  const [failure] = failures;
  if (!Cause.hasDies(exit.cause) && failures.length === 1 && failure !== undefined) {
    throw new Error(failure.error.message);
  }
  throw new Error('OpenAI Codex sign-in could not complete.');
}

function unionScopes(extra: readonly string[]): string[] {
  return [...new Set([...PO_CODEX_BASE_SCOPES, ...extra])];
}

function credentialScopes(credential: Credential | undefined): ReadonlySet<string> {
  if (!credential || credential.type !== 'oauth') return new Set();
  const raw = (credential as Record<string, unknown>).poScopes;
  if (!Array.isArray(raw)) return new Set();
  return new Set(raw.filter((item): item is string => typeof item === 'string'));
}

function missingScopesOf(credential: Credential | undefined, required: readonly string[]): string[] {
  const requested = credentialScopes(credential);
  const reported = credential && (credential as Record<string, unknown>).poReportedScopes;
  return required.filter(
    (scope) =>
      !requested.has(scope) || (reported !== undefined && (!Array.isArray(reported) || !reported.includes(scope))),
  );
}

export interface RegisterCodexOAuthOptions {
  /** Extra OAuth scopes requested by active Po feature plugins. Defaults to connector scopes. */
  readonly requestedScopes?: () => readonly string[];
  /** Host-supplied loopback callback server; omitted on edge hosts where only manual paste applies. */
  readonly listenForCode?: CodexOAuthListenForCode;
  /** Host-native constant-time byte comparison for OAuth state verification. Required for login; fails closed if omitted. */
  readonly timingSafeEqual?: CodexOAuthTimingSafeEqual;
  /** Optional host-bound Effect context (for example logger and minimum log level) for OAuth diagnostics. */
  readonly logContext?: Context.Context<never>;
}

/**
 * Overrides only OAuth on `openai-codex` (keeping built-in models and API intact) so one ChatGPT
 * sign-in requests the superset of scopes Po features need and preserves `poScopes` across refresh.
 */
export function registerCodexOAuth(
  runtime: Pick<ModelRuntime, 'registerProvider'>,
  options: RegisterCodexOAuthOptions = {},
): void {
  const builtinOAuth = openaiCodexProvider().auth.oauth;
  if (!builtinOAuth) throw new Error('Built-in openai-codex provider has no OAuth handler.');
  const logContext = options.logContext ?? DEFAULT_LOG_CONTEXT;

  const oauth: CodexOAuth = {
    name: builtinOAuth.name,
    isSubscription: true,
    async login(callbacks: LoginCallbacks): Promise<OAuthCredentials> {
      const { signal } = callbacks;
      const timingSafeEqual = options.timingSafeEqual;
      if (typeof timingSafeEqual !== 'function') {
        throw new Error('OpenAI Codex sign-in requires host-native timingSafeEqual.');
      }
      const scopes = unionScopes(options.requestedScopes?.() ?? PO_CODEX_CONNECTOR_SCOPES);
      const verifier = Base64Url.encode(crypto.getRandomValues(new Uint8Array(64)));
      const state = Base64Url.encode(crypto.getRandomValues(new Uint8Array(32)));
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
      signal?.throwIfAborted();
      const authorize = new URL(`${AUTH_ORIGIN}/oauth/authorize`);
      authorize.search = new URLSearchParams({
        response_type: 'code',
        client_id: CLIENT_ID,
        redirect_uri: CODEX_OAUTH_REDIRECT_URI,
        scope: scopes.join(' '),
        code_challenge: Base64Url.encode(new Uint8Array(digest)),
        code_challenge_method: 'S256',
        id_token_add_organizations: 'true',
        state,
      }).toString();
      const callback = options.listenForCode
        ? await options
            .listenForCode({
              state,
              redirectUri: CODEX_OAUTH_REDIRECT_URI,
              callbackHost: CODEX_OAUTH_CALLBACK_HOST,
              callbackPort: CODEX_OAUTH_CALLBACK_PORT,
              callbackPath: CODEX_OAUTH_CALLBACK_PATH,
              parseRedirect: (url) => codeFromRedirect(url, state, timingSafeEqual),
              matchesState: (supplied) => sameState(supplied, state, timingSafeEqual),
              signal,
            })
            .catch((error: unknown) => {
              // Never log callback URLs, codes or state from listener errors.
              Effect.runSyncWith(logContext)(
                Effect.logWarning(
                  'Codex OAuth listener unavailable. Using manual input.',
                  error instanceof Error ? error.name : typeof error,
                ),
              );
              return undefined;
            })
        : undefined;
      try {
        callbacks.onAuth({
          url: authorize.toString(),
          instructions: 'Sign in in your browser. If it does not return here, paste the address it lands on.',
        });
        const pasted = (
          callbacks.onManualCodeInput?.() ??
          callbacks.onPrompt({
            message: 'Paste the address your browser lands on',
            placeholder: CODEX_OAUTH_REDIRECT_URI,
          })
        ).then((input) => {
          if (!URL.canParse(input.trim())) throw new Error('Paste the full address from your browser.');
          return codeFromRedirect(new URL(input.trim()), state, timingSafeEqual);
        });
        const code = await (callback ? Promise.race([callback.code, pasted]) : pasted);
        signal?.throwIfAborted();
        return await requestTokens(
          new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: CLIENT_ID,
            code,
            code_verifier: verifier,
            redirect_uri: CODEX_OAUTH_REDIRECT_URI,
          }),
          scopes,
          signal,
          logContext,
        );
      } finally {
        callback?.close();
      }
    },
    async refreshToken(credentials, signal) {
      const refreshed = await builtinOAuth.refresh(
        { ...credentials, type: 'oauth' } as OAuthCredential,
        signal ?? new AbortController().signal,
      );
      return { ...credentials, ...refreshed };
    },
    getApiKey: (credentials) => credentials.access,
  };

  runtime.registerProvider(CODEX_PROVIDER_ID, { oauth });
}

export interface CodexFeatureAuthOptions {
  readonly modelRuntime: Pick<ModelRuntime, 'isUsingSubscription' | 'getAuth'>;
  readonly authPath: string;
  readonly readAuthFile?: (authPath: string) => Promise<Record<string, Credential>>;
  readonly requiredScopes?: readonly string[] | (() => readonly string[]);
}

/** Resolves Po feature credentials from `openai-codex` when request history covers the active scopes, otherwise throwing `missing_scope`. */
export function codexFeatureAuth(options: CodexFeatureAuthOptions): PoFeatureAuthSource {
  const readEntries: (authPath: string) => Promise<Record<string, Credential>> =
    options.readAuthFile ?? (async () => ({}));
  return {
    providerId: CODEX_PROVIDER_ID,
    available(): boolean {
      return options.modelRuntime.isUsingSubscription(CODEX_PROVIDER_ID);
    },
    async getAuth(signal?: AbortSignal) {
      if (options.modelRuntime.isUsingSubscription(CODEX_PROVIDER_ID)) {
        signal?.throwIfAborted();
        const entries = await readEntries(options.authPath);
        const stored = entries[CODEX_PROVIDER_ID];
        const required =
          typeof options.requiredScopes === 'function' ? options.requiredScopes() : options.requiredScopes;
        const missing = missingScopesOf(stored, required ?? PO_CODEX_CONNECTOR_SCOPES);
        if (missing.length === 0) {
          return options.modelRuntime.getAuth(CODEX_PROVIDER_ID, signal ? { signal } : {});
        }
        throw new PoFeatureAuthError({
          message: 'Sign in to OpenAI Codex again under Settings > Providers to grant Po feature permissions.',
          authFailure: { kind: 'missing_scope', providerId: CODEX_PROVIDER_ID, missingScopes: missing },
        });
      }
      return undefined;
    },
  };
}

export interface CodexFeatureStatusOptions {
  readonly modelRuntime: { isUsingSubscription(provider: string): boolean };
  readonly authPath: string;
  readonly readAuthFile?: (authPath: string) => Promise<Record<string, Credential>>;
  readonly requiredScopes?: readonly string[];
}

/** Inspects whether `openai-codex` has requested the active scopes without a known shortfall, not proof of access. */
export async function codexFeatureStatus(options: CodexFeatureStatusOptions): Promise<PoFeatureScopeStatus> {
  if (!options.modelRuntime.isUsingSubscription(CODEX_PROVIDER_ID)) return 'signed_out';
  const required = options.requiredScopes ?? PO_CODEX_CONNECTOR_SCOPES;
  const entries: Record<string, Credential> = options.readAuthFile ? await options.readAuthFile(options.authPath) : {};
  const stored = entries[CODEX_PROVIDER_ID];
  return missingScopesOf(stored, required).length === 0 ? 'ready' : 'missing_scope';
}
