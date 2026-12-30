import { browserSupportsWebAuthn, startAuthentication, startRegistration } from '@simplewebauthn/browser';

import { browserTransport, browserTransportForHost } from '../sealedTransport';
import { securityLogger, type SecurityLogger } from '../securityLogger';

/**
 * The browser half of the passkey ceremonies.
 *
 * A session cookie is a bearer token: whoever holds the bytes is you. A passkey
 * is a key in this device's secure enclave that never leaves it, so the two
 * actions that escalate out of "drive the agent" into "own the machine" can ask
 * for a gesture instead of trusting the cookie alone.
 */

/** The remote-access REST surface the ceremonies live under. Mirrors po-core's constant. */
const REMOTE_API_ROUTE = '/api/remote';
/** Header carrying a step-up assertion for an action that needs more than a live session. Mirrors po-core's constant. */
export const STEP_UP_HEADER = 'x-po-assertion';
const UNAUTHORIZED = 401;

export type PasskeyOutcome = { ok: true } | { ok: false; error: string };

function describe(error: unknown): string {
  if (error instanceof Error) {
    // The user dismissing Face ID is not an error worth a stack trace.
    return error.name === 'NotAllowedError' ? 'That was cancelled.' : error.message;
  }
  return String(error);
}

export function passkeysAvailable(): boolean {
  return browserSupportsWebAuthn();
}

async function postJson(
  route: string,
  body: unknown,
  transport = browserTransport,
): Promise<Record<string, unknown> | undefined> {
  const response = await transport.fetch(route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(body ?? {}),
  });
  if (!response.ok) return undefined;
  const parsed: unknown = await response.json();
  return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
}

/** Enrols this device's passkey. Local-only on the server, so this runs at the machine. */
export async function registerPasskey(): Promise<PasskeyOutcome> {
  if (!passkeysAvailable()) return { ok: false, error: 'This browser has no passkey support.' };
  try {
    const begun = await postJson(`${REMOTE_API_ROUTE}/passkeys/register/begin`, {});
    if (typeof begun?.ceremonyId !== 'string' || begun.options === undefined) {
      return { ok: false, error: 'Passkeys are unavailable on this tunnel.' };
    }
    const response = await startRegistration({ optionsJSON: begun.options as never });
    const finished = await postJson(`${REMOTE_API_ROUTE}/passkeys/register/finish`, {
      ceremonyId: begun.ceremonyId,
      response,
    });
    return finished === undefined ? { ok: false, error: 'That passkey was not accepted.' } : { ok: true };
  } catch (error) {
    return { ok: false, error: describe(error) };
  }
}

/**
 * Trades a registered passkey for a session, so a return visit needs no QR. The host's channel key
 * goes to `rememberHostKey`, because only the page that owns the sealed session knows where it lives.
 */
export async function signInWithPasskey(rememberHostKey: (hostPublicKey: string) => void): Promise<PasskeyOutcome> {
  if (!passkeysAvailable()) return { ok: false, error: 'This browser has no passkey support.' };
  try {
    const begun = await postJson(`${REMOTE_API_ROUTE}/passkeys/authenticate/begin`, {});
    if (typeof begun?.ceremonyId !== 'string' || begun.options === undefined) {
      return { ok: false, error: 'Passkeys are unavailable on this tunnel.' };
    }
    const response = await startAuthentication({ optionsJSON: begun.options as never });
    const finished = await postJson(`${REMOTE_API_ROUTE}/passkeys/authenticate/finish`, {
      ceremonyId: begun.ceremonyId,
      response,
    });
    if (typeof finished?.hostPublicKey !== 'string' || finished.hostPublicKey === '') {
      return { ok: false, error: 'That passkey was not accepted.' };
    }
    rememberHostKey(finished.hostPublicKey);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: describe(error) };
  }
}

/**
 * How a step-up gesture ended. `no-passkey` means the hub would not start one: no passkey is
 * registered, or this address cannot carry one. `unsupported` means this browser has no WebAuthn.
 */
export type StepUpStatus = 'verified' | 'cancelled' | 'no-passkey' | 'unsupported' | 'failed';

/**
 * Runs one gesture for one action and reports how it ended, with the header value that proves it.
 *
 * The assertion is base64url JSON because a WebAuthn response carries binary,
 * and it travels in a header rather than a body so the retry can replay the
 * original request untouched.
 */
