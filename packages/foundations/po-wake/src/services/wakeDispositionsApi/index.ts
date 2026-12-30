import {
  PO_API_CALLER_HEADERS,
  poApiCallerFrom,
  type PoApiHandler,
  type PoSessionStarter,
} from '@agimon-ai/po-core/packageApi';

import { WakeDispositionStoreUnavailableError } from '../../dataTypes/wakeDispositionErrors';
import {
  createWakeDispositionsService,
  type DismissRequest,
  type SnoozeRequest,
  type VerifiedWakeDispositionCaller,
  type WakeDispositionBoundaryResult,
} from '../wakeDispositions';
import type { WakeDispositionCallerContext, WakeDispositionsApiOptions } from './type';

export type { WakeDispositionCallerContext, WakeDispositionsApiOptions, WakeDispositionStoreHandle } from './type';

export const WAKE_DISPOSITIONS_API_BASE_PATH = 'wake-dispositions';

const VOICE_ACTOR_HEADER = 'x-po-voice-actor';
const DISMISS_PATH = '/dismiss';
const SNOOZE_PATH = '/snooze';

type CallerResolution =
  | { readonly kind: 'caller'; readonly caller: VerifiedWakeDispositionCaller }
  | { readonly kind: 'denied'; readonly status: 'unauthenticated' | 'forbidden_agent' | 'forbidden_owner' };

function isNonEmptyTrimmedString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

function isValidPrincipal(value: unknown): value is { readonly issuer: string; readonly subject: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { issuer, subject } = value as { issuer?: unknown; subject?: unknown };
  return isNonEmptyTrimmedString(issuer) && isNonEmptyTrimmedString(subject);
}

function jsonResponse(body: unknown, status: number, extraHeaders?: Readonly<Record<string, string>>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  });
}

function statusForResult(result: WakeDispositionBoundaryResult): number {
  switch (result.status) {
    case 'applied':
    case 'replayed':
      return 200;
    case 'invalid_request':
    case 'invalid_until':
      return 400;
    case 'unauthenticated':
      return 401;
    case 'caller_principal_rejected':
    case 'forbidden_agent':
    case 'forbidden_owner':
      return 403;
    case 'not_found':
      return 404;
    case 'stale_revision':
    case 'idempotency_conflict':
      return 409;
  }
}

function resolveCallerIdentity(context: WakeDispositionCallerContext): CallerResolution {
  const headers = context.request.headers;
  if (headers.has(VOICE_ACTOR_HEADER)) {
    return { kind: 'denied', status: 'forbidden_agent' };
  }

  const hasAnyCallerHeader = PO_API_CALLER_HEADERS.some((name) => headers.has(name));
  const apiCaller = poApiCallerFrom(headers);
  if (hasAnyCallerHeader && !apiCaller) {
    return { kind: 'denied', status: 'unauthenticated' };
  }

  const admittedMember = context.admittedMember;
  if (admittedMember !== undefined && !isValidPrincipal(admittedMember)) {
    return { kind: 'denied', status: 'unauthenticated' };
  }

  const headerPrincipal = apiCaller?.principal;
  if (headerPrincipal !== undefined && !isValidPrincipal(headerPrincipal)) {
    return { kind: 'denied', status: 'unauthenticated' };
  }

  if (headerPrincipal !== undefined && admittedMember !== undefined) {
    if (headerPrincipal.issuer !== admittedMember.issuer || headerPrincipal.subject !== admittedMember.subject) {
      return { kind: 'denied', status: 'unauthenticated' };
    }
  }

  const principal = headerPrincipal ?? admittedMember;
  // Fail closed when no verified issuer+subject is available (including local callers without principal).
  if (!principal) {
    return { kind: 'denied', status: 'unauthenticated' };
  }

  const startedBy = context.startedBy;
  if (startedBy !== undefined) {
    if (!isValidPrincipal(startedBy)) {
      return { kind: 'denied', status: 'unauthenticated' };
    }
    if (principal.issuer !== startedBy.issuer || principal.subject !== startedBy.subject) {
      return { kind: 'denied', status: 'forbidden_owner' };
    }
  } else if (
    apiCaller?.locality === 'remote' &&
    apiCaller.accountRelay !== undefined &&
    apiCaller.access === 'member'
  ) {
    // Account-relay member callers cannot act on an unattributed session with no recorded starter.
    return { kind: 'denied', status: 'forbidden_owner' };
  }

  return {
    kind: 'caller',
    caller: {
      actorKind: 'owner',
      issuer: principal.issuer,
      subject: principal.subject,
      verified: true,
    },
  };
}

