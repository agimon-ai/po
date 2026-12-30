import type {
  DismissRequest,
  SnoozeRequest,
  VerifiedWakeDispositionCaller,
  WakeDispositionBoundaryResult,
  WakeDispositionsService,
  WakeDispositionsServiceOptions,
} from './type';

export type {
  DismissRequest,
  SnoozeRequest,
  VerifiedWakeDispositionCaller,
  WakeDispositionActorKind,
  WakeDispositionAuthFailureStatus,
  WakeDispositionBoundaryResult,
  WakeDispositionCallerResolver,
  WakeDispositionsService,
  WakeDispositionsServiceOptions,
} from './type';

const FORBIDDEN_CALLER_PRINCIPAL_KEYS = [
  'principal',
  'ownerPrincipal',
  'owner_principal',
  'issuer',
  'subject',
  'actor',
  'actorKind',
  'actor_kind',
  'caller',
  'verified',
  'owner',
  'workspaceId',
  'sessionId',
  'userId',
  'user',
  'identity',
] as const;

const ALLOWED_DISMISS_KEYS = new Set(['itemId', 'expectedRevision', 'requestId']);
const ALLOWED_SNOOZE_KEYS = new Set(['itemId', 'expectedRevision', 'until', 'requestId']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyTrimmedString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

function hasForbiddenPrincipalField(record: Record<string, unknown>): boolean {
  for (const key of FORBIDDEN_CALLER_PRINCIPAL_KEYS) {
    if (Object.hasOwn(record, key)) return true;
  }
  return false;
}

/**
 * Derives the canonical durable `ownerPrincipal` string from a verified issuer and subject.
 * Both opportunity registration (host binding) and disposition verification must use this format.
 */
export function canonicalizeWakeOwnerPrincipal(issuer: string, subject: string): string {
  if (!isNonEmptyTrimmedString(issuer) || !isNonEmptyTrimmedString(subject)) {
    throw new Error('Verified owner issuer and subject must be non-empty trimmed strings.');
  }
  return `owner:${encodeURIComponent(issuer)}:${encodeURIComponent(subject)}`;
}

function validateVerifiedOwnerCaller(
  caller: unknown,
):
  | { readonly ok: true; readonly ownerPrincipal: string }
  | { readonly ok: false; readonly result: WakeDispositionBoundaryResult } {
  if (!isRecord(caller)) {
    return { ok: false, result: { status: 'unauthenticated' } };
  }
  if ((caller as Partial<VerifiedWakeDispositionCaller>).verified !== true) {
    return { ok: false, result: { status: 'unauthenticated' } };
  }
  const actorKind = caller.actorKind;
  if (actorKind === 'agent' || actorKind === 'assistant') {
    return { ok: false, result: { status: 'forbidden_agent' } };
  }
  if (actorKind !== 'owner') {
    return { ok: false, result: { status: 'forbidden_owner' } };
  }
  const issuer = caller.issuer;
  const subject = caller.subject;
  if (!isNonEmptyTrimmedString(issuer) || !isNonEmptyTrimmedString(subject)) {
    return { ok: false, result: { status: 'unauthenticated' } };
  }
  return { ok: true, ownerPrincipal: canonicalizeWakeOwnerPrincipal(issuer, subject) };
}

function validateCommonRequest(
  request: unknown,
  allowedKeys: ReadonlySet<string>,
):
  | { readonly ok: true; readonly itemId: string; readonly expectedRevision: string; readonly requestId: string }
  | { readonly ok: false; readonly result: WakeDispositionBoundaryResult } {
  if (!isRecord(request)) {
    return { ok: false, result: { status: 'invalid_request' } };
  }
  if (hasForbiddenPrincipalField(request)) {
    return { ok: false, result: { status: 'caller_principal_rejected' } };
  }
  for (const key of Object.keys(request)) {
    if (!allowedKeys.has(key)) {
      return { ok: false, result: { status: 'invalid_request' } };
    }
  }
  const { itemId, expectedRevision, requestId } = request;
  if (
    !isNonEmptyTrimmedString(itemId) ||
    !isNonEmptyTrimmedString(expectedRevision) ||
    !isNonEmptyTrimmedString(requestId)
  ) {
    return { ok: false, result: { status: 'invalid_request' } };
  }
  return { ok: true, itemId, expectedRevision, requestId };
}

/**
 * Creates an authenticated, owner-only disposition boundary over a `WakeOpportunityStore`.
 *
 * Security invariants:
 * - Rejects any caller-supplied principal or scope fields on the request payload.
 * - Resolves identity solely from `options.resolveCaller` (trusted backend).
 * - Requires `verified === true`, `actorKind === 'owner'`, and non-empty trimmed `issuer` + `subject`.
 * - Rejects `agent` and `assistant` callers and fails closed on missing/throwing resolvers or invalid state.
 */
export function createWakeDispositionsService(options: WakeDispositionsServiceOptions): WakeDispositionsService {
  const resolveVerifiedOwner = async (): Promise<
    | { readonly ok: true; readonly ownerPrincipal: string }
    | { readonly ok: false; readonly result: WakeDispositionBoundaryResult }
  > => {
    if (
      !isRecord(options?.owner) ||
      !isNonEmptyTrimmedString(options.owner.workspaceId) ||
      !isNonEmptyTrimmedString(options.owner.sessionId)
    ) {
      return { ok: false, result: { status: 'invalid_request' } };
    }
    if (typeof options.resolveCaller !== 'function') {
      return { ok: false, result: { status: 'unauthenticated' } };
    }
    let resolved: unknown;
    try {
      resolved = await options.resolveCaller();
    } catch {
      return { ok: false, result: { status: 'unauthenticated' } };
    }
    return validateVerifiedOwnerCaller(resolved);
  };

  const resolveNow = (): number | undefined => {
    if (typeof options?.now !== 'function') return undefined;
    try {
      const value = options.now();
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    } catch {
      return undefined;
    }
  };

  return {
    async dismiss(request: DismissRequest): Promise<WakeDispositionBoundaryResult> {
      const parsed = validateCommonRequest(request, ALLOWED_DISMISS_KEYS);
      if (!parsed.ok) return parsed.result;

      const auth = await resolveVerifiedOwner();
      if (!auth.ok) return auth.result;

      const now = resolveNow();
      if (now === undefined) return { status: 'invalid_request' };

      return options.store.dismiss({
        owner: options.owner,
        ownerPrincipal: auth.ownerPrincipal,
        itemId: parsed.itemId,
        expectedRevision: parsed.expectedRevision,
        requestId: parsed.requestId,
        now,
      });
    },

    async snooze(request: SnoozeRequest): Promise<WakeDispositionBoundaryResult> {
      const parsed = validateCommonRequest(request, ALLOWED_SNOOZE_KEYS);
      if (!parsed.ok) return parsed.result;

      const until = (request as SnoozeRequest).until;
      if (typeof until !== 'number' || !Number.isFinite(until)) {
        return { status: 'invalid_request' };
      }

      const auth = await resolveVerifiedOwner();
      if (!auth.ok) return auth.result;

      const now = resolveNow();
      if (now === undefined) return { status: 'invalid_request' };

      if (until <= now) {
        return { status: 'invalid_until' };
      }

      return options.store.snooze({
        owner: options.owner,
        ownerPrincipal: auth.ownerPrincipal,
        itemId: parsed.itemId,
        expectedRevision: parsed.expectedRevision,
        until,
        requestId: parsed.requestId,
        now,
      });
    },
  };
}
