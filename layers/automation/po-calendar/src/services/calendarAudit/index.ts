import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type {
  AuditAction,
  AuditActorRef,
  AuditStoreMutation,
  PoHumanIdentityService,
  AuditStore,
  AuditResourceInput,
  AuditResourceProvider,
  AuditResourceRef,
  CommittedAuditMutation,
} from '@agimon-ai/po-core/serverPlugin';
import { Duration, Effect } from 'effect';

import type { CalendarEvent, CalendarOwner } from '../../types/calendar';
import { CALENDAR_AUDIT_KIND, type CalendarAuditRecorder, type CalendarAuditResourceProviderOptions } from './type';

export { CALENDAR_AUDIT_KIND, CALENDAR_AUDIT_PRODUCER } from './type';
export type {
  CalendarAuditAction,
  CalendarAuditCommit,
  CalendarAuditRecorder,
  CalendarAuditResourceProviderOptions,
} from './type';

const CANONICAL_SCOPE_PATTERN = /^(?:host:[^:]+:)?(?:session:[^:]+:[^:]+|workspace:[^:]+|global(?::p_[0-9a-f]{32})?)$/;
const MAX_AUDIT_APPEND_ATTEMPTS = 3;

function auditErrorReason(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

async function logCalendarAuditWarning(
  invocation: Pick<typeof PoInvocation.Service, 'runExit'> | undefined,
  message: string,
  annotations: Record<string, string | number>,
): Promise<void> {
  if (!invocation) return;
  await invocation.runExit(Effect.logWarning(message).pipe(Effect.annotateLogs(annotations)));
}

async function hashPrincipal(principal: { issuer: string; subject: string }): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([principal.issuer, principal.subject]));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `p_${hex.slice(0, 32)}`;
}

/**
 * Canonical, PII-free authoritative scope for a Calendar event owner.
 * Never includes titles, schedules, prompts, or raw principal issuer/subject values.
 */
export async function calendarAuditScope(owner: CalendarOwner, homeHostId?: string): Promise<string> {
  const host = ('hostId' in owner && owner.hostId) || homeHostId;
  const prefix = host ? `host:${encodeURIComponent(host)}:` : '';
  if (owner.level === 'session') {
    return `${prefix}session:${encodeURIComponent(owner.workspaceId)}:${encodeURIComponent(owner.sessionId)}`;
  }
  if (owner.level === 'workspace') {
    return `${prefix}workspace:${encodeURIComponent(owner.workspaceId)}`;
  }
  if (owner.principal) {
    return `${prefix}global:${await hashPrincipal(owner.principal)}`;
  }
  return `${prefix}global`;
}

/** Canonical audit resource reference for a Calendar event, keyed by immutable event ID and owner scope. */
export async function calendarAuditResource(
  event: Pick<CalendarEvent, 'id' | 'owner'> & { homeHostId?: string },
): Promise<AuditResourceRef> {
  return {
    kind: CALENDAR_AUDIT_KIND,
    scope: await calendarAuditScope(event.owner, event.homeHostId),
    id: event.id,
  };
}

/** Deterministic mutation key per logical Calendar event mutation and revision. */
export function calendarAuditMutationKey(action: AuditAction, eventId: string, revision: number): string {
  return `calendar:${action}:${eventId}:r${revision}`;
}

