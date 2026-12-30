import type { PoOAuthRedirect } from '@agimon-ai/po-core/packageApi';
import { Effect } from 'effect';

import { type RemoteRunEffect, type RemoteTimer, standaloneRunEffect, standaloneTimer } from '../remoteJobs';

/** Public tunnel path for third-party OAuth redirects; never forwarded with a host token. */
export const PUBLIC_OAUTH_CALLBACK_PATH = '/oauth/callback';

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_PENDING_RESERVATIONS = 64;
const STATE_PATTERN = /^[\x21-\x7e]{16,512}$/u;

const HTML_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'",
  'referrer-policy': 'no-referrer',
} as const;

type Callback = Awaited<ReturnType<PoOAuthRedirect['wait']>>;
type Outcome = { ok: true; value: Callback } | { ok: false; error: Error };
interface PendingRedirect {
  settled: boolean;
  cancelTimer: () => void;
  waiters: {
    resolve: (value: Callback) => void;
    reject: (error: Error) => void;
  }[];
  result?: Outcome;
}

export interface PublicOAuthRedirectsOptions {
  timer?: RemoteTimer;
  runEffect?: RemoteRunEffect;
  /** Current public tunnel origin (e.g. `https://host.example.com`), or undefined when remote access is off. */
  publicOrigin(): string | undefined;
}

export interface PublicOAuthRedirects {
  /** Returns a `PoOAuthRedirect` bound to the current public origin, or undefined when remote access is off. */
  current(): PoOAuthRedirect | undefined;
  /** Answers `GET /oauth/callback` on the tunnel listener directly, without host authentication. */
  serve(request: Request): Response;
  /** Cancels every pending OAuth reservation on runtime shutdown. */
  close(): void;
}

function htmlPage(title: string, heading: string, body: string, status: number): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head><body><h1>${heading}</h1><p>${body}</p></body></html>`;
  return new Response(html, { status, headers: HTML_HEADERS });
}

function clampTimeout(timeoutMs: number | undefined): number {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(timeoutMs, MAX_TIMEOUT_MS);
}

/**
 * Serves third-party OAuth callbacks over the host's public tunnel listener so a phone or remote
 * browser can finish MCP sign-in without reaching `127.0.0.1` on the host machine.
 */
export function createPublicOAuthRedirects(options: PublicOAuthRedirectsOptions): PublicOAuthRedirects {
  const timer = options.timer ?? standaloneTimer;
  const runEffect = options.runEffect ?? standaloneRunEffect;
  const pending = new Map<string, PendingRedirect>();
  let closed = false;

  const finish = (state: string, outcome: Outcome) => {
    const entry = pending.get(state);
    if (!entry || entry.settled) return;
    entry.settled = true;
    entry.cancelTimer();
    // One-time consumption: drop immediately so any replay gets 400.
    pending.delete(state);
    entry.result = outcome;
    for (const waiter of entry.waiters.splice(0)) {
      if (outcome.ok) waiter.resolve(outcome.value);
      else waiter.reject(outcome.error);
    }
  };

  const reserve = async (state: string, timeoutMs?: number): Promise<void> => {
    if (closed) throw new Error('OAuth redirect listener is closed.');
    if (!STATE_PATTERN.test(state)) throw new Error('OAuth state must be 16 to 512 printable ASCII characters.');
    if (pending.has(state)) throw new Error('OAuth state is already reserved.');
    if (pending.size >= MAX_PENDING_RESERVATIONS) throw new Error('Too many pending OAuth sign-in flows.');
    const entry: PendingRedirect = {
      settled: false,
      waiters: [],
      cancelTimer: timer(() => {
        finish(state, { ok: false, error: new Error('OAuth sign-in timed out before the callback arrived.') });
      }, clampTimeout(timeoutMs)),
    };
    pending.set(state, entry);
  };

  const waitEffect = (state: string, timeoutMs?: number): Effect.Effect<Callback, Error> =>
    Effect.suspend(() => {
      const entry = pending.get(state);
      if (!entry) return Effect.fail(new Error('OAuth state is not reserved or has already expired.'));
      if (entry.settled && entry.result) {
        return entry.result.ok ? Effect.succeed(entry.result.value) : Effect.fail(entry.result.error);
      }
      return Effect.callback<Callback, Error>((resume) => {
        let cancelWait: () => void = () => {};
        const removeWaiter = (): void => {
          const index = entry.waiters.findIndex((waiter) => waiter === waiting);
          if (index !== -1) entry.waiters.splice(index, 1);
        };
        const waiting: PendingRedirect['waiters'][number] = {
          resolve: (value) => {
            cancelWait();
            resume(Effect.succeed(value));
          },
          reject: (error) => {
            cancelWait();
            resume(Effect.fail(error));
          },
        };
        entry.waiters.push(waiting);
        cancelWait = timer(() => {
          removeWaiter();
          resume(Effect.fail(new Error('OAuth sign-in timed out waiting for the callback.')));
        }, clampTimeout(timeoutMs));
        return Effect.sync(() => {
          cancelWait();
          removeWaiter();
        });
      });
    });

  const wait = (state: string, timeoutMs?: number): Promise<Callback> => runEffect(waitEffect(state, timeoutMs));

  const cancel = (state: string): void => {
    finish(state, { ok: false, error: new Error('OAuth sign-in was cancelled.') });
  };

  const serve = (request: Request): Response => {
    const url = new URL(request.url);
    const state = url.searchParams.get('state') ?? '';
    const code = url.searchParams.get('code') ?? '';
    const error = url.searchParams.get('error');
    const entry = state !== '' ? pending.get(state) : undefined;
    if (!entry || entry.settled) {
      return htmlPage(
        'Sign-in expired',
        'Sign-in link expired',
        'This sign-in link has expired or was already used. Return to Po and try again.',
        400,
      );
    }
    if (error !== null && error !== '') {
      const safeError = error.replace(/[^A-Za-z0-9_.-]/gu, '').slice(0, 64) || 'access_denied';
      finish(state, { ok: false, error: new Error(`Authorization was not completed (${safeError}).`) });
      return htmlPage(
        'Sign-in cancelled',
        'Sign-in was not completed',
        'You can close this tab and return to Po.',
        200,
      );
    }
    if (code === '') {
      finish(state, { ok: false, error: new Error('Authorization callback did not include a code.') });
      return htmlPage(
        'Sign-in incomplete',
        'Sign-in was not completed',
        'The provider did not return an authorization code. Return to Po and try again.',
        400,
      );
    }
    const iss = url.searchParams.get('iss');
    finish(state, { ok: true, value: { code, state, ...(iss !== null ? { iss } : {}) } });
    return htmlPage('Sign-in complete', 'Sign-in complete', 'You can close this tab and return to Po.', 200);
  };

  const current = (): PoOAuthRedirect | undefined => {
    if (closed) return undefined;
    const origin = options.publicOrigin();
    if (!origin) return undefined;
    const normalized = origin.replace(/\/+$/u, '');
    return {
      redirectUri: `${normalized}${PUBLIC_OAUTH_CALLBACK_PATH}`,
      reserve,
      wait,
      cancel,
    };
  };

  const close = (): void => {
    closed = true;
    for (const state of pending.keys()) {
      finish(state, { ok: false, error: new Error('OAuth redirect listener closed.') });
    }
  };

  return { current, serve, close };
}