export async function assertionOutcomeFor(
  action: string,
  transport = browserTransport,
  logger: SecurityLogger = securityLogger,
): Promise<{ status: Exclude<StepUpStatus, 'verified'> } | { status: 'verified'; assertion: string }> {
  if (!passkeysAvailable()) return { status: 'unsupported' };
  let begun: Record<string, unknown> | undefined;
  try {
    begun = await postJson(`${REMOTE_API_ROUTE}/challenge`, { action }, transport);
  } catch (error) {
    // The caller shows the refusal; the reason belongs in the bound logger, not the UI.
    logger.warn('Step-up challenge failed', { error });
    return { status: 'failed' };
  }
  if (typeof begun?.ceremonyId !== 'string' || begun.options === undefined) return { status: 'no-passkey' };
  try {
    const response = await startAuthentication({ optionsJSON: begun.options as never });
    const assertion = btoa(JSON.stringify({ ceremonyId: begun.ceremonyId, response }))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replaceAll('=', '');
    return { status: 'verified', assertion };
  } catch (error) {
    // Dismissing Face ID is a choice, not a fault: only other failures are worth a log line.
    if (error instanceof Error && error.name === 'NotAllowedError') return { status: 'cancelled' };
    logger.warn('Step-up gesture failed', { error });
    return { status: 'failed' };
  }
}

/** The header value for one gesture, or undefined when it did not complete. */
export async function assertionFor(
  action: string,
  transport = browserTransport,
  logger: SecurityLogger = securityLogger,
): Promise<string | undefined> {
  const outcome = await assertionOutcomeFor(action, transport, logger);
  return outcome.status === 'verified' ? outcome.assertion : undefined;
}

/**
 * Fetch that answers a step-up challenge once and retries, reporting how the gesture went.
 *
 * The server decides which actions need a gesture, not the client: it answers
 * 401 naming the action, and this replays the identical request with an
 * assertion attached. Keeping the decision server-side means a client that
 * forgets to ask still cannot skip the gate, and it means adding a gated action
 * needs no client change at all.
 *
 * Exactly one retry. A second 401 after a fresh gesture is a real refusal, and
 * looping would turn a denied action into a biometric prompt that will not stop.
 * `stepUp` is absent when the server asked for no gesture; `onWaiting` fires only when it did.
 */
export async function fetchWithStepUpOutcome(
  input: string,
  init?: RequestInit,
  options: {
    onWaiting?: () => void;
    transport?: typeof browserTransport;
    /** Test seam, in the house style: the real one runs a WebAuthn ceremony. */
    requestAssertion?: (action: string) => Promise<string | undefined>;
    logger?: SecurityLogger;
  } = {},
): Promise<{ response: Response; stepUp?: StepUpStatus }> {
  const transport = options.transport ?? browserTransport;
  const first = await transport.fetch(input, init);
  if (first.status !== UNAUTHORIZED) return { response: first };

  let action: unknown;
  try {
    action = ((await first.clone().json()) as { action?: unknown }).action;
  } catch {
    return { response: first }; // A 401 with no action is an ordinary refusal.
  }
  if (typeof action !== 'string') return { response: first };

  init?.signal?.throwIfAborted();
  options.onWaiting?.();
  const outcome = options.requestAssertion
    ? await options
        .requestAssertion(action)
        .then((assertion) =>
          assertion === undefined ? { status: 'failed' as const } : { status: 'verified' as const, assertion },
        )
    : await assertionOutcomeFor(action, transport, options.logger);
  if (outcome.status !== 'verified') return { response: first, stepUp: outcome.status };

  const response = await transport.fetch(input, {
    ...init,
    headers: { ...(init?.headers as Record<string, string> | undefined), [STEP_UP_HEADER]: outcome.assertion },
  });
  return { response, stepUp: 'verified' };
}

/** {@link fetchWithStepUpOutcome} for callers that only need the response. */
export async function fetchWithStepUp(
  input: string,
  init?: RequestInit,
  /** Test seam, in the house style: the real one runs a WebAuthn ceremony. */
  requestAssertion?: (action: string) => Promise<string | undefined>,
  transport = browserTransport,
): Promise<Response> {
  return (await fetchWithStepUpOutcome(input, init, { transport, requestAssertion })).response;
}

/** A named computer owns both the request and any gesture it challenges. */
export function fetchWithStepUpForHost(hostId: string): typeof browserTransport.fetch {
  const transport = browserTransportForHost(hostId);
  return (input, init) => fetchWithStepUp(input, init, undefined, transport);
}