/** Host and workspace writes have no session actor. Use only the admitted event reference. */
export function calendarHostAuditRecorder(
  resolve: () => AuditStore | undefined,
  invocation: typeof PoInvocation.Service,
  identities?: () => PoHumanIdentityService | undefined,
  warn?: () => void,
): CalendarAuditRecorder {
  return async ({ resource, action, producer, mutationKey, revisionRef, caller }) => {
    const store = resolve();
    if (!store || resource.kind !== CALENDAR_AUDIT_KIND || !resource.scope || !resource.id || !mutationKey) return;
    let actor: AuditActorRef = caller === undefined ? { kind: 'system', service: producer } : { kind: 'unknown' };
    if (caller?.principal) {
      try {
        const { issuer, subject } = caller.principal;
        const human = await identities?.()?.resolve({
          kind: 'member',
          issuer,
          subject,
          org: caller.org,
          orgIncarnation: caller.orgIncarnation,
        });
        if (human?.profileId) actor = { kind: 'human', profileId: human.profileId };
      } catch (error) {
        actor = { kind: 'unknown' };
        await logCalendarAuditWarning(
          invocation,
          'Calendar audit identity resolution failed; recording actor as unknown.',
          {
            producer,
            action,
            scope: resource.scope,
            eventId: resource.id,
            mutationKey,
            reason: auditErrorReason(error),
          },
        );
      }
    }
    const mutation: AuditStoreMutation = {
      entryId: crypto.randomUUID(),
      partition: CALENDAR_AUDIT_KIND + ':' + resource.scope,
      resource: { kind: CALENDAR_AUDIT_KIND, scope: resource.scope, id: resource.id },
      actor,
      occurredAt: Date.now(),
      action,
      producer,
      mutationKey,
      revisionRef,
    };
    for (let attempt = 1; attempt <= MAX_AUDIT_APPEND_ATTEMPTS; attempt++) {
      try {
        await store.append(mutation);
        return;
      } catch (error) {
        await logCalendarAuditWarning(
          invocation,
          attempt === MAX_AUDIT_APPEND_ATTEMPTS
            ? 'Calendar audit append failed after final attempt.'
            : 'Calendar audit append failed; retrying.',
          {
            producer,
            action,
            scope: resource.scope,
            eventId: resource.id,
            mutationKey,
            attempt,
            maxAttempts: MAX_AUDIT_APPEND_ATTEMPTS,
            reason: auditErrorReason(error),
          },
        );
        if (attempt === MAX_AUDIT_APPEND_ATTEMPTS) {
          warn?.();
          return;
        }
        await invocation.runExit(Effect.sleep(Duration.millis(20 * attempt)));
      }
    }
  };
}

/** Best-effort post-commit audit emit. Never fails or rolls back an already-committed Calendar save. */
export async function recordCalendarAudit(
  recorder: CalendarAuditRecorder | undefined,
  mutation: CommittedAuditMutation,
  invocation?: Pick<typeof PoInvocation.Service, 'runExit'>,
): Promise<void> {
  if (!recorder) return;
  try {
    await recorder(mutation);
  } catch (error) {
    // Audit outages must never fail a committed Calendar mutation.
    await logCalendarAuditWarning(invocation, 'Calendar audit recorder failed after commit.', {
      producer: mutation.producer,
      action: mutation.action,
      ...(mutation.resource.scope ? { scope: mutation.resource.scope } : {}),
      ...(mutation.resource.id ? { eventId: mutation.resource.id } : {}),
      ...(mutation.mutationKey ? { mutationKey: mutation.mutationKey } : {}),
      reason: auditErrorReason(error),
    });
  }
}

function isValidEventId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 256 && !id.includes('/') && id.trim() === id;
}

function isCanonicalCalendarAuditScope(scope: unknown): scope is string {
  return typeof scope === 'string' && CANONICAL_SCOPE_PATTERN.test(scope);
}

/**
 * Resource provider for `calendar.event`: canonicalizes by immutable ID and checks live owner visibility.
 * For deleted events reported via a trusted path, canonicalization accepts a valid pre-derived canonical scope
 * while `canRead` still fails closed when the event no longer exists.
 */
export function createCalendarAuditResourceProvider({
  getEvent,
  canReadEvent,
}: CalendarAuditResourceProviderOptions): AuditResourceProvider {
  return {
    kind: CALENDAR_AUDIT_KIND,
    async canonicalize(input: AuditResourceInput): Promise<AuditResourceRef | undefined> {
      if (input.kind !== CALENDAR_AUDIT_KIND || !isValidEventId(input.id)) return undefined;
      const event = await getEvent(input.id);
      if (!event) {
        if (isCanonicalCalendarAuditScope(input.scope)) {
          return {
            kind: CALENDAR_AUDIT_KIND,
            scope: input.scope,
            id: input.id,
          };
        }
        return undefined;
      }
      const ref = await calendarAuditResource(event);
      if (input.scope !== undefined && input.scope !== ref.scope) return undefined;
      return ref;
    },
    async canRead(ref: AuditResourceRef): Promise<boolean> {
      if (ref.kind !== CALENDAR_AUDIT_KIND || !isValidEventId(ref.id) || !ref.scope) return false;
      const event = await getEvent(ref.id);
      if (!event) return false;
      if ((await calendarAuditResource(event)).scope !== ref.scope) return false;
      return Boolean(await canReadEvent(event));
    },
  };
}