/**
 * Resolves a verified owner caller exclusively from trusted backend request headers and host-bound
 * `admittedMember` / `startedBy`. Returns `undefined` whenever identity is absent, unverified,
 * contradictory, non-owner, or comes from a voice/agent stamp.
 */
export function resolveWakeDispositionCallerFromRequest(
  context: WakeDispositionCallerContext,
): VerifiedWakeDispositionCaller | undefined {
  const resolved = resolveCallerIdentity(context);
  return resolved.kind === 'caller' ? resolved.caller : undefined;
}

async function readJsonObject(request: Request): Promise<Record<string, unknown> | undefined> {
  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  return parsed as Record<string, unknown>;
}

/**
 * Creates the authenticated, owner-only HTTP API handler for `/dismiss` and `/snooze`.
 * Reuses `createWakeDispositionsService` and fails closed whenever verified owner identity
 * or the host-bound `WakeOpportunityStore` is unavailable.
 */
export function createWakeDispositionsApiHandler(options: WakeDispositionsApiOptions): PoApiHandler {
  const now = options.now ?? Date.now;
  const hasValidOwner =
    options.owner !== undefined &&
    isNonEmptyTrimmedString(options.owner.workspaceId) &&
    isNonEmptyTrimmedString(options.owner.sessionId);

  return {
    async fetch(request: Request, admittedMember?: PoSessionStarter): Promise<Response> {
      let url: URL;
      try {
        url = new URL(request.url);
      } catch {
        return jsonResponse({ status: 'invalid_request' }, 400);
      }

      const isDismiss = url.pathname === DISMISS_PATH;
      const isSnooze = url.pathname === SNOOZE_PATH;
      if (!isDismiss && !isSnooze) {
        return jsonResponse({ status: 'not_found' }, 404);
      }

      if (request.method !== 'POST') {
        return jsonResponse({ status: 'method_not_allowed' }, 405, { allow: 'POST' });
      }

      if (url.search !== '') {
        return jsonResponse({ status: 'invalid_request' }, 400);
      }

      const body = await readJsonObject(request);
      if (!body) {
        return jsonResponse({ status: 'invalid_request' }, 400);
      }

      const callerResolution = resolveCallerIdentity({
        request,
        admittedMember,
        startedBy: options.startedBy,
      });

      const store = hasValidOwner && callerResolution.kind === 'caller' ? options.getStore?.() : undefined;
      const service = createWakeDispositionsService({
        owner: hasValidOwner && options.owner ? options.owner : { workspaceId: '', sessionId: '' },
        store: store ?? {
          async dismiss() {
            throw new WakeDispositionStoreUnavailableError();
          },
          async snooze() {
            throw new WakeDispositionStoreUnavailableError();
          },
        },
        resolveCaller: () => (callerResolution.kind === 'caller' ? callerResolution.caller : undefined),
        now,
      });

      const run = async (): Promise<Response> => {
        // First validate body so caller-supplied principal fields are always rejected with 403.
        const result = isDismiss
          ? await service.dismiss(body as unknown as DismissRequest)
          : await service.snooze(body as unknown as SnoozeRequest);
        if (result.status === 'unauthenticated' && callerResolution.kind === 'denied') {
          const status = callerResolution.status;
          return jsonResponse({ status }, status === 'unauthenticated' ? 401 : 403);
        }
        return jsonResponse(result, statusForResult(result));
      };

      try {
        return await run();
      } catch (error) {
        if (error instanceof WakeDispositionStoreUnavailableError) {
          return jsonResponse({ status: 'store_unavailable' }, 503);
        }
        throw error;
      }
    },
    close: () => undefined,
  };
}
